# Team pack for the StoryMap

Everything a teammate needs to build or edit the AggiePride StoryMap, in one place.

## Team AggiePride (North Carolina A&T State University)
- Yadav Raj Ghimire
- Shikha V. Chandel
- Timothy Agboada
- Sanjib Kumar Dey Sarker Chayan
- Faculty advisor: Dr. Leila Hashemi-Beni

## Links
| What | Link |
|---|---|
| GitHub repository (code, ENVI Toolbox) | https://github.com/Yadav-Raj-Ghimire/ncat-asprs-geochallenge-2026-aggiepride |
| ENVI Toolbox download (zip, sample data included) | https://github.com/Yadav-Raj-Ghimire/ncat-asprs-geochallenge-2026-aggiepride/releases/latest/download/AggiePride_ENVI_tool.zip |
| Browser app (no ENVI needed) | https://tagboada-aggiepride-fireai.static.hf.space/ |
| Current StoryMap draft | https://storymaps.arcgis.com/stories/db0a773db00543328b3b319c15b17dfd |

The GitHub links work for everyone only after the repository is made public.

## Sources
| Data | Link |
|---|---|
| Sentinel-2 Level-2A imagery (Microsoft Planetary Computer) | https://planetarycomputer.microsoft.com/dataset/sentinel-2-l2a |
| Official fire perimeters: NIFC WFIGS | https://data-nifc.opendata.arcgis.com/ |
| Terrain: Copernicus DEM GLO-30 | https://planetarycomputer.microsoft.com/dataset/cop-dem-glo-30 |
| AI model: Prithvi-EO-2.0 burn scars (NASA/IBM) | https://huggingface.co/ibm-nasa-geospatial/Prithvi-EO-2.0-300M-BurnScars |

## Videos (`videos/`)
- `pine_gulch_3d_narrated.mp4` (27 s): 3D view of the Pine Gulch burn scar with narration and subtitles. The fire spread is illustrative; the final outlines are real results. Narration is an AI voice; replace it with a team member's voice if preferred.
- `envi_agent_demo_fast.mp4` (19 s): NV5 ENVI Agent runs our toolbox from one sentence.

## ENVI screenshots (`envi_screenshots/`)
- `envi_pine_gulch_summary.jpg`: ENVI result window for Pine Gulch.
- `envi_pine_gulch_layers.jpg`: Pine Gulch layers in ENVI.
- `envi_first_point.jpg`: First Point result in ENVI.

Method comparison figures: `docs/figures/outputs/pine_gulch_2020_outputs.jpg` and `docs/figures/outputs/first_point_2026_outputs.jpg`.

## Key results (challenge fires only)
- Pine Gulch 2020 (ENVI tool): perimeter 125,725 acres; burned inside 110,828 acres; unburned islands 14,897 acres; IoU 0.884 (precision 0.987, recall 0.894) against NIFC.
- First Point 2026 (ENVI tool): 10,186 acres vs 8,612 reported (+18.3%); AI consensus 8,455 acres (−1.8%); 48.1% of the scene is lake water, removed automatically.
- Four-method comparison on Pine Gulch (IoU, from the main README): dNBR 0.882, LightGBM 0.527, Prithvi 0.934 (saw Pine Gulch in training), Consensus 0.895.

## How to use the ENVI Toolbox
1. Download: get the zip above and unzip it to `C:\AggiePride`.
2. Install: in the ENVI console type `.run C:\AggiePride\AggiePride_ENVI_tool\setup`, then restart ENVI.
3. Run: Toolbox → Extensions → AggiePride → Burn Perimeter From Images → choose the before and after image → OK.

Quick check: the Pine Gulch sample gives about 125,260 acres and IoU 0.885 in about 10 seconds.

## How to run it with NV5 ENVI Agent
1. Install the toolbox (steps above) and restart ENVI.
2. Open NV5 ENVI Agent and open the `C:\AggiePride` folder.
3. Paste:
   "Run the AggiePride burn_from_images tool on sample\pine_gulch_2020\pine_gulch_2020_pre.tif and sample\pine_gulch_2020\pine_gulch_2020_post.tif with the official perimeter sample\pine_gulch_2020\pine_gulch_2020_official_perimeter.geojson and show the summary."
