"""Data review figures: one PNG grid per fire for each stage, plus an all-fire overview.

    conda activate burnmap
    python make_review_figures.py                 # every fire that has data
    python make_review_figures.py pine_gulch_2020 # one fire

Writes (team folder) 08_data_review/
    00_overview_all_fires.png          post-fire image + official perimeter, every fire
    00_data_inventory.csv              what exists for each fire (dates, scenes, files, acres)
    01_raw/<fire>_raw.png              S2 pre/post (false + true colour), S1 radar pre/post, WorldCover
    02_processed/<fire>_processed.png  NBR pre/post, dNBR, dNBR histogram, severity, water, labels
    03_outputs/<fire>_outputs.png      perimeter of every method (+ ENVI) over the post image
    captions.txt                       what each panel (a), (b), ... shows
Each figure has a header (fire, image dates), titled panels (a)-(h), colour bars and legends
below the panels (nothing covers the image), a scale bar and a north arrow.
"""
from __future__ import annotations

import glob
import json
import sys
import warnings
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import geopandas as gpd  # noqa: E402
import matplotlib.pyplot as plt  # noqa: E402
import numpy as np  # noqa: E402
import pandas as pd  # noqa: E402
import rasterio  # noqa: E402
from matplotlib.colors import BoundaryNorm, ListedColormap  # noqa: E402
from matplotlib.patches import Patch  # noqa: E402
from rasterio.enums import Resampling  # noqa: E402

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from burnmap.config import challenge_root, fire_paths, load_config  # noqa: E402

warnings.filterwarnings("ignore")
ZOOM_MARGIN_M = 1500   # figures are cropped to the fire + this margin (less surrounding land)
MAX_PX = 900          # figures are drawn from a down-sampled copy (fast, small PNGs)
DPI = 300
import matplotlib.patheffects as pe  # noqa: E402
from matplotlib.lines import Line2D  # noqa: E402

plt.rcParams.update({"font.family": "DejaVu Sans", "font.size": 7, "axes.titlesize": 7.5,
                     "axes.linewidth": 0.6, "legend.frameon": False})
REF_STYLE = dict(color="#ffd400", lw=0.9, ls=(0, (4, 2)),
                 path_effects=[pe.Stroke(linewidth=1.8, foreground="black"), pe.Normal()])
REF_HANDLE = Line2D([], [], color="#ffd400", lw=1.2, ls=(0, (4, 2)),
                    path_effects=[pe.Stroke(linewidth=2.2, foreground="black"), pe.Normal()],
                    label="Official perimeter (NIFC)")
WC = {10: ("Tree cover", "#006400"), 20: ("Shrubland", "#ffbb22"), 30: ("Grassland", "#ffff4c"),
      40: ("Cropland", "#f096ff"), 50: ("Built-up", "#fa0000"), 60: ("Bare", "#b4b4b4"),
      70: ("Snow/ice", "#f0f0f0"), 80: ("Water", "#0064c8"), 90: ("Wetland", "#0096a0"),
      95: ("Mangrove", "#00cf75"), 100: ("Moss/lichen", "#fae6a0")}
SEV = ["#1a9850", "#d9d9d9", "#fee08b", "#fdae61", "#f46d43", "#a50026"]
SEV_NAMES = ["Regrowth", "Unburned", "Low", "Mod-low", "Mod-high", "High"]
METHODS = [("dnbr", "dNBR + Otsu", "#00e5ff"), ("lgbm", "LightGBM", "#ff4dff"),
           ("prithvi_zs", "Prithvi zero-shot", "#7CFC00"), ("consensus", "Consensus", "#ffa500")]
