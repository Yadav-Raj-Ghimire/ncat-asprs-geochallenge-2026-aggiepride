// AggiePride FireAI Assistant, browser engine.
// A line-by-line JavaScript port of Team AggiePride's burnmap workflow (github.com/Yadav-Raj-Ghimire/
// ncat-asprs-geochallenge-2026-aggiepride): features.py, model.py (prediction), postprocess.py.
// Everything runs in the visitor's browser; no server. Pure functions, no DOM, so the same file is
// tested in Node against the Python pipeline (tools/compare_python.mjs).

export const S2_BANDS = ["B02", "B03", "B04", "B05", "B06", "B07", "B08", "B8A", "B11", "B12"];

// burnmap/config.py DEFAULTS (the parts used here)
export const CFG = {
  water_mndwi: 0.20,
  threshold: { fixed_value: 0.27, otsu_min: 0.10, otsu_max: 0.30 },
  prob_otsu_range: [0.2, 0.8],
  post: { close_radius_px: 1, grow: true, grow_delta: 0.10, grow_min: 0.10, min_patch_ha: 50,
          link_m: 0, fill_holes: "all" },
};
export const SEVERITY_NAMES = { 1: "Enhanced regrowth", 2: "Unburned", 3: "Low", 4: "Moderate-low",
                                5: "Moderate-high", 6: "High" };
const f = Math.fround;

export class InputError extends Error {}

// ------------------------------------------------------------------ reading GeoTIFFs (geotiff.js)
function percentile(sorted, q) {            // numpy default (linear)
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export async function readS2(GeoTIFF, buffer, label = "image") {
  let tiff;
  try { tiff = await GeoTIFF.fromArrayBuffer(buffer); } catch (e) {
    throw new InputError(`${label}: not a readable GeoTIFF (${e.message}).`);
  }
  const img = await tiff.getImage();
  const n = img.getSamplesPerPixel();
  if (n !== 10) throw new InputError(`${label}: ${n} bands found; 10 Sentinel-2 bands are needed in this order: ` +
                                     S2_BANDS.join(" ") + ".");
  const gk = img.geoKeys || {};
  const epsg = gk.ProjectedCSTypeGeoKey || gk.GeographicTypeGeoKey;
  if (!epsg) throw new InputError(`${label}: the image has no coordinate system. Upload a GeoTIFF.`);
  const [ox, oy] = img.getOrigin(), [rx, ry] = img.getResolution();
  const W = img.getWidth(), H = img.getHeight();
  const rasters = await img.readRasters();
  // band names (GDAL band descriptions), used to reorder when present
  const md = img.fileDirectory.GDAL_METADATA || "";
  const desc = new Array(n).fill("");
  for (const m of md.matchAll(/<Item name="DESCRIPTION" sample="(\d+)" role="description">([^<]*)<\/Item>/g))
    desc[+m[1]] = m[2];
  let order = [...Array(n).keys()];
  if (new Set(desc).size === 10 && S2_BANDS.every(b => desc.includes(b))) order = S2_BANDS.map(b => desc.indexOf(b));
  const nod = img.getGDALNoData();
  const N = W * H, bands = [];
  for (const k of order) {
    const src = rasters[k], a = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      const v = f(src[i]);
      a[i] = (nod !== null && !Number.isNaN(nod) && v === f(nod)) || !(v > 0) ? NaN : v;
    }
    bands.push(a);
  }
  const valid = bands[0].filter(Number.isFinite);
  if (!valid.length) throw new InputError(`${label}: the image has no valid pixels.`);
  valid.sort();
  let note = null;
  if (percentile(valid, 0.99) > 1.5) {       // digital numbers, not reflectance
    const offset = percentile(valid, 0.01) > 900 ? 1000 : 0;   // L2A baseline >= 04.00 adds 1000
    for (const a of bands) for (let i = 0; i < N; i++) a[i] = f(f(a[i] - offset) / 10000);
    note = `digital numbers converted to reflectance (offset ${offset}, scale 1/10000)`;
  }
  for (const a of bands) for (let i = 0; i < N; i++) {
    const v = a[i]; if (v === v) a[i] = v < 0.0001 ? f(0.0001) : (v > 1.5 ? 1.5 : v);
  }
  return { bands, W, H, epsg: +epsg, transform: [ox, rx, 0, oy, 0, ry], note };
}

