"""Exported perimeter must be a valid polygon and match the raster mask (no pixel changes)."""
import sys
from pathlib import Path

import numpy as np
from rasterio.features import rasterize
from rasterio.transform import from_origin

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from burnmap.postprocess import polygonize  # noqa: E402


def _check(mask, simplify_m):
    tr = from_origin(500000, 4400000, 20, 20)
    gdf = polygonize(mask, tr, "EPSG:32613", simplify_m)
    g = gdf.geometry.iloc[0]
    assert g.is_valid and not g.is_empty
    return g, tr


def test_diagonal_pixels_valid_and_roundtrip():
    m = np.zeros((40, 40), bool)
    m[5:15, 5:15] = True
    m[15:25, 15:25] = True          # touches the first block only at a corner
    m[30:32, 30:32] = True
    m[7:9, 7:9] = False             # hole
    m[30, 30], m[31, 31] = True, True
    g, tr = _check(m, 0)
    back = rasterize([g], out_shape=m.shape, transform=tr, fill=0, default_value=1,
                     all_touched=False).astype(bool)
    assert (back == m).all()


def test_two_diagonal_pixels():
    m = np.zeros((5, 5), bool)
    m[1, 1] = m[2, 2] = True        # old 8-neighbour export gave one self-crossing ring
    _check(m, 0)


def test_checkerboard_valid_with_simplify():
    m = np.zeros((30, 30), bool)
    m[::2, ::2] = True
    m[1::2, 1::2] = True
    _check(m, 20)


def test_random_masks_valid():
    rng = np.random.default_rng(1)
    for _ in range(20):
        m = rng.random((60, 60)) > 0.55
        if m.any():
            _check(m, 20)


if __name__ == "__main__":
    test_diagonal_pixels_valid_and_roundtrip()
    test_two_diagonal_pixels()
    test_checkerboard_valid_with_simplify()
    test_random_masks_valid()
    print("polygon validity tests passed")