TITLES = {
    "raw": ["Sentinel-2 pre-fire (SWIR2-NIR-Red)", "Sentinel-2 post-fire (SWIR2-NIR-Red)",
            "Sentinel-2 pre-fire (true colour)", "Sentinel-2 post-fire (true colour)",
            "Sentinel-1 VV pre-fire", "Sentinel-1 VV post-fire", "ESA WorldCover 2021",
            "Cloud-free observations"],
    "processed": ["NBR pre-fire", "NBR post-fire", "dNBR (offset-corrected)",
                  "dNBR distribution", "Burn severity (USGS dNBR classes)",
                  "Permanent water mask (MNDWI)", "Training labels",
                  "Burned pixels (before cleaning)"],
    "outputs": ["dNBR + Otsu", "LightGBM", "Prithvi-EO-2.0 zero-shot",
                "Consensus (dNBR AND Prithvi)", "ENVI tool (dNBR)", "LightGBM probability", "Prithvi zero-shot probability",
                "Official perimeter"],
}
CAPTIONS = {
    "raw": ["Sentinel-2 pre-fire, false colour (SWIR2-NIR-Red): vegetation green, burn dark red",
            "Sentinel-2 post-fire, false colour", "Sentinel-2 pre-fire, true colour",
            "Sentinel-2 post-fire, true colour", "Sentinel-1 VV pre-fire (dB)",
            "Sentinel-1 VV post-fire (dB)", "ESA WorldCover land cover",
            "Clear observations per pixel (cloud-free dates used)"],
    "processed": ["NBR pre-fire", "NBR post-fire", "dNBR, offset-corrected (red = burned)",
                  "dNBR histogram with Otsu threshold (dashed)", "USGS dNBR severity classes",
                  "Permanent water mask (MNDWI, both dates)",
                  "Training labels from the official perimeter (red burned, green unburned)",
                  "Burned pixels before cleaning (dNBR >= threshold)"],
    "outputs": ["dNBR + Otsu perimeter", "LightGBM perimeter", "Prithvi zero-shot perimeter",
                "Consensus perimeter: burned only where dNBR and Prithvi agree (default with GPU)",
                "ENVI Toolbox tool perimeter (burn_from_images.pro, dNBR)",
                "LightGBM probability of burned", "Prithvi zero-shot probability of burned",
                "Official perimeter (yellow) over post-fire image"],
}


# ----------------------------------------------------------------------------- reading
def names_of(path):
    side = Path(path).with_suffix(".bands.json")
    if side.exists():
        return json.load(open(side))
    with rasterio.open(path) as s:
        return list(s.descriptions)