// ------------------------------------------------------------------ coordinate systems (proj4)
export function projDef(epsg) {
  if (epsg === 4326) return "+proj=longlat +datum=WGS84 +no_defs";
  if (epsg > 32600 && epsg <= 32660) return `+proj=utm +zone=${epsg - 32600} +datum=WGS84 +units=m +no_defs`;
  if (epsg > 32700 && epsg <= 32760) return `+proj=utm +zone=${epsg - 32700} +south +datum=WGS84 +units=m +no_defs`;
  if (epsg > 26900 && epsg <= 26923) return `+proj=utm +zone=${epsg - 26900} +datum=NAD83 +units=m +no_defs`;
  if (epsg === 5070) return "+proj=aea +lat_0=23 +lon_0=-96 +lat_1=29.5 +lat_2=45.5 +x_0=0 +y_0=0 +datum=NAD83 +units=m +no_defs";
  throw new InputError(`Coordinate system EPSG:${epsg} is not supported in the browser version. ` +
                       "Please reproject the images to UTM (WGS84) first.");
}

// bilinear resampling of img onto the grid of ref (rasterio reproject, Resampling.bilinear, nan nodata)
export function matchGrid(img, ref, proj4) {
  const same = img.epsg === ref.epsg && img.W === ref.W && img.H === ref.H &&
               img.transform.every((v, i) => Math.abs(v - ref.transform[i]) < 1e-6);
  if (same) return img;
  const tr = img.epsg === ref.epsg ? null : proj4(projDef(ref.epsg), projDef(img.epsg));
  const [ox, rx, , oy, , ry] = img.transform, [Ox, Rx, , Oy, , Ry] = ref.transform;
  const N = ref.W * ref.H, out = img.bands.map(() => new Float32Array(N).fill(NaN));
  let any = false;
  for (let r = 0; r < ref.H; r++) for (let c = 0; c < ref.W; c++) {
    let x = Ox + (c + 0.5) * Rx, y = Oy + (r + 0.5) * Ry;
    if (tr) [x, y] = tr.forward([x, y]);
    const fc = (x - ox) / rx - 0.5, fr = (y - oy) / ry - 0.5;
    const c0 = Math.floor(fc), r0 = Math.floor(fr), dx = fc - c0, dy = fr - r0;
    if (c0 < -1 || r0 < -1 || c0 >= img.W || r0 >= img.H) continue;
    const o = r * ref.W + c;
    for (let b = 0; b < img.bands.length; b++) {
      const a = img.bands[b]; let s = 0, w = 0;
      for (const [cc, rr, ww] of [[c0, r0, (1 - dx) * (1 - dy)], [c0 + 1, r0, dx * (1 - dy)],
                                  [c0, r0 + 1, (1 - dx) * dy], [c0 + 1, r0 + 1, dx * dy]]) {
        if (cc < 0 || rr < 0 || cc >= img.W || rr >= img.H || ww === 0) continue;
        const v = a[rr * img.W + cc]; if (v === v) { s += v * ww; w += ww; }
      }
      if (w > 0) { out[b][o] = s / w; any = true; }
    }
  }
  if (!any) throw new InputError("The pre- and post-fire images do not overlap.");
  return { ...ref, bands: out, note: img.note };
}

// ------------------------------------------------------------------ features (features.py)
const nd = (a, b) => f(f(a - b) / f(a + b));
function bais2(B04, B06, B07, B8A, B12) {
  let q = f(f(f(B06 * B07) * B8A) / B04); q = q < 0 ? 0 : q;
  const a = f(1 - f(Math.sqrt(q)));
  let s = f(B12 + B8A); s = s < 1e-6 ? f(1e-6) : s;
  const b = f(f(f(B12 - B8A) / f(Math.sqrt(s))) + 1);
  const v = f(a * b); return v < -10 ? -10 : (v > 10 ? 10 : v);
}
const mirbi = (B11, B12) => f(f(f(10 * B12) - f(f(9.8) * B11)) + 2);

export const FEATURE_NAMES = ["dNBR", "RdNBR", "RBR", "dNDVI", "dNBR2", "BAIS2_post", "dBAIS2", "MIRBI_post",
  "dMIRBI", "NBR_pre", "NBR_post", "NDVI_pre", "NDVI_post", "NBR2_post", "B04_post", "B08_post", "B11_post",
  "B12_post", "dB08", "dB12"];

