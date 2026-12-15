"""答えが手計算で分かる人工地形 (V字谷) を作る。"""
import os, sys
import numpy as np
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'tools'))
from prep_region import write_dataset

CELL = 2.0
S = 0.10   # 河床勾配 (tan)
K = 0.5    # 谷の側壁勾配 (tan)
W, H = 201, 600


def main(outdir):
    rows, cols = np.mgrid[0:H, 0:W]
    cx = W // 2
    z = 500.0 - S * rows * CELL + K * np.abs(cols - cx) * CELL
    valid = np.ones_like(z, bool)
    write_dataset(outdir, z, valid, CELL, (0.0, 0.0), 'LOCAL',
                  {'synthetic': {'S': S, 'K': K, 'cx': cx}})


if __name__ == '__main__':
    main(sys.argv[1])
