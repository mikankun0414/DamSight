# レビュー: 3D 操作の「遊び」削減と Shift+ドラッグ回転

対象: web/js/app.js 58-68, 1457-1462, 1505-1517 / web/index.html:156 / README.md:12-13 / web/vendor/OrbitControls.js
テスト: `python -m pytest tests/test_synthetic.py -q` → 4 passed

## 指摘

### 重大
なし。

### 中
なし。

### 軽微
1. **web/js/app.js:1508 (推測・未実機確認)**: macOS では Ctrl+左クリックが右クリック扱い (contextmenu、button=2 になることがある) となるため、README の「Ctrl+左ドラッグで回転」は Mac で動きがブラウザ依存。直し方案: README の Ctrl は「Windows」と注記するか、説明を Shift と右ドラッグに絞る。
2. **web/index.html:156 (確認済み・文言)**: #navhelp に「2本指: 拡大縮小・回転」などタッチの説明がない。PC 前提なら問題なし。直し方案: 必要ならタッチ向けに一言足す。
3. **web/js/app.js:1506 (確認済み・既存挙動)**: マルチタッチで pointerdown が 2 本目で上書きされ、1 本目の pointerup が誤判定され得る (2 本指操作後に指を離した位置が 4px 以内だと堰堤配置が発火する可能性。推測)。今回の変更由来ではない。直し方案: `e.isPrimary` を見るか、activePointer 数が 1 のときだけ判定。

## 問題なしの観点 (確認済み)
- enableDamping=false: OrbitControls.js:310/355/394 で damping 無効時は差分を即時反映し 0 にリセットするため、残り慣性は出ない。update() はアニメーションループ (app.js:1655) で毎フレーム呼ばれており問題なし。
- zoomToCursor=true との組合せ: 373/410 の cursor zoom は damping と独立。start リスナで target を画面中央の地面に移しても視線上の移動なので見た目は変わらず、ホイールのカーソルズームとも競合しない。
- Shift+左ドラッグ: mouseButtons.LEFT=PAN のとき OrbitControls.js:1259-1261 で shift/ctrl/meta なら ROTATE に切り替わる。文言「Shift+ドラッグ: 回転・傾き」と一致。
- pointerup のガード: Shift/Ctrl/Meta 押下時は堰堤配置・0次谷の点打ちが発火しない。0次谷描画中にも同じガードが効くので Shift で点を打つ操作は存在せず、競合なし。ピン (DOM 要素の onclick) は canvas 外なので影響なし。
- タッチ: ONE=PAN, TWO=DOLLY_ROTATE。タッチに修飾キーはないため新ガードの影響なし。
- README/コメント (app.js:61-63) と実装 (右・中ボタン=ROTATE) は一致。

## 未確認
- 実ブラウザでの操作感 (UNREVIEWED)。