export function computeFeatures(pre, post) {
  const N = pre.bands[0].length, I = Object.fromEntries(S2_BANDS.map((b, i) => [b, i]));
  const P = pre.bands, Q = post.bands;
  const F = FEATURE_NAMES.map(() => new Float32Array(N));
  const water = new Uint8Array(N);
  for (let i = 0; i < N; i++) {
    const p = k => P[I[k]][i], q = k => Q[I[k]][i];
    const nbrPre = nd(p("B08"), p("B12")), nbrPost = nd(q("B08"), q("B12"));
    const ndviPre = nd(p("B08"), p("B04")), ndviPost = nd(q("B08"), q("B04"));
    const nbr2Pre = nd(p("B11"), p("B12")), nbr2Post = nd(q("B11"), q("B12"));
    const dnbr = f(nbrPre - nbrPost);
    let rd = f(dnbr / f(Math.sqrt(Math.max(Math.abs(nbrPre), f(0.001)))));
    rd = rd < -5 ? -5 : (rd > 5 ? 5 : rd);
    const rbr = f(dnbr / f(nbrPre + f(1.001)));
    const baisPost = bais2(q("B04"), q("B06"), q("B07"), q("B8A"), q("B12"));
    const baisPre = bais2(p("B04"), p("B06"), p("B07"), p("B8A"), p("B12"));
    const mPost = mirbi(q("B11"), q("B12")), mPre = mirbi(p("B11"), p("B12"));
    const v = [dnbr, rd, rbr, f(ndviPre - ndviPost), f(nbr2Pre - nbr2Post), baisPost, f(baisPost - baisPre),
      mPost, f(mPost - mPre), nbrPre, nbrPost, ndviPre, ndviPost, nbr2Post, q("B04"), q("B08"), q("B11"),
      q("B12"), f(p("B08") - q("B08")), f(q("B12") - p("B12"))];
    const wt = f(CFG.water_mndwi);          // numpy compares in float32
    const w = nd(p("B03"), p("B11")) > wt && nd(q("B03"), q("B11")) > wt;
    water[i] = w ? 1 : 0;
    for (let k = 0; k < v.length; k++) F[k][i] = w ? NaN : v[k];
  }
  return { F, water };
}

export function median(a) {                 // np.median over finite values
  const v = a.filter(Number.isFinite); if (!v.length) return 0;
  v.sort(); const m = v.length >> 1;
  return v.length % 2 ? v[m] : f(f(v[m - 1] + v[m]) / 2);
}

// np.histogram(v, 256) + Otsu (features.otsu), float32 bin edges like numpy
export function otsu(values, bins = 256) {
  const v = values.filter(Number.isFinite);
  if (v.length < 100) return NaN;
  let lo = Infinity, hi = -Infinity;
  for (const x of v) { if (x < lo) lo = x; if (x > hi) hi = x; }
  if (lo === hi) { lo -= 0.5; hi += 0.5; }
  const edges = new Float32Array(bins + 1), step = (hi - lo) / bins;
  for (let i = 0; i <= bins; i++) edges[i] = lo + i * step;
  edges[bins] = hi;
  const hist = new Float64Array(bins), norm = bins / (hi - lo);
  for (const x of v) {
    let k = Math.floor(f(f(x - lo) * norm));
    if (k === bins) k -= 1;
    if (x < edges[k]) k -= 1;
    else if (k !== bins - 1 && x >= edges[k + 1]) k += 1;
    hist[k]++;
  }
  let tot = 0, totM = 0;
  const cen = new Float64Array(bins);
  for (let i = 0; i < bins; i++) { cen[i] = f(f(edges[i] + edges[i + 1]) / 2); tot += hist[i]; totM += hist[i] * cen[i]; }
  let w0 = 0, s0 = 0, best = -1, bi = 0;
  for (let i = 0; i < bins; i++) {
    w0 += hist[i]; s0 += hist[i] * cen[i];
    const w1 = tot - w0, m0 = s0 / Math.max(w0, 1), m1 = (totM - s0) / Math.max(w1, 1);
    const b = w0 * w1 * (m0 - m1) ** 2;
    if (b > best) { best = b; bi = i; }
  }
  return cen[bi];
}