def read(path, bands=None, names=None):
    """Down-sampled read. bands = list of band NAMES (needs names) or 1-based indexes.
    Returns (array [b, y, x] float32 with NaN, extent [l, r, b, t], crs) or None."""
    path = Path(path)
    if not path.exists():
        return None
    with rasterio.open(path) as s:
        if bands is None:
            idx = list(range(1, s.count + 1))
        elif names is not None:
            if any(b not in names for b in bands):
                return None
            idx = [names.index(b) + 1 for b in bands]
        else:
            idx = list(bands)
        f = max(1, int(np.ceil(max(s.width, s.height) / MAX_PX)))
        shape = (len(idx), max(1, s.height // f), max(1, s.width // f))
        cat = s.dtypes[0] in ("uint8", "int8", "int16", "uint16") and len(idx) == 1
        a = s.read(idx, out_shape=shape, masked=True,
                   resampling=Resampling.nearest if cat else Resampling.average)
        a = a.astype("float32").filled(np.nan)
        b = s.bounds
        return a, [b.left, b.right, b.bottom, b.top], s.crs


def stretch(rgb):
    out = np.zeros_like(rgb)
    for i in range(rgb.shape[0]):
        v = rgb[i]
        if np.isfinite(v).any():
            lo, hi = np.nanpercentile(v, [2, 98])
            out[i] = np.clip((v - lo) / max(hi - lo, 1e-6), 0, 1)
    img = np.moveaxis(out, 0, -1)
    img[~np.isfinite(rgb).all(axis=0)] = 1.0
    return img


def s2_rgb(path, bands):
    r = read(path, bands, names_of(path)) if Path(path).exists() else None
    return None if r is None else (stretch(r[0]), r[1], r[2])


def reference(cfg, crs):
    ref = cfg.get("reference_perimeter")
    if not ref or not Path(ref).exists() or crs is None:
        return None
    try:
        return gpd.read_file(ref).to_crs(crs)
    except Exception:
        return None


# ----------------------------------------------------------------------------- drawing
def pretty(fire_id):
    parts = fire_id.split("_")
    return " ".join(w if w.isdigit() else (w.upper() if len(w) <= 2 else w.capitalize())
                    for w in parts)


def grid(n, cfg=None, stage=""):
    cols = 4 if n > 4 else n
    rows = int(np.ceil(n / cols))
    fig, axes = plt.subplots(rows, cols, figsize=(3.4 * cols, 3.75 * rows + 0.5),
                             squeeze=False, layout="constrained")
    fig.get_layout_engine().set(w_pad=0.04, h_pad=0.06, wspace=0.03, hspace=0.04)
    for ax in axes.ravel():
        ax.set_xticks([]); ax.set_yticks([])
    # no figure title in the image (titles go in the caption, see captions.txt)
    return fig, axes.ravel()


def panel(ax, i, title, img=None, ext=None, ref=None, cmap=None, vmin=None, vmax=None,
          norm=None, empty="Not available", cbar=None):
    ax.set_title(f"({chr(97 + i)}) {title}", loc="left", pad=3)
    if img is None:
        ax.set_facecolor("#f4f4f4")
        ax.text(0.5, 0.5, empty, transform=ax.transAxes, ha="center", va="center",
                fontsize=7, color="#777")
        for sp in ax.spines.values():
            sp.set_color("#cccccc")
        return None
    im = ax.imshow(img, extent=ext, cmap=cmap, vmin=vmin, vmax=vmax, norm=norm,
                   interpolation="nearest")
    if ref is not None and len(ref):
        ref.boundary.plot(ax=ax, **REF_STYLE)
        ax.set_xlim(ext[0], ext[1]); ax.set_ylim(ext[2], ext[3])
    if cbar:
        cb = plt.colorbar(im, ax=ax, orientation="horizontal", fraction=0.045, pad=0.02,
                          aspect=30)
        cb.set_label(cbar, fontsize=6.5, labelpad=1); cb.ax.tick_params(labelsize=6, length=2)
    return im


def legend_below(ax, handles, ncol=2):
    ax.legend(handles=handles, loc="upper center", bbox_to_anchor=(0.5, -0.01), ncol=ncol,
              fontsize=6, handlelength=1.2, columnspacing=0.8, borderaxespad=0.2)


def focus(cfg, p, crs, ext):
    """Extent of the fire itself (official perimeter, else mapped perimeter) + margin,
    kept inside the image. Falls back to the whole image."""
    g = reference(cfg, crs)
    if g is None:
        f = p["perimeter"] / f"{cfg['fire_id']}_perimeter.gpkg"
        g = gpd.read_file(f).to_crs(crs) if f.exists() else None
    if g is None or not len(g):
        return ext
    x0, y0, x1, y1 = g.total_bounds
    m = ZOOM_MARGIN_M
    x0, x1, y0, y1 = max(x0 - m, ext[0]), min(x1 + m, ext[1]), max(y0 - m, ext[2]), min(y1 + m, ext[3])
    w, h = x1 - x0, y1 - y0                 # square-ish panels: pad the short side
    if w > h:
        y0, y1 = max(ext[2], y0 - (w - h) / 2), min(ext[3], y1 + (w - h) / 2)
    else:
        x0, x1 = max(ext[0], x0 - (h - w) / 2), min(ext[1], x1 + (h - w) / 2)
    return [x0, x1, y0, y1]


def zoom(axes, z, skip=()):
    for a in axes:
        if a not in skip and a.images:
            a.set_xlim(z[0], z[1]); a.set_ylim(z[2], z[3])


def scalebar(ax, ext):
    w, h = ext[1] - ext[0], ext[3] - ext[2]
    L = max([n for n in (500, 1000, 2000, 5000, 10000, 20000) if n <= w / 4] or [500])
    x, y = ext[0] + 0.05 * w, ext[2] + 0.05 * h
    ax.plot([x, x + L], [y, y], color="k", lw=3.2, solid_capstyle="butt")
    ax.plot([x, x + L / 2], [y, y], color="w", lw=1.6, solid_capstyle="butt")
    ax.text(x + L / 2, y + 0.025 * h, f"{L / 1000:g} km", ha="center", va="bottom",
            fontsize=6, path_effects=[pe.withStroke(linewidth=2, foreground="w")])
    ax.annotate("N", xy=(0.93, 0.95), xytext=(0.93, 0.83), xycoords="axes fraction",
                ha="center", va="center", fontsize=7, fontweight="bold",
                arrowprops=dict(arrowstyle="-|>", color="k", lw=1),
                path_effects=[pe.withStroke(linewidth=2, foreground="w")])


def save(fig, path, axes=(), keep=(), handles=None):
    for a in axes:                         # geopandas adds "Easting [metre]" labels - remove
        if a not in keep:
            a.set_xlabel(""); a.set_ylabel("")
    if handles:
        fig.legend(handles=handles, loc="outside lower center", ncol=len(handles), fontsize=7)
    path.parent.mkdir(parents=True, exist_ok=True)
    fig.savefig(path, dpi=DPI, bbox_inches="tight", pad_inches=0.06, facecolor="white")
    plt.close(fig)


# ----------------------------------------------------------------------------- stages
def fig_raw(cfg, p, out):
    raw, T = p["raw"], TITLES["raw"]
    fc_pre = s2_rgb(raw / "s2_pre.tif", ["B12", "B08", "B04"])
    fc_post = s2_rgb(raw / "s2_post.tif", ["B12", "B08", "B04"])
    tc_pre = s2_rgb(raw / "s2_pre.tif", ["B04", "B03", "B02"])
    tc_post = s2_rgb(raw / "s2_post.tif", ["B04", "B03", "B02"])
    if fc_post is None:
        return False
    ext, crs = fc_post[1], fc_post[2]
    ref = reference(cfg, crs)
    fig, ax = grid(8, cfg, "Input data")
    for i, r in enumerate([fc_pre, fc_post, tc_pre, tc_post]):
        panel(ax[i], i, T[i], *(r[:2] if r else (None, None)), ref=ref)
    for i, name in ((4, "s1_pre.tif"), (5, "s1_post.tif")):
        r = read(raw / name, [1])
        panel(ax[i], i, T[i], None if r is None else r[0][0], ext if r is None else r[1], ref,
              cmap="gray", vmin=-25, vmax=0, cbar="Backscatter VV (dB)",
              empty="Radar not used for this fire")
    wc = read(raw / "worldcover.tif", [1])
    if wc is not None:
        codes = sorted(WC)
        cm = ListedColormap([WC[c][1] for c in codes])
        nm = BoundaryNorm([c - 0.5 for c in codes] + [codes[-1] + 0.5], len(codes))
        panel(ax[6], 6, T[6], wc[0][0], wc[1], ref, cmap=cm, norm=nm)
        present = [c for c in codes if np.any(wc[0][0] == c)]
        legend_below(ax[6], [Patch(color=WC[c][1], label=WC[c][0]) for c in present], ncol=3)
    else:
        panel(ax[6], 6, T[6], empty="WorldCover not downloaded")
    cc = read(raw / "clear_count.tif", [1])
    panel(ax[7], 7, T[7], None if cc is None else cc[0][0], ext if cc is None else cc[1], ref,
          cmap="viridis", cbar="Number of clear dates")
    z = focus(cfg, p, crs, ext)
    zoom(ax, z)
    scalebar(ax[0], z)
    save(fig, out / "01_raw" / f"{cfg['fire_id']}_raw.png", ax,
         handles=[REF_HANDLE] if ref is not None else None)
    return True


def fig_processed(cfg, p, out):
    fpath, T = p["features"] / "features.tif", TITLES["processed"]
    if not fpath.exists():
        return False
    names = names_of(fpath)
    r = read(fpath, ["NBR_pre", "NBR_post", "dNBR"], names)
    if r is None:
        return False
    (nbr0, nbr1, dnbr), ext, crs = r[0], r[1], r[2]
    meta_f = p["features"] / "features_meta.json"
    meta = json.load(open(meta_f)) if meta_f.exists() else {}
    off, thr = meta.get("dnbr_offset", 0.0), meta.get("dnbr_threshold", 0.27)
    dnbr = dnbr - off
    ref = reference(cfg, crs)
    fig, ax = grid(8, cfg, "Processing")
    panel(ax[0], 0, T[0], nbr0, ext, ref, cmap="RdYlGn", vmin=-0.5, vmax=0.8, cbar="NBR")
    panel(ax[1], 1, T[1], nbr1, ext, ref, cmap="RdYlGn", vmin=-0.5, vmax=0.8, cbar="NBR")
    panel(ax[2], 2, T[2], dnbr, ext, ref, cmap="RdYlGn_r", vmin=-0.3, vmax=0.8, cbar="dNBR")
    v = dnbr[np.isfinite(dnbr)]
    ax[3].set_title(f"(d) {T[3]}", loc="left", pad=3)
    ax[3].hist(np.clip(v, -0.5, 1.2), bins=120, color="#6b6b6b", log=True)
    ax[3].axvline(thr, color="#d7191c", ls="--", lw=1)
    ax[3].text(thr, 0.97, f" Otsu threshold = {thr:.2f}", transform=ax[3].get_xaxis_transform(),
               color="#d7191c", fontsize=6.5, va="top")
    ax[3].set_xticks([-0.5, 0, 0.5, 1.0]); ax[3].tick_params(labelsize=6, length=2)
    ax[3].set_xlabel("dNBR (offset-corrected)", fontsize=7)
    ax[3].set_ylabel("Pixels (log scale)", fontsize=7)
    ax[3].set_yticks([])
    for sp in ("top", "right"):
        ax[3].spines[sp].set_visible(False)
    sev = read(p["features"] / "severity.tif", [1])
    if sev is not None:
        sv = np.where(sev[0][0] > 0, sev[0][0], np.nan)
        panel(ax[4], 4, T[4], sv, sev[1], ref, cmap=ListedColormap(SEV),
              norm=BoundaryNorm(np.arange(0.5, 7.5), 6))
        legend_below(ax[4], [Patch(color=c, label=n) for c, n in zip(SEV, SEV_NAMES)], ncol=3)
    else:
        panel(ax[4], 4, T[4])
    wm = read(p["features"] / "water_mask.tif", [1])
    if wm is not None:
        panel(ax[5], 5, T[5], wm[0][0], wm[1], ref,
              cmap=ListedColormap(["#f2f2f2", "#2c7bb6"]), vmin=0, vmax=1)
        legend_below(ax[5], [Patch(color="#2c7bb6", label="Water (excluded)"),
                             Patch(color="#f2f2f2", label="Land", ec="#999")])
    else:
        panel(ax[5], 5, T[5])
    lab = read(p["labels"] / "labels.tif", [1])
    if lab is not None:
        panel(ax[6], 6, T[6], lab[0][0], lab[1], ref,
              cmap=ListedColormap(["#d0d0d0", "#1a9850", "#d7191c"]), vmin=-1.5, vmax=1.5)
        legend_below(ax[6], [Patch(color="#d7191c", label="Burned"),
                             Patch(color="#1a9850", label="Unburned"),
                             Patch(color="#d0d0d0", label="Ignored (edge)")], ncol=3)
    else:
        panel(ax[6], 6, T[6], empty="No official perimeter\n(map-only fire)")
    raw = read(p["prediction"] / "burned_raw.tif", [1])
    if raw is not None:
        panel(ax[7], 7, T[7], raw[0][0], raw[1], ref,
              cmap=ListedColormap(["#f2f2f2", "#d7191c"]), vmin=0, vmax=1)
        legend_below(ax[7], [Patch(color="#d7191c", label=f"dNBR >= {thr:.2f}")])
    else:
        panel(ax[7], 7, T[7])
    z = focus(cfg, p, crs, ext)
    zoom(ax, z, skip=(ax[3],))
    scalebar(ax[0], z)
    save(fig, out / "02_processed" / f"{cfg['fire_id']}_processed.png", ax, keep=(ax[3],),
         handles=[REF_HANDLE] if ref is not None else None)
    return True


def fig_outputs(cfg, p, out, croot):
    fc = s2_rgb(p["raw"] / "s2_post.tif", ["B12", "B08", "B04"])
    if fc is None:
        return False
    img, ext, crs = fc
    ref = reference(cfg, crs)
    fid, T = cfg["fire_id"], TITLES["outputs"]
    fig, ax = grid(8, cfg)
    handles, any_out = [], False

    def acres_tag(a, ac):
        a.text(0.97, 0.04, f"{ac:,.0f} acres", transform=a.transAxes, ha="right", va="bottom",
               fontsize=6.5, path_effects=[pe.withStroke(linewidth=2, foreground="w")])

    main_method = None
    if (p["root"] / "run_summary.json").exists():
        main_method = json.load(open(p["root"] / "run_summary.json")).get("method")
    v = p["validation"]
    where = {   # newest first: today's run (compare/, perimeter/), then run_all_methods (methods/)
        "dnbr": [v / "compare" / f"{fid}_dnbr_perimeter.gpkg", v / "methods" / f"{fid}_dnbr_perimeter.gpkg"],
        "lgbm": [v / "methods" / f"{fid}_lgbm_perimeter.gpkg"],
        "prithvi_zs": [v / "compare" / f"{fid}_prithvi_perimeter.gpkg",
                       v / "methods" / f"{fid}_prithvi_zs_perimeter.gpkg"],
        "consensus": ([p["perimeter"] / f"{fid}_perimeter.gpkg"] if main_method == "consensus" else [])
                     + [v / "methods" / f"{fid}_consensus_perimeter.gpkg"],
    }
    for i, (key, label, col) in enumerate(METHODS):
        f = next((c for c in where[key] if c.exists()), where[key][0] if where[key] else Path("-"))
        if f.exists():
            g = gpd.read_file(f).to_crs(crs)
            panel(ax[i], i, T[i], img, ext, ref)
            if len(g):
                g.boundary.plot(ax=ax[i], color=col, lw=0.9)
                if "area_acres" in g:
                    acres_tag(ax[i], float(g["area_acres"].sum()))
            ax[i].set_xlim(ext[0], ext[1]); ax[i].set_ylim(ext[2], ext[3])
            handles.append(Line2D([], [], color=col, lw=1.4, label=label))
            any_out = True
        else:
            panel(ax[i], i, T[i], empty="Method not run")
    envi = None
    runs = sorted(p["raw"].glob("AggiePride_burn_*/09_burn_perimeter.dat"))   # ENVI Toolbox tool
    if runs:
        envi = read(runs[-1], [1])
    elif croot is not None:   # older ENVI script
        envi = read(croot / "03_envi_workflows" / "outputs" / fid / "burn_perimeter_envi.tif", [1])
    if envi is not None:
        panel(ax[4], 4, T[4], img, ext, ref)
        m = np.nan_to_num(envi[0][0])
        ax[4].contour(np.linspace(envi[1][0], envi[1][1], m.shape[1]),
                      np.linspace(envi[1][3], envi[1][2], m.shape[0]), m,
                      levels=[0.5], colors="#1e90ff", linewidths=0.9)
        ax[4].set_xlim(ext[0], ext[1]); ax[4].set_ylim(ext[2], ext[3])
        acres_tag(ax[4], float((envi[0][0] > 0.5).sum()) * abs(
            (envi[1][1] - envi[1][0]) * (envi[1][3] - envi[1][2]) / m.size) / 4046.86)
        handles.append(Line2D([], [], color="#1e90ff", lw=1.4, label="ENVI tool"))
        any_out = True
    else:
        panel(ax[4], 4, T[4], empty="ENVI tool not run")
    for i, name in ((5, "burn_probability.tif"), (6, "prithvi_probability.tif")):
        r = read(p["prediction"] / name, [1])
        panel(ax[i], i, T[i], None if r is None else r[0][0], ext if r is None else r[1], ref,
              cmap="inferno", vmin=0, vmax=1, cbar="Probability of burned",
              empty="Method not run")
    panel(ax[7], 7, T[7], img, ext, ref,
          empty="No official perimeter") if ref is not None else panel(
        ax[7], 7, T[7], empty="No official perimeter\n(reported acres only)")
    z = focus(cfg, p, crs, ext)
    zoom(ax, z)
    scalebar(ax[0], z)
    if ref is not None:
        handles.append(REF_HANDLE)
    if any_out:
        save(fig, out / "03_outputs" / f"{fid}_outputs.png", ax, handles=handles)
    else:
        plt.close(fig)
    return any_out


# ----------------------------------------------------------------------------- inventory
def inventory_row(cfg, p):
    raw = p["raw"]
    meta = {}
    if (raw / "download_meta.json").exists():
        meta = json.load(open(raw / "download_meta.json"))
    ref = cfg.get("reference_perimeter")
    ref_ac = None
    if ref and Path(ref).exists():
        try:
            g = gpd.read_file(ref)
            ref_ac = round(float(g.to_crs(g.estimate_utm_crs()).area.sum() / 4046.86))
        except Exception:
            pass
    per = p["perimeter"] / f"{cfg['fire_id']}_perimeter.gpkg"
    mapped = None
    if per.exists():
        g = gpd.read_file(per)
        mapped = round(float(g["area_acres"].sum())) if "area_acres" in g else None
    size_mb = sum(f.stat().st_size for f in raw.glob("*.tif")) / 1e6 if raw.exists() else 0
    return {"fire_id": cfg["fire_id"], "role": cfg.get("_role", "test"),
            "pre_dates": cfg.get("pre_dates"), "post_dates": cfg.get("post_dates"),
            "s2_pre": (raw / "s2_pre.tif").exists(), "s2_post": (raw / "s2_post.tif").exists(),
            "s1_radar": (raw / "s1_post.tif").exists(),
            "worldcover": (raw / "worldcover.tif").exists(),
            "official_perimeter": bool(ref and Path(ref).exists()),
            "official_acres": ref_ac, "mapped_acres_dnbr": mapped,
            "raw_size_mb": round(size_mb), "scenes": json.dumps(
                {k: (len(v) if isinstance(v, list) else v) for k, v in meta.items()
                 if "item" in k or "scene" in k})}


def overview(rows, cfgs, out):
    fires = [(c, fire_paths(c)) for c in cfgs if (fire_paths(c)["raw"] / "s2_post.tif").exists()]
    if not fires:
        return
    fig, ax = grid(len(fires))
    for i, (c, p) in enumerate(fires):
        fc = s2_rgb(p["raw"] / "s2_post.tif", ["B12", "B08", "B04"])
        role = "test" if c.get("_role") == "test" else "training"
        panel(ax[i], i, f"{pretty(c['fire_id'])} ({role})", fc[0], fc[1], reference(c, fc[2]))
        z = focus(c, p, fc[2], fc[1])
        zoom([ax[i]], z)
        scalebar(ax[i], z)
    for j in range(len(fires), len(ax)):
        ax[j].axis("off")
    save(fig, out / "00_overview_all_fires.png", ax, handles=[REF_HANDLE])


def main():
    croot = challenge_root()
    out = (croot / "08_data_review") if croot else ROOT / "outputs" / "08_data_review"
    files = [f for f in sorted(glob.glob(str(ROOT / "configs" / "*.yaml")))
             if not Path(f).stem.startswith(("template", "synth", "_"))]
    files += sorted(glob.glob(str(ROOT / "configs" / "training" / "*.yaml")))
    cfgs = []
    for f in files:
        try:
            c = load_config(f)
            c["_role"] = "training" if "training" in Path(f).parts else "test"
            cfgs.append(c)
        except Exception as e:
            print(f"  skip {Path(f).name}: {e}")
    only = set(sys.argv[1:])
    if only:
        cfgs = [c for c in cfgs if c["fire_id"] in only]
    rows = []
    for c in cfgs:
        p = fire_paths(c)
        done = [s for s, fn in (("raw", lambda: fig_raw(c, p, out)),
                                ("processed", lambda: fig_processed(c, p, out)),
                                ("outputs", lambda: fig_outputs(c, p, out, croot))) if fn()]
        rows.append(inventory_row(c, p))
        print(f"  {c['fire_id']:<22} figures: {', '.join(done) or 'none (no data yet)'}")
    out.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(rows).to_csv(out / "00_data_inventory.csv", index=False)
    overview(rows, cfgs, out)
    with open(out / "captions.txt", "w", encoding="utf-8") as f:
        for stage, caps in CAPTIONS.items():
            f.write(f"[{stage}]\n" + "".join(f"  ({chr(97 + i)}) {t}\n" for i, t in enumerate(caps)))
        f.write("\nYellow dashed line = official perimeter (NIFC WFIGS) where one exists.\n")
    print(f"done -> {out}")


if __name__ == "__main__":
    main()
