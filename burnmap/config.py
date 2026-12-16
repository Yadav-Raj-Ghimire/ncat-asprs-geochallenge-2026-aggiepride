"""Load a fire config (YAML) and fill in defaults."""
from __future__ import annotations

import copy
import sys
from pathlib import Path

import yaml

DEFAULTS = {
    "fire_id": None,               # short name, used for the output folder
    "bbox": None,                  # [min_lon, min_lat, max_lon, max_lat] in WGS84
    "pre_dates": None,             # "YYYY-MM-DD/YYYY-MM-DD" window before ignition
    "post_dates": None,            # "YYYY-MM-DD/YYYY-MM-DD" window after containment
    "crs": "auto",                 # "auto" = UTM zone of bbox centre, or e.g. "EPSG:32610"
    "resolution": 20,              # metres; 20 m = native SWIR resolution of Sentinel-2
    "max_cloud": 40,               # scene-level cloud % filter for the STAC search
    "max_dates": 4,                # best (least cloudy) acquisition dates kept per window
    "use_sar": False,              # add Sentinel-1 RTC (sees through smoke)
    "use_worldcover": True,        # ESA WorldCover land-cover impact table
    "reference_perimeter": None,   # NIFC / MTBS perimeter file (gpkg, shp, geojson) or null
    "reported_acres": None,        # incident acres (used to judge the area when no polygon exists)
    "output_dir": "outputs",
    "labels": {
        "edge_buffer_m": 200,      # ignore pixels this close to the reference boundary
        "outside_ring_m": 5000,    # unburned samples come from this ring outside the fire
        "inside_min_dnbr": 0.10,   # inside pixels below this dNBR are unburned islands -> ignored
    },
    "water_mndwi": 0.20,           # MNDWI (green vs SWIR1) above this BEFORE and AFTER = permanent
                                   # water. MNDWI, not NDWI: turbid lakes (Okeechobee) fail NDWI.
    "train": {
        "model": "lgbm",           # "lgbm" (LightGBM gradient boosting) or "rf" (Random Forest)
        "max_samples_per_class": 60000,
        "n_estimators": 300,
        "min_samples_leaf": 5,
        "seed": 42,
    },
    "threshold": {
        "method": "otsu",          # "otsu" (per fire, automatic) or "fixed"
        "fixed_value": 0.27,       # used when method = fixed, or when Otsu fails
        "otsu_min": 0.10,          # Otsu on OFFSET-CORRECTED dNBR, clamped into this range
        "otsu_max": 0.30,
    },
    "prob_threshold": "otsu",      # ML cut-off: "otsu" (per fire, label-free) or a number e.g. 0.5
    "postprocess": {
        "close_radius_px": 1,      # morphological closing (joins tiny gaps)
        "grow": True,              # dNBR seed-and-grow (tested on 8 fires: mean IoU 0.606 -> 0.637)
        "grow_delta": 0.10,        #   lower cut = threshold - grow_delta ...
        "grow_min": 0.10,          #   ... but never below grow_min
        "min_patch_ha": 50,        # drop burned patches smaller than this (shadows, fields)
        "keep": "main",            # "main" = keep the largest burn + patches within link_m of it
        "link_m": 0,               #   0 = largest burn only (tested on 10 fires: dev mean IoU
                                   #   0.637 -> 0.674, unseen 2025 0.586 -> 0.588; was 1000 m)
        "consensus_prob": 0.5,     # consensus method: dNBR burned AND Prithvi P(burned) >= this
        "consensus_link_m": 1000,  #   consensus keeps patches within 1 km (tested setting)
        "prefer_consensus": True,  # main perimeter = consensus when a Prithvi map exists
        "fill_holes": "all",       # "all" = outer perimeter like NIFC/MTBS; or a number in ha
        "simplify_m": 20,          # polygon simplification tolerance
    },
    "impact_layers": {},           # name: path to vector file (roads, buildings, farms ...)
    "extra_references": {},        # name: path to other products to score (MTBS, OPERA ...)
}


