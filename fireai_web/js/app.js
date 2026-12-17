/* AggiePride FireAI Assistant, browser edition. Everything runs on the visitor's computer: the burn mapping
   itself runs in a background worker (js/worker.js, a JavaScript port of the AggiePride Python workflow). */
(() => {
  const $ = (id) => document.getElementById(id);
  const STEPS_UPLOAD = ["Checking images", "Computing burn indices", "Running model", "Cleaning and drawing the perimeter", "Preparing maps"];
  const STEPS_SEARCH = ["Downloading Sentinel-2 imagery", "Computing burn indices", "Running model", "Cleaning and drawing the perimeter", "Preparing maps"];
  let STEPS = STEPS_UPLOAD, mode = "upload", box = null, fire = null, boxLayer = null, drawing = null;
  const SEV = [["Low", "var(--sev-low)", "#ffd666"], ["Moderate-low", "var(--sev-ml)", "#fda028"],
               ["Moderate-high", "var(--sev-mh)", "#e6550d"], ["High", "var(--sev-high)", "#a61919"]];
  const files = { pre: null, post: null };
  const valid = { pre: false, post: false };
  let models = [], timer = null, t0 = 0, layers = {}, map;

  // ------------------------------------------------------------------ map
  map = L.map("map", { zoomControl: true, attributionControl: true }).setView([37.5, -96], 4);
  const imagery = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
    { maxZoom: 18, attribution: "Imagery &copy; Esri" }).addTo(map);
  const streets = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png",
    { maxZoom: 19, attribution: "&copy; OpenStreetMap contributors" });
  L.control.layers({ "Satellite": imagery, "Streets": streets }, null, { position: "topright" }).addTo(map);
  L.control.scale({ imperial: true, metric: true }).addTo(map);

  // ------------------------------------------------------------------ API status, models, samples
  async function getJSON(path, opts) {
    const r = await fetch(path, opts);
    let body = null; try { body = await r.json(); } catch (_) { /* not json */ }
    if (!r.ok) throw new Error((body && (body.detail || body.error)) || `HTTP ${r.status}`);
    return body;
  }
  const MODELS = [
    { id: "dnbr", name: "dNBR + Otsu (index, no training)", available: true,
      note: "Default. Spectral change index with an automatic threshold; works on any land cover." },
    { id: "lightgbm", name: "LightGBM (machine learning)", available: true,
      note: "Gradient boosting trained on 7 other fires with official perimeters. Runs on all your processor cores; about 1 to 3 minutes for a large fire." },
    { id: "prithvi", name: "Prithvi-EO-2.0 (NASA/IBM foundation model)", available: true,
      note: "Deep-learning foundation model (300 million parameters). It needs a GPU, so this browser version shows its results for the two sample fires, computed with the same workflow. Run it on new fires with the AggiePride workflow on GitHub." },
    { id: "consensus", name: "Consensus: dNBR + Prithvi (both must agree)", available: true, gpu: true,
      note: "A pixel counts as burned only where dNBR and Prithvi both say so, which removes the typical errors of each. The team workflow's most accurate setting; it needs Prithvi (GPU), so this browser version shows it for the two sample fires." },
  ];
  let SAMPLES = [];
  async function init() {
    const pill = $("apiStatus");
    pill.className = "pill ok"; pill.lastChild.textContent = "Runs in your browser";
    models = MODELS;
    const sel = $("model"); sel.innerHTML = "";
    models.forEach((m) => { const o = document.createElement("option"); o.value = m.id; o.textContent = m.name; sel.appendChild(o); });
    sel.value = "dnbr";
    showModelNote();
    try {
      SAMPLES = await getJSON("samples/samples.json");
      $("samplesBox").hidden = false;
      $("sampleList").innerHTML = "";
      SAMPLES.forEach((s) => {
        const b = document.createElement("button");
        b.type = "button"; b.className = "sample";
        b.innerHTML = `<img src="samples/${s.id}/${s.thumb}" alt=""><div><b></b><span></span></div>`;
        b.querySelector("b").textContent = s.title; b.querySelector("span").textContent = s.description;
        b.onclick = () => submit(s);
        $("sampleList").appendChild(b);
      });
    } catch (e) { /* samples are optional */ }
    updateSubmit();
  }
  function showModelNote() {
    const m = models.find((x) => x.id === $("model").value);
    $("modelNote").textContent = m ? m.note : "";
  }
  $("model").addEventListener("change", showModelNote);

  // ------------------------------------------------------------------ file inputs + client preview
  function wireDrop(tag) {
    const zone = $(tag === "pre" ? "dropPre" : "dropPost");
    const input = $(tag === "pre" ? "preFile" : "postFile");
    input.addEventListener("change", () => input.files[0] && setFile(tag, input.files[0]));
    zone.addEventListener("keydown", (e) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); input.click(); } });
    ["dragenter", "dragover"].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.add("over"); }));
    ["dragleave", "drop"].forEach((ev) => zone.addEventListener(ev, (e) => { e.preventDefault(); zone.classList.remove("over"); }));
    zone.addEventListener("drop", (e) => { const f = e.dataTransfer.files[0]; if (f) setFile(tag, f); });
  }
  const fmtMB = (b) => (b / 1048576).toFixed(b > 10485760 ? 0 : 1) + " MB";

  async function setFile(tag, f) {
    const zone = $(tag === "pre" ? "dropPre" : "dropPost");
    const meta = $(tag === "pre" ? "metaPre" : "metaPost");
    const canvas = $(tag === "pre" ? "prevPre" : "prevPost");
    files[tag] = f; valid[tag] = false;
    zone.classList.add("has-file"); zone.classList.remove("invalid");
    meta.innerHTML = `<div class="name"></div><div>${fmtMB(f.size)} · reading…</div>`;
    meta.querySelector(".name").textContent = f.name;
    canvas.hidden = true;
    if (!/\.tiff?$/i.test(f.name)) { return badFile(tag, "Not a GeoTIFF (.tif)."); }
    try {
      const tiff = await GeoTIFF.fromBlob(f);
      const img = await tiff.getImage();
      const n = img.getSamplesPerPixel(), w = img.getWidth(), h = img.getHeight();
      const geo = img.getGeoKeys ? img.getGeoKeys() : null;
      if (n !== 10) return badFile(tag, `${n} band(s); 10 Sentinel-2 bands are needed.`);
      const res = img.getResolution ? Math.abs(img.getResolution()[0]) : null;
      const tw = 320, th = Math.max(40, Math.round(tw * h / w));
      const r = await img.readRasters({ samples: [9, 7, 2], width: tw, height: th, resampleMethod: "nearest", interleave: false });
      drawFalseColour(canvas, r, tw, th);
      canvas.hidden = false;
      meta.innerHTML = `<div class="name"></div><div><span class="good">✓ 10 bands</span> · ${w.toLocaleString()} × ${h.toLocaleString()} px` +
        (res ? ` · ${res < 1 ? res.toFixed(5) + "°" : res.toFixed(0) + " m"}` : "") + ` · ${fmtMB(f.size)}` +
        (geo && (geo.ProjectedCSTypeGeoKey || geo.GeographicTypeGeoKey) ? "" : ` · <span class="warn">no CRS found</span>`) + `</div>`;
      meta.querySelector(".name").textContent = f.name;
      valid[tag] = true;
    } catch (e) {
      // the server does the authoritative check; a preview failure should not block (e.g. unusual compression)
      meta.innerHTML = `<div class="name"></div><div>${fmtMB(f.size)} · preview not available; the file is checked when you run</div>`;
      meta.querySelector(".name").textContent = f.name;
      valid[tag] = true;
    }
    updateSubmit();
  }
  function badFile(tag, msg) {
    const zone = $(tag === "pre" ? "dropPre" : "dropPost");
    const meta = $(tag === "pre" ? "metaPre" : "metaPost");
    zone.classList.add("invalid");
    meta.innerHTML = `<div class="name"></div><div class="warn"></div>`;
    meta.querySelector(".name").textContent = files[tag].name; meta.querySelector(".warn").textContent = msg;
    valid[tag] = false; updateSubmit();
  }
  function drawFalseColour(canvas, r, w, h) {
    canvas.width = w; canvas.height = h;
    const ctx = canvas.getContext("2d"), im = ctx.createImageData(w, h);
    const st = r.map((b) => {
      const v = Array.from(b).filter((x) => Number.isFinite(x) && x > 0).sort((a, c) => a - c);
      return v.length ? [v[Math.floor(v.length * .02)], v[Math.floor(v.length * .98)]] : [0, 1];
    });
    for (let i = 0; i < w * h; i++) {
      let ok = true;
      for (let k = 0; k < 3; k++) {
        const x = r[k][i]; if (!Number.isFinite(x) || x <= 0) ok = false;
        im.data[i * 4 + k] = Math.max(0, Math.min(255, 255 * (x - st[k][0]) / ((st[k][1] - st[k][0]) || 1)));
      }
      im.data[i * 4 + 3] = ok ? 255 : 0;
    }
    ctx.putImageData(im, 0, 0);
  }
  wireDrop("pre"); wireDrop("post");
  function updateSubmit() {
    const m = models.find((x) => x.id === $("model").value);
    const ready = mode === "upload" ? (valid.pre && valid.post) : (box && $("dStart").value && $("dEnd").value);
    $("submitBtn").disabled = !(ready && m && m.available);
  }

  // ------------------------------------------------------------------ mode tabs
  document.querySelectorAll(".tabs button").forEach((b) => b.addEventListener("click", () => setMode(b.dataset.mode)));
  function setMode(m) {
    mode = m;
    document.querySelectorAll(".tabs button").forEach((b) => { const on = b.dataset.mode === m; b.classList.toggle("on", on); b.setAttribute("aria-selected", on); });
    $("modeUpload").hidden = m !== "upload"; $("modeSearch").hidden = m !== "search";
    if (m === "search") { $("fireQuery").focus(); if (box) showBox(); }
    else if (boxLayer) { map.removeLayer(boxLayer); boxLayer = null; }
    updateSubmit();
  }

  // ------------------------------------------------------------------ find a fire (NIFC) / draw a box
  const fmtAc = (x) => Number(x).toLocaleString();
  async function searchFires() {
    const q = $("fireQuery").value.trim();
    const list = $("fireList");
    if (q.length < 3) { list.innerHTML = '<li class="empty">Type at least 3 letters.</li>'; return; }
    list.innerHTML = '<li class="empty">Searching…</li>';
    try {
      const res = await nifcSearch(q);
      if (!res.length) { list.innerHTML = '<li class="empty">No official perimeter found. Draw a box on the map instead.</li>'; return; }
      list.innerHTML = "";
      res.forEach((f) => {
        const li = document.createElement("li"), b = document.createElement("button");
        b.type = "button";
        b.innerHTML = `<div><b></b><br><span></span></div><span class="acres">${fmtAc(f.acres)} ac</span>`;
        b.querySelector("b").textContent = f.name;
        b.querySelector("div span").textContent = `${f.state ? f.state + " · " : ""}${f.discovered || "date unknown"}`;
        b.onclick = () => chooseFire(f);
        li.appendChild(b); list.appendChild(li);
      });
    } catch (e) { list.innerHTML = ""; const li = document.createElement("li"); li.className = "empty"; li.textContent = e.message; list.appendChild(li); }
  }
  const WFIGS = "https://services3.arcgis.com/T4QMspbfLg3qTGWY/arcgis/rest/services/WFIGS_Interagency_Perimeters/FeatureServer/0/query";
  const day = (ms) => (ms ? new Date(ms).toISOString().slice(0, 10) : null);
  async function nifcSearch(q) {
    q = q.toUpperCase().replace(/[^A-Z0-9 -]/g, "").slice(0, 60).trim();
    if (q.length < 3) return [];
    const p = new URLSearchParams({ where: `UPPER(poly_IncidentName) LIKE '%${q}%' AND poly_GISAcres > 300`,
      outFields: "OBJECTID,poly_IncidentName,poly_GISAcres,attr_FireDiscoveryDateTime,attr_ContainmentDateTime,attr_UniqueFireIdentifier",
      orderByFields: "poly_GISAcres DESC", resultRecordCount: 12, outSR: 4326, maxAllowableOffset: 0.01, f: "geojson" });
    let r;
    try { r = await fetch(`${WFIGS}?${p}`); } catch (e) { throw new Error("The NIFC fire database is not reachable right now."); }
    const feats = ((await r.json()).features || []).filter((f) => f.geometry);
    return feats.map((f) => {
      const pr = f.properties, xs = [], ys = [];
      const walk = (c) => { if (typeof c[0] === "number") { xs.push(c[0]); ys.push(c[1]); } else c.forEach(walk); };
      walk(f.geometry.coordinates);
      const uid = pr.attr_UniqueFireIdentifier || "";
      return { objectid: pr.OBJECTID, name: pr.poly_IncidentName, acres: Math.round(pr.poly_GISAcres || 0),
        discovered: day(pr.attr_FireDiscoveryDateTime), contained: day(pr.attr_ContainmentDateTime),
        state: uid.split("-").length >= 3 ? uid.split("-")[1].slice(0, 2) : "", fire_id: uid,
        extent: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)] };
    });
  }
  $("fireSearchBtn").addEventListener("click", searchFires);
  $("fireQuery").addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); searchFires(); } });

  function paddedBox(ext) {               // same rule as the server: extent + max(5 km, 20% of fire size)
    const [w, s, e, n] = ext, lat = (s + n) / 2 * Math.PI / 180;
    const size = Math.max((e - w) * 111.32 * Math.cos(lat), (n - s) * 110.57), m = Math.max(5, 0.2 * size);
    const dx = m / (111.32 * Math.cos(lat)), dy = m / 110.57;
    return [w - dx, s - dy, e + dx, n + dy].map((v) => +v.toFixed(5));
  }
  function chooseFire(f) {
    fire = f; box = paddedBox(f.extent);
    $("fireList").innerHTML = "";
    $("fireCard").hidden = false;
    $("fireCard").innerHTML = `<b></b><div class="row"><span>${f.state || ""} ${f.fire_id ? "· " + f.fire_id : ""}</span><span>${fmtAc(f.acres)} acres (official)</span></div>` +
      `<div>Map area: official extent plus a ${Math.round(Math.max(5, 0.2 * Math.max((f.extent[2] - f.extent[0]) * 85, (f.extent[3] - f.extent[1]) * 110.6)))} km margin. Accuracy is checked against the official perimeter after the run.</div>`;
    $("fireCard").querySelector("b").textContent = f.name;
    if (f.discovered) $("dStart").value = f.discovered;
    $("dEnd").value = f.contained || f.discovered || "";
    if (!$("fireName").value || $("fireName").dataset.auto) { $("fireName").value = `${f.name}_${(f.discovered || "").slice(0, 4)}`.replace(/\W+/g, "_"); $("fireName").dataset.auto = "1"; }
    showBox(); updateSubmit();
  }
  function showBox() {
    if (boxLayer) map.removeLayer(boxLayer);
    if (!box) return;
    $("idleState").hidden = true;
    boxLayer = L.rectangle([[box[1], box[0]], [box[3], box[2]]], { color: "#FDB927", weight: 3, fill: true, fillOpacity: 0.08, dashArray: "8 6" }).addTo(map);
    map.fitBounds(boxLayer.getBounds(), { padding: [30, 30] });
  }
  $("drawBoxLink").addEventListener("click", (e) => {
    e.preventDefault(); fire = null; $("fireCard").hidden = true; $("idleState").hidden = true;
    drawing = { start: null };
    document.querySelector(".map-wrap").classList.add("drawing");
    const tip = document.createElement("div"); tip.className = "draw-tip"; tip.id = "drawTip"; tip.textContent = "Click one corner of the area, then the opposite corner";
    document.querySelector(".map-wrap").appendChild(tip);
    if (boxLayer) { map.removeLayer(boxLayer); boxLayer = null; }
  });
  map.on("click", (e) => {
    if (!drawing) return;
    if (!drawing.start) { drawing.start = e.latlng; return; }
    const a = drawing.start, b = e.latlng;
    box = [Math.min(a.lng, b.lng), Math.min(a.lat, b.lat), Math.max(a.lng, b.lng), Math.max(a.lat, b.lat)].map((v) => +v.toFixed(5));
    drawing = null; document.querySelector(".map-wrap").classList.remove("drawing"); $("drawTip") && $("drawTip").remove();
    $("fireCard").hidden = false;
    $("fireCard").innerHTML = `<b>Area drawn on the map</b><div>${box.map((v) => v.toFixed(3)).join(", ")} (W, S, E, N). Enter the fire dates below.</div>`;
    showBox(); updateSubmit();
  });
  map.on("mousemove", (e) => {
    if (!drawing || !drawing.start) return;
    if (boxLayer) map.removeLayer(boxLayer);
    boxLayer = L.rectangle([drawing.start, e.latlng], { color: "#FDB927", weight: 2, dashArray: "6 5", fillOpacity: 0.06 }).addTo(map);
  });
  ["dStart", "dEnd"].forEach((id) => $(id).addEventListener("change", updateSubmit));
  $("fireName").addEventListener("input", () => { delete $("fireName").dataset.auto; });
  $("model").addEventListener("change", updateSubmit);

  // ------------------------------------------------------------------ submit + poll
  $("jobForm").addEventListener("submit", (e) => { e.preventDefault(); submit(null); });

  let worker = null, logLines = [], blobURLs = [];
  async function submit(sample) {
    $("formError").textContent = "";
    const model = $("model").value;
    STEPS = (!sample && mode === "search") ? STEPS_SEARCH : STEPS_UPLOAD;
    if (model === "prithvi" || model === "consensus") {
      const nm = model === "prithvi" ? "Prithvi-EO-2.0" : "The consensus model (it uses Prithvi-EO-2.0)";
      if (!sample) return showError(`${nm} needs a GPU, so this free browser version can only show its results for the two ` +
        "sample fires (click one below). For your own images, choose dNBR + Otsu or LightGBM, or run it with the AggiePride workflow on GitHub.");
      return showPrecomputed(sample, model);
    }
    const name = ($("fireName").value.trim() || (sample ? sample.id : "uploaded_fire")).replace(/[^A-Za-z0-9_-]+/g, "_").slice(0, 40);
    const job = { model, name, mode: sample ? "sample" : mode };
    if (sample) { job.pre = new URL(`samples/${sample.id}/${sample.pre}`, location.href).href; job.post = new URL(`samples/${sample.id}/${sample.post}`, location.href).href; }
    else if (mode === "search") { job.search = { bbox: box, start: $("dStart").value, end: $("dEnd").value, post_days: $("wetArea").checked ? 25 : 40, fire }; }
    else { job.pre = files.pre; job.post = files.post; }
    setRunning(sample ? `Loading sample: ${sample.title} (${sample.mb} MB)` : "Reading images");
    logLines = []; $("logBox").hidden = false; $("logText").textContent = "";
    if (worker) worker.terminate();
    worker = new Worker("js/worker.js", { type: "module" });
    worker.onmessage = (e) => {
      const d = e.data;
      if (d.type === "step") { renderProgress(d.step); if (!/\(\d+%\)$/.test(d.step)) logLines.push(d.step); }
      else if (d.type === "log") logLines.push(d.line);
      else if (d.type === "error") { worker.terminate(); worker = null; return showError(d.error); }
      else if (d.type === "done") { worker.terminate(); worker = null; return showResult(d.result, d.blobs); }
      $("logText").textContent = logLines.join("\n");
    };
    worker.onerror = (e) => showError("The processing worker failed to start (" + (e.message || "unknown error") +
      "). Please use a current version of Chrome, Edge, Firefox or Safari.");
    worker.postMessage(job);
  }
  async function showPrecomputed(sample, model) {
    const label = model === "prithvi" ? "Prithvi-EO-2.0" : "consensus (dNBR + Prithvi)";
    setRunning(`Loading ${label} result for ${sample.title}`);
    try {
      const base = `samples/${sample.id}/${model}/`;
      const r = await getJSON(base + "result.json");
      const blobs = {};
      for (const [k, f] of Object.entries({ pre: "pre.png", post: "post.png", overlay: "burn_overlay.png", result: "result.png",
                                            perimeter: "perimeter.geojson", mask: "burned_mask.tif" }))
        blobs[k] = await (await fetch(base + f)).blob();
      logLines = [model === "prithvi" ? "Precomputed with the AggiePride workflow (Prithvi-EO-2.0-300M BurnScars, zero-shot) on a GPU, same images as the sample."
        : "Precomputed with the AggiePride workflow on a GPU, same images as the sample: dNBR burned (seed-and-grow) AND Prithvi P >= 0.5, patches within 1 km of the main fire kept."];
      $("logBox").hidden = false; $("logText").textContent = logLines[0];
      showResult({ ...r, precomputed: true }, blobs);
    } catch (e) { showError("Could not load the precomputed Prithvi result: " + e.message); }
  }
  function setRunning(first) {
    clearInterval(timer);
    $("idleState").hidden = true; $("runState").hidden = false;
    $("resultBody").hidden = true; $("layerCtl").hidden = true; $("mapLegend").hidden = true;
    document.querySelectorAll(".error-box").forEach((x) => x.remove());
    $("submitBtn").disabled = true;
    renderProgress(first);
    t0 = Date.now();
    timer = setInterval(() => { $("elapsed").textContent = `${Math.round((Date.now() - t0) / 1000)} s`; }, 500);
  }
  function renderProgress(current) {
    const idx = STEPS.findIndex((s) => current && current.startsWith(s.split(" ")[0]));
    const items = [current && idx < 0 ? current : null, ...STEPS].filter(Boolean);
    $("progress").innerHTML = "";
    const cur = idx < 0 ? 0 : idx + (items.length - STEPS.length);
    items.forEach((s, i) => {
      const li = document.createElement("li");
      li.textContent = (i === cur && current && /^(Running|Downloading)/.test(current)) ? current : s;
      li.className = i < cur ? "done" : i === cur ? "now" : "";
      $("progress").appendChild(li);
    });
  }
  function showError(msg) {
    clearInterval(timer);
    $("runState").hidden = true; $("idleState").hidden = false;
    const box = document.createElement("div"); box.className = "error-box"; box.setAttribute("role", "alert");
    box.textContent = msg;
    document.querySelector(".map-wrap").after(box);
    updateSubmit();
  }

  // ------------------------------------------------------------------ results
  const fmt = (x, d = 0) => Number(x).toLocaleString(undefined, { maximumFractionDigits: d, minimumFractionDigits: d });

  async function showResult(r, blobs) {
    clearInterval(timer);
    blobURLs.forEach((u) => URL.revokeObjectURL(u));
    const url = {}; for (const k in blobs) { url[k] = URL.createObjectURL(blobs[k]); blobURLs.push(url[k]); }
    r.images = { pre: url.pre, post: url.post, overlay: url.overlay, result: url.result, perimeter: url.perimeter, official: url.official };
    $("runState").hidden = true; $("resultBody").hidden = false; $("layerCtl").hidden = false;
    Object.values(layers).forEach((l) => l && map.removeLayer(l)); layers = {};
    if (boxLayer) { map.removeLayer(boxLayer); boxLayer = null; }
    const b = r.bounds;
    layers.pre = L.imageOverlay(r.images.pre, b, { opacity: 1 });
    layers.post = L.imageOverlay(r.images.post, b, { opacity: 1 }).addTo(map);
    layers.burn = L.imageOverlay(r.images.overlay, b, { opacity: $("opacity").value / 100 }).addTo(map);
    if (r.images.perimeter) {
      const gj = await (await fetch(r.images.perimeter)).json();
      layers.perim = L.geoJSON(gj, { style: { color: "#00e5ff", weight: 2, fill: false } }).addTo(map);
    }
    if (r.images.official) {
      const og = await (await fetch(r.images.official)).json();
      layers.official = L.geoJSON(og, { style: { color: "#FDB927", weight: 2.5, dashArray: "7 5", fill: false } }).addTo(map);
    }
    if (layers.perim) layers.perim.bringToFront();
    map.fitBounds(b, { padding: [20, 20] });
    const v = r.validation;
    $("valCard").hidden = !v;
    if (v) {
      $("valGrid").innerHTML = [["IoU (overlap)", v.iou.toFixed(2), "main"], ["Precision", v.precision.toFixed(2)], ["Recall", v.recall.toFixed(2)],
        ["Official size", fmt(v.official_acres) + " ac"], ["Missed", fmt(v.missed_acres) + " ac"], ["Extra (false burn)", fmt(v.false_acres) + " ac"]]
        .map(([k, val, c]) => `<div class="${c || ""}"><div class="k">${k}</div><div class="v">${val}</div></div>`).join("");
      $("valNote").textContent = `Compared with the ${v.source} perimeter (yellow dashed line on the map)` +
        (v.method === "pixel" ? ", pixel by pixel on the 20 m map grid" : "") + ". Official perimeters include unburned islands, so IoU rarely reaches 1.";
    }
    $("lcCard").hidden = !(r.landcover && r.landcover.length);
    if (r.landcover && r.landcover.length) {
      const mx = Math.max(...r.landcover.map((x) => x.acres));
      $("lcList").innerHTML = r.landcover.slice(0, 7).map((x) => `<div class="lc-row"><span></span><div class="bar"><span style="width:${100 * x.acres / mx}%"></span></div><span class="n">${fmt(x.acres)} ac</span></div>`).join("");
      [...$("lcList").querySelectorAll(".lc-row > span:first-child")].forEach((el, i) => { el.textContent = r.landcover[i].land_cover; });
    }
    document.querySelectorAll(".warn-note").forEach((x) => x.remove());
    if (r.threshold_clamped) {
      const w = document.createElement("div"); w.className = "warn-note";
      w.textContent = `Note: the automatic (Otsu) threshold fell outside 0.10 to 0.30 and was limited to ${r.threshold.toFixed(2)}. Results for this fire depend on that limit; compare with another model.`;
      $("resultBody").prepend(w);
    }
    if (r.precomputed) {
      const w = document.createElement("div"); w.className = "warn-note";
      w.textContent = `${r.method === "consensus" ? "Consensus (dNBR + Prithvi-EO-2.0)" : "Prithvi-EO-2.0"} result computed in advance on a GPU with the AggiePride workflow (same sample images). Prithvi's public training data (HLS Burn Scars, US fires 2018 to 2021) may include this fire.`;
      $("resultBody").prepend(w);
    }
    $("mapLegend").hidden = false;
    $("mapLegend").innerHTML = "<b>Burned area (severity)</b>" + SEV.map((s) => `<div><i style="background:${s[2]}"></i>${s[0]}</div>`).join("") +
      (r.images.perimeter ? `<div><i class="perim"></i>Mapped perimeter</div>` : "") +
      (r.images.official ? `<div><i class="perim" style="border-color:#FDB927;border-style:dashed"></i>Official perimeter</div>` : "");
    document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x.dataset.bg === "post"));
    $("showBurn").checked = true; $("showPerim").checked = true;

    $("stAcres").textContent = fmt(r.burned_acres);
    $("stHa").textContent = `${fmt(r.burned_hectares)} ha · ${fmt(r.burned_acres / 640, 1)} sq mi`;
    $("stModel").textContent = r.model_name.split(" (")[0];
    $("stThr").textContent = r.method === "dnbr" ? `dNBR ≥ ${r.threshold.toFixed(3)}` :
      r.method === "consensus" ? `dNBR ≥ ${r.threshold.toFixed(2)} and p ≥ 0.50` : `p ≥ ${r.threshold.toFixed(2)}`;
    $("stParts").textContent = r.n_polygons;
    $("stTime").textContent = r.precomputed ? "precomputed" : r.seconds >= 120 ? `${(r.seconds / 60).toFixed(1)} min` : `${r.seconds} s`;

    const tot = SEV.reduce((a, s) => a + (r.severity_acres[s[0]] || 0), 0) || 1;
    $("sevBar").innerHTML = SEV.map((s) => `<span style="width:${100 * (r.severity_acres[s[0]] || 0) / tot}%;background:${s[1]}" title="${s[0]}"></span>`).join("");
    $("sevBar").setAttribute("aria-label", SEV.map((s) => `${s[0]} ${fmt(r.severity_acres[s[0]] || 0)} acres`).join(", "));
    $("sevLegend").innerHTML = SEV.map((s) => `<li><span class="k"><i style="background:${s[1]}"></i>${s[0]}</span>` +
      `<span class="v">${fmt(r.severity_acres[s[0]] || 0)} ac</span><span class="hint" style="margin:0">${fmt(100 * (r.severity_acres[s[0]] || 0) / tot)}%</span></li>`).join("");

    $("cmpBefore").src = r.images.pre; $("cmpAfter").src = r.images.result;
    $("cmpAfter").onload = sizeCompare; setCompare(50);

    const icon = `<svg viewBox="0 0 24 24"><path d="M12 4v11m0 0 4-4m-4 4-4-4M5 19h14"/></svg>`;
    const dl = [[url.perimeter, `${r.name}_perimeter.geojson`, "GeoJSON", "perimeter, WGS84 (opens in ArcGIS / QGIS)"],
                [url.mask, `${r.name}_burned_mask.tif`, "GeoTIFF", "burned mask (1 = burned), image grid"],
                [url.result, `${r.name}_burned_area.png`, "PNG", "map image"]].filter((x) => x[0]);
    $("downloads").innerHTML = dl.map(([h, f, a, b]) => `<a class="dl" href="${h}" download="${f}">${icon}${a} <small>${b}</small></a>`).join("");
    updateSubmit();
  }

  document.querySelectorAll(".seg button").forEach((btn) => btn.addEventListener("click", () => {
    document.querySelectorAll(".seg button").forEach((x) => x.classList.toggle("on", x === btn));
    ["pre", "post"].forEach((k) => layers[k] && map.removeLayer(layers[k]));
    if (btn.dataset.bg !== "none" && layers[btn.dataset.bg]) layers[btn.dataset.bg].addTo(map);
    ["burn", "official", "perim"].forEach((k) => layers[k] && map.hasLayer(layers[k]) && layers[k].bringToFront());
  }));
  $("showBurn").addEventListener("change", (e) => layers.burn && (e.target.checked ? layers.burn.addTo(map) : map.removeLayer(layers.burn)));
  $("showPerim").addEventListener("change", (e) => layers.perim && (e.target.checked ? layers.perim.addTo(map) : map.removeLayer(layers.perim)));
  $("opacity").addEventListener("input", (e) => layers.burn && layers.burn.setOpacity(e.target.value / 100));

  // before / after slider
  function sizeCompare() { $("cmpBefore").style.width = $("compare").clientWidth + "px"; }
  function setCompare(v) {
    $("cmpTopWrap").style.width = v + "%"; $("cmpHandle").style.left = v + "%";
  }
  $("cmpRange").addEventListener("input", (e) => setCompare(e.target.value));
  window.addEventListener("resize", sizeCompare);

  init().then(() => {
    const qs = new URLSearchParams(location.search), q = qs.get("q"), sm = qs.get("sample"), md = qs.get("model");
    if (md && MODELS.some((m) => m.id === md)) { $("model").value = md; showModelNote(); updateSubmit(); }
    const s = sm && SAMPLES.find((x) => x.id === sm);
    if (s) submit(s);                                    // ?sample=pine_gulch_2020&model=lightgbm runs a sample
    else if (q && !$("tabSearch").hidden) { setMode("search"); $("fireQuery").value = q; searchFires(); }   // ?q=<fire name>
  });
})();
