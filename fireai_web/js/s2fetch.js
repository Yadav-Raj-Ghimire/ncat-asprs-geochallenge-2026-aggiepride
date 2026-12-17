// AggiePride FireAI Assistant, browser edition: "Find a fire" download step.
// A port of burnmap/download.py (team workflow): Sentinel-2 L2A from Microsoft Planetary Computer, the 4 least
// cloudy acquisition dates per window, Scene Classification cloud mask, median composite on one UTM 20 m grid;
// ESA WorldCover land cover; NIFC official perimeter on the same grid for the accuracy check.
// Pure module (no DOM): the libraries are passed in, so the same file runs in the browser worker and in Node tests.

import { InputError, S2_BANDS } from "./engine.js";

export const PC_STAC = "https://planetarycomputer.microsoft.com/api/stac/v1";
const PC_SAS = "https://planetarycomputer.microsoft.com/api/sas/v1/token/";
export const SCL_CLEAR = new Set([2, 4, 5, 6, 7]);      // dark area, vegetation, bare/burned, water, unclassified
export const DL = { resolution: 20, max_cloud: 40, max_dates: 4 };   // burnmap/config.py DEFAULTS
export const WORLDCOVER = { 10: "Tree cover", 20: "Shrubland", 30: "Grassland", 40: "Cropland", 50: "Built-up",
  60: "Bare / sparse", 70: "Snow / ice", 80: "Water", 90: "Herbaceous wetland", 95: "Mangroves", 100: "Moss / lichen" };
const f = Math.fround;

export function utmEpsg(bbox) {                         // burnmap/config.py utm_epsg
  const lon = (bbox[0] + bbox[2]) / 2, lat = (bbox[1] + bbox[3]) / 2;
  return (lat >= 0 ? 32600 : 32700) + Math.floor((lon + 180) / 6) + 1;
}

// odc.stac output grid: the lon/lat box corners in the UTM zone, snapped outward to whole pixels
export function gridFor(bbox, epsg, res, proj4, projDef) {
  const tr = proj4(projDef(4326), projDef(epsg));
  const [w, s, e, n] = bbox, xs = [], ys = [];
  for (const [lo, la] of [[w, s], [w, n], [e, s], [e, n]]) { const [x, y] = tr.forward([lo, la]); xs.push(x); ys.push(y); }
  const tol = 0.01;
  const x0 = Math.floor(Math.min(...xs) / res + tol) * res, x1 = Math.ceil(Math.max(...xs) / res - tol) * res;
  const y0 = Math.floor(Math.min(...ys) / res + tol) * res, y1 = Math.ceil(Math.max(...ys) / res - tol) * res;
  const W = Math.round((x1 - x0) / res), H = Math.round((y1 - y0) / res);
  return { epsg, W, H, transform: [x0, res, 0, y1, 0, -res] };
}

// ------------------------------------------------------------------ STAC search (pystac-client equivalent)
async function stacSearch(body, fetchFn) {
  let url = `${PC_STAC}/search`, req = { ...body, limit: 100 }, out = [];
  for (let page = 0; page < 20 && url; page++) {
    let r;
    try { r = await fetchFn(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(req) }); }
    catch (e) { throw new InputError("Microsoft Planetary Computer is not reachable right now. Please try again in a minute."); }
    if (!r.ok) throw new InputError(`Microsoft Planetary Computer search failed (HTTP ${r.status}). Please try again.`);
    const j = await r.json();
    out = out.concat(j.features || []);
    const next = (j.links || []).find((l) => l.rel === "next");
    if (!next) break;
    url = next.href; req = next.body ? (next.merge ? { ...req, ...next.body } : next.body) : req;
    if (next.method === "GET") { req = null; }
    if (!req) { const g = await fetchFn(url); const jj = await g.json(); out = out.concat(jj.features || []); break; }
  }
  return out;
}

const dateKey = (it) => (it.properties.datetime || "").slice(0, 10);