export function dnbrStage(F, water) {
  const raw = F[0], N = raw.length;
  const offset = median(raw), offF = f(offset);
  const dnbr = new Float32Array(N);
  for (let i = 0; i < N; i++) dnbr[i] = f(raw[i] - offF);
  const clipped = dnbr.map(x => (x < -0.5 ? -0.5 : (x > 1.3 ? 1.3 : x)));
  const t = otsu(clipped), T = CFG.threshold;
  let thr, clampedFrom = null;
  if (!Number.isFinite(t)) thr = T.fixed_value;
  else { thr = Math.min(Math.max(t, T.otsu_min), T.otsu_max); if (thr !== t) clampedFrom = t; }
  const sev = new Uint8Array(N), br = [-Infinity, -0.10, 0.10, 0.27, 0.44, 0.66, Infinity].map(f);   // float32 like numpy
  for (let i = 0; i < N; i++) {
    const d = dnbr[i]; if (!(d === d)) continue;
    for (let k = 0; k < 6; k++) if (d >= br[k] && d < br[k + 1]) { sev[i] = k + 1; break; }
  }
  let w = 0, gap = 0;
  for (let i = 0; i < N; i++) { if (water[i]) w++; else if (!(dnbr[i] === dnbr[i])) gap++; }
  return { dnbr, offset, threshold: thr, otsuRaw: t, clampedFrom, sev, waterPct: 100 * w / N, gapPct: 100 * gap / N };
}

// ------------------------------------------------------------------ LightGBM (model.py predict_prob)
export function centreFeatures(F, model) {
  const C = new Set(model.centred_features);
  return F.map((a, k) => {
    if (!C.has(FEATURE_NAMES[k])) return a;
    const med = f(median(a)), out = new Float32Array(a.length);
    for (let i = 0; i < a.length; i++) out[i] = f(a[i] - med);
    return out;
  });
}

export function compileModel(model) {
  if (model.features.join() !== FEATURE_NAMES.join()) throw new Error("model features differ from engine features");
  return model.trees.map(t => ({ root: t.root, f: Int32Array.from(t.f), t: Float64Array.from(t.t),
    l: Int32Array.from(t.l), r: Int32Array.from(t.r), v: Float64Array.from(t.v) }));
}

// predict P(burned) for pixels [start, end); Fc = centred feature arrays; trees = compileModel(model)
export function predictRange(Fc, trees, start, end, out) {
  const nf = Fc.length, x = new Float64Array(nf);
  outer: for (let i = start; i < end; i++) {
    for (let k = 0; k < nf; k++) { const v = Fc[k][i]; if (!Number.isFinite(v)) { out[i] = NaN; continue outer; } x[k] = v; }
    let s = 0;
    for (const t of trees) {
      let n = t.root;
      while (n >= 0) n = x[t.f[n]] <= t.t[n] ? t.l[n] : t.r[n];
      s += t.v[~n];
    }
    out[i] = f(1 / (1 + Math.exp(-s)));
  }
}

export function probThreshold(prob) {
  const t = otsu(prob);
  if (!Number.isFinite(t)) return { threshold: 0.5, raw: t };
  const [a, b] = CFG.prob_otsu_range;
  return { threshold: Math.min(Math.max(t, a), b), raw: t };
}

// ------------------------------------------------------------------ morphology / labelling (scipy.ndimage)
function label8(mask, W, H) {                // 8-connected components, scan order like scipy
  const lab = new Int32Array(W * H), stack = new Int32Array(W * H);
  let n = 0;
  for (let s = 0; s < W * H; s++) {
    if (!mask[s] || lab[s]) continue;
    n++; let sp = 0; stack[sp++] = s; lab[s] = n;
    while (sp) {
      const p = stack[--sp], r = (p / W) | 0, c = p - r * W;
      for (let dr = -1; dr <= 1; dr++) { const rr = r + dr; if (rr < 0 || rr >= H) continue;
        for (let dc = -1; dc <= 1; dc++) { const cc = c + dc; if (cc < 0 || cc >= W) continue;
          const q = rr * W + cc; if (mask[q] && !lab[q]) { lab[q] = n; stack[sp++] = q; } } }
    }
  }
  return { lab, n };
}

function disk(r) { const o = []; for (let y = -r; y <= r; y++) for (let x = -r; x <= r; x++) if (x * x + y * y <= r * r) o.push([y, x]); return o; }

