# Goal
目的: 砂防堰堤の土砂捕捉シミュレーションを Web アプリで作る。まずレベル1 (計画堆砂勾配の幾何計算) のデモ。
完成条件:
- 実データ (浅間山 H30 LP) の 3D 地図上でクリックして堰堤を置くと、捕捉土砂量・概算堤体積・効率がすぐ出る
- 渓流沿いの最適位置探索 (上位3地点) が動く
- 人工 V 字谷のテストで理論値と5%以内で合う
変更しない対象: \\qnap5\Public\P20046_TN01_data (原本・読み取りのみ)。業務データ由来の派生物は git に入れない。
技術と検証方法: Python (rasterio/numpy) で前処理、three.js の静的 Web アプリ、計算は web/js/core.js。pytest + node:test、Playwright で画面確認。
次の段階: ライセンス・データ利用条件の確認 → iRIC (C:\Users\suzuk\iRIC_v4, Morpho2DH/Nays2DH) との連携 (レベル3)。
