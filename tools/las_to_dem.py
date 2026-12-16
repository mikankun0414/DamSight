"""点群 (LAS、または LAS の入った zip) から、prep_region.py に渡す標高と写真の GeoTIFF を作る。

標高は、指定した分類の点 (VIRTUAL SHIZUOKA は 2 = 地面) のセルごとの平均。点の無いセルは、
囲まれた穴と、点から --max-gap m 以内を周りから補間し、それより外はデータなし (0)。
写真は、分類に関係なくセルでいちばん高い点の色。

使い方:
  python tools/las_to_dem.py --bbox xmin ymin xmax ymax --crs EPSG:6676 --classes 2 --out work/x タイル.zip ...
  → work/x/dem/dem.tif と work/x/ortho/ortho.tif (点に色があるとき)
"""
import argparse, io, os, zipfile
import laspy
import numpy as np
import rasterio
from rasterio.transform import from_origin
from scipy import ndimage
from scipy.interpolate import LinearNDInterpolator


def clouds(path):
    if path.lower().endswith('.zip'):
        with zipfile.ZipFile(path) as z:
            for name in z.namelist():
                if name.lower().endswith('.las'):
                    yield laspy.read(io.BytesIO(z.read(name)))
    else:
        yield laspy.read(path)


class Grid:
    def __init__(self, bbox, res):
        self.x0, self.y0, self.x1, self.y1 = bbox
        self.res = res
        self.shape = (int(round((self.y1 - self.y0) / res)), int(round((self.x1 - self.x0) / res)))

    def cells(self, x, y):
        """範囲に入る点の印と、その点のセル番号 (北→南, 西→東)。"""
        c = np.floor((x - self.x0) / self.res).astype(np.int64)
        r = np.floor((self.y1 - y) / self.res).astype(np.int64)
        ok = (c >= 0) & (c < self.shape[1]) & (r >= 0) & (r < self.shape[0])
        return ok, r[ok] * self.shape[1] + c[ok]


def fill_elevation(z, have, max_gap_cells):
    near = ndimage.distance_transform_edt(~have) <= max_gap_cells
    inside = near | ndimage.binary_fill_holes(have)
    holes = inside & ~have
    out = np.where(have, z, 0.0)
    if holes.any():
        rim = ndimage.binary_dilation(holes, iterations=2) & have
        rr, rc = np.nonzero(rim)
        hr, hc = np.nonzero(holes)
        val = np.full(len(hr), np.nan)
        if len(rr) >= 4:
            val = LinearNDInterpolator(np.c_[rr, rc], z[rim])(np.c_[hr, hc])
        bad = np.isnan(val)
        if bad.any():   # 凸包の外はいちばん近い点の値
            _, (ir, ic) = ndimage.distance_transform_edt(~have, return_indices=True)
            val[bad] = z[ir[hr[bad], hc[bad]], ic[hr[bad], hc[bad]]]
        out[holes] = val
    return out.astype(np.float32)


def write_tif(path, data, grid, crs):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with rasterio.open(path, 'w', driver='GTiff', height=grid.shape[0], width=grid.shape[1],
                       count=data.shape[0], dtype=data.dtype.name, crs=crs, compress='deflate',
                       transform=from_origin(grid.x0, grid.y1, grid.res, grid.res)) as f:
        f.write(data)


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument('files', nargs='+')
    ap.add_argument('--bbox', nargs=4, type=float, required=True)
    ap.add_argument('--crs', required=True)
    ap.add_argument('--out', required=True)
    ap.add_argument('--res', type=float, default=1.0)
    ap.add_argument('--classes', nargs='*', type=int, help='標高に使う分類 (省くと全部の点)')
    ap.add_argument('--max-gap', type=float, default=8.0)
    a = ap.parse_args()

    g = Grid(a.bbox, a.res)
    n = g.shape[0] * g.shape[1]
    zsum, count = np.zeros(n), np.zeros(n, np.int64)
    top = np.full(n, -np.inf)
    rgb = np.zeros((3, n), np.uint8)
    colored = False
    for path in a.files:
        for las in clouds(path):
            x, y, z = np.asarray(las.x), np.asarray(las.y), np.asarray(las.z)
            ok, cell = g.cells(x, y)
            z = z[ok]
            use = np.ones(len(z), bool) if not a.classes else np.isin(np.asarray(las.classification)[ok], a.classes)
            zsum += np.bincount(cell[use], weights=z[use], minlength=n)
            count += np.bincount(cell[use], minlength=n)
            if 'red' in las.point_format.dimension_names and len(z):
                order = np.lexsort((z, cell))
                last = order[np.r_[cell[order][1:] != cell[order][:-1], True]]
                last = last[z[last] > top[cell[last]]]
                top[cell[last]] = z[last]
                for k, band in enumerate((las.red, las.green, las.blue)):
                    v = np.asarray(band)[ok][last]
                    rgb[k, cell[last]] = v >> 8
                colored = True
        print('  read', os.path.basename(path), flush=True)

    have = (count > 0).reshape(g.shape)
    if not have.any():
        raise SystemExit('範囲に点がありません')
    mean = (zsum / np.maximum(count, 1)).reshape(g.shape)
    dem = fill_elevation(mean, have, a.max_gap / a.res)
    write_tif(os.path.join(a.out, 'dem', 'dem.tif'), dem[None], g, a.crs)
    if colored:
        img = rgb.reshape((3,) + g.shape)
        seen = np.isfinite(top).reshape(g.shape)
        dist, (ir, ic) = ndimage.distance_transform_edt(~seen, return_indices=True)
        img = np.where(dist <= a.max_gap / a.res, img[:, ir, ic], 0).astype(np.uint8)
        write_tif(os.path.join(a.out, 'ortho', 'ortho.tif'), img, g, a.crs)
    print('done', a.out, 'ground cells', f'{have.mean():.1%}', 'valid', f'{(dem != 0).mean():.1%}')


if __name__ == '__main__':
    main()
