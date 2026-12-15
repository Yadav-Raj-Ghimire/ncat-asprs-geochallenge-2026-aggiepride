"""ONE command for the full method comparison (dNBR vs LightGBM vs Prithvi zero-shot vs
Prithvi fine-tuned) on Pine Gulch 2020 and First Point 2026.

    conda activate burnmap
    python run_all_methods.py            # leave it running (first time: several hours)

What it does (every step is logged; a failed step does not stop the others; re-running
skips steps that are already finished, so it is safe to start again after a crash):
  1  dNBR (v2) on both test fires, re-using the downloaded rasters
  2  download 7 official training-fire perimeters (NIFC WFIGS) + write their configs
  3  download imagery + features + labels for each training fire
  4  train LightGBM on the training fires only (+ small leave-one-fire-out tuning)
  5  LightGBM probability map for both test fires
  6  create the `prithvi` conda env (PyTorch + TerraTorch, CUDA if the GPU works) - once
  7  download Prithvi BurnScars weights (1.3 GB) + GPU self-test - once
  8  Prithvi zero-shot on both test fires
  9  Prithvi fine-tuned on the training fires, then mapped on both test fires (GPU only)
 10  compare all methods -> 05_validation/methods_comparison_all_fires.csv / .md
                           04_outputs/<fire>/maps/<fire>_methods_comparison.png
Status of every step: 04_outputs/ALL_METHODS_STATUS.txt


"""
from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import time
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from burnmap.config import fire_paths, load_config, log_dir  # noqa: E402

TEST = ["configs/pine_gulch_2020.yaml", "configs/first_point_2026.yaml"]
LGBM = "models/lgbm_training_fires.joblib"
ENV = "prithvi312"        # torchgeo 0.10 (needed by terratorch) needs Python >= 3.12
TORCH_INDEXES = ["cu128", "cu126", "cu124", "cu121"]
STATUS = []


def say(msg):
    line = f"[{datetime.now():%H:%M:%S}] {msg}"
    print(line, flush=True)
    with open(log_dir() / "pipeline.log", "a", encoding="utf-8") as f:
        f.write(line + "\n")


def write_status():
    p = log_dir() / "ALL_METHODS_STATUS.txt"
    lines = [f"run_all_methods.py  {datetime.now():%Y-%m-%d %H:%M}", ""]
    lines += [f"{s:<8} {name:<48} {m:6.1f} min  {note}" for name, s, m, note in STATUS]
    p.write_text("\n".join(lines) + "\n", encoding="utf-8")


def step(name, fn):
    t = time.time()
    say(f"===== STEP: {name}")
    try:
        note = fn() or ""
        status = "OK" if not str(note).startswith("SKIP") else "SKIPPED"
    except Exception as e:  # keep going: later steps may still work
        status, note = "FAILED", f"{type(e).__name__}: {e}"
        say(f"  !! {name} failed: {note}")
    STATUS.append((name, status, (time.time() - t) / 60, str(note)[:200]))
    write_status()
    return status == "OK"


def sh(cmd, check=True):
    say("  $ " + " ".join(str(c) for c in cmd))
    r = subprocess.run([str(c) for c in cmd], cwd=ROOT)
    if check and r.returncode != 0:
        raise RuntimeError(f"exit code {r.returncode}")
    return r.returncode


def py(*args, check=True):
    return sh([sys.executable, *args], check)


def has(cfg_path, *rel):
    p = fire_paths(load_config(ROOT / cfg_path))
    return all((p[k] / f).exists() for k, f in rel)


# ----------------------------------------------------------------------------- prithvi env
def conda_exe():
    c = os.environ.get("CONDA_EXE") or shutil.which("conda") or shutil.which("conda.bat")
    if not c:
        raise RuntimeError("conda not found - run this from an activated conda prompt")
    return c


def env_python():
    out = subprocess.run([conda_exe(), "env", "list", "--json"], capture_output=True, text=True)
    for e in json.loads(out.stdout or "{}").get("envs", []):
        if Path(e).name == ENV:
            exe = Path(e) / ("python.exe" if os.name == "nt" else "bin/python")
            if exe.exists():
                return exe
    return None


def torch_cuda(exe):
    r = subprocess.run([str(exe), "-c", "import torch;print(torch.cuda.is_available())"],
                       capture_output=True, text=True)
    return r.stdout.strip().endswith("True")


def setup_prithvi_env():
    exe = env_python()
    if exe is None:
        sh([conda_exe(), "create", "-n", ENV, "python=3.12", "pip", "-y",
            "-c", "conda-forge", "--override-channels"])
        exe = env_python()
        if exe is None:
            raise RuntimeError("prithvi env was not created")
    pipi = [exe, "-m", "pip", "install", "--disable-pip-version-check"]
    if subprocess.run([str(exe), "-c", "import terratorch, huggingface_hub, rasterio, yaml"],
                      capture_output=True).returncode != 0:
        sh(pipi + ["terratorch==1.2.14", "huggingface_hub", "pyyaml"])
    gpu = shutil.which("nvidia-smi") is not None
    if gpu and not torch_cuda(exe):
        for idx in TORCH_INDEXES:     # replace the CPU PyTorch with a CUDA build
            sh(pipi + ["--force-reinstall", "--no-deps", "torch", "torchvision",
                       "--index-url", f"https://download.pytorch.org/whl/{idx}"], check=False)
            if torch_cuda(exe):
                say(f"  CUDA PyTorch installed ({idx})")
                break
    ok = torch_cuda(exe)
    return f"env ready, GPU={'yes' if ok else 'NO (CPU only)'}"


