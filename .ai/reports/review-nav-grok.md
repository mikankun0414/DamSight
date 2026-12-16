# 3D操作レビュー（慣性なし・Shift回転・文言）

読み取りのみ。対象は `web/js/app.js`、`web/index.html`、`README.md`、`web/vendor/OrbitControls.js`、`work/nav_check.py`。画面のドラッグとホイールは操作していない（見た目は UNREVIEWED）。

`web/index.html` 9行の importmap で `three/addons/` は `./vendor/` に向く。アプリが読む OrbitControls は `web/vendor/OrbitControls.js`（確認済み）。

重大な指摘はない。

## 中

### 水平に近い視点では、ホイール拡大がカーソル位置を保持しない

- 場所: `web/js/app.js:60`（`maxPolarAngle = Math.PI * 0.49`）、`web/js/app.js:67`（`zoomToCursor = true`）、`web/js/app.js:1457-1462`（`start`）、`web/vendor/OrbitControls.js:26`（`_TILT_LIMIT = cos(70°)`）、`web/vendor/OrbitControls.js:411-480`、`web/vendor/OrbitControls.js:1327-1338`
- 何が起きるか: ホイールは先に `start` を出し、そのあとカーソル方向へカメラを動かす（1327-1338行、確認済み）。`start` は画面中央の視線と地形の交点へ `controls.target` を移す。交点が視線の上にあるあいだ、この移動だけでは向きは変わらない（`ray.setFromCamera(0, 0)`、確認済み）。その後の `zoomToCursor` は、視線が水平から約20°より浅いとき（`abs(up · forward) < cos(70°)`）は target を更新しない（470-474行、確認済み）。このアプリの `maxPolarAngle` は約88.2°なので、極角70°〜88.2°（地平線まであと約20°〜2°）ではその分岐に入る。次の `controls.update()`（`web/js/app.js:1655`、毎フレーム）が、動いたカメラから元の画面中央の地面を `lookAt` する。カーソル下の点は止まらない。
- `enableDamping = false` とは独立。このずれは減衰のオンオフでは消えない。
- 未確認: 画面でどれだけ滑って見えるか。
- 直し方の案: `maxPolarAngle` を `70 * Math.PI / 180` 以下にして、OrbitControls が target を更新する側に限る（地平線近くまで倒す操作はできなくなる）。または vendor の浅い角度の分岐でも、target をカメラ前方の距離 `newRadius` に置く（同ファイルの `screenSpacePanning === true` 側と同じ置き方）。地面に沿ったパン（`screenSpacePanning = false`）はそのままでよい。`start` リスナは外さなくてよい。

## 軽微

### 操作文言が実装と一部違う

- 場所: `web/index.html:156`、`README.md:12-13`、`web/js/app.js:61-65`、`web/vendor/OrbitControls.js:1237-1278`
- 確認済みの実装: 左ドラッグは移動。Shift / Ctrl / Meta + 左ドラッグは回転。右ドラッグと中ボタンは、修飾キーが無いときは回転。右または中ボタンに Shift / Ctrl / Meta を足すと移動に入れ替わる（1237-1278行）。ホイールは `zoomToCursor`（カーソル位置）。タッチは1本指が移動、2本指が拡大縮小と回転（`app.js:65`）。
- `#navhelp` の「Shift+ドラッグ: 回転・傾き」は左ボタンと書いていない。Shift+右ドラッグは実装では移動なので、ヘルプの読みと違う。ホイールは「拡大縮小」だけで、カーソル位置とは書いていない（README 12-13行は「マウスの位置へ」と書いてあり、実装と合う）。タッチの文言はヘルプに無い。
- `README.md:12-13` は右ドラッグと Ctrl+左ドラッグを書いており、その二つは実装と合う。中ボタンの回転は `app.js:62` のコメントと `app.js:64` の `MIDDLE: THREE.MOUSE.ROTATE` にあるが、README には無い（確認済み）。
- 未確認: 画面上のヘルプの折返しや、タッチ端末での表示。
- 直し方の案: `#navhelp` を「Shift+左ドラッグ: 回転・傾き / ホイール: カーソル位置へ拡大縮小」にする。右・中・Ctrl は README に残すなら、README 12行の括弧に「中ボタン」を足す。タッチ時だけ「1本指: 移動 / 2本指: 拡大縮小・回転」に変える。

### 修飾キーはボタンを離した瞬間だけ見ている

- 場所: `web/js/app.js:1507-1516`
- 確認済み: `pointerup` の時点で Shift / Ctrl / Meta が押されていれば、移動量に関係なく堰堤配置にも0次谷の打点にも進まない。移動が4pxを超えていれば、キーを先に離しても配置しない（`Math.hypot > 4` が先に return する）。
- 何が起きるか: 回転のつもりで Shift を押し、マウスをほとんど動かさないまま Shift だけ先に離してからボタンを離すと、従来どおり堰堤を置く、または線の点を打つ。
- 未確認: 実機でその順に指を離したときの発生頻度。
- 直し方の案: `pointerdown` の `shiftKey` / `ctrlKey` / `metaKey` を変数に残し、`pointerup` では「押したときか離したときのどちらか」で抑制する。

