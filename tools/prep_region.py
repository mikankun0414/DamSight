"""DamSight 前処理: 1m DEMタイルとオルソ写真から、Webアプリ用のデータを作る。

原本(NAS)は読むだけで、書き込みはしない。

使い方:
  python tools/prep_region.py --name asama_sw --bbox -126000 42000 -122000 45000 \
      --dem "//qnap5/.../_works/H30-Asama/geotif" --ortho "//qnap5/.../_works/H30-Asama/ortho"

出力 (web/data/<name>/):
  meta.json        範囲・解像度・座標系など
  z.f32            標高 (m)            float32, 行優先 (北→南, 西→東)
  rec.i32          D8の流れ先セル番号  int32 (-1 = 範囲外へ流出)
  acc.f32          集水セル数          float32
  ortho.jpg        航空写真
  hillshade.png    陰影図
  slope.png        勾配区分図
  spi.png / twi.png 地形指標
  diff.png         削れた / たまった (--after に災害後の 1m 標高を渡したときだけ)
"""
import argparse, glob, heapq, json, os, sys
import numpy as np
import rasterio
from rasterio.enums import Resampling
from rasterio.transform import from_origin
from PIL import Image

SQ2 = np.sqrt(2.0)
# 8近傍 (dr, dc, 距離係数)
NB = [(-1, 0, 1.0), (1, 0, 1.0), (0, -1, 1.0), (0, 1, 1.0),
      (-1, -1, SQ2), (-1, 1, SQ2), (1, -1, SQ2), (1, 1, SQ2)]


# ---------------------------------------------------------------- 読み込み
def tile_bounds(path):
    with rasterio.open(path) as d:
        return d.bounds


def mosaic(files, bbox, res, bands, resampling, dtype):
    """bbox=(x0,y0,x1,y1) を解像度 res でモザイクする。"""
    x0, y0, x1, y1 = bbox
    W = int(round((x1 - x0) / res)); H = int(round((y1 - y0) / res))
    out = np.zeros((bands, H, W), dtype)
    have = np.zeros((H, W), bool)
    for f in files:
        with rasterio.open(f) as d:
            b = d.bounds
            ix0, ix1 = max(b.left, x0), min(b.right, x1)
            iy0, iy1 = max(b.bottom, y0), min(b.top, y1)
            if ix0 >= ix1 or iy0 >= iy1:
                continue
            win = rasterio.windows.from_bounds(ix0, iy0, ix1, iy1, d.transform).round_offsets().round_lengths()
            h = int(round((iy1 - iy0) / res)); w = int(round((ix1 - ix0) / res))
            a = d.read(list(range(1, bands + 1)), window=win, out_shape=(bands, h, w), resampling=resampling)
            r = int(round((y1 - iy1) / res)); c = int(round((ix0 - x0) / res))
            out[:, r:r + h, c:c + w] = a
            have[r:r + h, c:c + w] = True
        print('  read', os.path.basename(f), flush=True)
    return out, have


# ---------------------------------------------------------------- 水の流れ
def fill_and_route(z, valid, eps=1e-3):
    """Priority-Flood(くぼみ埋め)後に D8 の流れ先とセル数の集水量を返す。

    z: 標高 (H,W)、valid: 有効セル。範囲の端と無効セルの隣が流出口になる。
    """
    H, W = z.shape
    n = H * W
    zf = z.astype(np.float64).ravel().copy()
    vf = valid.ravel()
    closed = ~vf.copy()
    heap = []
    # 流出口: 外周と、無効セルに接する有効セル
    border = np.zeros((H, W), bool)
    border[0, :] = border[-1, :] = border[:, 0] = border[:, -1] = True
    inv = ~valid
    for dr, dc, _ in NB:
        border |= np.roll(np.roll(inv, dr, 0), dc, 1)
    border &= valid
    for i in np.flatnonzero(border.ravel()):
        heap.append((zf[i], int(i)))
        closed[i] = True
    heapq.heapify(heap)
    offs = [(dr, dc) for dr, dc, _ in NB]
    while heap:
        e, i = heapq.heappop(heap)
        r, c = divmod(i, W)
        for dr, dc in offs:
            rr, cc = r + dr, c + dc
            if rr < 0 or rr >= H or cc < 0 or cc >= W:
                continue
            j = rr * W + cc
            if closed[j]:
                continue
            closed[j] = True
            if zf[j] <= e:
                zf[j] = e + eps
            heapq.heappush(heap, (zf[j], j))
    F = zf.reshape(H, W)

    # 最急勾配の流れ先 (埋めた標高で)
    best = np.zeros((H, W)); rec = np.full((H, W), -1, np.int64)
    rows, cols = np.mgrid[0:H, 0:W]
    for dr, dc, dist in NB:
        rr = rows + dr; cc = cols + dc
        ok = (rr >= 0) & (rr < H) & (cc >= 0) & (cc < W)
        rrc = np.clip(rr, 0, H - 1); ccc = np.clip(cc, 0, W - 1)
        ok &= valid[rrc, ccc]
        s = np.where(ok, (F - F[rrc, ccc]) / dist, -np.inf)
        upd = s > best
        best[upd] = s[upd]
        rec[upd] = (rrc * W + ccc)[upd]
    rec[~valid] = -1
    rec = rec.ravel()

    # 集水量 (高い順に下流へ足す)
    acc = vf.astype(np.float64)
    order = np.argsort(-zf, kind='stable')
    order = order[vf[order]]
    recl = rec.tolist(); accl = acc.tolist()
    for i in order.tolist():
        j = recl[i]
        if j >= 0:
            accl[j] += accl[i]
    acc = np.array(accl).reshape(H, W)
    return F, rec.reshape(H, W).astype(np.int32), acc


