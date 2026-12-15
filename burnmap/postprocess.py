"""Step 5 - clean the burned mask and turn it into a perimeter polygon.

closing      -> joins 1-pixel gaps (thin roads/streams through the burn)
small patches-> removes noise (shadows, harvested fields) below min_patch_ha
main fire    -> keeps the largest burn and patches within link_m of it (one fire = one event)
fill holes   -> outer perimeter like NIFC/MTBS; acres without islands are reported too
polygonize   -> raster -> vector, dissolve, simplify, area in acres
"""
from __future__ import annotations

import geopandas as gpd
import numpy as np
import pandas as pd
from rasterio.features import shapes
from scipy import ndimage
from shapely.geometry import shape
from shapely.ops import unary_union

from .features import SEVERITY_NAMES
from .rio import pixel_area_ha, read_stack, write_single

ACRE_M2 = 4046.8564224


def _disk(r):
    y, x = np.ogrid[-r:r + 1, -r:r + 1]
    return (x * x + y * y) <= r * r


def grow(seed, score, low, valid):
    """Hysteresis ("seed and grow"): keep every pixel with score >= low that is connected to a
    seed pixel (score >= threshold). Low-severity edges join the burn; isolated low values
    elsewhere stay out. Same idea as Canny edge hysteresis."""
    cand = (np.nan_to_num(score, nan=-9) >= low) & valid
    lab, n = ndimage.label(cand, structure=np.ones((3, 3)))
    if not n:
        return seed
    ids = np.unique(lab[seed & cand]); ids = ids[ids > 0]
    return np.isin(lab, ids) | seed


def grow_low(threshold, pcfg):
    """Lower threshold for growing: threshold - grow_delta, never below grow_min."""
    return max(float(pcfg.get("grow_min", 0.10)), threshold - float(pcfg.get("grow_delta", 0.15)))


def clean(mask, valid, px_ha, pcfg, px_m=None):
    """Returns (perimeter mask, burned mask). Burned = clean pixels (islands stay unburned);
    perimeter = burned with holes filled (outer boundary, like NIFC / MTBS perimeters)."""
    m = mask & valid
    r = int(pcfg["close_radius_px"])
    if r > 0:
        m = ndimage.binary_closing(m, structure=_disk(r), border_value=0) | m
    eight = np.ones((3, 3))
    lab, n = ndimage.label(m, structure=eight)
    if n:
        sizes = np.bincount(lab.ravel())
        keep = sizes >= max(1, pcfg["min_patch_ha"] / px_ha)
        keep[0] = False
        m = keep[lab]
    if pcfg.get("keep", "all") == "main" and m.any():
        lab, n = ndimage.label(m, structure=eight)
        sizes = np.bincount(lab.ravel()); sizes[0] = 0
        main = lab == sizes.argmax()
        px_m = px_m or (px_ha * 10_000) ** 0.5
        near = ndimage.binary_dilation(main, structure=_disk(max(1, int(pcfg["link_m"] / px_m))))
        ids = np.unique(lab[near & m]); ids = ids[ids > 0]
        m = np.isin(lab, ids)
    burned = m.copy()
    fh = pcfg.get("fill_holes", pcfg.get("max_hole_ha", 0))
    if fh == "all":
        m = ndimage.binary_fill_holes(m)
    elif fh:
        holes = ndimage.binary_fill_holes(m) & ~m
        hl, hn = ndimage.label(holes)
        if hn:
            hs = np.bincount(hl.ravel())
            small = hs < float(fh) / px_ha
            small[0] = False
            m = m | small[hl]
    return m, burned


def polygonize(mask, transform, crs, simplify_m):
    """Raster mask -> one valid (Multi)Polygon.

    Burn detection uses 8-neighbour connectivity, but the polygon is built with 4-neighbour
    connectivity: two pixels that touch only at a corner become separate parts instead of one
    ring that crosses itself (invalid in GIS overlays). The result is checked; if 20 m
    simplification would make it invalid or change the area by more than 1 %, the unsimplified
    polygon is delivered.
    """
    from shapely import make_valid
    geoms = [shape(g) for g, v in shapes(mask.astype("uint8"), mask=mask, transform=transform,
                                         connectivity=4) if v == 1]
    if not geoms:
        return gpd.GeoDataFrame({"area_acres": []}, geometry=[], crs=crs)
    g = unary_union(geoms)
    if not g.is_valid:
        g = make_valid(g)
    if simplify_m > 0:
        gs = g.simplify(simplify_m, preserve_topology=True)
        if gs.is_valid and abs(gs.area - g.area) <= 0.01 * g.area:
            g = gs
    gdf = gpd.GeoDataFrame(geometry=[g], crs=crs)
    gdf["area_ha"] = gdf.geometry.area / 10_000
    gdf["area_acres"] = gdf.geometry.area / ACRE_M2
    gdf["n_parts"] = len(getattr(g, "geoms", [g]))
    return gdf