// download.search_s2: keep the max_dates least cloudy acquisition DATES, all tiles of a date together
export async function searchS2(bbox, dates, fetchFn = fetch, maxCloud = DL.max_cloud, maxDates = DL.max_dates) {
  const items = await stacSearch({ collections: ["sentinel-2-l2a"], bbox, datetime: dates,
                                   query: { "eo:cloud_cover": { lt: maxCloud } } }, fetchFn);
  if (!items.length) throw new InputError(`No Sentinel-2 scenes for ${dates.replace("/", " to ")} with less than ${maxCloud}% cloud. ` +
                                          "Widen the date window (check the dates) or choose another fire.");
  const byDate = new Map();
  for (const it of items) { const d = dateKey(it); if (!byDate.has(d)) byDate.set(d, []); byDate.get(d).push(it); }
  const mean = (d) => byDate.get(d).reduce((a, it) => a + (it.properties["eo:cloud_cover"] ?? 100), 0) / byDate.get(d).length;
  const ranked = [...byDate.keys()].sort((a, b) => mean(a) - mean(b));    // stable, like Python sorted()
  return ranked.slice(0, maxDates).flatMap((d) => byDate.get(d));
}

export async function sasToken(collection, fetchFn = fetch) {
  let r;
  try { r = await fetchFn(PC_SAS + collection); } catch (e) { throw new InputError("Microsoft Planetary Computer is not reachable right now."); }
  if (!r.ok) throw new InputError(`Could not get Planetary Computer access token (HTTP ${r.status}).`);
  return (await r.json()).token;
}

// ------------------------------------------------------------------ reading one COG asset onto the grid
// Returns a typed array of the grid size; 0 = no data. Same UTM zone and aligned pixels: direct copy from the
// overview level whose pixel equals the grid's (Planetary Computer COGs carry 20 m overviews of the 10 m bands).
// Otherwise: resampled through proj4 (bilinear for reflectance, nearest for class layers).
async function openLevels(GeoTIFF, href) {
  const tiff = await GeoTIFF.fromUrl(href, { allowFullFile: false, cacheSize: 256 });
  const n = await tiff.getImageCount(), levels = [];
  for (let i = 0; i < n; i++) levels.push(await tiff.getImage(i));
  return levels;
}

function imgEpsg(im, fallback) {
  const g = im.geoKeys || {};
  return g.ProjectedCSTypeGeoKey || g.GeographicTypeGeoKey || fallback;
}

async function readWindow(im, c0, r0, c1, r1) {          // clipped to the image; returns {data, c0, r0, w, h}
  const W = im.getWidth(), H = im.getHeight();
  const a0 = Math.max(0, c0), b0 = Math.max(0, r0), a1 = Math.min(W, c1), b1 = Math.min(H, r1);
  if (a1 <= a0 || b1 <= b0) return null;
  const [data] = await im.readRasters({ window: [a0, b0, a1, b1], samples: [0] });
  return { data, c0: a0, r0: b0, w: a1 - a0, h: b1 - b0 };
}