# ---------------------------------------------------------------- 画像
def to_png(rgb, path):
    Image.fromarray(np.clip(rgb * 255, 0, 255).astype(np.uint8)).save(path)


def hillshade(z, cell):
    gy, gx = np.gradient(z, cell)
    az, alt = np.radians(315), np.radians(45)
    slope = np.arctan(np.hypot(gx, gy)); aspect = np.arctan2(-gx, gy)
    hs = np.sin(alt) * np.cos(slope) + np.cos(alt) * np.sin(slope) * np.cos(az - aspect)
    return np.clip(hs, 0, 1)


def ramp(t, stops):
    """t∈[0,1] を色の段階 stops=[(t,(r,g,b)),...] で塗る。"""
    t = np.clip(t, 0, 1)
    out = np.zeros(t.shape + (3,))
    ts = [s[0] for s in stops]
    for k in range(3):
        out[..., k] = np.interp(t, ts, [s[1][k] for s in stops])
    return out


def build_layers(z, valid, acc, cell, outdir):
    hs = hillshade(z, cell)
    to_png(np.stack([hs] * 3, -1) * 0.9 + 0.08, os.path.join(outdir, 'hillshade.png'))

    gy, gx = np.gradient(z, cell)
    tanb = np.hypot(gx, gy)
    deg = np.degrees(np.arctan(tanb))
    # 勾配区分: 指針 図-2 の渓床勾配の区切り (2°, 10°, 15°, 20°) と、30°以上の急斜面
    cls = np.zeros(z.shape + (3,))
    cls[:] = (0.75, 0.85, 0.95)                 # 2°未満   掃流区間
    cls[deg >= 2] = (0.55, 0.80, 0.45)          # 2〜10°   堆積区間
    cls[deg >= 10] = (0.80, 0.88, 0.40)         # 10〜15°  流下区間
    cls[deg >= 15] = (0.98, 0.80, 0.30)         # 15〜20°  発生・流下区間
    cls[deg >= 20] = (0.95, 0.55, 0.25)         # 20〜30°  発生区間
    cls[deg >= 30] = (0.85, 0.25, 0.20)         # 30°以上  急斜面
    to_png(cls * (0.55 + 0.45 * hs[..., None]), os.path.join(outdir, 'slope.png'))

    As = acc * cell  # 単位幅集水面積 (m2/m)
    spi = np.log10(As * np.maximum(tanb, 1e-4) + 1)
    twi = np.log(As / np.maximum(tanb, 1e-3))
    sp = (spi - 0.5) / (np.percentile(spi[valid], 99.5) - 0.5)
    tw = (twi - np.percentile(twi[valid], 2)) / (np.percentile(twi[valid], 99.5) - np.percentile(twi[valid], 2))
    spi_c = ramp(sp, [(0, (0.95, 0.95, 0.9)), (0.4, (0.98, 0.85, 0.4)), (0.7, (0.9, 0.4, 0.15)), (1, (0.5, 0.0, 0.1))])
    twi_c = ramp(tw, [(0, (0.96, 0.94, 0.85)), (0.5, (0.55, 0.8, 0.85)), (1, (0.05, 0.2, 0.6))])
    to_png(spi_c * (0.6 + 0.4 * hs[..., None]), os.path.join(outdir, 'spi.png'))
    to_png(twi_c * (0.6 + 0.4 * hs[..., None]), os.path.join(outdir, 'twi.png'))
    stats = {
        'spi_p99': float(np.percentile(spi[valid], 99.5)),
        'slope_deg_mean': float(deg[valid].mean()),
    }
    return stats


# 前後の標高差の色: (これより大きい変化 m, 削れた, たまった)。app.js の LAYERS.diff の凡例と同じ
DIFF_STEPS = [(0.5, '#f4a582', '#9ecae1'), (2.0, '#e0543a', '#4292c6'), (5.0, '#a50f15', '#08519c')]