def _merge(base: dict, new: dict) -> dict:
    out = copy.deepcopy(base)
    for k, v in (new or {}).items():
        if isinstance(v, dict) and isinstance(out.get(k), dict):
            out[k] = _merge(out[k], v)
        else:
            out[k] = v
    return out


def load_config(path: str | Path) -> dict:
    path = Path(path)
    with open(path, "r", encoding="utf-8") as f:
        user = yaml.safe_load(f) or {}
    cfg = _merge(DEFAULTS, user)

    for key in ("fire_id", "bbox", "pre_dates", "post_dates"):
        if cfg[key] in (None, ""):
            raise ValueError(f"{path.name}: '{key}' is required")
    if len(cfg["bbox"]) != 4:
        raise ValueError(f"{path.name}: bbox must be [min_lon, min_lat, max_lon, max_lat]")

    cfg["_root"] = CODE_ROOT
    if cfg["reference_perimeter"]:
        ref = resolve(cfg["reference_perimeter"])
        if not ref.exists():
            # A missing reference must not stop a mapping run (e.g. a fresh clone without the
            # team data folder): map label-free and say clearly that no accuracy is computed.
            print(f"WARNING {path.name}: reference_perimeter not found ({ref}); "
                  "mapping without validation against an official perimeter", file=sys.stderr)
            ref = None
        cfg["reference_perimeter"] = ref
    for key in ("impact_layers", "extra_references"):
        cfg[key] = {k: resolve(v) for k, v in (cfg[key] or {}).items()}
    out = Path(cfg["output_dir"])
    out = out if out.is_absolute() else CODE_ROOT / out
    cfg["fire_dir"] = out / cfg["fire_id"]
    return cfg


CODE_ROOT = Path(__file__).resolve().parent.parent


def challenge_root():
    """The team folder layout (asrps_geochallenge/00_admin ... 06_storymap) is used
    automatically when this code sits in <challenge>/02_code/burn_perimeter."""
    c = CODE_ROOT.parent.parent
    if CODE_ROOT.parent.name == "02_code" and (c / "01_data").exists():
        return c
    return None


def resolve(p) -> Path:
    """Relative paths: next to the code first, then from the challenge folder root
    (so configs can say 01_data/reference/<file>)."""
    p = Path(p)
    if p.is_absolute() or (CODE_ROOT / p).exists():
        return p if p.is_absolute() else CODE_ROOT / p
    c = challenge_root()
    return (c / p) if c is not None else CODE_ROOT / p


def log_dir() -> Path:
    c = challenge_root()
    d = (c / "04_outputs") if c is not None else CODE_ROOT / "outputs"
    d.mkdir(parents=True, exist_ok=True)
    return d


def fire_paths(cfg: dict) -> dict:
    c = challenge_root()
    if c is not None:
        f = cfg["fire_id"]
        proc, out = c / "01_data" / "processed" / f, c / "04_outputs" / f
        p = {"raw": c / "01_data" / "raw" / f, "features": proc / "features",
             "labels": proc / "labels", "prediction": proc / "prediction",
             "perimeter": out / "perimeter", "validation": c / "05_validation" / f,
             "impact": out / "impact", "maps": out / "maps"}
        for v in p.values():
            v.mkdir(parents=True, exist_ok=True)
        p["root"] = out
        return p
    d = Path(cfg["fire_dir"])
    p = {
        "raw": d / "01_raw",
        "features": d / "02_features",
        "labels": d / "03_labels",
        "prediction": d / "04_prediction",
        "perimeter": d / "05_perimeter",
        "validation": d / "06_validation",
        "impact": d / "07_impact",
        "maps": d / "08_maps",
    }
    for v in p.values():
        v.mkdir(parents=True, exist_ok=True)
    p["root"] = d
    return p


def utm_epsg(bbox) -> int:
    lon = (bbox[0] + bbox[2]) / 2
    lat = (bbox[1] + bbox[3]) / 2
    zone = int((lon + 180) // 6) + 1
    return (32600 if lat >= 0 else 32700) + zone
