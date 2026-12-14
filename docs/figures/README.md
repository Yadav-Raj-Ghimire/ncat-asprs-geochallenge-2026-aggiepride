# Figures

Data-review figures for every fire (Sentinel-2 L2A, 20 m). Yellow dashed line = official NIFC WFIGS perimeter where one exists. Full-resolution PNGs are made by `make_review_figures.py`.

![All fires](00_overview_all_fires.jpg)

> Note: the *Outputs* panels were made before the final cleaning and consensus step, so their acreages differ from the results table in the main README. Raw and Processing panels are current.

Data inventory: [data_inventory.csv](data_inventory.csv)

## Panel key

**Raw:** (a–b) Sentinel-2 false colour (SWIR2-NIR-Red) before/after · (c–d) true colour before/after · (e–f) Sentinel-1 VV before/after (dB) · (g) ESA WorldCover · (h) cloud-free dates per pixel.

**Processed:** (a–b) NBR before/after · (c) offset-corrected dNBR · (d) dNBR histogram with Otsu threshold · (e) USGS severity classes · (f) water mask · (g) training labels · (h) burned pixels before cleaning.

**Outputs:** perimeters from dNBR, LightGBM, Prithvi zero-shot and fine-tuned, and ENVI/IDL, plus probability maps and the official perimeter.

## By fire

### Pine Gulch 2020 (CO) — challenge fire

**Raw data**

![Pine Gulch 2020 (CO) — challenge fire Raw data](raw/pine_gulch_2020_raw.jpg)

**Processing**

![Pine Gulch 2020 (CO) — challenge fire Processing](processed/pine_gulch_2020_processed.jpg)

**Outputs**

![Pine Gulch 2020 (CO) — challenge fire Outputs](outputs/pine_gulch_2020_outputs.jpg)

### First Point 2026 (FL) — challenge fire

**Raw data**

![First Point 2026 (FL) — challenge fire Raw data](raw/first_point_2026_raw.jpg)

**Processing**

![First Point 2026 (FL) — challenge fire Processing](processed/first_point_2026_processed.jpg)

**Outputs**

![First Point 2026 (FL) — challenge fire Outputs](outputs/first_point_2026_outputs.jpg)

### Bear 2021

**Raw data**

![Bear 2021 Raw data](raw/bear_2021_raw.jpg)

**Processing**

![Bear 2021 Processing](processed/bear_2021_processed.jpg)

### Deer Springs 2024

**Raw data**

![Deer Springs 2024 Raw data](raw/deer_springs_2024_raw.jpg)

**Processing**

![Deer Springs 2024 Processing](processed/deer_springs_2024_processed.jpg)

### Flatt 2021

**Raw data**

![Flatt 2021 Raw data](raw/flatt_2021_raw.jpg)

**Processing**

![Flatt 2021 Processing](processed/flatt_2021_processed.jpg)

### Knolls 2020

**Raw data**

![Knolls 2020 Raw data](raw/knolls_2020_raw.jpg)

**Processing**

![Knolls 2020 Processing](processed/knolls_2020_processed.jpg)

### Pack Creek 2021

**Raw data**

![Pack Creek 2021 Raw data](raw/pack_creek_2021_raw.jpg)

**Processing**

![Pack Creek 2021 Processing](processed/pack_creek_2021_processed.jpg)

### Tarpon 2023

**Raw data**

![Tarpon 2023 Raw data](raw/tarpon_2023_raw.jpg)

**Processing**

![Tarpon 2023 Processing](processed/tarpon_2023_processed.jpg)

### Windmill BC 2022

**Raw data**

![Windmill BC 2022 Raw data](raw/windmill_bc_2022_raw.jpg)

**Processing**

![Windmill BC 2022 Processing](processed/windmill_bc_2022_processed.jpg)