export async function readOnGrid(GeoTIFF, proj4, projDef, href, grid, { nearest = false, epsgHint = null, ArrayType = Uint16Array } = {}) {
  const levels = await openLevels(GeoTIFF, href);
  const [Ox, res, , Oy] = grid.transform, N = grid.W * grid.H, out = new ArrayType(N);
  const srcEpsg = imgEpsg(levels[0], epsgHint);
  if (srcEpsg === grid.epsg) {
    // pick the finest level that is not finer than the grid
    let lv = levels[0];
    for (const im of levels) { const r = Math.abs(im.getResolution(levels[0])[0]); if (r <= res + 1e-6) lv = im; }
    const [ox, oy] = levels[0].getOrigin(), rx = Math.abs(lv.getResolution(levels[0])[0]);
    const cOff = (Ox - ox) / rx, rOff = (oy - Oy) / rx;
    if (Math.abs(rx - res) < 1e-6 && Math.abs(cOff - Math.round(cOff)) < 1e-6 && Math.abs(rOff - Math.round(rOff)) < 1e-6) {
      const c0 = Math.round(cOff), r0 = Math.round(rOff);
      const win = await readWindow(lv, c0, r0, c0 + grid.W, r0 + grid.H);
      if (!win) return { data: out, any: false };
      for (let r = 0; r < win.h; r++) {
        const src = win.data.subarray(r * win.w, (r + 1) * win.w);
        out.set(src, (win.r0 - r0 + r) * grid.W + (win.c0 - c0));
      }
      return { data: out, any: true };
    }
  }
  // general case: map every grid pixel centre into the source image (exact on an 8 px lattice, linear between)
  let lv = levels[0];
  const tr = srcEpsg === grid.epsg ? null : proj4(projDef(grid.epsg), projDef(srcEpsg));
  const [ox, oy] = levels[0].getOrigin(), r0x = levels[0].getResolution()[0], r0y = levels[0].getResolution()[1];
  // source pixel size in grid metres (rough) to pick an overview no finer than the grid
  const L = 8, lw = Math.ceil(grid.W / L) + 1, lh = Math.ceil(grid.H / L) + 1, lc = new Float64Array(lw * lh * 2);
  for (let j = 0; j < lh; j++) for (let i = 0; i < lw; i++) {
    let x = Ox + (Math.min(i * L, grid.W) + 0.5) * res, y = Oy - (Math.min(j * L, grid.H) + 0.5) * res;
    if (tr) [x, y] = tr.forward([x, y]);
    lc[(j * lw + i) * 2] = x; lc[(j * lw + i) * 2 + 1] = y;
  }
  const dxm = Math.hypot(lc[2] - lc[0], lc[3] - lc[1]) / Math.max(1, Math.min(L, grid.W));   // source units per grid pixel
  for (const im of levels) { const r = Math.abs(im.getResolution(levels[0])[0]); if (r <= dxm * 1.0001) lv = im; }
  const sx = r0x * levels[0].getWidth() / lv.getWidth(), sy = r0y * levels[0].getHeight() / lv.getHeight();
  let cmin = Infinity, rmin = Infinity, cmax = -Infinity, rmax = -Infinity;
  for (let k = 0; k < lc.length; k += 2) {
    const c = (lc[k] - ox) / sx, r = (lc[k + 1] - oy) / sy;
    cmin = Math.min(cmin, c); cmax = Math.max(cmax, c); rmin = Math.min(rmin, r); rmax = Math.max(rmax, r);
  }
  const win = await readWindow(lv, Math.floor(cmin) - 2, Math.floor(rmin) - 2, Math.ceil(cmax) + 3, Math.ceil(rmax) + 3);
  if (!win) return { data: out, any: false };
  let any = false;
  for (let r = 0; r < grid.H; r++) {
    const j = Math.min(lh - 2, Math.floor(r / L)), fy = (r - j * L) / L;
    for (let c = 0; c < grid.W; c++) {
      const i = Math.min(lw - 2, Math.floor(c / L)), fx = (c - i * L) / L;
      const at = (ii, jj, k) => lc[(jj * lw + ii) * 2 + k];
      const x = (1 - fx) * (1 - fy) * at(i, j, 0) + fx * (1 - fy) * at(i + 1, j, 0) + (1 - fx) * fy * at(i, j + 1, 0) + fx * fy * at(i + 1, j + 1, 0);
      const y = (1 - fx) * (1 - fy) * at(i, j, 1) + fx * (1 - fy) * at(i + 1, j, 1) + (1 - fx) * fy * at(i, j + 1, 1) + fx * fy * at(i + 1, j + 1, 1);
      const fc = (x - ox) / sx - win.c0, fr = (y - oy) / sy - win.r0, o = r * grid.W + c;
      if (nearest) {
        const cc = Math.floor(fc), rr = Math.floor(fr);
        if (cc < 0 || rr < 0 || cc >= win.w || rr >= win.h) continue;
        const v = win.data[rr * win.w + cc]; if (v) { out[o] = v; any = true; }
      } else {
        const gc = fc - 0.5, gr = fr - 0.5, c0 = Math.floor(gc), q0 = Math.floor(gr), dx = gc - c0, dy = gr - q0;
        let s = 0, ws = 0;
        for (const [cc, rr, ww] of [[c0, q0, (1 - dx) * (1 - dy)], [c0 + 1, q0, dx * (1 - dy)], [c0, q0 + 1, (1 - dx) * dy], [c0 + 1, q0 + 1, dx * dy]]) {
          if (cc < 0 || rr < 0 || cc >= win.w || rr >= win.h || ww === 0) continue;
          const v = win.data[rr * win.w + cc]; if (v) { s += v * ww; ws += ww; }
        }
        if (ws > 0) { out[o] = Math.round(s / ws); any = true; }
      }
    }
  }
  return { data: out, any };
}

// ------------------------------------------------------------------ composite (download.load_s2_composite)
const offsetFor = (it) => { const pb = parseFloat(it.properties["s2:processing_baseline"] ?? "0"); return pb >= 4 ? 1000 : 0; };

