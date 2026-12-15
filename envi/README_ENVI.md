# ENVI / IDL: burn perimeter

Two ways to use it in **ENVI 6.3**:

- **A. From your own two images (easiest, for anyone):** pre-fire + post-fire image in, polygon + acres out. Pure ENVI/IDL: no Python, no internet, no training.
- **B. Full team pipeline:** the same rules plus LightGBM, Prithvi and the consensus method, on the imagery our Python step downloads from Planetary Computer.

## A. Burn Perimeter From Images (non-experts and organisers)

**Install once (adds a Toolbox button):** in ENVI's IDL console
```idl
cd, '<this folder>'
.compile aggiepride_burn_extension
aggiepride_install
```
then restart ENVI. The button is **Toolbox → Extensions → AggiePride → Burn Perimeter From Images**.
(By hand: copy `aggiepride_burn_extension.pro` into ENVI's *Extensions Directory* and `burn_from_images.pro`, `burn_pipeline_envi.pro`, `BurnPerimeterFromImages.task` into the *Custom Code Directory*; both are shown in ENVI under File → Preferences → Directories, e.g. `%USERPROFILE%\.idl\envi\extensions6_3` and `custom_code6_3`.)

**Run:**
1. Open the pre-fire and post-fire images in ENVI (Sentinel-2 or Landsat 8/9 surface reflectance, little cloud over the fire).
2. Toolbox → AggiePride → *Burn Perimeter From Images* → choose the two images → **OK**.
   Optional: an **official perimeter** (shapefile or GeoJSON, e.g. from NIFC) and/or the **reported acres**.
3. Results (all saved in one folder next to the post-fire image, `AggiePride_burn_<date_time>`, and opened in ENVI automatically):
   - `03_nbr_pre`, `04_nbr_post` (plant health before/after), `05_dnbr_season_corrected` (change), `06_burn_severity` (USGS classes, coloured), `07_water_mask`, `08_burned_before_cleaning`, `09_burn_perimeter`, `10_burned_inside_perimeter` (burned vs unburned islands) (all ENVI rasters, listed in Layer Manager; tick to view);
   - `burn_perimeter.shp`, `burn_perimeter_map.png`, `summary.txt`;
   - our perimeter (yellow) and the official one (cyan) over the post-fire image;
   - a shapefile of our perimeter and a PNG map picture (false colour, yellow vs cyan outlines);
   - a window with the fire-perimeter acres and hectares (outer line, like official maps), the acres that actually burned inside it and the unburned islands, and, if an official perimeter was given, IoU, F1, precision, recall, missed and false acres (or % difference from the reported acres), plus quality warnings.

No install? `cd` to this folder, `.compile aggiepride_burn_extension`, then `aggiepride_burn_run` opens the same window.

**Bands** are found from the image wavelengths. Without wavelengths, the band count is used: 10 = our Sentinel-2 files, 12/13 = full Sentinel-2 L2A, 7 = Landsat. Raw Sentinel-2 digital numbers from 2022 onward need *Reflectance offset* = 1000.

**IDL console:**
```idl
e = envi()
pre  = e.OpenRaster('C:\data\pre.tif')
post = e.OpenRaster('C:\data\post.tif')
burn_from_images, PRE_RASTER=pre, POST_RASTER=post, ACRES=ac, SUMMARY=s, $
  REFERENCE_URI='C:\data\official_perimeter.geojson', REPORTED_ACRES=8612
print, s
```

**ENVI Modeler (one-click model):** Modeler → drag in *Input Parameters*, *Burn Perimeter From Images* and *Output Parameters*.
- Connect Input → `PRE_RASTER` and `POST_RASTER`.
- Connect `OUTPUT_VECTOR_URI`, `ACRES` and `SUMMARY` → Output.
- Save as `BurnPerimeter.model`. Anyone can then run it from the Toolbox.

**ENVI Agent (VS Code chat):**
> Open C:\data\pre.tif and C:\data\post.tif in ENVI and run the BurnPerimeterFromImages task on them. Show me the summary.

## B. Full pipeline (team data, all methods)

| Method | Runs in | Threshold | Needs |
|---|---|---|---|
| `dnbr` | ENVI/IDL only | Otsu on season-corrected dNBR (0.10–0.30) + seed-and-grow | Sentinel-2 composites in `01_data\raw\<fire>` |
| `lgbm` | IDL calls Python (`burnmap` env) | Otsu on probability (0.2–0.8) | trained model in `models\` |
| `prithvi` | IDL calls Python (`prithvi312` env, GPU) | 0.5 | Prithvi weights |
| `consensus` | IDL (+ Prithvi map) | burned only where dNBR AND Prithvi ≥ 0.5 agree | Prithvi map |
| `all` | all four | | |

**Shared cleaning** (identical in Python and IDL):
1. Water mask (MNDWI > 0.20 on both dates).
2. 1-pixel closing.
3. Patches < 50 ha removed.
4. Largest burn kept. Consensus also keeps patches within 1 km.
5. Holes filled.

```idl
cd, 'C:\Users\yrghimire\Chapter\conferences\asprs\asrps_geochallenge\03_envi_workflows'
.compile burn_pipeline_envi
burn_pipeline_envi, 'pine_gulch_2020', METHOD='all'
```

ENVI task version: `BurnPerimeter.task` (inputs FIRE, METHOD; output SUMMARY).

Outputs go to `03_envi_workflows\outputs\<fire>\<method>\`:
- `score.tif`
- `burn_perimeter.tif`
- `<fire>_<method>_perimeter.shp`

A row is also added to `outputs\envi_results.csv` (acres, IoU, F1, …).

## Files

| File | Role |
|---|---|
| `aggiepride_burn_extension.pro` | A: Toolbox button + installer |
| `burn_from_images.pro` + `BurnPerimeterFromImages.task` | A: two images → polygon + acres |
| `burn_pipeline_envi.pro` | B: full pipeline; also holds the shared helpers (Otsu, grow, clean) |
| `burn_perimeter_task.pro` + `BurnPerimeter.task` | B as an ENVI task |
| `burn_dnbr_envi.pro` | first dNBR-only version (reference) |
