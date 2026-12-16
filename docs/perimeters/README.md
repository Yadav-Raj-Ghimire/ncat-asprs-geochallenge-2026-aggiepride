# Perimeters

| File | What it is |
|---|---|
| `pine_gulch_2020_aggiepride_perimeter.geojson` | Our perimeter, consensus method (dNBR AND Prithvi agree): 124,395 acres. IoU 0.895 vs official |
| `first_point_2026_aggiepride_perimeter.geojson` | Our perimeter, consensus method: 8,455 acres (reported 8,612; no official polygon) |
| `pine_gulch_2020_official_nifc.geojson` | Official NIFC WFIGS perimeter, used for validation |

WGS84 (EPSG:4326). Shapefile and GeoPackage versions are written by the pipeline to `04_outputs/<fire>/perimeter/`.

## Official perimeters used for training and the extra check

`reference/training/` (7 fires used only to train LightGBM) and `reference/unseen/` (Lee 2025, Turner Gulch 2025) hold the NIFC WFIGS perimeters the configs point to, so a fresh clone can reproduce every number without the team data folder.
