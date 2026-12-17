// Runs one burn-mapping job off the page's main thread. Messages in: {job}; out: {type: "step"|"log"|"done"|"error"}.
import * as GeoTIFF from "https://cdn.jsdelivr.net/npm/geotiff@2.1.3/+esm";
import proj4 from "https://cdn.jsdelivr.net/npm/proj4@2.11.0/+esm";
import * as E from "./engine.js";
import * as S from "./s2fetch.js";

const step = (s) => postMessage({ type: "step", step: s });
const log = (s) => postMessage({ type: "log", line: "  " + s });
const SEV_RGBA = { 3: [255, 214, 102, 200], 4: [253, 160, 40, 215], 5: [230, 85, 13, 230], 6: [166, 25, 25, 240] };
const MODEL_NAMES = { dnbr: "dNBR + Otsu (index, no training)", lightgbm: "LightGBM (machine learning)" };

async function getBuffer(src, label) {
  if (src instanceof ArrayBuffer) return src;
  if (src instanceof Blob) return await src.arrayBuffer();
  const r = await fetch(src);
  if (!r.ok) throw new E.InputError(`${label}: download failed (HTTP ${r.status}).`);
  return await r.arrayBuffer();
}

// LightGBM on all CPU cores: each helper worker gets one slice of the pixels (no shared memory needed)
async function predictParallel(Fc, model) {
  const N = Fc[0].length, prob = new Float32Array(N);
  const k = Math.max(1, Math.min(8, (self.navigator && navigator.hardwareConcurrency || 4) - 1));
  const size = Math.ceil(N / k);
  await Promise.all([...Array(k).keys()].map((w) => new Promise((resolve, reject) => {
    const a = w * size, b = Math.min(N, a + size);
    if (a >= b) return resolve();
    const slice = Fc.map((f) => f.slice(a, b));
    const wk = new Worker(new URL("./lgbm_worker.js", import.meta.url), { type: "module" });
    wk.onmessage = (e) => { prob.set(e.data, a); wk.terminate(); resolve(); };
    wk.onerror = (e) => { wk.terminate(); reject(new Error("LightGBM helper failed: " + (e.message || e))); };
    wk.postMessage({ model, slice }, slice.map((s) => s.buffer));
  })));
  return prob;
}

// ------------------------------------------------------------------ images for the web map (EPSG:4326)
function lonlatGrid(img) {
  const { W, H, transform: [ox, rx, , oy, , ry] } = img;
  const tr = proj4(E.projDef(img.epsg), E.projDef(4326));
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  const edge = (c, r) => { const [lo, la] = tr.forward([ox + c * rx, oy + r * ry]); w = Math.min(w, lo); e = Math.max(e, lo); s = Math.min(s, la); n = Math.max(n, la); };
  for (let c = 0; c <= W; c += Math.max(1, W >> 6)) { edge(c, 0); edge(c, H); }
  for (let r = 0; r <= H; r += Math.max(1, H >> 6)) { edge(0, r); edge(W, r); }
  edge(W, 0); edge(W, H); edge(0, H);
  // output raster: same pixel count as the source, square-ish degrees
  const outW = W, outH = Math.max(1, Math.round(W * (n - s) / ((e - w) * Math.cos((s + n) / 2 * Math.PI / 180))));
  // source pixel for every output pixel: exact on a 8 px lattice, interpolated between (sub-pixel accurate)
  const inv = proj4(E.projDef(4326), E.projDef(img.epsg)), L = 8;
  const lw = Math.ceil(outW / L) + 1, lh = Math.ceil(outH / L) + 1, lc = new Float64Array(lw * lh * 2);
  for (let j = 0; j < lh; j++) for (let i = 0; i < lw; i++) {
    const lon = w + (i * L + 0.5) * (e - w) / outW, lat = n - (j * L + 0.5) * (n - s) / outH;
    const [x, y] = inv.forward([lon, lat]);
    lc[(j * lw + i) * 2] = (x - ox) / rx; lc[(j * lw + i) * 2 + 1] = (y - oy) / ry;
  }
  const idx = new Int32Array(outW * outH).fill(-1);
  for (let r = 0; r < outH; r++) {
    const j = Math.min(lh - 2, Math.floor(r / L)), fy = r / L - j;
    for (let c = 0; c < outW; c++) {
      const i = Math.min(lw - 2, Math.floor(c / L)), fx = c / L - i;
      const at = (ii, jj, k) => lc[(jj * lw + ii) * 2 + k];
      const sc = (1 - fx) * (1 - fy) * at(i, j, 0) + fx * (1 - fy) * at(i + 1, j, 0) + (1 - fx) * fy * at(i, j + 1, 0) + fx * fy * at(i + 1, j + 1, 0);
      const sr = (1 - fx) * (1 - fy) * at(i, j, 1) + fx * (1 - fy) * at(i + 1, j, 1) + (1 - fx) * fy * at(i, j + 1, 1) + fx * fy * at(i + 1, j + 1, 1);
      const cc = Math.floor(sc), rr = Math.floor(sr);
      if (cc >= 0 && rr >= 0 && cc < W && rr < H) idx[r * outW + c] = rr * W + cc;
    }
  }
  return { idx, outW, outH, bounds: [[s, w], [n, e]] };
}

