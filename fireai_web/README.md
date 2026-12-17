# FireAI Assistant: browser edition

**Live tool: https://tagboada-aggiepride-fireai.static.hf.space** (Hugging Face static Space)

This folder holds the source code of the web interface. It is self-contained: nothing in it imports from, or changes, the
Python workflow in the rest of this repository. It maps the burned area of a wildfire from a pre-fire and a post-fire
Sentinel-2 image entirely in the web browser, using a JavaScript port of the `burnmap` workflow.

## Use it

1. Open the live link. Nothing to install, no account.
2. Drop a pre-fire and a post-fire GeoTIFF (Sentinel-2 Level-2A, 10 bands in the order
   B02 B03 B04 B05 B06 B07 B08 B8A B11 B12, reflectance or L2A digital numbers, UTM grid), or click a sample fire.
3. Choose a model and press **Map burned area**. The burned area appears on the map, coloured by USGS dNBR
   severity, with acres, a before/after slider, and downloads (perimeter GeoJSON, burned-mask GeoTIFF, PNG).

Or use **Find a fire**: type a US fire name (NIFC official perimeters, 2020 onward) or draw a box and enter the
dates. The browser downloads Sentinel-2 from Microsoft Planetary Computer, maps the burn, lists the land cover that
burned (ESA WorldCover) and scores the result against the official perimeter.

Links that run a sample directly (useful in a StoryMap):

- `?sample=pine_gulch_2020&model=dnbr` (or `lightgbm`, `prithvi`, `consensus`)
- `?sample=first_point_2026&model=lightgbm`
- `?q=Pine%20Gulch` opens Find a fire with the name filled in.

## Run it locally

Serve this folder with any static web server, for example from the repository root:

```
python -m http.server 8000 --directory fireai_web
```

then open http://localhost:8000. Upload, Find a fire, dNBR and LightGBM all work.

The sample fires are not stored in this repository, which keeps rasters and generated outputs out of git (see
`.gitignore`). They are about 230 MB: the Sentinel-2 composites plus the precomputed Prithvi and consensus results.
They are served by the live Space. Without them, the sample buttons are hidden and everything else works.

## How it works

Everything runs on the visitor's computer, and images are never uploaded.

| Step | Python (`burnmap/`) | Browser (`js/engine.js`) |
|---|---|---|
| Read, DN to reflectance, grid matching | read and grid matching | `readS2`, `matchGrid` |
| 20 spectral features, permanent-water mask (MNDWI > 0.2 on both dates) | `features.compute`, `water_mask` | `computeFeatures` |
| dNBR offset, Otsu threshold clamped to 0.10 to 0.30, severity classes | `features.run` | `dnbrStage` |
| LightGBM probability (300 trees from `models/lgbm_training_fires.joblib`), Otsu cut-off 0.2 to 0.8 | `model.run_predict` | `predictRange` (parallel web workers) |
| Seed-and-grow, closing, patches < 50 ha removed, main fire kept, holes filled | `postprocess.run`, `clean` | `postprocess` |
| Perimeter polygon (4-connected pixel outline) | `postprocess.polygonize` | `outlineRings` |

Checked against the Python workflow on both challenge fires: every feature value, severity class, LightGBM
probability and burned-mask pixel is identical. Reported acres differ by less than 0.2 % because the Python version
simplifies the polygon by 20 m and the browser keeps the exact pixel outline.

| Sample fire | Model | Browser acres | Python acres |
|---|---|---|---|
| Pine Gulch 2020 | dNBR + Otsu | 125,822 | 125,818 |
| Pine Gulch 2020 | LightGBM | 150,799 | 150,798 |
| First Point 2026 | dNBR + Otsu | 10,243 | 10,250 |
| First Point 2026 | LightGBM | 7,317 | 7,306 |

**Find a fire** (`js/s2fetch.js`) ports `burnmap/download.py`. It uses:

- a STAC search keeping scenes with less than 40 % cloud;
- the 4 least cloudy acquisition dates in each window: pre-fire, the 45 days before ignition; post-fire, the 40 days starting 2 days after containment;
- the Scene Classification mask, keeping classes 2, 4, 5, 6 and 7;
- the +1000 offset of processing baseline 04.00;
- a median composite on a UTM 20 m grid;
- the team's search-box rule: the official extent plus max(5 km, 20 % of the fire size).

On Pine Gulch it gives the same result as the Python workflow: dNBR 127,025 ac (IoU 0.883), LightGBM 191,120 ac (IoU 0.656).

**Prithvi-EO-2.0** and the **consensus** model need a GPU. For the two sample fires, the browser shows their results,
computed in advance with `prithvi_run.py` / `run.py` on the same images.

## Files

- `index.html`, `styles.css`, `js/app.js`: the interface (Leaflet map).
- `js/s2fetch.js`: Find a fire (Sentinel-2 download and composite, WorldCover, NIFC perimeter, accuracy check).
- `js/engine.js`: the burn-mapping workflow. `js/worker.js` runs a job in the background; `js/lgbm_worker.js` runs LightGBM.
- `model/lgbm_training_fires.json`: the repository's trained LightGBM model, exported for the browser. To rebuild it,
  run `python fireai_web/tools/export_lgbm.py` from the repository root.

Libraries (loaded from CDNs): Leaflet 1.9.4, geotiff.js 2.1.3, proj4js 2.11.0. Data: Copernicus Sentinel-2 L2A via
Microsoft Planetary Computer; NIFC WFIGS Interagency Fire Perimeters; ESA WorldCover 2021. License: the repository's
MIT license.