### 2本指の終わりに、間隔4px以下だとタップ扱いになり得る

- 場所: `web/js/app.js:1506-1516`
- 確認済み: `pointerdown` のたびに `down` を上書きする。タッチは Shift を付けないので、今回足した修飾キー判定はタッチを変えない。最後の `pointerup` は `e.button === 0` かつ移動4px以下なら配置か打点に進む。
- 何が起きるか: 2本目の指の位置が `down` になり、最後に離した指との距離が4px以下だと、ピンチや回転の終わりに堰堤を置く、または点を打つ。指の間隔が4pxより広ければこの経路には入らない。
- 未確認: 実機のタッチ。今回の変更で悪化はしない（コード上）。
- 直し方の案: `pointerup` で `e.pointerType === 'touch'` かつ OrbitControls の `state` が `NONE` でない、またはポインタ本数が2本だったジェスチャの終わりは配置しない。`down = null` を return の前に置く。

## 問題なし

- 残り慣性: 問題なし。`enableDamping = false`（`app.js:59`）のとき、`update` は回転差分とパン差分をその回で足したあとゼロにする（`OrbitControls.js:401-406`、確認済み）。vendor の初期値も `false`（84行）。毎フレームの `controls.update()`（`app.js:1655`）が差分を残して滑らせる経路は無い。画面での体感は未確認。
- `zoomToCursor` と減衰の組み合わせ: 問題なし（急な見下ろし）。ズーム倍率は1回の `update` で反映され `_scale` は 1 に戻る（`OrbitControls.js:501-502`）。減衰はズーム量を分割しない。極角70°よりカメラが上にあるときは、target を水平面との交点へ移す通常の zoomToCursor に入る（475-479行）。画面では未確認。
- `start` と `zoomToCursor` の順序: 問題なし（視線上にヒットするとき）。ホイールの `start` はズーム計算より前だが、画面中央のヒットは視線の上なので、ドルリー前のカメラ位置と向きは戻る（上記の幾何。ヒットしないときは target を変えない、`app.js:1461`）。画面では未確認。
- Shift+左ドラッグと堰堤配置: 問題なし。左は `PAN` で、Shift / Ctrl / Meta があると `ROTATE` になる（`OrbitControls.js:1259-1267`）。`pointerup` は同じ三つのキーで配置を止める（`app.js:1508`）。キーを押したままのクリックが堰堤にならない、という今回の目的はコード上満たしている。
- Shift+左ドラッグと0次谷の線: 問題なし（意図した抑制）。打点は `pointerup` の修飾キー判定より後（`app.js:1510-1512`）。Shift を押したままでは点は増えない。線を引いているあいだの状態文は `app.js:1494`。`#navhelp` は線を引いているあいだも「クリック: 堰堤を置く」のままなので、文言の指摘（軽微）に入れた。
- 右ドラッグ・中ボタン・Ctrl+左ドラッグ: 問題なし（回転そのもの）。修飾キーが無ければ右と中は回転、Ctrl+左は回転（1237-1278行）。`pointerup` は `e.button !== 0` で右と中のクリックを配置にしない（1508行）。
- タッチの通常操作: 問題なし（仕様の読み）。1本指は移動、2本指は拡大縮小と回転（`app.js:65`、`OrbitControls.js:1387-1408`）。1本指で4pxを超えて動かせば配置しない。実機は未確認。
- 矢印キー: 問題なし。`listenToKeyEvents` は `app.js` から呼んでいない（検索で0件）。OrbitControls の矢印パンは付いていない。Shift+上下は堰堤の移動だけ（`app.js:1642-1643`）。
- 中ボタンのドリー: 問題なし（この割り当てでは通らない）。`_handleMouseDownDolly` は `clientX` を縦座標にも渡している（`OrbitControls.js:694`）。中ボタンは `ROTATE` なのでこの関数は使わない。ホイールは `clientX, clientY`（761行）。

## テスト

`python -m pytest tests/test_synthetic.py -q` は成功（4 passed in 3.69s）。名前は `test_core_js`、`test_regress_js`、`test_variety_js`、`test_sources_js`。テスト本体は読んでいない。名前は計算・出典で、3D操作の名前は無い。操作が正しいことの証拠にはしていない。

`work/nav_check.py` は実行していない（Playwright と `http://127.0.0.1:8099/` が要る。依頼の確認コマンドは pytest のみ）。スクリプトの中身は読んだ。左ドラッグ・右ドラッグ・Ctrl+左・ホイール・ドラッグで堰堤が増えないこと、は書いてある。Shift+左ドラッグと、移動4px以下の Shift+クリックで堰堤を置かないことは無い。30行の `assert ... or True` は常に成功するので、回転前後の target の高さの検査にはなっていない（確認済み、この式だけ）。

## 確認していないこと

- ブラウザでの移動・回転・ホイール・堰堤配置・0次谷の打点・タッチ。見た目の滑りと引っかかりは UNREVIEWED。
- `work/nav_check.py` の実行結果。