function limiter(k) {                                    // at most k async jobs at a time
  let active = 0; const queue = [];
  const pump = () => { while (active < k && queue.length) { active++; const [fn, ok, ko] = queue.shift(); fn().then(ok, ko).finally(() => { active--; pump(); }); } };
  return (fn) => new Promise((ok, ko) => { queue.push([fn, ok, ko]); pump(); });
}
// bands each model needs: dNBR uses NBR (B08, B12), the water mask (B03, B11) and the map image (B12, B8A, B04)
export const BANDS_FOR = { dnbr: ["B03", "B04", "B08", "B8A", "B11", "B12"], lightgbm: S2_BANDS };

async function withRetry(fn, tries = 3) {
  for (let t = 1; ; t++) {
    try { return await fn(); } catch (e) { if (t >= tries || e instanceof InputError) throw e; await new Promise((r) => setTimeout(r, 1500 * t)); }
  }
}

export async function composite(libs, items, grid, token, log, progress = () => {}, bandsNeeded = S2_BANDS, run = limiter(12)) {
  const { GeoTIFF, proj4, projDef } = libs;
  const byDate = new Map();
  for (const it of items) { const d = dateKey(it); if (!byDate.has(d)) byDate.set(d, []); byDate.get(d).push(it); }
  const dates = [...byDate.keys()].sort();             // odc groupby solar_day returns dates in time order
  // odc-stac order within a date: time, then item id (first one with data wins where tiles overlap)
  const key = (it) => [Date.parse(it.properties.datetime), it.id];
  for (const d of dates) byDate.get(d).sort((a, b) => { const [ta, ia] = key(a), [tb, ib] = key(b); return ta - tb || (ia < ib ? -1 : ia > ib ? 1 : 0); });
  const N = grid.W * grid.H, sign = (h) => h + (h.includes("?") ? "&" : "?") + token;
  const hint = (it) => it.properties["proj:epsg"];
  let done = 0; const total = items.length * (bandsNeeded.length + 1);
  // fuse the tiles of one date: first tile (in time order) with data wins (odc default fuser, nodata 0);
  // the tiles are read in parallel, then fused in order
  async function fused(d, asset, nearest) {
    const parts = await Promise.all(byDate.get(d).map((it) => it.assets[asset] ? run(async () => {
      const r = await withRetry(() => readOnGrid(GeoTIFF, proj4, projDef, sign(it.assets[asset].href), grid, { nearest, epsgHint: hint(it) }));
      progress(++done / total); return r;
    }) : null));
    const out = new Uint16Array(N);
    for (const p of parts) {
      if (!p || !p.any) continue;
      const data = p.data;
      for (let i = 0; i < N; i++) if (!out[i] && data[i]) out[i] = data[i];
    }
    return out;
  }
  const clear = await Promise.all(dates.map(async (d) => {
    const scl = await fused(d, "SCL", true);
    const m = new Uint8Array(N); for (let i = 0; i < N; i++) m[i] = SCL_CLEAR.has(scl[i]) ? 1 : 0;
    return m;
  }));
  const offs = dates.map((d) => Math.max(...byDate.get(d).map(offsetFor)));
  const nClear = new Uint8Array(N); for (const m of clear) for (let i = 0; i < N; i++) nClear[i] += m[i];
  const bands = S2_BANDS.map(() => null);
  const todo = S2_BANDS.filter((b) => bandsNeeded.includes(b));
  // two bands in flight at a time keeps the downloads busy without holding every band in memory
  let nextBand = 0;
  await Promise.all([0, 1].map(async () => { while (nextBand < todo.length) { const b = todo[nextBand++]; bands[S2_BANDS.indexOf(b)] = await oneBand(b); } }));
  for (let k = 0; k < bands.length; k++) if (!bands[k]) bands[k] = new Float32Array(N).fill(NaN);   // not needed by this model
  async function oneBand(b) {
    const dn = await Promise.all(dates.map((d) => fused(d, b, false)));
    const out = new Float32Array(N), v = new Float32Array(dates.length);
    for (let i = 0; i < N; i++) {
      let k = 0;
      for (let t = 0; t < dates.length; t++) {
        const x = dn[t][i];
        if (x === 0 || !clear[t][i]) continue;
        let r = f(f(f(x) - f(offs[t])) / 10000);
        r = r < 0 ? 0 : r > 1.5 ? f(1.5) : r;
        v[k++] = r;
      }
      if (!k) { out[i] = NaN; continue; }
      const s = v.subarray(0, k).sort();
      out[i] = k % 2 ? s[(k - 1) / 2] : f(f(s[k / 2 - 1] + s[k / 2]) / 2);
    }
    return out;
  }
  log(`${dates.length} dates (${dates.join(", ")}), ${items.length} Sentinel-2 tiles`);
  return { bands, W: grid.W, H: grid.H, epsg: grid.epsg, transform: grid.transform, dates, nClear };
}