SCORE_FILES = {"ml": "burn_probability.tif", "lgbm": "burn_probability.tif",
               "prithvi": "prithvi_probability.tif", "prithvi_zs": "prithvi_probability.tif",
               "prithvi_ft": "prithvi_ft_probability.tif"}


def load_score(paths, method):
    """The per-pixel burn score for a method: offset-corrected dNBR, or a model's probability."""
    if method == "dnbr":
        import json
        feats, names, transform, crs = read_stack(paths["features"] / "features.tif")
        meta = json.load(open(paths["features"] / "features_meta.json"))
        return feats[names.index("dNBR")] - meta.get("dnbr_offset", 0.0), transform, crs
    a, _, transform, crs = read_stack(paths["prediction"] / SCORE_FILES[method])
    score = a[0].astype("float32")
    wm = paths["features"] / "water_mask.tif"      # same permanent-water mask for every method
    if wm.exists():
        score[read_stack(wm)[0][0] == 1] = np.nan
    return score, transform, crs


def has_prithvi(paths):
    return (paths["prediction"] / SCORE_FILES["prithvi"]).exists()


def run(cfg, paths, method, threshold, log=print, out_dir=None):
    """Score -> threshold -> clean -> polygon. out_dir=None writes the main outputs;
    otherwise (baselines / comparisons) everything goes into out_dir.

    method "consensus": a pixel is burned only if dNBR (with seed-and-grow) AND Prithvi
    (P >= consensus_prob) both say so; threshold = the dNBR threshold. dNBR alone leaks along
    drainages; Prithvi alone can paint large blobs; where they agree both errors drop."""
    pc = dict(cfg["postprocess"])
    score, transform, crs = load_score(paths, "dnbr" if method == "consensus" else method)
    valid = np.isfinite(score)
    raw = np.nan_to_num(score, nan=-9) >= threshold
    if method in ("dnbr", "consensus") and pc.get("grow"):
        low = grow_low(threshold, pc)
        if low < threshold:
            raw = grow(raw, score, low, valid)
            log(f"  seed-and-grow: dNBR >= {threshold:.3f} seeds, grown to connected >= {low:.3f}")
    if method == "consensus":
        pr, _, _ = load_score(paths, "prithvi")
        cut = float(pc.get("consensus_prob", 0.5))
        raw = raw & (np.nan_to_num(pr, nan=0) >= cut)
        pc["link_m"] = pc.get("consensus_link_m", pc["link_m"])
        log(f"  consensus: dNBR burned AND Prithvi P >= {cut:.2f}")
    px_ha = pixel_area_ha(transform)
    m, burned_only = clean(raw, valid, px_ha, pc, abs(transform.a))
    gdf = polygonize(m, transform, crs, cfg["postprocess"]["simplify_m"])
    if len(gdf):
        gdf["burned_acres_without_islands"] = float(burned_only.sum() * px_ha * 2.47105)
    gdf["fire_id"] = cfg["fire_id"]
    gdf["method"] = method
    gdf["threshold"] = threshold
    acres = float(gdf["area_acres"].sum()) if len(gdf) else 0.0
    if out_dir is not None:
        out_dir.mkdir(parents=True, exist_ok=True)
        gdf.to_file(out_dir / f"{cfg['fire_id']}_{method}_perimeter.gpkg", layer="perimeter",
                    driver="GPKG")
        log(f"  {method}: {acres:,.0f} acres (threshold {threshold:.3f})")
        return m, gdf, acres, valid

    write_single(paths["prediction"] / "burned_raw.tif", raw.astype("uint8"), transform, crs,
                 "burned_raw", dtype="uint8")
    write_single(paths["prediction"] / "burned_clean.tif", m.astype("uint8"), transform, crs,
                 "burned", dtype="uint8")
    out = paths["perimeter"]
    stem = f"{cfg['fire_id']}_perimeter"
    gdf.to_file(out / f"{stem}.gpkg", layer="perimeter", driver="GPKG")
    if len(gdf):
        gdf.to_crs(4326).to_file(out / f"{stem}.geojson", driver="GeoJSON")
        gdf.to_file(out / f"{stem}.shp")

    # burn severity (USGS dNBR classes) inside the mapped burn
    sev = read_stack(paths["features"] / "severity.tif")[0][0]
    rows = [{"severity": SEVERITY_NAMES[k], "class": k,
             "acres": float(((sev == k) & m).sum() * px_ha * 2.47105)} for k in range(1, 7)]
    sdf = pd.DataFrame(rows)
    sdf["percent"] = 100 * sdf["acres"] / max(sdf["acres"].sum(), 1e-9)
    sdf.to_csv(out / f"{cfg['fire_id']}_severity_acres.csv", index=False)
    inside = float(burned_only.sum() * px_ha * 2.47105)
    log(f"  perimeter: {acres:,.0f} acres ({method}, threshold {threshold:.3f}); "
        f"actually burned inside it {inside:,.0f} acres, unburned islands {acres - inside:,.0f} acres")
    return m, gdf, acres, valid