def diff_image(before, after, hs):
    """災害前後の標高差 (後 − 前) を色にする。標高 0 はデータなし。後の測量が無い所は暗くする。"""
    both = (before != 0) & (after != 0)
    d = np.where(both, after - before, 0.0)
    out = np.stack([hs] * 3, -1) * 0.9 + 0.08
    out[~both] *= 0.6
    shade = (0.6 + 0.4 * hs)[..., None]
    for step, cut, fill in DIFF_STEPS:
        for mask, color in ((d < -step, cut), (d > step, fill)):
            rgb = np.array([int(color[k:k + 2], 16) for k in (1, 3, 5)]) / 255
            out = np.where(mask[..., None], rgb * shade, out)
    return out


def write_dataset(outdir, z, valid, cell, origin, crs, extra=None):
    """標高から流れを計算して Web 用ファイルを書く (テストからも使う)。"""
    os.makedirs(outdir, exist_ok=True)
    print('  flow routing ...', flush=True)
    F, rec, acc = fill_and_route(z, valid)
    zo = np.where(valid, z, np.nan).astype(np.float32)
    zo.tofile(os.path.join(outdir, 'z.f32'))
    rec.astype(np.int32).tofile(os.path.join(outdir, 'rec.i32'))
    acc.astype(np.float32).tofile(os.path.join(outdir, 'acc.f32'))
    H, W = z.shape
    meta = {
        'width': W, 'height': H, 'cell': cell,
        'x0': origin[0], 'y1': origin[1],  # 左上の座標
        'crs': crs,
        'zmin': float(np.nanmin(zo)), 'zmax': float(np.nanmax(zo)),
    }
    if extra:
        meta.update(extra)
    with open(os.path.join(outdir, 'meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)
    return F, rec, acc, meta


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--name', required=True)
    ap.add_argument('--title', default='')
    ap.add_argument('--bbox', nargs=4, type=float, required=True)
    ap.add_argument('--dem', required=True)
    ap.add_argument('--ortho')
    ap.add_argument('--after', help='災害後の標高 (GeoTIFF フォルダ)。前後の差のレイヤーを足す')
    ap.add_argument('--res', type=float, default=2.0)
    ap.add_argument('--ortho-res', type=float, default=1.0)
    ap.add_argument('--crs', default='EPSG:6677')
    ap.add_argument('--source', default='')
    a = ap.parse_args()
    root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
    outdir = os.path.join(root, 'web', 'data', a.name)
    os.makedirs(outdir, exist_ok=True)
    x0, y0, x1, y1 = a.bbox

    def hits(folder):
        res = []
        for f in sorted(glob.glob(os.path.join(folder, '*.tif'))):
            b = tile_bounds(f)
            if b.left < x1 and b.right > x0 and b.bottom < y1 and b.top > y0:
                res.append(f)
        return res

    print('DEM ...', flush=True)
    dem_files = hits(a.dem)
    arr, have = mosaic(dem_files, a.bbox, a.res, 1, Resampling.average, np.float32)
    z = arr[0]
    valid = have & (z > 0)
    print('  size', z.shape, 'valid', valid.mean())
    z = np.where(valid, z, np.nan)
    zfill = np.where(valid, z, 0).astype(np.float64)

    extra = {'title': a.title or a.name, 'source': a.source,
             'dem_tiles': [os.path.basename(f) for f in dem_files]}
    F, rec, acc, meta = write_dataset(outdir, zfill, valid, a.res, (x0, y1), a.crs, extra)

    print('layers ...', flush=True)
    stats = build_layers(np.where(valid, z, np.nanmean(z)), valid, acc, a.res, outdir)
    meta['layers'] = ['ortho', 'hillshade', 'slope', 'spi', 'twi']

    if a.after:
        print('diff ...', flush=True)
        post, _ = mosaic(hits(a.after), a.bbox, a.res, 1, Resampling.nearest, np.float32)
        before = np.where(valid, z, 0)
        hs = hillshade(np.where(valid, z, np.nanmean(z)), a.res)
        to_png(diff_image(before, post[0], hs), os.path.join(outdir, 'diff.png'))
        meta['layers'].insert(1, 'diff')

    if a.ortho:
        print('ortho ...', flush=True)
        of = hits(a.ortho)
        rgb, _ = mosaic(of, a.bbox, a.ortho_res, 3, Resampling.average, np.uint8)
        Image.fromarray(np.moveaxis(rgb, 0, -1)).save(os.path.join(outdir, 'ortho.jpg'), quality=85)
        meta['ortho_tiles'] = [os.path.basename(f) for f in of]
    else:
        meta['layers'].remove('ortho')
    meta['stats'] = stats
    with open(os.path.join(outdir, 'meta.json'), 'w', encoding='utf-8') as f:
        json.dump(meta, f, ensure_ascii=False, indent=1)

    # データセット一覧を更新
    idx_path = os.path.join(root, 'web', 'data', 'index.json')
    idx = []
    if os.path.exists(idx_path):
        idx = [d for d in json.load(open(idx_path, encoding='utf-8')) if d['name'] != a.name]
    idx.append({'name': a.name, 'title': meta['title']})
    json.dump(idx, open(idx_path, 'w', encoding='utf-8'), ensure_ascii=False, indent=1)
    print('done', outdir)


if __name__ == '__main__':
    main()