# ----------------------------------------------------------------------------- main
def keep_awake():
    """Windows: stop the PC from sleeping while this runs (no admin needed)."""
    if os.name == "nt":
        try:
            import ctypes
            ctypes.windll.kernel32.SetThreadExecutionState(0x80000000 | 0x00000001)
            say("  sleep blocked while running (screen may still turn off - that is fine)")
        except Exception:
            pass


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawTextHelpFormatter)
    ap.add_argument("--force", action="store_true")
    ap.add_argument("--skip-prithvi", action="store_true")
    ap.add_argument("--skip-finetune", action="store_true")
    ap.add_argument("--epochs", type=int, default=12)
    a = ap.parse_args()
    t0 = time.time()
    say(f"run_all_methods.py started (python {sys.executable})")
    keep_awake()

    # 1 dNBR v2 on the test fires (rasters already downloaded)
    for c in TEST:
        step(f"1 dNBR {Path(c).stem}", lambda c=c: py("run.py", "all", c, "--skip-download"))

    # 2 training perimeters + configs
    def fetch():
        if not a.force and len(glob.glob(str(ROOT / "configs/training/*.yaml"))) >= 5:
            return "SKIP: configs exist"
        py("run.py", "fetch-training")
    step("2 fetch training perimeters", fetch)
    train_cfgs = sorted(Path(p).relative_to(ROOT).as_posix()
                        for p in glob.glob(str(ROOT / "configs/training/*.yaml")))

    # 3 prepare each training fire (one at a time: one bad download does not stop the rest)
    for c in train_cfgs:
        def prep(c=c):
            if not a.force and has(c, ("labels", "labels.tif")):
                return "SKIP: labels exist"
            if py("run.py", "prepare", c, "--skip-download", check=False) != 0:
                say("  retrying once ...")
                time.sleep(30)
                py("run.py", "prepare", c, "--skip-download")
        step(f"3 prepare {Path(c).stem}", prep)
    ready = [c for c in train_cfgs if has(c, ("labels", "labels.tif"))]
    say(f"  training fires ready: {len(ready)} / {len(train_cfgs)}")

    # 4 LightGBM
    def train():
        if len(ready) < 2:
            raise RuntimeError("fewer than 2 training fires prepared")
        if not a.force and (ROOT / LGBM).exists():
            import joblib
            if joblib.load(ROOT / LGBM).get("centred"):
                return "SKIP: model exists"
            say("  old model (features not season-centred) -> retraining")
        py("run.py", "train", *ready, "--model", LGBM, "--tune", "--skip-download")
    step("4 train LightGBM", train)

    # 5 LightGBM on the test fires
    for c in TEST:
        def pred(c=c):
            if not (ROOT / LGBM).exists():
                raise RuntimeError("no LightGBM model")
            py("run.py", "predict", c, "--model", LGBM, "--skip-download")
        step(f"5 LightGBM {Path(c).stem}", pred)

    # 6-9 Prithvi
    if not a.skip_prithvi:
        env_ok = step("6 prithvi env (once)", setup_prithvi_env)
        exe = env_python() if env_ok else None
        if exe:
            pr = lambda *args: sh([exe, "prithvi_run.py", *args])  # noqa: E731
            chk = step("7 Prithvi weights + GPU test", lambda: pr("check"))
            if chk:
                def zs():
                    if not a.force and all(has(c, ("prediction", "prithvi_probability.tif"))
                                           for c in TEST):
                        return "SKIP: done"
                    pr("zeroshot", *TEST)
                step("8 Prithvi zero-shot", zs)

                def ft():
                    if a.skip_finetune:
                        return "SKIP: --skip-finetune"
                    if not torch_cuda(exe):
                        return "SKIP: no GPU (fine-tuning on CPU takes hours)"
                    if len(ready) < 2:
                        raise RuntimeError("fewer than 2 training fires prepared")
                    if not a.force and all(has(c, ("prediction", "prithvi_ft_probability.tif"))
                                           for c in TEST):
                        return "SKIP: done"
                    pr("finetune", "--train", *ready, "--test", *TEST, "--epochs", str(a.epochs))
                step("9 Prithvi fine-tune", ft)

    # 10 comparison
    step("10 compare all methods", lambda: py("run.py", "compare", *TEST))

    say(f"FINISHED in {(time.time() - t0) / 60:.0f} min - status: {log_dir() / 'ALL_METHODS_STATUS.txt'}")
    for name, s, m, note in STATUS:
        print(f"  {s:<8} {name:<40} {note[:70]}")


if __name__ == "__main__":
    main()
