"""Burn-perimeter pipeline - one command per stage.

NEW FIRE (e.g. the hidden judging fire) - writes configs/<name>.yaml from 4 facts:
  python run.py new --name my_fire --bbox -108.9 39.2 -108.2 39.7 --start 2020-07-31 --end 2020-09-23 [--sar] [--ref data/x.gpkg]

MAP A FIRE
  python run.py all configs/pine_gulch_2020.yaml                 # label-free: dNBR + Otsu, no training
  python run.py all configs/pine_gulch_2020.yaml --model models/burn.joblib

TRAIN on fires that have official perimeters (leave-one-fire-out scores printed)
  python run.py train configs/a.yaml configs/b.yaml configs/c.yaml --model models/burn.joblib

TRAINING FIRES + ALL-METHOD COMPARISON
  python run.py fetch-training                                    # 7 official perimeters + configs
  python run.py prepare configs/training/*.yaml                   # download + features + labels
  python run.py train configs/training/*.yaml --model models/lgbm_training_fires.joblib --tune
  python run.py predict configs/pine_gulch_2020.yaml --model models/lgbm_training_fires.joblib
  python run.py compare configs/pine_gulch_2020.yaml configs/first_point_2026.yaml
  (or everything at once: python run_all_methods.py)

PRITHVI: separate env, see prithvi_run.py   (run.py chips = export chips for terratorch CLI)

--skip-download reuses rasters already in outputs/<fire_id>/01_raw.
"""
from __future__ import annotations

import argparse
import glob
import json
import sys
import time
from datetime import date, datetime, timedelta
from pathlib import Path

from burnmap import compare, download, evaluate, features, labels, maps, model, postprocess
from burnmap.config import challenge_root, fire_paths, load_config, log_dir

ROOT = Path(__file__).resolve().parent


class Logger:
    def __init__(self, path):
        self.f = open(path, "a", encoding="utf-8")
        self("=" * 70)
        self(f"{datetime.now():%Y-%m-%d %H:%M:%S}  {' '.join(sys.argv)}")

    def __call__(self, msg):
        print(msg, flush=True)
        self.f.write(msg + "\n")
        self.f.flush()


def _step(log, name, fn, *a, **k):
    t = time.time()
    log(f"[{name}]")
    r = fn(*a, **k)
    log(f"  ({time.time() - t:.1f} s)")
    return r


def prepare(cfg, log, skip_download=False):
    paths = fire_paths(cfg)
    if skip_download and (paths["raw"] / "s2_post.tif").exists():
        log("[download] skipped (rasters already present)")
    else:
        _step(log, "download", download.run, cfg, paths, log)
    _step(log, "features", features.run, cfg, paths, log)
    _step(log, "labels", labels.run, cfg, paths, log)
    return paths


def map_fire(cfg, log, model_path=None):
    paths = fire_paths(cfg)
    meta = json.load(open(paths["features"] / "features_meta.json"))
    if model_path:
        _, thr = _step(log, "predict", model.run_predict, cfg, paths, model_path, log)
        method = "ml"
    elif cfg["postprocess"].get("prefer_consensus") and postprocess.has_prithvi(paths):
        log("[predict] Prithvi map found -> consensus of dNBR and Prithvi (both must agree)")
        method, thr = "consensus", meta["dnbr_threshold"]
    else:
        log("[predict] no model given -> label-free dNBR with automatic (Otsu) threshold")
        method, thr = "dnbr", meta["dnbr_threshold"]
    burned, gdf, acres, valid = _step(log, "postprocess", postprocess.run, cfg, paths,
                                      method, thr, log)
    log("[validate]")
    acc = evaluate.validate(cfg, paths, burned, valid, gdf, method, log)

    # every other available method is scored the same way -> one comparison table
    cmp_dir = paths["validation"] / "compare"
    if method != "dnbr":   # dNBR alone is always reported too (runs without a GPU)
        b, g, _, v = postprocess.run(cfg, paths, "dnbr", meta["dnbr_threshold"], log, cmp_dir)
        evaluate.validate(cfg, paths, b, v, g, "dnbr", log)
    if (paths["prediction"] / "prithvi_probability.tif").exists():
        b, g, _, v = postprocess.run(cfg, paths, "prithvi", 0.5, log, cmp_dir)
        evaluate.validate(cfg, paths, b, v, g, "prithvi", log)

    impact = _step(log, "impact", evaluate.impact, cfg, paths, burned, gdf, log)
    _step(log, "maps", maps.run, cfg, paths, gdf, log)
    summary = {"fire_id": cfg["fire_id"], "method": method, "threshold": thr,
               "dnbr_threshold": meta["dnbr_threshold"], "model": str(model_path or ""),
               "mapped_acres": acres,
               "burned_acres_without_islands": (float(gdf["burned_acres_without_islands"].sum())
                   if len(gdf) and "burned_acres_without_islands" in gdf else None), "accuracy": acc, "accuracy_note": evaluate.NOTE,
               "permanent_water_pct": meta.get("water_pct"),
               "optical_gap_pct": meta.get("optical_gap_pct"),
               "impact": impact, "run_at": datetime.now().isoformat(timespec="seconds")}
    json.dump(summary, open(paths["root"] / "run_summary.json", "w"), indent=2, default=str)
    log(f"done -> {paths['root']}")
    return summary