// ------------------------------------------------------------------ ESA WorldCover (download.load_worldcover)
export async function worldcover(libs, bbox, grid, fetchFn = fetch) {
  const items = await stacSearch({ collections: ["esa-worldcover"], bbox }, fetchFn);
  if (!items.length) return null;
  const year = (it) => String(it.properties.start_datetime || it.properties.datetime).slice(0, 4);
  const newest = items.map(year).sort().pop();
  const token = await sasToken("esa-worldcover", fetchFn);
  const N = grid.W * grid.H, out = new Uint8Array(N);
  for (const it of items.filter((i) => year(i) === newest)) {
    const href = it.assets.map.href;
    const { data } = await withRetry(() => readOnGrid(libs.GeoTIFF, libs.proj4, libs.projDef, href + (href.includes("?") ? "&" : "?") + token,
                                                     grid, { nearest: true, epsgHint: 4326, ArrayType: Uint8Array }));
    for (let i = 0; i < N; i++) if (!out[i] && data[i]) out[i] = data[i];
  }
  return out;
}

// ------------------------------------------------------------------ NIFC official perimeter and accuracy check
const WFIGS = "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Interagency_Perimeters/FeatureServer/0/query";
export async function officialPerimeter(objectid, fetchFn = fetch) {
  const p = new URLSearchParams({ where: `OBJECTID=${parseInt(objectid, 10)}`, outFields: "poly_IncidentName,poly_GISAcres", outSR: 4326, f: "geojson" });
  const r = await fetchFn(`${WFIGS}?${p}`);
  if (!r.ok) return null;
  const j = await r.json();
  return j.features && j.features.length ? { type: "FeatureCollection", features: j.features } : null;
}

// rings of a (Multi)Polygon FeatureCollection, projected to the grid CRS
function projectedRings(gj, epsg, proj4, projDef) {
  const tr = proj4(projDef(4326), projDef(epsg)), rings = [];
  for (const ft of gj.features) {
    const g = ft.geometry; if (!g) continue;
    const polys = g.type === "Polygon" ? [g.coordinates] : g.type === "MultiPolygon" ? g.coordinates : [];
    for (const poly of polys) poly.forEach((ring, k) => rings.push({ hole: k > 0, pts: ring.map((p) => tr.forward(p)) }));
  }
  return rings;
}

// pixel centres inside the polygon (even-odd over all rings, so holes are excluded)
export function rasterizePolygon(gj, grid, proj4, projDef) {
  const rings = projectedRings(gj, grid.epsg, proj4, projDef);
  const [Ox, res, , Oy] = grid.transform, m = new Uint8Array(grid.W * grid.H);
  let area = 0;
  for (const { hole, pts } of rings) {
    let s = 0; for (let i = 0; i < pts.length - 1; i++) s += pts[i][0] * pts[i + 1][1] - pts[i + 1][0] * pts[i][1];
    area += (hole ? -1 : 1) * Math.abs(s) / 2;
  }
  for (let r = 0; r < grid.H; r++) {
    const y = Oy - (r + 0.5) * res, xs = [];
    for (const { pts } of rings) for (let i = 0; i < pts.length - 1; i++) {
      const [x1, y1] = pts[i], [x2, y2] = pts[i + 1];
      if ((y1 > y) !== (y2 > y)) xs.push(x1 + (y - y1) * (x2 - x1) / (y2 - y1));
    }
    xs.sort((a, b) => a - b);
    for (let k = 0; k + 1 < xs.length; k += 2) {
      const c0 = Math.max(0, Math.ceil((xs[k] - Ox) / res - 0.5)), c1 = Math.min(grid.W - 1, Math.floor((xs[k + 1] - Ox) / res - 0.5));
      for (let c = c0; c <= c1; c++) m[r * grid.W + c] = 1;
    }
  }
  return { mask: m, areaM2: area };
}

export function validateMask(mapped, ref, pxM) {
  let a = 0, b = 0, i = 0;
  for (let k = 0; k < mapped.length; k++) { const x = mapped[k] ? 1 : 0, y = ref.mask[k]; a += x; b += y; i += x & y; }
  if (!a) return null;
  const ac = pxM * pxM / 4046.8564224;
  return { iou: +(i / (a + b - i)).toFixed(3), precision: +(i / a).toFixed(3), recall: +(b ? i / b : 0).toFixed(3),
           official_acres: Math.round(ref.areaM2 / 4046.8564224), missed_acres: Math.round((b - i) * ac),
           false_acres: Math.round((a - i) * ac), source: "NIFC WFIGS Interagency Fire Perimeters" };
}

