"""点群 (LAS) から標高と写真を作る処理のテスト。"""
import os
import subprocess
import sys
import zipfile

import numpy as np
import pytest

laspy = pytest.importorskip('laspy')
rasterio = pytest.importorskip('rasterio')
pytest.importorskip('scipy')

TOOL = os.path.join(os.path.dirname(__file__), '..', 'tools', 'las_to_dem.py')


def write_las(path, x, y, z, cls, rgb):
    h = laspy.LasHeader(point_format=3, version='1.2')
    h.scales = [0.001] * 3
    h.offsets = [50000, -98000, 0]
    las = laspy.LasData(h)
    las.x, las.y, las.z = x, y, z
    las.classification = cls.astype(np.uint8)
    las.red, las.green, las.blue = (rgb[:, k].astype(np.uint16) for k in range(3))
    las.write(path)


def scene(x_from, x_to):
    """北ほど高く、東ほど少し高い斜面 (40 m × 30 m)。地面の 10 m 上に木がある。"""
    xs, ys = np.meshgrid(np.arange(x_from + 0.25, x_to, 0.5), np.arange(-98000 + 0.25, -97970, 0.5))
    x, y = xs.ravel(), ys.ravel()
    z = 100 + 0.1 * (x - 50000) + 0.5 * (y + 98000)
    hole = (x > 50010) & (x < 50014) & (y > -97990) & (y < -97986)   # 地面の点が無い所
    gx, gy, gz = x[~hole], y[~hole], z[~hole]
    north = gy > -97985
    g_rgb = np.where(north[:, None], [[200 << 8, 0, 0]], [[0, 0, 200 << 8]])
    tree = (x > 50030) & (x < 50034) & (y > -97980) & (y < -97976)
    tx, ty, tz = x[tree], y[tree], z[tree] + 10
    t_rgb = np.tile([0, 180 << 8, 0], (len(tx), 1))
    return (np.r_[gx, tx], np.r_[gy, ty], np.r_[gz, tz],
            np.r_[np.full(len(gx), 2), np.full(len(tx), 1)], np.r_[g_rgb, t_rgb])


@pytest.fixture(scope='module')
def out(tmp_path_factory):
    d = tmp_path_factory.mktemp('las')
    # 2 つのタイルに分け、片方は zip (県のデータと同じ形)
    write_las(str(d / 'west.las'), *scene(50000, 50020))
    write_las(str(d / 'east.las'), *scene(50020, 50040))
    with zipfile.ZipFile(d / 'east.zip', 'w') as z:
        z.write(d / 'east.las', 'east.las')
    subprocess.run([sys.executable, TOOL, '--bbox', '50000', '-98000', '50050', '-97970',
                    '--crs', 'EPSG:6676', '--classes', '2', '--out', str(d / 'out'),
                    str(d / 'west.las'), str(d / 'east.zip')], check=True)
    with rasterio.open(d / 'out' / 'dem' / 'dem.tif') as f:
        dem, profile = f.read(1), f.profile
    with rasterio.open(d / 'out' / 'ortho' / 'ortho.tif') as f:
        rgb = f.read()
    return dem, profile, rgb


def at(e, n):
    """東 e m・南西のすみから北 n m のセルの (行, 列)。"""
    return 29 - n, e


def expected(e, n):
    return 100 + 0.1 * (e + 0.5) + 0.5 * (n + 0.5)


def test_grid_is_north_up_in_the_given_crs(out):
    dem, profile, _ = out
    assert dem.shape == (30, 50)
    assert profile['crs'].to_epsg() == 6676
    assert (profile['transform'].c, profile['transform'].f) == (50000, -97970)


@pytest.mark.parametrize('e,n', [(2, 2), (2, 27), (19, 5), (20, 5), (38, 12)])
def test_elevation_of_each_cell_is_the_ground_there(out, e, n):
    assert out[0][at(e, n)] == pytest.approx(expected(e, n), abs=0.05)


def test_points_of_other_classes_do_not_raise_the_ground(out):
    assert out[0][at(32, 22)] == pytest.approx(expected(32, 22), abs=0.05)


def test_small_hole_in_the_ground_points_is_interpolated(out):
    assert out[0][at(12, 12)] == pytest.approx(expected(12, 12), abs=0.3)


def test_area_far_from_any_point_has_no_data(out):
    assert out[0][at(49, 15)] == 0


def test_photo_takes_the_colour_of_the_highest_point(out):
    rgb = out[2]
    assert list(rgb[:, at(32, 22)[0], 32]) == [0, 180, 0]     # 木の上は木の色
    assert list(rgb[:, at(5, 25)[0], 5]) == [200, 0, 0]       # 北は赤
    assert list(rgb[:, at(5, 3)[0], 5]) == [0, 0, 200]        # 南は青
