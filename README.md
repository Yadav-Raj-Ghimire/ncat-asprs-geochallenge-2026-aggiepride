# Wildfire Burn Perimeter Workflow
### Team AggiePride · North Carolina A&T State University · 2026 ASPRS / NV5 GeoChallenge

A reusable, one-command workflow that maps the **burn perimeter** and **burned acres** of any
wildfire from free satellite imagery. You give it a fire name, a bounding box and two dates. It
returns a GIS-ready perimeter polygon, burn-severity classes, maps, and an accuracy report.

![Study fires, post-fire Sentinel-2 with official perimeters](docs/figures/00_overview_all_fires.jpg)

| | |
|---|---|
| **Input** | Fire name, bounding box (lon/lat), ignition and containment dates |
| **Data** | Sentinel-2 L2A (optical), Sentinel-1 RTC (radar), ESA WorldCover. All free, streamed from Microsoft Planetary Computer |
| **Methods** | **dNBR + Otsu (default for any machine: CPU only, no training)** · dNBR + Prithvi consensus (best accuracy on our tests, needs GPU) · LightGBM · Prithvi-EO-2.0 zero-shot (NASA/IBM) |
| **Output** | Perimeter (`.shp`, `.gpkg`, `.geojson`), acres by severity, 300 dpi maps, validation table |
| **Runs on** | Windows / Linux / macOS, Python 3.11 (conda). GPU optional (Prithvi only) |

---

## Results

Validated against official NIFC perimeters. All methods use the same cleaning steps and the same
water mask. IoU = overlap of our polygon with the official one (1.0 = identical).

| Fire | Reference | dNBR + Otsu | LightGBM | Prithvi zero-shot | **Consensus (GPU)** |
|---|---|---|---|---|---|
| **Pine Gulch 2020**, CO (challenge fire) | NIFC perimeter | IoU 0.882 | 0.527 | 0.934 ¹ | **0.895** ¹ |
| **First Point 2026**, FL (challenge fire) | Reported 8,612 ac (no official polygon) | 10,252 ac (+19%) | 7,314 ac | 10,129 ac | **8,455 ac (-1.8%)** |

**Extra check on two more fires** (not part of the challenge; used to see whether the methods work beyond Pine Gulch):

| Fire | Reference | dNBR + Otsu | LightGBM | Prithvi zero-shot | **Consensus (GPU)** |
|---|---|---|---|---|---|
| Lee 2025 | NIFC perimeter | 0.508 | 0.517 | 0.953 | 0.832 |
| Turner Gulch 2025 | NIFC perimeter | 0.667 | 0.659 | 0.465 | 0.904 |

**Why a consensus.** dNBR alone over-maps in some landscapes (Lee, Turner) and
Prithvi alone fails on others (Turner). A pixel is called burned only when **both agree**, so each
method's mistakes are removed by the other. Mean IoU on Pine Gulch, Lee and Turner:
0.877 (consensus) versus 0.686 (dNBR) and 0.784 (Prithvi). The consensus needs a GPU and the Prithvi weights. Without them the workflow runs
dNBR + Otsu automatically, so anyone can reproduce a result on a normal PC. The ENVI tool for judges uses dNBR + Otsu.

**Other metrics** (written to `05_validation/` for every fire): precision, recall, F1, acreage
error, boundary F1 (40 m tolerance; strict, 0.14 to 0.36 for the consensus because official lines
are hand-drawn and our pixels are 20 m), valid-pixel coverage and processing time.

**Honest caveats**
- ¹ Prithvi's public training set (HLS Burn Scars, US fires 2018-2021) includes a chip that overlaps
  Pine Gulch. Pine Gulch scores for Prithvi and the consensus are therefore not unseen-fire results.
- Lee and Turner were used to choose the cleaning and consensus rules, so they count as development
  fires. A fire the team has never seen is the real test.
- First Point has no official polygon yet; we compare acres only.
- The LightGBM model was trained on 7 other fires and does not beat dNBR on the held-out fires. It is
  kept for comparison only.

Figures and perimeters: [docs/figures](docs/figures/README.md) and [docs/perimeters](docs/perimeters/README.md).

---

## Quick start

### 1. Install (once)
```bash
git clone https://github.com/Yadav-Raj-Ghimire/ncat-asprs-geochallenge-2026-aggiepride.git
cd ncat-asprs-geochallenge-2026-aggiepride
conda env create -f environment.yml
conda activate burnmap
```

### 2. Map a fire (any fire, including a new one)
```bash
python run.py new --name my_fire --bbox -108.90 39.18 -108.20 39.72 --start 2020-07-31 --end 2020-09-23
python run.py all configs/my_fire.yaml
```
`new` writes a config file. It picks the pre-fire window (45 days before ignition) and the
post-fire window (after containment) automatically. `all` downloads the imagery, maps the
perimeter, and writes every output.

Options for `new`:

| Flag | Meaning |
|---|---|
| `--sar` | also use Sentinel-1 radar (helps under cloud or smoke) |
| `--ref path` | official perimeter file, to compute accuracy (IoU, F1) |
| `--post-days 25` | shorter post-fire window (wetlands, where burn signals fade fast) |