function dilate(m, W, H, se) {
  const out = new Uint8Array(W * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    if (!m[r * W + c]) continue;
    for (const [dy, dx] of se) { const rr = r + dy, cc = c + dx; if (rr >= 0 && rr < H && cc >= 0 && cc < W) out[rr * W + cc] = 1; }
  }
  return out;
}

function erode(m, W, H, se) {                // border_value = 0
  const out = new Uint8Array(W * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    let ok = 1;
    for (const [dy, dx] of se) { const rr = r + dy, cc = c + dx;
      if (rr < 0 || rr >= H || cc < 0 || cc >= W || !m[rr * W + cc]) { ok = 0; break; } }
    out[r * W + c] = ok;
  }
  return out;
}

function fillHoles(m, W, H) {               // binary_fill_holes, 4-connected background
  const out = new Uint8Array(W * H).fill(1), stack = new Int32Array(W * H); let sp = 0;
  const push = p => { if (!m[p] && out[p]) { out[p] = 0; stack[sp++] = p; } };
  for (let c = 0; c < W; c++) { push(c); push((H - 1) * W + c); }
  for (let r = 0; r < H; r++) { push(r * W); push(r * W + W - 1); }
  while (sp) {
    const p = stack[--sp], r = (p / W) | 0, c = p - r * W;
    if (r > 0) push(p - W); if (r < H - 1) push(p + W); if (c > 0) push(p - 1); if (c < W - 1) push(p + 1);
  }
  return out;
}

// postprocess.grow (hysteresis)
function grow(seed, score, low, valid, W, H) {
  const N = W * H, cand = new Uint8Array(N);
  for (let i = 0; i < N; i++) cand[i] = valid[i] && score[i] >= f(low) ? 1 : 0;
  const { lab, n } = label8(cand, W, H);
  if (!n) return seed;
  const hit = new Uint8Array(n + 1);
  for (let i = 0; i < N; i++) if (seed[i] && cand[i]) hit[lab[i]] = 1;
  const out = new Uint8Array(N);
  for (let i = 0; i < N; i++) out[i] = (lab[i] && hit[lab[i]]) || seed[i] ? 1 : 0;
  return out;
}

// postprocess.run (score -> threshold -> clean); returns perimeter mask m and burned mask (islands unburned)
export function postprocess(score, threshold, isDnbr, W, H, pxM) {
  const N = W * H, P = CFG.post, pxHa = (pxM * pxM) / 10000;
  const valid = new Uint8Array(N); let raw = new Uint8Array(N);
  const tf = f(threshold);                 // numpy compares the float32 score with a float32 threshold
  for (let i = 0; i < N; i++) { const s = score[i]; valid[i] = s === s ? 1 : 0; raw[i] = (s === s ? s : -9) >= tf ? 1 : 0; }
  let low = null;
  if (isDnbr && P.grow) {
    low = Math.max(P.grow_min, threshold - P.grow_delta);
    if (low < threshold) raw = grow(raw, score, low, valid, W, H); else low = null;
  }
  // clean()
  let m = new Uint8Array(N);
  for (let i = 0; i < N; i++) m[i] = raw[i] & valid[i];
  if (P.close_radius_px > 0) {
    const se = disk(P.close_radius_px), cl = erode(dilate(m, W, H, se), W, H, se);
    for (let i = 0; i < N; i++) m[i] = cl[i] | m[i];
  }
  let { lab, n } = label8(m, W, H);
  if (n) {
    const size = new Float64Array(n + 1); for (let i = 0; i < N; i++) size[lab[i]]++;
    const minPx = Math.max(1, P.min_patch_ha / pxHa);
    for (let i = 0; i < N; i++) m[i] = lab[i] && size[lab[i]] >= minPx ? 1 : 0;
  }
  if (m.some(v => v)) {               // keep = "main"
    ({ lab, n } = label8(m, W, H));
    const size = new Float64Array(n + 1); for (let i = 0; i < N; i++) size[lab[i]]++;
    size[0] = 0; let big = 0; for (let k = 1; k <= n; k++) if (size[k] > size[big]) big = k;
    const main = new Uint8Array(N); for (let i = 0; i < N; i++) main[i] = lab[i] === big ? 1 : 0;
    const near = dilate(main, W, H, disk(Math.max(1, Math.floor(P.link_m / pxM))));
    const keep = new Uint8Array(n + 1); for (let i = 0; i < N; i++) if (near[i] && m[i]) keep[lab[i]] = 1;
    for (let i = 0; i < N; i++) m[i] = lab[i] && keep[lab[i]] ? 1 : 0;
  }
  const burned = m.slice();
  if (P.fill_holes === "all") m = fillHoles(m, W, H);
  return { m, burned, valid, low };
}