function stretch(bands) {                 // 2-98 % per band over pixels valid in all three (like the server)
  const N = bands[0].length, ok = new Uint8Array(N), out = new Uint8ClampedArray(N * 4);
  for (let i = 0; i < N; i++) ok[i] = Number.isFinite(bands[0][i]) && Number.isFinite(bands[1][i]) && Number.isFinite(bands[2][i]) ? 1 : 0;
  bands.forEach((b, k) => {
    const v = []; for (let i = 0; i < N; i += 3) if (ok[i]) v.push(b[i]);
    v.sort((x, y) => x - y);
    const lo = v.length ? v[Math.floor(0.02 * (v.length - 1))] : 0, hi = v.length ? v[Math.floor(0.98 * (v.length - 1))] : 1;
    for (let i = 0; i < N; i++) out[i * 4 + k] = 255 * Math.min(1, Math.max(0, (b[i] - lo) / Math.max(hi - lo, 1e-6)));
  });
  for (let i = 0; i < N; i++) out[i * 4 + 3] = ok[i] ? 255 : 0;
  return out;
}

async function png(rgba, g) {
  const c = new OffscreenCanvas(g.outW, g.outH), ctx = c.getContext("2d"), im = ctx.createImageData(g.outW, g.outH);
  for (let o = 0; o < g.idx.length; o++) { const i = g.idx[o]; if (i < 0) continue; im.data.set(rgba.subarray(i * 4, i * 4 + 4), o * 4); }
  ctx.putImageData(im, 0, 0);
  return await c.convertToBlob({ type: "image/png" });
}

function perimeterGeoJSON(m, img, props) {
  const rings = E.outlineRings(m, img.W, img.H, img.transform);
  const tr = proj4(E.projDef(img.epsg), E.projDef(4326));
  const polys = rings.map((r) => {
    let ll = r.map((p) => tr.forward(p).map((v) => +v.toFixed(7)));
    let a = 0; for (let i = 0; i < ll.length - 1; i++) a += ll[i][0] * ll[i + 1][1] - ll[i + 1][0] * ll[i][1];
    if (a < 0) ll = ll.reverse();          // RFC 7946: exterior rings counter-clockwise
    return [ll];
  });
  return { type: "FeatureCollection", features: polys.length ? [{ type: "Feature", properties: props,
    geometry: { type: "MultiPolygon", coordinates: polys } }] : [] };
}

function maskTiff(m, img) {
  const [ox, rx, , oy, , ry] = img.transform;
  const md = { height: img.H, width: img.W, ModelPixelScale: [rx, -ry, 0], ModelTiepoint: [0, 0, 0, ox, oy, 0],
               GTModelTypeGeoKey: img.epsg === 4326 ? 2 : 1, GTRasterTypeGeoKey: 1 };
  if (img.epsg === 4326) md.GeographicTypeGeoKey = 4326; else md.ProjectedCSTypeGeoKey = img.epsg;
  return new Blob([GeoTIFF.writeArrayBuffer(m, md)], { type: "image/tiff" });
}

