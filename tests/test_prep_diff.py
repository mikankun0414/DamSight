"""災害の前後の標高差のレイヤー (diff.png) の色のテスト。"""
import os
import sys

import numpy as np
import pytest

pytest.importorskip('rasterio')
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'tools'))
import prep_region  # noqa: E402


def color_for(change, surveyed=True, have_before=True):
    before = np.full((3, 3), 100.0 if have_before else 0.0)
    after = np.full((3, 3), 100.0 + change if surveyed else 0.0)
    hs = np.full((3, 3), 0.5)
    img = prep_region.diff_image(before, after, hs)
    assert img.shape == (3, 3, 3)
    return '#%02x%02x%02x' % tuple(np.round(img[1, 1] * 255).astype(int))


@pytest.mark.parametrize('change,color', [
    (-0.6, '#f4a582'), (-1.9, '#f4a582'),
    (-2.1, '#e0543a'), (-4.9, '#e0543a'),
    (-5.1, '#a50f15'), (-16.0, '#a50f15'),
    (0.6, '#9ecae1'), (1.9, '#9ecae1'),
    (2.1, '#4292c6'), (4.9, '#4292c6'),
    (5.1, '#08519c'), (10.0, '#08519c'),
])
def test_eroded_is_red_and_deposited_is_blue_by_depth(change, color):
    # 陰影 0.5 のとき、色に掛ける明るさは 0.6 + 0.4 × 0.5 = 0.8
    rgb = np.array([int(color[k:k + 2], 16) for k in (1, 3, 5)]) * 0.8
    got = color_for(change)
    assert [int(got[k:k + 2], 16) for k in (1, 3, 5)] == pytest.approx(rgb, abs=1)


@pytest.mark.parametrize('change', [-0.4, 0.0, 0.4])
def test_small_change_shows_plain_terrain(change):
    r, g, b = (color_for(change)[k:k + 2] for k in (1, 3, 5))
    assert r == g == b


def test_outside_the_after_survey_is_darker_than_unchanged_ground():
    outside, unchanged = color_for(0, surveyed=False), color_for(0)
    assert outside[1:3] == outside[3:5] == outside[5:7]
    assert int(outside[1:3], 16) < int(unchanged[1:3], 16)


def test_no_color_where_the_before_survey_has_no_data():
    got = color_for(0, have_before=False)
    assert got[1:3] == got[3:5] == got[5:7]