### 3. Reproduce our results
```bash
python run.py all configs/pine_gulch_2020.yaml
python run.py all configs/first_point_2026.yaml
python prithvi_run.py zeroshot configs/pine_gulch_2020.yaml configs/first_point_2026.yaml   # GPU env, see below
python run.py all configs/pine_gulch_2020.yaml     # re-run: now uses the consensus
python run_all_methods.py        # dNBR vs LightGBM vs Prithvi vs consensus, one comparison table
```

---

## How it works

```
 Inputs ──► 1 Download ──► 2 Indices ──► 3 Burn map ──► 4 Clean ──► 5 Polygon ──► 6 Validate
 name,      Sentinel-2     NBR, dNBR,     dNBR + Otsu    remove      outer        IoU, F1,
 bbox,      cloud-masked   RdNBR, RBR,    (or LightGBM / patches     perimeter    omission,
 dates      median of 4    BAIS2, MIRBI,  Prithvi        < 50 ha,    + acres by   commission
            clearest dates radar dVV/dVH  probability)   keep main   severity     acres
            + water mask                                 fire, fill
                                                         holes
```

| Step | What it does | Why |
|---|---|---|
| Download | Sentinel-2 L2A at 20 m; clouds and shadows removed with the SCL layer; median of the 4 clearest dates before and after the fire | A median of several dates removes leftover cloud and haze |
| Water mask | MNDWI on both dates; water on both dates is excluded | Lakes and rivers otherwise look "burned" |
| dNBR offset | Subtracts the scene median of dNBR (as MTBS does) | Removes the change caused by season, not fire |
| Threshold | Otsu (automatic), limited to 0.10–0.30 | No hand-tuned number per fire |
| Cleaning | Patches < 50 ha removed; keeps the largest burn and patches within 1 km; fills holes | Produces one outer perimeter, like official NIFC perimeters |
| Severity | USGS dNBR classes (low, moderate-low, moderate-high, high) | Standard reporting |

**Methods**
- **Consensus (GPU, used automatically when a Prithvi map exists):** dNBR burn (with seed-and-grow) AND Prithvi probability >= 0.5, then the
  same cleaning (patches within 1 km of the main burn are kept).
- **dNBR + Otsu:** no training, no GPU. Used automatically when no Prithvi map exists.
- **LightGBM:** trained on 7 other fires with official perimeters (Utah and south Florida), scored
  with leave-one-fire-out. The challenge fires are never used for training.
- **Prithvi-EO-2.0-300M BurnScars** (NASA/IBM): run in its own environment on a GPU, zero-shot.
  A version fine-tuned on the 7 training fires scored the same as zero-shot, so it is not used.

---

## Outputs

| Path | Content |
|---|---|
| `04_outputs/<fire>/perimeter/` | `<fire>_perimeter.shp / .gpkg / .geojson`, `<fire>_severity_acres.csv` |
| `04_outputs/<fire>/maps/` | Pre/post false colour, severity map, perimeter overlay, method comparison (300 dpi PNG) |
| `04_outputs/<fire>/impact/` | Burned acres by land cover (ESA WorldCover) |
| `05_validation/` | `<fire>_comparison.csv`, `methods_comparison_all_fires.csv / .md` |
| `04_outputs/pipeline.log` | Full log of every run (dates, scenes, thresholds) |

Perimeter attribute table: `fire_id`, `method`, `threshold`, `area_ha`, `area_acres`,
`n_parts`, `burned_acres_without_islands` (shapefile shortens long names to 10 characters).

Paths above are for the team folder layout. In a plain clone of this repository the same files
are written under `outputs/<fire>/` (`05_perimeter`, `06_validation`, `08_maps`, ...).

---

## Repository layout

```
run.py                 main command: new | prepare | train | map | all | predict | compare
run_all_methods.py     runs and compares every method in one go
prithvi_run.py         Prithvi zero-shot and fine-tuning (separate GPU environment)
burnmap/
  config.py            settings and folder layout
  download.py          Sentinel-2 / Sentinel-1 / WorldCover from Planetary Computer
  features.py          spectral and radar indices, water mask, dNBR offset, Otsu
  labels.py            training labels from official perimeters (ML only)
  model.py             LightGBM training, leave-one-fire-out, prediction
  prithvi.py           Prithvi tiling, prediction, fine-tuning
  postprocess.py       cleaning and polygon creation
  evaluate.py          IoU, F1, omission/commission, land-cover impact
  compare.py           side-by-side comparison of all methods
  references.py        official perimeters of the training fires (NIFC WFIGS)
  maps.py              publication-quality figures
configs/               one YAML file per fire (pine_gulch_2020, first_point_2026, template)
tests/                 offline tests on synthetic fires (no internet needed)
docs/                  developer notes
```

---

## Trained models