export function summarize(m, burned, sev, pxM) {
  const pxAc = (pxM * pxM) / 4046.8564224;
  let a = 0, b = 0; const s = {};
  for (const k in SEVERITY_NAMES) s[SEVERITY_NAMES[k]] = 0;
  for (let i = 0; i < m.length; i++) {
    if (m[i]) { a++; if (sev[i]) s[SEVERITY_NAMES[sev[i]]]++; }
    if (burned[i]) b++;
  }
  for (const k in s) s[k] = Math.round(s[k] * pxAc * 10) / 10;
  return { acres: a * pxAc, burnedInsideAcres: b * pxAc, severityAcres: s };
}

// ------------------------------------------------------------------ polygon (4-connected pixel outlines)
// The perimeter mask has no holes (fill_holes = all), so every ring is an outer ring.
// Returns rings in map coordinates [[x, y], ...], counter-clockwise, closed.
export function outlineRings(m, W, H, transform) {
  const [ox, rx, , oy, , ry] = transform;
  const V = W + 1, edges = new Map();       // vertex -> list of outgoing edge end vertices
  const inside = (r, c) => r >= 0 && r < H && c >= 0 && c < W && m[r * W + c] === 1;
  const add = (a, b) => { let l = edges.get(a); if (!l) edges.set(a, l = []); l.push(b); };
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    if (!inside(r, c)) continue;           // interior on the left when walking (row index grows downward)
    const tl = r * V + c, tr = tl + 1, bl = tl + V, br = bl + 1;
    if (!inside(r - 1, c)) add(tr, tl);
    if (!inside(r, c - 1)) add(tl, bl);
    if (!inside(r + 1, c)) add(bl, br);
    if (!inside(r, c + 1)) add(br, tr);
  }
  const rings = [];
  const dir = (a, b) => [((b % V) - (a % V)), (((b / V) | 0) - ((a / V) | 0))];
  // start each ring at an ordinary corner (one outgoing edge), never at a pinch vertex, so that the
  // pairing at pinch vertices is always decided by the turn rule below
  const starts = [...edges.keys()].filter(v => edges.get(v).length === 1).concat([...edges.keys()]);
  for (const start of starts) {
    const outs = edges.get(start);
    while (outs.length) {
      let prev = start, cur = outs.pop(); const ring = [start];
      while (cur !== start) {
        ring.push(cur);
        const l = edges.get(cur);
        let k = 0;
        if (l.length > 1) {                // pinch vertex: turn so diagonal pixels stay apart (4-connectivity)
          const [dx, dy] = dir(prev, cur);
          const want = [dy, -dx];          // left turn in image coordinates
          k = l.findIndex(b => { const [ex, ey] = dir(cur, b); return ex === want[0] && ey === want[1]; });
          if (k < 0) k = 0;
        }
        prev = cur; cur = l.splice(k, 1)[0];
      }
      // drop collinear vertices
      const pts = [];
      for (let i = 0; i < ring.length; i++) {
        const a = ring[(i - 1 + ring.length) % ring.length], b = ring[i], c = ring[(i + 1) % ring.length];
        const [d1x, d1y] = dir(a, b), [d2x, d2y] = dir(b, c);
        if (d1x * d2y - d1y * d2x !== 0) pts.push(b);
      }
      const xy = pts.map(v => [ox + (v % V) * rx, oy + ((v / V) | 0) * ry]);
      xy.push(xy[0]);
      rings.push(xy);
    }
  }
  return rings;
}

// Note: the Python workflow simplifies the polygon by 20 m when that keeps it valid; the browser keeps the
// exact pixel outline (always valid; area = pixel count, within 0.1% of the simplified area).
export const ringArea = r => { let s = 0; for (let i = 0; i < r.length - 1; i++) s += r[i][0] * r[i + 1][1] - r[i + 1][0] * r[i][1]; return Math.abs(s) / 2; };