// ------------------------------------------------------------------ the job
async function run(job) {
  const t0 = performance.now();
  let pre, post, extra = null;
  if (job.search) {                        // Find a fire: download Sentinel-2 from Microsoft Planetary Computer
    const libs = { GeoTIFF, proj4, projDef: E.projDef };
    step("Downloading Sentinel-2 imagery");
    let last = -1;
    const fire = job.search.fire;
    // official perimeter and land cover come in parallel with the imagery; both are optional
    const officialP = fire && fire.objectid ? S.officialPerimeter(fire.objectid).catch(() => null) : Promise.resolve(null);
    const dl = await S.download(libs, { ...job.search, model: job.model }, log, (p) => {
      const k = Math.floor(p * 100); if (k !== last) { last = k; step(`Downloading Sentinel-2 imagery (${k}%)`); }
    });
    pre = dl.pre; post = dl.post;
    const wc = await S.worldcover(libs, job.search.bbox, dl.grid).catch((e) => { log(`land cover skipped (${e.message})`); return null; });
    extra = { dl, official: await officialP, wc };
  } else {
    step("Checking images");
    pre = await E.readS2(GeoTIFF, await getBuffer(job.pre, "pre-fire image"), "pre-fire image");
    const post0 = await E.readS2(GeoTIFF, await getBuffer(job.post, "post-fire image"), "post-fire image");
    for (const [t, x] of [["pre", pre], ["post", post0]]) if (x.note) log(`${t}-fire image: ${x.note}`);
    E.projDef(pre.epsg);                    // fails early with a clear message for unsupported systems
    post = E.matchGrid(post0, pre, proj4);
    if (post !== post0) log("post-fire image resampled onto the pre-fire grid (bilinear)");
  }
  const pxM = Math.abs(pre.transform[1]);
  if (pre.epsg === 4326) throw new E.InputError("The images are in latitude/longitude. Please use a UTM (metre) grid, as Sentinel-2 is delivered.");
  log(`grid: EPSG:${pre.epsg}, ${pre.W} x ${pre.H} pixels at ${pxM} m`);

  step("Computing burn indices");
  const { F, water } = E.computeFeatures(pre, post);
  const st = E.dnbrStage(F, water);
  if (st.clampedFrom !== null)
    log(`Otsu gave ${st.clampedFrom.toFixed(3)}, clamped to ${st.threshold.toFixed(3)} (${st.threshold > st.clampedFrom ? "burn is a small part of the scene" : "very severe burn"}); check the dNBR histogram`);
  log(`20 optical features, dNBR offset = ${st.offset >= 0 ? "+" : ""}${st.offset.toFixed(3)}, threshold on corrected dNBR = ${st.threshold.toFixed(3)}, permanent water ${st.waterPct.toFixed(1)}%, optical gaps ${st.gapPct.toFixed(1)}%`);

  let score = st.dnbr, threshold = st.threshold;
  if (job.model === "lightgbm") {
    step("Running model: LightGBM on all processor cores");
    const model = await (await fetch(new URL("../model/lgbm_training_fires.json", import.meta.url))).json();
    const Fc = E.centreFeatures(F, model);
    score = await predictParallel(Fc, model);
    const pt = E.probThreshold(score);
    threshold = pt.threshold;
    log(`probability cut-off (Otsu) = ${threshold.toFixed(3)}` + (pt.threshold !== pt.raw ? ` (raw ${pt.raw.toFixed(3)})` : ""));
  } else step("Running model: dNBR + Otsu");

  step("Cleaning and drawing the perimeter");
  const pp = E.postprocess(score, threshold, job.model === "dnbr", pre.W, pre.H, pxM);
  if (pp.low !== null) log(`seed-and-grow: dNBR >= ${threshold.toFixed(3)} seeds, grown to connected >= ${pp.low.toFixed(3)}`);
  const sm = E.summarize(pp.m, pp.burned, st.sev, pxM);
  log(`perimeter: ${Math.round(sm.acres).toLocaleString()} acres (${job.model}, threshold ${threshold.toFixed(3)}); actually burned inside it ${Math.round(sm.burnedInsideAcres).toLocaleString()} acres`);

  step("Preparing maps");
  const g = lonlatGrid(pre), I = Object.fromEntries(E.S2_BANDS.map((b, i) => [b, i]));
  const fc = (img) => ["B12", "B8A", "B04"].map((b) => img.bands[I[b]]);
  const preRGB = stretch(fc(pre)), postRGB = stretch(fc(post));
  const N = pre.W * pre.H, ov = new Uint8ClampedArray(N * 4), comp = postRGB.slice();
  for (let i = 0; i < N; i++) {
    if (!pp.m[i]) continue;
    const c = SEV_RGBA[st.sev[i]] || [255, 214, 102, 170];
    ov.set(c, i * 4);
    const a = c[3] / 255;
    for (let k = 0; k < 3; k++) comp[i * 4 + k] = comp[i * 4 + k] * (1 - a) + c[k] * a;
  }
  const blobs = { pre: await png(preRGB, g), post: await png(postRGB, g), overlay: await png(ov, g), result: await png(comp, g) };
  const props = { fire_id: job.name, method: job.model, threshold: +threshold.toFixed(4), area_acres: +sm.acres.toFixed(1),
                  burned_acres_without_islands: +sm.burnedInsideAcres.toFixed(1), source: "AggiePride FireAI Assistant (browser)" };
  const gj = perimeterGeoJSON(pp.m, pre, props);
  blobs.perimeter = new Blob([JSON.stringify(gj)], { type: "application/geo+json" });
  blobs.mask = maskTiff(pp.m, pre);
  const B12 = I.B12;
  let valid = 0; for (let i = 0; i < N; i++) if (Number.isFinite(pre.bands[B12][i]) && Number.isFinite(post.bands[B12][i])) valid++;
  const sev = {}; for (const k of ["Low", "Moderate-low", "Moderate-high", "High"]) sev[k] = sm.severityAcres[k];
  const more = {};
  if (extra) {
    const { dl, official, wc } = extra;
    Object.assign(more, { bbox: job.search.bbox, pre_window: dl.windows.pre, post_window: dl.windows.post,
                          pre_scenes: pre.dates, post_scenes: post.dates });
    if (wc) more.landcover = S.landcoverTable(wc, pp.m, pxM);
    if (official) {
      const ref = S.rasterizePolygon(official, dl.grid, proj4, E.projDef);
      more.validation = S.validateMask(pp.m, ref, pxM);
      if (more.validation) { more.validation.method = "pixel"; const v = more.validation;
        log(`vs official perimeter: IoU ${v.iou.toFixed(3)}, precision ${v.precision.toFixed(3)}, recall ${v.recall.toFixed(3)}`); }
      blobs.official = new Blob([JSON.stringify(official)], { type: "application/geo+json" });
    }
  }
  return { blobs, result: { ...more,
    method: job.model, threshold: +threshold.toFixed(4), burned_acres: +sm.acres.toFixed(1), burned_hectares: +(sm.acres / 2.47105).toFixed(1),
    n_polygons: gj.features.length ? gj.features[0].geometry.coordinates.length : 0, severity_acres: sev, bounds: g.bounds,
    pixel_size_m: pxM, image_size: [pre.W, pre.H], valid_pct: +(100 * valid / N).toFixed(1), name: job.name,
    model_name: MODEL_NAMES[job.model], water_pct: +st.waterPct.toFixed(1), optical_gap_pct: +st.gapPct.toFixed(1),
    threshold_clamped: job.model === "dnbr" && st.clampedFrom !== null, otsu_raw: st.otsuRaw, mode: job.mode,
    seconds: Math.round((performance.now() - t0) / 1000) } };
}

onmessage = async (e) => {
  try { postMessage({ type: "done", ...(await run(e.data)) }); }
  catch (err) {
    postMessage({ type: "error", error: err instanceof E.InputError ? err.message :
      `Processing failed: ${err.name}: ${err.message}. Large images may need a desktop browser with more memory.` });
  }
};