export function landcoverTable(wc, burned, pxM) {
  const ac = pxM * pxM / 10000 * 2.47105, cnt = {};
  for (let i = 0; i < wc.length; i++) if (burned[i] && wc[i]) cnt[wc[i]] = (cnt[wc[i]] || 0) + 1;
  return Object.entries(cnt).map(([k, n]) => ({ land_cover: WORLDCOVER[k] || `Class ${k}`, acres: Math.round(n * ac) }))
    .filter((x) => x.acres >= 1).sort((x, y) => y.acres - x.acres);
}

// ------------------------------------------------------------------ the whole download step (run_search_job rules)
const iso = (d) => d.toISOString().slice(0, 10);
const addDays = (d, k) => new Date(d.getTime() + k * 86400000);

export function searchWindows(start, end, postDays = 40, today = new Date()) {
  const d0 = new Date(start + "T00:00:00Z"), d1 = new Date((end || start) + "T00:00:00Z");
  if (isNaN(d0) || isNaN(d1)) throw new InputError("Dates must be YYYY-MM-DD.");
  if (d1 < d0) throw new InputError("The containment date is before the ignition date.");
  if (d0 < new Date("2017-04-01T00:00:00Z")) throw new InputError("Sentinel-2 Level-2A imagery starts in 2017; choose a later fire.");
  const t = new Date(iso(today) + "T00:00:00Z");
  if (addDays(d1, 2) > t) throw new InputError("There is no post-fire imagery yet for that containment date.");
  const postEnd = addDays(d1, 2 + postDays);
  return { pre: `${iso(addDays(d0, -45))}/${iso(addDays(d0, -1))}`, post: `${iso(addDays(d1, 2))}/${iso(postEnd < t ? postEnd : t)}` };
}

export const MAX_PIXELS = 16e6;                         // about 6,400 km2 at 20 m; keeps the browser within memory

export async function download(libs, { bbox, start, end, post_days = 40, model = "lightgbm" }, log, progress = () => {}, fetchFn = fetch) {
  const [w, s, e, n] = bbox.map(Number);
  if (!(-180 <= w && w < e && e <= 180 && -90 <= s && s < n && n <= 90)) throw new InputError("The map box is not valid.");
  const km2 = (e - w) * 111.32 * Math.cos((s + n) / 2 * Math.PI / 180) * (n - s) * 110.57;
  const win = searchWindows(start, end, post_days);
  const grid = gridFor([w, s, e, n], utmEpsg([w, s, e, n]), DL.resolution, libs.proj4, libs.projDef);
  if (grid.W * grid.H > MAX_PIXELS)
    throw new InputError(`The map box is ${Math.round(km2).toLocaleString()} km2, too large for the browser version (limit about ` +
      `${Math.round(MAX_PIXELS * 400 / 1e6).toLocaleString()} km2, for example 80 x 80 km). Draw a smaller box around the burn.`);
  log(`area ${Math.round(km2).toLocaleString()} km2; pre-fire window ${win.pre}; post-fire window ${win.post}`);
  log(`grid: EPSG:${grid.epsg} at ${DL.resolution} m, ${grid.W} x ${grid.H} pixels`);
  const token = await sasToken("sentinel-2-l2a", fetchFn);
  const preItems = await searchS2([w, s, e, n], win.pre, fetchFn);
  const postItems = await searchS2([w, s, e, n], win.post, fetchFn);
  log(`pre-fire: ${preItems.length} Sentinel-2 tiles; post-fire: ${postItems.length}`);
  const need = BANDS_FOR[model] || S2_BANDS, run = limiter(12);
  if (need.length < S2_BANDS.length) log(`${need.length} of 10 bands downloaded (${need.join(" ")}): all that ${model} uses`);
  const pr = [0, 0], tell = (k) => (p) => { pr[k] = p; progress((pr[0] + pr[1]) / 2); };
  const [pre, post] = await Promise.all([
    composite(libs, preItems, grid, token, (m) => log("pre-fire composite: " + m), tell(0), need, run),
    composite(libs, postItems, grid, token, (m) => log("post-fire composite: " + m), tell(1), need, run)]);
  return { pre, post, grid, windows: win, km2 };
}