def new_config(a, log):
    start, end = date.fromisoformat(a.start), date.fromisoformat(a.end or a.start)
    pre = f"{start - timedelta(days=a.pre_days)}/{start - timedelta(days=1)}"
    post = f"{end + timedelta(days=2)}/{end + timedelta(days=2 + a.post_days)}"
    lines = [
        f"# generated by: python run.py new ... on {date.today()}",
        f"fire_id: {a.name}",
        f"bbox: [{', '.join(str(v) for v in a.bbox)}]   # min_lon, min_lat, max_lon, max_lat",
        f'pre_dates: "{pre}"    # {a.pre_days} days before ignition',
        f'post_dates: "{post}"   # {a.post_days} days after containment',
        f"use_sar: {str(a.sar).lower()}",
        "use_worldcover: true",
        f"reference_perimeter: {a.ref if a.ref else 'null'}",
        "impact_layers: {}",
        "extra_references: {}",
    ]
    out = ROOT / "configs" / f"{a.name}.yaml"
    out.write_text("\n".join(lines) + "\n")
    log(f"config written: {out}")
    log(f"  pre  {pre}\n  post {post}")
    log(f"check the dates, then: python run.py all configs/{a.name}.yaml [--model models/burn.joblib]")


def expand(items):
    """Windows cmd/PowerShell do not expand *.yaml - do it here. Files starting with _ are
    skipped when they come from a wildcard; a file named explicitly is always used."""
    out = []
    for a in items or []:
        if any(ch in a for ch in "*?["):
            out += [h for h in sorted(glob.glob(a)) if not Path(h).name.startswith("_")]
        else:
            out.append(a)
    return out


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("command", choices=["new", "prepare", "train", "map", "all", "chips", "prithvi",
                                        "fetch-training", "predict", "compare"])
    ap.add_argument("configs", nargs="*", help="fire YAML configs")
    ap.add_argument("--model", default=None, help="trained model (.joblib)")
    ap.add_argument("--skip-download", action="store_true")
    ap.add_argument("--tune", action="store_true", help="train: pick LightGBM settings by "
                    "leave-one-fire-out")
    # new
    ap.add_argument("--name"); ap.add_argument("--bbox", nargs=4, type=float)
    ap.add_argument("--start", help="ignition date YYYY-MM-DD")
    ap.add_argument("--end", help="containment date YYYY-MM-DD (default = start)")
    ap.add_argument("--pre-days", type=int, default=45)
    ap.add_argument("--post-days", type=int, default=40,
                    help="post-fire window length; keep short in wet/warm areas (regrowth)")
    ap.add_argument("--sar", action="store_true"); ap.add_argument("--ref", default=None)
    # prithvi
    ap.add_argument("--out", default=None, help="chip folder (default: processed/prithvi_chips)")
    ap.add_argument("--val-fire", default=None)
    ap.add_argument("--ckpt"); ap.add_argument("--pconfig")
    a = ap.parse_args()

    log = Logger(log_dir() / "pipeline.log")
    if challenge_root() is not None:
        log(f"team folder layout: {challenge_root()}")

    if a.command == "new":
        if not (a.name and a.bbox and a.start):
            ap.error("new needs --name, --bbox and --start")
        return new_config(a, log)

    if a.command == "fetch-training":
        from burnmap.references import make_training_configs
        base = challenge_root() / "01_data" / "reference" / "training" if challenge_root() \
            else ROOT / "data" / "training"
        _step(log, "fetch-training", make_training_configs, base, ROOT / "configs" / "training",
              log)
        return

    a.configs = expand(a.configs)
    if not a.configs:
        ap.error("give at least one config")
    cfgs = [load_config(c) for c in a.configs]

    if a.command == "predict":
        if not a.model:
            ap.error("predict needs --model")
        for c in cfgs:
            log(f"== {c['fire_id']}  [LightGBM probability]")
            if not (fire_paths(c)["features"] / "features.tif").exists():
                prepare(c, log, a.skip_download)
            _step(log, "predict", model.run_predict, c, fire_paths(c), a.model, log)
        return

    if a.command == "compare":
        tables = []
        for c in cfgs:
            log(f"== {c['fire_id']}  [compare all methods]")
            tables.append(_step(log, "compare", compare.run, c, fire_paths(c), log))
        out = log_dir().parent / "05_validation" if challenge_root() else log_dir()
        out.mkdir(parents=True, exist_ok=True)
        compare.summary(tables, out, log)
        return

    if a.command == "train":
        out = a.model or str(ROOT / "models" / "burn.joblib")
        for c in cfgs:
            if not (fire_paths(c)["labels"] / "labels.tif").exists():
                log(f"== {c['fire_id']}: no labels yet -> preparing")
                prepare(c, log, a.skip_download)
        _step(log, "train", model.train, cfgs, out, log, a.tune)
        return

    if a.command == "chips":
        from burnmap import prithvi
        base = challenge_root() / "01_data" / "processed" if challenge_root() else ROOT / "data"
        out = Path(a.out) if a.out else base / "prithvi_chips"
        _step(log, "chips", prithvi.export_chips, cfgs, out, a.val_fire, 0.25, log)
        for lora in (True, False):
            log(f"  config: {prithvi.write_finetune_config(out, lora)}")
        log("  fine-tune on GPU:  terratorch fit -c " + str(out / "finetune_lora.yaml"))
        return

    if a.command == "prithvi":
        ap.error("Prithvi now runs from its own env:  python prithvi_run.py zeroshot <configs>  "
                 "(see prithvi_run.py)")

    import time
    for c in cfgs:
        log(f"== {c['fire_id']}")
        t0 = time.perf_counter()
        if a.command in ("prepare", "all"):
            prepare(c, log, a.skip_download)
        if a.command in ("map", "all"):
            s = map_fire(c, log, a.model)
            mins = (time.perf_counter() - t0) / 60
            s["processing_minutes"] = round(mins, 1)
            json.dump(s, open(fire_paths(c)["root"] / "run_summary.json", "w"), indent=2,
                      default=str)
            log(f"  processing time: {mins:.1f} min ({a.command})")


if __name__ == "__main__":
    main()