| File | What | Status |
|---|---|---|
| [`models/lgbm_training_fires.joblib`](models) | LightGBM trained on 7 NIFC fires (+ `.importance.csv`, `.lofo.csv`) | Included. Comparison method |
| [`models/synth.joblib`](models) | Earlier LightGBM trained on synthetic fires (+ `.importance.csv`, `.lofo.csv`) | Included. Older, comparison only |
| Prithvi-EO-2.0-300M BurnScars (`Prithvi_EO_V2_300M_BurnScars.pt`, 1.3 GB) | NASA/IBM weights used zero-shot | Not stored here (GitHub's 100 MB limit). Download below |
| Prithvi fine-tuned on our 7 fires (1.3 GB) | Scored the same as zero-shot, not used | Not stored here (size). Recreate with `prithvi_run.py finetune` |

`.joblib` files load with `joblib.load(path)` (scikit-learn / LightGBM, same package versions as
`environment.yml`).

**Get the Prithvi weights** (once, GPU environment `environment_prithvi.yml`):
```bash
conda env create -f environment_prithvi.yml && conda activate prithvi312
python prithvi_run.py check          # tests the GPU and packages
python prithvi_run.py zeroshot configs/pine_gulch_2020.yaml   # first run downloads the weights into models/prithvi/
```
Source: [ibm-nasa-geospatial/Prithvi-EO-2.0-300M-BurnScars](https://huggingface.co/ibm-nasa-geospatial/Prithvi-EO-2.0-300M-BurnScars).

---

## Try it in ENVI in 2 minutes (judges start here)

1. Download **[AggiePride_ENVI_tool.zip](https://github.com/Yadav-Raj-Ghimire/ncat-asprs-geochallenge-2026-aggiepride/releases/latest)** (tool + Pine Gulch and First Point sample images, 149 MB) and unzip it, e.g. to `C:\AggiePride`.
2. In ENVI's IDL console: `.run C:\AggiePride\AggiePride_ENVI_tool\setup` and restart ENVI.
3. **Toolbox → Extensions → AggiePride → Burn Perimeter From Images**: choose the sample pre- and post-fire images (and, optionally, the official perimeter) → **OK**.

In about 10 seconds you get the burned area, the outer perimeter (shapefile), acres, burned vs unburned islands, severity, a map picture and, with a reference, IoU/F1. Expected with the Pine Gulch sample: about 125,260 acres, IoU 0.885 against NIFC. With NV5 ENVI Agent, ask: *"Run the AggiePride burn_from_images tool on pre.tif and post.tif and show the summary."*

---

## ENVI integration (ENVI 6.3 / IDL 9.3)

Folder [`envi/`](envi/README_ENVI.md), built on NV5's
[starter repository](https://github.com/envi-idl/2026-asprs-geochallenge). Two tools:

| Tool | Input | Needs |
|---|---|---|
| **Burn Perimeter From Images** (`burn_from_images.pro`, `BurnPerimeterFromImages.task`) | Any pre-fire and post-fire image (Sentinel-2 or Landsat), optional official polygon and reported acres | ENVI only. No Python, no internet, no training |
| **Full pipeline** (`burn_perimeter_task.pro`, `BurnPerimeter.task`) | The imagery downloaded by the Python step | ENVI + our Python environment. Adds LightGBM, Prithvi and the consensus |

The two-image tool writes one output folder: NBR before and after, seasonal-corrected dNBR,
severity classes, water mask, the burn perimeter shapefile, a map PNG (our line yellow, official
line cyan) and a text summary with acres, IoU/F1 and warnings. See
[envi/README_ENVI.md](envi/README_ENVI.md) for install and the ENVI Agent prompt.

ENVI and Python agree on the same fires (IoU: Pine Gulch dNBR 0.884 in ENVI vs 0.882 in Python;
First Point consensus 8,402 vs 8,455 acres).

---

## Limitations

- Sentinel-2 is optical: heavy cloud or smoke in the post-fire window weakens the result (use `--sar`).
- Burns with a weak or fast-fading signal (wetlands, grass) can be missed; use a short `--post-days` and always read the QA warnings.
- Pre-fire and post-fire dates must be chosen well; the tool reports valid-pixel coverage so weak
  inputs are visible.
- Boundary accuracy is limited by the 20 m pixel size.

---

## Testing

```bash
python tests/make_synthetic.py
python tests/test_full_offline.py           # whole pipeline on synthetic fires
python tests/test_all_methods_offline.py    # all methods (needs torch + terratorch)
```

---

## Data sources

- Sentinel-2 L2A, Sentinel-1 RTC and ESA WorldCover via [Microsoft Planetary Computer](https://planetarycomputer.microsoft.com/)
- Official perimeters: NIFC [WFIGS Interagency Fire Perimeters](https://data-nifc.opendata.arcgis.com/)
- Prithvi-EO-2.0 BurnScars: [ibm-nasa-geospatial on Hugging Face](https://huggingface.co/ibm-nasa-geospatial/Prithvi-EO-2.0-300M-BurnScars)

## Team

Team **AggiePride**, North Carolina A&T State University, ASPRS Student Chapter.
Contact: Yadav Raj Ghimire ([@Yadav-Raj-Ghimire](https://github.com/Yadav-Raj-Ghimire))
Shikha Chandel

## License

MIT, see [LICENSE](LICENSE).
