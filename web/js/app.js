// DamSight 画面 (three.js)
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import {
  makeContext, setChannelThreshold, evalDam, wingFill, searchProtect, snapToChannel, channelProfile, mainDonor, heightLimit,
  scanChannel, pickBest, usableResult, catchmentSources, sourceShares, flowPathTo, SOURCE_CLASSES, sectionName,
  outflowVolume, fillTable, fillParam, fillSurface, validateDamParams, validateOutflow,
  damWall, routePlan, sampleZ, DEFAULTS, OUTFLOW_DEFAULTS, zeroCandidates, withZeroLines, rasterLine,
} from './core.js';

const $ = (id) => document.getElementById(id);
const fmt = (v, d = 0) => v.toLocaleString('ja-JP', { maximumFractionDigits: d, minimumFractionDigits: d });
const fmtV = (v) => (!Number.isFinite(v) ? '—' : v >= 1e5 ? fmt(v / 1e4, 1) + ' 万m³' : fmt(v) + ' m³');
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
// 型式の選び方 (画面の選択肢) ↔ 計算の型式と見た目
const TYPE_OPTS = {
  closed: { damType: 'closed', look: 'solid', name: '不透過型', short: '不透過' },
  partial: { damType: 'partial', look: 'slit', name: '部分透過型', short: '部分透過' },
  open: { damType: 'open', look: 'steel', name: '透過型 (鋼製)', short: '透過 鋼製' },
  slit: { damType: 'open', look: 'slit', name: '透過型 (スリット)', short: '透過 スリット' },
};
const typeKey = (p) => (p.damType === 'open' ? (p.look === 'slit' ? 'slit' : 'open') : p.damType);
const typeName = (p) => TYPE_OPTS[typeKey(p)].name;
const P1 = 0.35; // たまる様子のスライダーのうち「ふだんの土砂」に使う割合 (不透過型・部分透過型で除石なし)
const LEAD = 0.18; // 各段階のはじめのうち、土砂が出どころから流れてくる途中 (まだたまらない) の割合

const LAYERS = {
  ortho: { label: '航空写真', file: 'ortho.jpg' },
  hillshade: { label: '陰影', file: 'hillshade.png' },
  diff: {
    label: '削れた / たまった', file: 'diff.png',
    legend: [['#a50f15', '5 m 以上 削れた'], ['#e0543a', '2〜5 m 削れた'], ['#f4a582', '0.5〜2 m 削れた'], ['#9ecae1', '0.5〜2 m たまった'], ['#4292c6', '2〜5 m たまった'], ['#08519c', '5 m 以上 たまった']],
    note: '災害の後の測量 − 前の測量です (計算には使いません)。暗い所は後の測量が無い範囲。工事や建物の変化にも色が付きます。',
  },
  slope: {
    label: '勾配区分', file: 'slope.png',
    legend: [['#bfd9f2', '2°未満 掃流区間'], ['#8ccc73', '2〜10° 堆積区間'], ['#cce066', '10〜15° 流下区間'], ['#facc4d', '15〜20° 発生・流下区間'], ['#f28c40', '20〜30° 発生区間'], ['#d94033', '30°以上 急斜面']],
    note: '区間の名前は渓床 (谷底) の勾配についての指針 図-2 の目安です。',
  },
  spi: { label: 'SPI (削る力)', file: 'spi.png', bar: ['#f2f2e6', '#fad966', '#e66626', '#80001a'], ends: ['小', '大 (侵食しやすい)'] },
  twi: { label: 'TWI (湿りやすさ)', file: 'twi.png', bar: ['#f5f0d9', '#8cccd9', '#0d3399'], ends: ['乾きやすい', '湿りやすい (崩壊起点候補)'] },
};

const S = {
  ctx: null, meta: null, ds: null,
  layer: 'ortho', textures: {},
  dams: [], active: null, nextId: 1,
  scan: null, best: [], scanGen: 0, scanning: false,
  formErrors: [],
  series: false, plan: null, // 残した堰堤もまとめて 1 つの計画として計算するか
  // 足した 0次谷 (地図の上の場所。どの堰堤の計算にも、その集水域に入る分だけ入る)。
  // [{ kind: 'cand' (候補。id = 出口のセル) | 'draw' (引いた線), id, cells }]。zVer は変えるたびに 1 増やす
  zLines: [], zVer: 0,
  // 家を守れる場所の探索: home = 家に近い渓流のセル、slide = 崩れそうな所のセル、prot = 結果
  home: -1, slide: -1, pickMode: null, prot: null, protGen: 0, protBusy: false, protMsg: '',
};

// ------------------------------------------------------------------ 3D 基本
const canvas = $('three');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xcfdbe3);
const camera = new THREE.PerspectiveCamera(45, 1, 5, 50000);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = false; // 慣性 (遊び) なし: 止めたらすぐ止まる
controls.maxPolarAngle = Math.PI * 0.49;
// 操作: 左ドラッグで移動 (地面をつかんで動かす)、
// Shift + 左ドラッグ (または右ドラッグ・中ボタン・Ctrl + 左ドラッグ) で回転・傾き、ホイールでマウスの位置へ拡大縮小。
// スマホ・タブレット: 1 本指で移動、2 本指でつまんで拡大縮小・回転
controls.mouseButtons = { LEFT: THREE.MOUSE.PAN, MIDDLE: THREE.MOUSE.ROTATE, RIGHT: THREE.MOUSE.ROTATE };
controls.touches = { ONE: THREE.TOUCH.PAN, TWO: THREE.TOUCH.DOLLY_ROTATE };
controls.screenSpacePanning = false; // 移動は地面に沿って (上下に動かない)
controls.zoomToCursor = true;
controls.zoomSpeed = 1.5;
scene.add(new THREE.HemisphereLight(0xffffff, 0x667788, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.4);
sun.position.set(-1, 2, -1);
scene.add(sun);
const world = new THREE.Group(); // 高さ強調はこのグループの scale.y で行う
scene.add(world);
let terrain = null, streams = null;
let srcOverlay = null, srcTex = null, srcKey = '', pathLine = null;

function resize() {
  const v = $('view');
  renderer.setSize(v.clientWidth, v.clientHeight, false);
  camera.aspect = v.clientWidth / v.clientHeight;
  camera.updateProjectionMatrix();
  if (S.scan) drawChart();
}
window.addEventListener('resize', resize);

// セル番号 ↔ 3D 座標。表示だけはデータの無いセル (NaN) を最低標高で埋めた S.zd を使う (計算は S.ctx.z)
function cellXYZ(i, dz = 0) {
  const { W, cell } = S.ctx;
  const c = i % W, r = (i / W) | 0;
  return new THREE.Vector3(c * cell, (S.zd[i] - S.meta.zmin) + dz, r * cell);
}

// ------------------------------------------------------------------ 読み込み
async function loadIndex() {
  const idx = await (await fetch('data/index.json')).json();
  const sel = $('dataset');
  sel.replaceChildren(...idx.map((d) => { const o = document.createElement('option'); o.value = d.name; o.textContent = d.title; return o; }));
  sel.onchange = () => loadDataset(sel.value);
  await loadDataset(idx[0].name);
}

async function loadDataset(name) {
  $('loading').hidden = false;
  const base = `data/${name}/`;
  const meta = await (await fetch(base + 'meta.json')).json();
  const bin = async (f, T) => new T(await (await fetch(base + f)).arrayBuffer());
  const [z, rec, acc] = await Promise.all([bin('z.f32', Float32Array), bin('rec.i32', Int32Array), bin('acc.f32', Float32Array)]);
  // 計算ではデータの無いセル (NaN) をそのまま扱う (範囲の端として印が付く)。表示用だけ埋めた写しを作る
  const zd = Float32Array.from(z, (v) => (v === v ? v : meta.zmin));
  if (S.ctx) { clearDams(); clearProtect(); } S.zLines = []; S.zVer++;
  S.meta = meta; S.ds = name; S.zd = zd;
  S.ctx = makeContext(meta, z, rec, acc);
  for (const t of Object.values(S.textures)) t.dispose();
  S.textures = {};
  const loader = new THREE.TextureLoader();
  await Promise.all(meta.layers.map((k) => new Promise((ok) => loader.load(base + LAYERS[k].file, (t) => {
    t.colorSpace = THREE.SRGBColorSpace;
    t.anisotropy = renderer.capabilities.getMaxAnisotropy();
    S.textures[k] = t; ok();
  }))));
  if (!meta.layers.includes(S.layer)) S.layer = meta.layers[0];
  buildTerrain();
  updateChannels();
  buildLayerButtons();
  $('dsinfo').innerHTML = `${meta.width * meta.cell / 1000} km × ${meta.height * meta.cell / 1000} km / ${meta.cell} m メッシュ / ${esc(meta.crs)}<br>標高 ${fmt(meta.zmin)}〜${fmt(meta.zmax)} m${meta.source ? '<br>出典: ' + esc(meta.source) : ''}`;
  // カメラを全体が見える位置へ
  const w = meta.width * meta.cell, h = meta.height * meta.cell;
  controls.target.set(w / 2, (meta.zmax - meta.zmin) * 0.3, h / 2);
  camera.position.set(w / 2, Math.max(w, h) * 0.75, h * 1.25);
  controls.update();
  $('loading').hidden = true;
  resize();
}

// 地形は大きいと間引いて表示する (2 m → 4 m)。堰堤のまわりだけは元の細かさの地形 (パッチ) を重ね、
// 間引いた地形はそこに穴をあける (シェーダーで描かない)。堆砂・堤体と地面の高さがずれて浮いて見えないように。
const MAX_HOLES = 16;
const holeRects = Array.from({ length: MAX_HOLES }, () => new THREE.Vector4(0, 0, -1, -1));
function withHoles(mat) {
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uHoles = { value: holeRects };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec2 vHoleXZ;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvHoleXZ = position.xz;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', `#include <common>\nvarying vec2 vHoleXZ;\nuniform vec4 uHoles[${MAX_HOLES}];`)
      .replace('void main() {', `void main() {\n  for (int k = 0; k < ${MAX_HOLES}; k++) { vec4 h = uHoles[k]; if (vHoleXZ.x > h.x && vHoleXZ.x < h.z && vHoleXZ.y > h.y && vHoleXZ.y < h.w) discard; }`);
  };
  mat.customProgramCacheKey = () => 'holes';
  return mat;
}
const overlayMat = (map) => new THREE.MeshBasicMaterial({
  map, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4,
});
let patches = [], patchMat = null, patchOverMat = null;

function buildTerrain() {
  if (terrain) { world.remove(terrain); terrain.geometry.dispose(); terrain.material.dispose(); }
  const { W, H, cell } = S.ctx;
  const z = S.zd;
  const step = W * H > 1.5e6 ? 2 : 1; // 表示用に間引く (計算は元の解像度)
  const nx = Math.floor((W - 1) / step) + 1, ny = Math.floor((H - 1) / step) + 1;
  S.tg = { step, nx, ny };
  const pos = new Float32Array(nx * ny * 3), uv = new Float32Array(nx * ny * 2);
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const c = i * step, r = j * step, k = j * nx + i;
      pos[k * 3] = c * cell; pos[k * 3 + 1] = z[r * W + c] - S.meta.zmin; pos[k * 3 + 2] = r * cell;
      uv[k * 2] = (c + 0.5) / W; uv[k * 2 + 1] = 1 - (r + 0.5) / H;
    }
  }
  const idx = new Uint32Array((nx - 1) * (ny - 1) * 6);
  let t = 0;
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c2 = a + nx, d = c2 + 1;
      idx[t++] = a; idx[t++] = c2; idx[t++] = b;
      idx[t++] = b; idx[t++] = c2; idx[t++] = d;
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  g.setIndex(new THREE.BufferAttribute(idx, 1));
  g.computeVertexNormals();
  terrain = new THREE.Mesh(g, withHoles(new THREE.MeshLambertMaterial({ map: S.textures[S.layer] })));
  world.add(terrain);
  // 土砂の出どころ用の重ね表示 (同じ形状に半透明の色を貼る)
  if (srcOverlay) { world.remove(srcOverlay); srcOverlay.material.dispose(); srcTex.dispose(); }
  srcTex = new THREE.DataTexture(new Uint8Array(W * H * 4), W, H, THREE.RGBAFormat);
  srcTex.colorSpace = THREE.SRGBColorSpace;
  srcOverlay = new THREE.Mesh(g, withHoles(overlayMat(srcTex)));
  srcOverlay.visible = false; srcKey = '';
  world.add(srcOverlay);
  // 細かい地形のパッチ用 (穴をあけない材質)
  if (patchMat) { patchMat.dispose(); patchOverMat.dispose(); }
  patchMat = new THREE.MeshLambertMaterial({ map: S.textures[S.layer] });
  patchOverMat = overlayMat(srcTex);
  clearPatches();
}

function clearPatches() {
  for (const p of patches) { world.remove(p.mesh); world.remove(p.over); p.mesh.geometry.dispose(); }
  patches = [];
  for (const h of holeRects) h.set(0, 0, -1, -1);
}

/** 堰堤のまわり (堆砂の範囲と堤体) を元の細かさの地形で描き直す */
function updatePatches() {
  clearPatches();
  if (!S.ctx || S.tg.step === 1) return;
  const { W, H, cell } = S.ctx;
  const { step, nx, ny } = S.tg;
  const cMax = (nx - 1) * step, rMax = (ny - 1) * step;
  // 堰堤ごとの範囲 (セル番号の長方形)
  let rects = [];
  for (const d of S.dams) {
    if (!d.result) continue;
    let c0 = Infinity, c1 = -1, r0 = Infinity, r1 = -1;
    const add = (c, r) => { if (c < c0) c0 = c; if (c > c1) c1 = c; if (r < r0) r0 = r; if (r > r1) r1 = r; };
    if (d.result.cells) for (const i of d.result.cells) add(i % W, (i / W) | 0);
    add(d.idx % W, (d.idx / W) | 0);
    if (d.body) {
      const bb = new THREE.Box3().setFromObject(d.body);
      add(Math.floor(bb.min.x / cell), Math.floor(bb.min.z / cell));
      add(Math.ceil(bb.max.x / cell), Math.ceil(bb.max.z / cell));
    }
    const m = 3; // 少し広めに
    rects.push([Math.max(0, c0 - m), Math.min(cMax, c1 + m), Math.max(0, r0 - m), Math.min(rMax, r1 + m)]);
  }
  // 重なる長方形はまとめる (同じ所を 2 枚で描かない)
  for (let again = true; again;) {
    again = false;
    for (let a = 0; a < rects.length && !again; a++) {
      for (let b = a + 1; b < rects.length; b++) {
        const A = rects[a], B = rects[b];
        if (A[0] <= B[1] + 1 && B[0] <= A[1] + 1 && A[2] <= B[3] + 1 && B[2] <= A[3] + 1) {
          rects[a] = [Math.min(A[0], B[0]), Math.max(A[1], B[1]), Math.min(A[2], B[2]), Math.max(A[3], B[3])];
          rects.splice(b, 1); again = true; break;
        }
      }
    }
  }
  rects = rects.slice(0, MAX_HOLES);
  const z = S.zd, zmin = S.meta.zmin;
  const tn = terrain.geometry.getAttribute('normal');
  const zAt = (c, r) => z[r * W + c] - zmin;
  rects.forEach(([a0, a1, b0, b1], k) => {
    // 間引いた地形の頂点 (step の倍数) にそろえる
    const c0 = Math.floor(a0 / step) * step, c1 = Math.min(cMax, Math.ceil(a1 / step) * step);
    const r0 = Math.floor(b0 / step) * step, r1 = Math.min(rMax, Math.ceil(b1 / step) * step);
    if (c1 <= c0 || r1 <= r0) return;
    const mx = c1 - c0 + 1, my = r1 - r0 + 1;
    const pos = new Float32Array(mx * my * 3), uv = new Float32Array(mx * my * 2);
    const edgeN = [];
    for (let j = 0; j < my; j++) {
      for (let i = 0; i < mx; i++) {
        const c = c0 + i, r = r0 + j, q = j * mx + i;
        let y = zAt(c, r);
        const eRow = j === 0 || j === my - 1, eCol = i === 0 || i === mx - 1;
        // 縁の点は、間引いた地形の辺 (となりの 2 点を結ぶ直線) の上にそろえる → すき間ができない
        if (eRow && c % step) y = 0.5 * (zAt(c - 1, r) + zAt(c + 1, r));
        else if (eCol && r % step) y = 0.5 * (zAt(c, r - 1) + zAt(c, r + 1));
        if (eRow || eCol) edgeN.push(q, c, r);
        pos[q * 3] = c * cell; pos[q * 3 + 1] = y; pos[q * 3 + 2] = r * cell;
        uv[q * 2] = (c + 0.5) / W; uv[q * 2 + 1] = 1 - (r + 0.5) / H;
      }
    }
    const idx = new Uint32Array((mx - 1) * (my - 1) * 6);
    let t = 0;
    for (let j = 0; j < my - 1; j++) {
      for (let i = 0; i < mx - 1; i++) {
        const a = j * mx + i, b = a + 1, c2 = a + mx, d = c2 + 1;
        idx[t++] = a; idx[t++] = c2; idx[t++] = b;
        idx[t++] = b; idx[t++] = c2; idx[t++] = d;
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.computeVertexNormals();
    // 縁の法線は間引いた地形と同じにする (陰の境目が見えないように)
    const nn = g.getAttribute('normal'), v = new THREE.Vector3(), v2 = new THREE.Vector3();
    const coarseN = (c, r) => v2.fromBufferAttribute(tn, (r / step) * nx + c / step);
    for (let e = 0; e < edgeN.length; e += 3) {
      const q = edgeN[e], c = edgeN[e + 1], r = edgeN[e + 2];
      if (c % step === 0 && r % step === 0) v.copy(coarseN(c, r));
      else if (c % step) v.copy(coarseN(c - 1, r)).add(coarseN(c + 1, r)).normalize();
      else v.copy(coarseN(c, r - 1)).add(coarseN(c, r + 1)).normalize();
      nn.setXYZ(q, v.x, v.y, v.z);
    }
    const mesh = new THREE.Mesh(g, patchMat), over = new THREE.Mesh(g, patchOverMat);
    over.visible = srcOverlay.visible;
    world.add(mesh); world.add(over);
    patches.push({ mesh, over });
    const eps = 0.01;
    holeRects[k].set(c0 * cell + eps, r0 * cell + eps, c1 * cell - eps, r1 * cell - eps);
  });
}

function setLayer(k) {
  S.layer = k;
  for (const m of [terrain.material, patchMat]) { m.map = S.textures[k]; m.needsUpdate = true; }
  buildLayerButtons();
}

function buildLayerButtons() {
  $('layers').innerHTML = '';
  for (const k of S.meta.layers) {
    const b = document.createElement('button');
    b.textContent = LAYERS[k].label;
    b.className = k === S.layer ? 'on' : '';
    b.onclick = () => setLayer(k);
    $('layers').appendChild(b);
  }
  const L = LAYERS[S.layer];
  let html = '';
  if (L.legend) html = L.legend.map(([c, t]) => `<span><i style="background:${c}"></i>${t}</span>`).join('');
  if (L.bar) html = `<div class="bar" style="background:linear-gradient(90deg,${L.bar.join(',')})"></div><div class="ends"><span>${L.ends[0]}</span><span>${L.ends[1]}</span></div>`;
  if (L.note) html += `<div class="help">${L.note}</div>`;
  $('legend').innerHTML = html;
}

function updateChannels() {
  const km2 = +$('chThr').value;
  $('chThrV').textContent = km2.toFixed(3) + ' km²';
  setChannelThreshold(S.ctx, km2 * 1e6);
  if (streams) { world.remove(streams); streams.geometry.dispose(); }
  const { n, isCh, rec, acc, cell } = S.ctx;
  const seg = [], col = [];
  let maxA = 0; for (let i = 0; i < n; i++) if (isCh[i] && acc[i] > maxA) maxA = acc[i];
  const lo = Math.log(km2 * 1e6 / cell / cell), hi = Math.log(maxA);
  for (let i = 0; i < n; i++) {
    if (!isCh[i] || rec[i] < 0) continue;
    const a = cellXYZ(i, 1.2), b = cellXYZ(rec[i], 1.2);
    seg.push(a.x, a.y, a.z, b.x, b.y, b.z);
    const t = Math.min(1, (Math.log(acc[i]) - lo) / (hi - lo + 1e-9));
    const c = new THREE.Color().setHSL(0.58, 0.9, 0.62 - 0.32 * t);
    col.push(c.r, c.g, c.b, c.r, c.g, c.b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(seg, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  streams = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true }));
  world.add(streams);
  // しきい値が変わると計算も変わる
  if (S.dams.length) refresh();
  invalidateScan();
  renderPanel();
}

// ------------------------------------------------------------------ 堰堤
function params() {
  const t = TYPE_OPTS[$('pType').value] || TYPE_OPTS.closed;
  return {
    height: +$('pH').value, ratio: +$('pRatio').value,
    damType: t.damType, look: t.look, removal: $('pRem').checked, normalRatio: +$('pNorm').value,
    permHeight: +$('pPerm').value,
    slopeWindow: +$('pWin').value, crestWidth: +$('pB').value,
    upSlope: +$('pUp').value, downSlope: +$('pDn').value,
    notchWidth: +$('pNw').value, notchDepth: +$('pNd').value,
  };
}

function outParams() {
  return {
    rain24: +$('oRain').value, bdMode: $('oBdMode').value, bedWidth: +$('oBd').value, bedDepth: +$('oDe').value,
    slideMode: $('oSlMode').value, zeroWidth: +$('oZb').value, zeroDepth: +$('oZd').value,
    slideSurvey: +$('oSv').value, baseMin: $('oMin').checked,
    slopeOn: $('oSlope').checked, slopeTarget: $('oSlT').value, slopeRatio: +$('oSlR').value / 100,
    slopeDepth: +$('oSlD').value, slopeOut: +$('oSlO').value,
    voids: +$('oKv').value, phi: +$('oPhi').value, sigma: +$('oSig').value, rho: +$('oRho').value, cStar: +$('oCs').value,
  };
}

/** 入力欄の値を確かめる。おかしければ一覧を出し、計算・探索・CSV を止める */
function checkForm() {
  const e = [...validateDamParams({ ...DEFAULTS, ...params() }), ...validateOutflow({ ...OUTFLOW_DEFAULTS, ...outParams() })];
  if (!(+$('pEvery').value >= 2)) e.push('探索の間隔は 2 m 以上');
  S.formErrors = e;
  const box = $('errBox');
  box.hidden = !e.length;
  box.innerHTML = e.length ? '<b>入力を確認してください (この値では計算しません)</b><ul>' + e.map((t) => `<li>${esc(t)}</li>`).join('') + '</ul>' : '';
  $('bScan').disabled = !!e.length || S.scanning;
  $('bCsv').disabled = !!e.length;
  return !e.length;
}

// 集水域の解析は位置・渓流の基準・0次谷の面積が同じなら使い回す (足した 0次谷は入れない、もとの出どころ)
function getBase(d) {
  const op = { ...OUTFLOW_DEFAULTS, ...(d.outParams || {}) };
  const za = op.zeroArea, zm = op.zeroMode || 'head';
  // 出発点は堰堤のセルと堤軸のうち谷の中のセル (平らな谷底では平行な流れ筋も堤軸で受ける)
  const roots = d.result ? d.result.axisCells : [];
  const key = d.idx + ':' + S.ctx.chThreshold + ':' + za + ':' + zm + ':' + roots.length + ':' + (roots[0] ?? '') + ':' + (roots[roots.length - 1] ?? '');
  if (d.baseKey !== key) { d.srcBase = catchmentSources(S.ctx, d.idx, { zeroArea: za, zeroMode: zm, roots }); d.baseKey = key; }
  // 候補は堤軸 (高さ) にはほとんどよらないので、位置・渓流の基準・数え方が変わったときだけ作り直す
  const zk = d.idx + ':' + S.ctx.chThreshold + ':' + za + ':' + zm;
  if (d.zcKey !== zk) { d.zcKey = zk; d.zc = null; }
  return d.srcBase;
}

/** 流出土砂量の計算に使う出どころ (もとの出どころに、足した 0次谷を入れたもの) */
function getSources(d) {
  getBase(d);
  const lines = zeroLinesOf(d);
  const fk = d.baseKey + '|' + S.zVer;
  if (d.srcKey !== fk) { d.src = lines.length ? withZeroLines(S.ctx, d.srcBase, lines) : d.srcBase; d.srcKey = fk; }
  return d.src;
}

/** 0次谷の候補 (渓流の横から入る浅い谷)。集水域が同じなら使い回す */
function getCands(d) {
  const base = getBase(d);
  if (!d.zc) d.zc = zeroCandidates(S.ctx, base);
  return d.zc;
}

/** 足す 0次谷の線 (選んだ候補と、自分で引いた線)。集水域の外のセルは withZeroLines が数えない */
function zeroLinesOf() {
  return S.zLines.map((l) => ({ cells: l.cells, kind: l.kind }));
}
const candOn = (c) => S.zLines.some((l) => l.kind === 'cand' && l.id === c.id);

/** 足す 0次谷を変えたら、すべての堰堤の流出土砂量から計算し直す (まとめて計算では上流・下流とも。堆砂の範囲は変わらない) */
function zeroChanged() {
  S.zVer++;
  stopPlay();
  for (const d of S.dams) if (d.result) d.out = outflowVolume(getSources(d), d.result.i0, d.outParams);
  routeAll();
  for (const x of S.dams) updateFill(x);
  updateSources();
  renderPanel();
}
function toggleCand(c) {
  const k = S.zLines.findIndex((l) => l.kind === 'cand' && l.id === c.id);
  if (k >= 0) S.zLines.splice(k, 1); else S.zLines.push({ kind: 'cand', id: c.id, cells: c.cells });
  zeroChanged();
}

function clearDams() {
  endDraw(false);
  stopPlay();
  for (const d of S.dams) disposeDam(d);
  S.dams = []; S.active = null; S.plan = null;
  disposeSourceLines(); srcLabels = [];
  clearPatches();
  invalidateScan();
  renderPanel();
}

function disposeObj(o) {
  if (!o) return;
  world.remove(o);
  o.traverse((m) => { if (m.geometry) m.geometry.dispose(); if (m.material) m.material.dispose(); });
}

function disposeDam(d) {
  for (const k of ['deposit', 'body', 'fill', 'normal']) { disposeObj(d[k]); d[k] = null; }
}

/** 編集中の堰堤を地点 idx へ置く (比較に残した堰堤は動かさず、編集中の堰堤を 1 つだけ使う) */
function placeDam(idx) {
  if (!checkForm()) return;
  stopPlay();
  let d = S.active;
  if (!d || d.kept) {
    d = S.dams.find((x) => !x.kept);
    if (!d) { d = { id: S.nextId++, idx, kept: false }; S.dams.push(d); }
    S.active = d;
  }
  d.idx = idx;
  d.params = params(); d.outParams = outParams();
  refresh(d);
  renderPanel();
  if (S.scan) drawChart();
}

/**
 * 計算し直して表示を作り直す。changed を渡したときはその堰堤だけ (まとめて計算しないとき)。
 * まとめて計算するとき (S.series) は、ほかの堰堤の堤体が堆砂を止めるので全部を計算し直す。
 */
function refresh(changed = null) {
  const list = S.series || !changed ? S.dams : [changed];
  if (S.series) for (const d of S.dams) d.wall = damWall(S.ctx, d.idx, d.params);
  for (const d of list) recompute(d);
  routeAll();
  for (const d of S.dams) updateFill(d);
  updatePatches();
  if (S.active) updateSources();
}

/** 堰堤 d を計算し直す (条件は d.params / d.outParams) */
function recompute(d) {
  const barriers = S.series ? S.dams.filter((x) => x !== d && x.wall).map((x) => x.wall) : null;
  const p = { ...d.params, barriers };
  d.result = evalDam(S.ctx, d.idx, p);
  d.wing = wingFill(S.ctx, d.idx, p, d.result);
  d.out = outflowVolume(getSources(d), d.result.i0, d.outParams);
  d.table = fillTable(S.ctx, d.idx, p, 24, 'debris');
  // 不透過型・部分透過型 (除石なし): ふだんの土砂が先にたまる。その表も作る
  d.ntable = d.result.damType !== 'open' && !d.result.removal ? fillTable(S.ctx, d.idx, p, 16, 'normal') : null;
  d.barriers = barriers;
  disposeDam(d);
  d.deposit = buildDeposit(d.result.cells, d.result.depths, { ghost: true, dam: d.idx, damDepth: d.result.height, axis: d.result.axis });
  d.body = buildDamBody(d.result, d.params);
  for (const m of [d.deposit, d.body]) if (m) world.add(m);
}

const outV = (d) => (d.out && !d.out.error ? d.out.V : 0);
/** この堰堤に来る量 (まとめて計算するときは上流の堰堤でとめた分を引いた量) */
const inflowOf = (d) => (d.flow ? d.flow.inflow : outV(d));

/** 上流→下流に土砂を流して、来る量・とめる量・下流へ出る量を決める */
function routeAll() {
  const ds = S.dams.filter((d) => d.result);
  if (S.series && ds.length) {
    S.plan = routePlan(S.ctx, ds.map((d) => ({ idx: d.idx, cells: d.result.axisCells, Vout: outV(d), Vtrap: d.result.Vtrap })));
    ds.forEach((d, k) => { d.flow = S.plan.per[k]; });
    S.plan.dams = ds;
  } else {
    S.plan = null;
    for (const d of ds) {
      const V = outV(d), cap = Math.min(V, d.result.Vtrap);
      d.flow = { inflow: V, captured: cap, passed: V - cap, upCaptured: 0, down: -1 };
    }
  }
}

/**
 * スライダーの位置 → { phase: 'normal' (ふだんの土砂) / 'debris' (大雨の土石流),
 *   normal: ふだんの土砂の進み 0〜1 (無ければ null), debris: 土石流の進み 0〜1 }
 * どちらの段階も、はじめの LEAD の間は土砂が出どころから流れてくる途中で、まだたまらない
 */
const ramp = (x) => Math.max(0, Math.min(1, (x - LEAD) / (1 - LEAD)));
function stageOf(d, prog) {
  if (!d.ntable) return { phase: 'debris', normal: null, debris: ramp(prog) };
  if (prog < P1) return { phase: 'normal', normal: ramp(prog / P1), debris: 0 };
  return { phase: 'debris', normal: 1, debris: ramp((prog - P1) / (1 - P1)) };
}

/** 土石流の段階でたまる量: この堰堤でとまる量 (来る量と容量の小さいほう) を、進みに合わせて */
const debrisVin = (d, debris) => Math.min(inflowOf(d), d.result.Vtrap) * debris;

/** スライダーの横の % と、その下の説明 */
function progText(d) {
  const prog = +$('prog').value / 100;
  const short = Math.round(prog * 100) + '%';
  if (!d || !d.result) return [short, ''];
  const r = d.result, st = stageOf(d, prog);
  if (st.phase === 'normal') {
    return [short, st.normal > 0
      ? `① ふだんの土砂 (灰色) が何年もかけて上流から運ばれてきて、谷底をおおいながら堰堤に着き、堰堤の前から下からたまる … 平常時堆砂面までの ${fmt(st.normal * 100)}% (${fmtV(r.Vnormal * st.normal)})`
      : '① ふだんの土砂 (灰色) が、何年もかけて上流の谷底から運ばれてくる …'];
  }
  const n = d.ntable ? '② ' : '';
  const rain = `大雨 (24時間で ${fmt((d.outParams || OUTFLOW_DEFAULTS).rain24)} mm)`;
  const Vin = debrisVin(d, st.debris), V = inflowOf(d);
  if (st.debris >= 1 && V > r.Vtrap && r.Vtrap > 0) return [short, `${n}満砂。とめるのは ${fmtV(r.Vtrap)}、あふれた ${fmtV(V - r.Vtrap)} は下流へ`];
  if (st.debris <= 0) return [short, `${n}${rain}。土がゆるんで土石流が起き、上流の出どころ (けずられる谷底・谷の奥) から土砂が流れ出す …`];
  const on = d.ntable ? (r.damType === 'partial' ? 'ふだんの土砂の上に' : '平常時堆砂面の上に') : '';
  return [short, `${n}${rain}の土石流の土砂 (だいだい色) が上流から流れてきて、${on}谷底をおおいながら堰堤に着き、堰堤の前から下からたまる … ${fmtV(Vin)}`
    + (V > 0 ? ` / とまる量 ${fmtV(Math.min(V, r.Vtrap))}` : '')];
}
function showProg(d) { const [a, b] = progText(d); $('progV').textContent = a; $('progHelp').textContent = b; }

// たまる様子: ふだんの土砂 (灰色) → 土石流の土砂 (だいだい色) の順に。どちらも上流から流れてきて谷底をうすくおおい、堰堤の前から下からたまる
function updateFill(d) {
  for (const k of ['fill', 'normal']) { disposeObj(d[k]); d[k] = null; }
  if (!d.result) return;
  const r = d.result;
  const prog = d === S.active ? +$('prog').value / 100 : 1;
  const st = stageOf(d, prog);
  const anchorDepth = r.nAnchor - r.zb; // 平常時堆砂面の、堰堤の位置での厚さ
  if (st.normal !== null && st.normal > 1e-3 && r.Vnormal > 0) {
    let cells = r.normalCells, depths = r.normalDepths, dd = anchorDepth;
    if (st.normal < 1) {
      const t = fillParam(d.ntable, r.Vnormal * st.normal);
      const f = fillSurface(S.ctx, d.idx, { ...d.params, barriers: d.barriers }, 'normal', t);
      cells = f.cells; depths = f.depths; dd = f.anchor - r.zb;
    }
    d.normal = buildDeposit(cells, depths, { color: [0.55, 0.52, 0.48], dam: d.idx, damDepth: dd, opacity: 1, axis: r.axis });
    if (d.normal) world.add(d.normal);
  }
  const Vin = debrisVin(d, st.debris);
  const full = r.Vtrap > 0 && Vin >= r.Vtrap * 0.999;
  if (d.deposit) d.deposit.visible = !full;
  if (!(Vin > 0) || !(r.Vtrap > 0)) return;
  let cells, depths, damDepth = r.height;
  if (full) { cells = r.cells; depths = r.depths; } else {
    const t = fillParam(d.table, Vin);
    if (t <= 1e-3) return;
    const f = fillSurface(S.ctx, d.idx, { ...d.params, barriers: d.barriers }, d.table.mode, t);
    cells = f.cells; depths = f.depths;
    damDepth = f.anchor - r.zb;
  }
  d.fill = buildDeposit(cells, depths, { dmax: r.maxDepth, dam: d.idx, damDepth, axis: r.axis });
  if (d.fill) world.add(d.fill);
}

// ------------------------------------------------------------------ 土砂の出どころ
// 流出土砂量の計算に使う出どころ (地図の色と表の色見本)。other = 集水域のそのほか (うすく)
const SRC_COLORS = { other: [255, 255, 255], bed: [214, 96, 26], zero: [142, 68, 173], head: [186, 140, 214], added: [255, 196, 0], cand: [255, 226, 90], slope: [240, 150, 110] };
const SRC_ALPHA = { other: 50, bed: 235, zero: 225, head: 200, added: 240, cand: 235, slope: 140 };
let srcLines = null, srcLinesKey = '', srcLabels = [];

/** 出どころを場所ごと・谷ごとに分けた結果 (位置・渓流の基準・幅と深さが同じなら使い回す。雨には関係しない) */
function getShares(d) {
  if (!d || !d.result || !d.out || d.out.error) return null;
  const src = getSources(d), o = d.out.o;
  const key = d.srcKey + '|' + [o.bdMode, o.bedWidth, o.bedDepth, o.zeroWidth, o.zeroDepth, o.slideMode,
    o.slopeOn, o.slopeTarget, o.slopeRatio, o.slopeDepth, o.slopeOut].join(':');
  if (d.shKey !== key) { d.shares = sourceShares(S.ctx, src, d.out); d.shKey = key; }
  return d.shares;
}

/** 重ね表示の色を塗る。mode: 'calc' = 計算に使う出どころ / 'terrain' = 地形の色分け */
function paintSources(src, mode, zeroOn, cands = null, sh = null) {
  const { W, H } = S.ctx;
  const data = srcTex.image.data;
  data.fill(0);
  // DataTexture は下の行が先頭なので上下を入れ替える
  const px = (r, c) => ((H - 1 - r) * W + c) * 4;
  const put = (p, rgb, a) => { data[p] = rgb[0]; data[p + 1] = rgb[1]; data[p + 2] = rgb[2]; data[p + 3] = a; };
  // 渓床や谷筋は細いので、まわり 1 セルも同じ色で太らせる (base(アルファ) が真の所だけ)
  const widen = (i, rgb, a, base) => {
    const r = (i / W) | 0, c = i % W;
    for (const [dr, dc] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
      const rr = r + dr, cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      const p = px(rr, cc);
      if (base(data[p + 3])) put(p, rgb, a);
    }
  };
  const { cells } = src;
  if (mode === 'terrain') {
    const alpha = [70, 235, 220, 200, 170, 190];
    for (let k = 0; k < cells.length; k++) put(px((cells[k] / W) | 0, cells[k] % W), SOURCE_CLASSES[src.cls[k]].color, alpha[src.cls[k]]);
    for (let k = 0; k < cells.length; k++) {
      const c = src.cls[k]; if (c !== 1 && c !== 2) continue;
      widen(cells[k], SOURCE_CLASSES[c].color, alpha[c], (a) => a !== 0 && a !== alpha[1]);
    }
  } else {
    // 足した 0次谷 (もとの出どころでは数えていなかったセル) は黄色
    const base = src.base;
    // 急斜面の崩壊 (参考) に数えた斜面のセル (渓床・0次谷以外で量があるセル) はうすい赤茶
    const vol = sh ? sh.vol : null;
    const cat = (k) => {
      const t = src.kind[k];
      if (t === 1) return 'bed';
      if (vol && vol[k] > 0 && !(zeroOn && t)) return 'slope';
      if (!zeroOn || !t) return 'other';
      if (t === 2 && base && base.kind[k] === 0) return 'added';
      return t === 2 ? 'zero' : 'head';
    };
    for (let k = 0; k < cells.length; k++) { const c = cat(k); put(px((cells[k] / W) | 0, cells[k] % W), SRC_COLORS[c], SRC_ALPHA[c]); }
    const isOther = (a) => a === SRC_ALPHA.other;
    for (const want of ['bed', 'zero', 'head', 'added']) {
      for (let k = 0; k < cells.length; k++) if (cat(k) === want) widen(cells[k], SRC_COLORS[want], SRC_ALPHA[want], isOther);
    }
    // まだ足していない 0次谷の候補: 点線 (3 セルのうち 2 セルに色)
    if (cands) {
      for (const c of cands) {
        if (c.on) continue;
        for (let q = 0; q < c.cells.length; q++) {
          const i = c.cells[q], p = px((i / W) | 0, i % W);
          if (q % 3 === 2 || data[p + 3] !== SRC_ALPHA.other) continue;
          put(p, SRC_COLORS.cand, SRC_ALPHA.cand);
        }
      }
    }
  }
  srcTex.needsUpdate = true;
}

/** 出どころから堰堤までの流れの線 (渓床と 0次谷の谷筋・最上端〜分水嶺) */
function buildSourceLines(d, zeroOn) {
  disposeSourceLines();
  const src = getSources(d), rec = S.ctx.rec;
  const pos = [], col = [];
  const cBed = new THREE.Color(0xffe3a3), cZero = new THREE.Color(0xf3e0ff);
  for (let k = src.nRoot; k < src.cells.length; k++) {
    const t = src.kind[k];
    if (!t || (t > 1 && !zeroOn)) continue;
    const i = src.cells[k], a = cellXYZ(i, 1.6), b = cellXYZ(rec[i], 1.6);
    pos.push(a.x, a.y, a.z, b.x, b.y, b.z);
    const c = t === 1 ? cBed : cZero;
    col.push(c.r, c.g, c.b, c.r, c.g, c.b);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  srcLines = new THREE.LineSegments(g, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true }));
  srcLines.renderOrder = 5;
  srcLines.visible = false;
  world.add(srcLines);
}
function disposeSourceLines() {
  if (srcLines) { world.remove(srcLines); srcLines.geometry.dispose(); srcLines.material.dispose(); srcLines = null; }
  srcLinesKey = '';
}

function updateSources() {
  const d = S.active && S.active.result ? S.active : null;
  const on = $('srcOn').checked && !!d;
  const mode = $('srcMode').value;
  $('srcBox').hidden = !on;
  srcOverlay.visible = on;
  for (const p of patches) p.over.visible = on;
  if (!on) clearPath();
  if (!d) { if (srcLines) srcLines.visible = false; srcLabels = []; $('zcBox').hidden = true; return; }
  const src = getSources(d), sh = getShares(d), zeroOn = !!(sh && sh.zeroOn);
  // 線と谷ごとの割合は、再生で土石流が流れてくるときにも使う (チェックが無くても作っておく)
  const lk = d.srcKey + ':' + zeroOn;
  if (lk !== srcLinesKey) { buildSourceLines(d, zeroOn); srcLinesKey = lk; }
  srcLabels = sh ? sh.branches : [];
  srcLines.visible = on && mode === 'calc';
  if (!on) return;
  const showCands = mode === 'calc' && zeroOn;
  const key = d.srcKey + ':' + mode + ':' + zeroOn + ':' + (sh ? d.shKey : '');
  if (key !== srcKey) {
    srcKey = key;
    const cands = showCands ? getCands(d).map((c) => ({ cells: c.cells, on: candOn(c) })) : null;
    paintSources(src, mode, zeroOn, cands, mode === 'calc' ? sh : null);
  }
  renderZeroBox(d, showCands);
  $('srcTable').innerHTML = (mode === 'calc' ? sourceRows(d, src, sh) : terrainRows(src)).map(row).join('');
}

/** 0次谷を足す欄 */
function renderZeroBox(d, show) {
  $('zcBox').hidden = !show && !drawing;
  if (!show) return;
  const cands = getCands(d), src = getSources(d), o = d.out && !d.out.error ? d.out.o : OUTFLOW_DEFAULTS;
  const nSel = cands.filter(candOn).length, nDraw = S.zLines.filter((l) => l.kind === 'draw').length;
  const nOther = S.zLines.filter((l) => l.kind === 'cand').length - nSel;
  const add = src.L12added || 0, outside = src.L12outside || 0;
  let t = cands.length
    ? `候補 ${cands.length} 本 (黄色の点線と番号)。番号をクリックすると、足す・外すが切りかわります。`
    : 'この集水域には、地形から見つかる 0次谷の候補がありません。';
  t += ` この堰堤に入る分は 候補 ${nSel} 本・引いた線 ${nDraw} 本で、合わせて ${fmt(add)} m`
    + ` → ${fmtV(add * o.zeroWidth * o.zeroDepth)} (幅 ${fmt(o.zeroWidth, 1)} m × 深さ ${fmt(o.zeroDepth, 1)} m)。`;
  if (outside > 0) t += ` 足した線のうち、この堰堤の集水域の外の ${fmt(outside)} m は入りません。`;
  if (nOther > 0) t += ` (ほかの堰堤の地図で足した候補 ${nOther} 本は、この集水域に入る分だけ入ります。)`;
  if (drawing) t = `線を引いています: 地図をクリックして点を打ち、「線を終える」(または Enter) で決めます。Esc でやめます。(${drawing.pts.length} 点)`;
  $('zcInfo').textContent = t;
  $('zcAll').disabled = !cands.length || nSel === cands.length || !!drawing;
  $('zcNone').disabled = !S.zLines.length || !!drawing;
  $('zcUndo').disabled = !nDraw || !!drawing;
  $('zcDraw').textContent = drawing ? '線を終える' : '線を引く';
}

/** 急斜面の崩壊 (参考) の式と量 */
const SLOPE_TARGETS = { steep: '30°以上の急斜面', steepWet: '30°以上 + 水が集まる急斜面', all: '山腹全体' };
function slopeText(o) {
  const oo = o.o;
  if (o.slopeIgnored) return '調査値のときは足しません';
  return `${SLOPE_TARGETS[oo.slopeTarget] || ''} ${fmt(o.slopeArea / 1e4, 2)} ha × 崩壊面積比 ${fmt(oo.slopeRatio * 100, 1)}%`
    + ` × 深さ ${fmt(oo.slopeDepth, 1)} m × 流出率 ${fmt(oo.slopeOut, 2)}<br>= ${fmtV(o.Vslope)}`;
}

/** 表: 計算に使う出どころ (どこから・どれだけ) */
function sourceRows(d, src, sh) {
  const o = d.out;
  if (!o || o.error) return [['流出土砂量を計算できません', '—']];
  const oo = o.o;
  const chip = (k) => `<i style="background:rgb(${SRC_COLORS[k].join(',')})"></i>`;
  const rows = [
    ['<b>上流で動ける土砂 (出どころの合計)</b>', `<b>${fmtV(o.Vmovable)}</b>`],
    [chip('bed') + '谷底がけずられる (渓床)', `${fmt(o.L11)} m × 幅 ${fmt(o.Bd, 1)} m × 深さ ${fmt(oo.bedDepth, 1)} m<br>= ${fmtV(o.Vbed)}`],
    [chip('zero') + '谷のいちばん奥が崩れる (0次谷)',
      oo.slideMode === 'zero' ? `${fmt(o.L12)} m × 幅 ${fmt(oo.zeroWidth, 1)} m × 深さ ${fmt(oo.zeroDepth, 1)} m<br>= ${fmtV(o.Vslide - o.Vslope)}`
        : oo.slideMode === 'survey' ? `調査値 ${fmtV(o.Vslide)}<br>(場所が分からないので地図には出しません)` : '入れない'],
    ...(oo.slopeOn ? [[chip('slope') + '急斜面が崩れる (参考)', slopeText(o)]] : []),
    ...(oo.slideMode === 'zero' && src.L12added > 0 ? [[chip('added') + '　うち 足した 0次谷 (候補・引いた線)', `${fmt(src.L12added)} m`]] : []),
    [`大雨 ${fmt(oo.rain24)} mm で水が運べる土砂`, fmtV(o.Vcarry)],
    ['<b>→ 堰堤の地点に来る量 (小さいほう)</b>', `<b>${fmtV(o.V)}</b>`],
  ];
  const f = d.flow, upCap = S.series && f && f.upCaptured > 0;
  if (upCap) rows.push(['上流の堰堤でとめる量を引くと', `${fmtV(f.inflow)}`]);
  if (sh && sh.total > 0) {
    rows.push(['<b>谷ごとの割合</b> (地図の %)', upCap ? '上流の堰堤より上の出どころも入れた割合' : '']);
    for (const b of sh.branches) rows.push([`　${b.name}`, `${fmt(100 * b.share)}% (${fmtV(b.V)})`]);
    if (sh.restN) rows.push([`　そのほかの小さな谷 (${sh.restN} 本)`, `${fmt(100 * sh.restShare)}% (${fmtV(sh.rest)})`]);
  }
  rows.push(['集水域の面積', `${fmt(src.total / 1e6, 3)} km²`], ['いちばん遠い地点まで (流れに沿って)', fmt(src.farthest) + ' m']);
  return rows;
}

/** 表: 地形の色分け (崩れやすい斜面など。計算には使わない目安) */
function terrainRows(src) {
  const ha = (m2) => fmt(m2 / 1e4, 2) + ' ha';
  const pct = (m2) => fmt(100 * m2 / src.total, 1) + '%';
  const chip = (c) => `<i style="background:rgb(${SOURCE_CLASSES[c].color.join(',')})"></i>`;
  return [
    ['集水域の面積', `${fmt(src.total / 1e6, 3)} km²`],
    ['いちばん遠い地点まで (流れに沿って)', fmt(src.farthest) + ' m'],
    ['集水域の高低差', fmt(src.relief) + ' m'],
    [chip(1) + '渓床 15°以上 (侵食区間)', `長さ ${fmt(src.chLen.bedSteep)} m`],
    [chip(2) + '渓床 15°未満', `長さ ${fmt(src.chLen.bedGentle)} m`],
    [chip(3) + '水が集まる急斜面 (表層崩壊の起点候補)', `${ha(src.area[3])} (${pct(src.area[3])})`],
    [chip(4) + '30°以上の急斜面', `${ha(src.area[4])} (${pct(src.area[4])})`],
    [chip(5) + '削る力の強い小さな谷 (SPI上位)', `${ha(src.area[5])} (${pct(src.area[5])})`],
    [chip(0) + 'その他', `${ha(src.area[0])} (${pct(src.area[0])})`],
  ];
}

// ------------------------------------------------------------------ 再生: 出どころから流れてくる土砂のつぶ
const NPART = 600;
const partGeo = new THREE.BufferGeometry();
partGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(NPART * 3), 3));
const partMat = new THREE.PointsMaterial({ size: 6, sizeAttenuation: false, map: dotTexture(), transparent: true, alphaTest: 0.2, depthWrite: false });
const parts = new THREE.Points(partGeo, partMat);
parts.frustumCulled = false; parts.visible = false; parts.renderOrder = 6;
world.add(parts);
const PT = {
  d: null, res: null, sh: null, phase: '', n: 0, cells: null, cum: null, mask: null, gen: 0, speed: 100, pulse: 0,
  cur: new Int32Array(NPART), t: new Float32Array(NPART), sp: new Float32Array(NPART), wait: new Float32Array(NPART),
};

function dotTexture() {
  const c = document.createElement('canvas'); c.width = c.height = 32;
  const g = c.getContext('2d'), gr = g.createRadialGradient(16, 16, 2, 16, 16, 15);
  gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.65, 'rgba(255,255,255,0.95)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr; g.beginPath(); g.arc(16, 16, 15, 0, Math.PI * 2); g.fill();
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

/** いまのスライダーの位置で流れてくる土砂: 'normal' (ふだん) / 'debris' (大雨の土石流) / '' (流れていない) */
function flowPhase(d) {
  if (!d || !d.result) return '';
  const prog = +$('prog').value / 100;
  if (prog <= 0 || prog >= 1) return '';
  const st = stageOf(d, prog);
  if (st.phase === 'normal') return d.result.Vnormal > 0 ? 'normal' : '';
  return inflowOf(d) > 0 && d.result.Vtrap > 0 ? 'debris' : '';
}

/** つぶの出どころと、消える所 (堆砂の範囲と堤軸) を決める */
function setupParticles(d, phase) {
  const src = getSources(d), sh = getShares(d), r = d.result, n = S.ctx.n;
  Object.assign(PT, { d, res: r, sh, phase, n: 0 });
  if (!sh) return;
  if (!PT.mask || PT.mask.length !== n) { PT.mask = new Int32Array(n); PT.gen = 0; }
  const g = ++PT.gen, mask = PT.mask;
  // 堆砂の範囲に入ったつぶは、たまる土砂の一部になる (消して、出どころからまた流す)
  for (const i of (phase === 'normal' ? r.normalCells : r.cells) || []) mask[i] = g;
  for (let k = 0; k < src.nRoot; k++) mask[src.cells[k]] = g;
  // まとめて計算: ほかの堰堤の堆砂の範囲と堤軸でも止まる (上流の堰堤を通りぬけない)
  if (S.series) {
    for (const x of S.dams) {
      if (x === d || !x.result) continue;
      for (const i of x.result.cells || []) mask[i] = g;
      for (const i of x.result.axisCells || []) mask[i] = g;
    }
  }
  // 出どころ: 土石流は渓床と 0次谷 (急斜面の崩壊を足すときはその斜面も)、ふだんの土砂は渓床から。量の多い所ほど多く出す
  const cells = [], cum = [];
  let s = 0;
  for (let k = src.nRoot; k < src.cells.length; k++) {
    const v = sh.vol[k], i = src.cells[k];
    if (!(v > 0) || (phase === 'normal' && src.kind[k] !== 1) || mask[i] === g) continue;
    s += v; cells.push(i); cum.push(s);
  }
  PT.cells = Int32Array.from(cells); PT.cum = Float64Array.from(cum); PT.n = cells.length;
  PT.speed = Math.max(60, src.farthest / 1.8); // いちばん遠い所から 2 秒ほどで着く速さ (見た目)
  for (let k = 0; k < NPART && PT.n; k++) { respawn(k); PT.wait[k] = playing ? Math.random() * 1.2 : 0; }
  // ふだんの土砂は灰色の堆砂と同じ系統の色。森の上でも見えるように明るめにする
  partMat.color.set(phase === 'normal' ? 0xe6e0d2 : 0xff8a1c);
  partMat.size = phase === 'normal' ? 5 : 6;
}
function respawn(k) {
  const x = Math.random() * PT.cum[PT.n - 1];
  let lo = 0, hi = PT.n - 1;
  while (lo < hi) { const m = (lo + hi) >> 1; if (PT.cum[m] < x) lo = m + 1; else hi = m; }
  PT.cur[k] = PT.cells[lo]; PT.t[k] = Math.random(); PT.sp[k] = PT.speed * (0.7 + 0.6 * Math.random()); PT.wait[k] = 0;
}

/** 毎フレーム: つぶを流れに沿って下流へ動かす。土石流のときは出どころの線を点滅させる */
function updateParticles(dt) {
  // ■ で止めているあいだ (や手でスライダーを動かしたとき) は、つぶと線の点滅も止める
  if (!playing) dt = 0;
  const d = S.active, phase = flowPhase(d);
  if (!phase) {
    if (PT.phase) { PT.phase = ''; PT.d = null; parts.visible = false; restoreSourceLines(); }
    return;
  }
  if (PT.d !== d || PT.res !== d.result || PT.sh !== getShares(d) || PT.phase !== phase) setupParticles(d, phase);
  parts.visible = PT.n > 0;
  if (PT.n) {
    const { W, cell, rec } = S.ctx, zd = S.zd, zmin = S.meta.zmin, mask = PT.mask, g = PT.gen;
    const pos = partGeo.attributes.position.array;
    for (let k = 0; k < NPART; k++) {
      if (PT.wait[k] > 0) { PT.wait[k] -= dt; pos[k * 3 + 1] = -1e6; continue; }
      let c = PT.cur[k], t = PT.t[k], s = PT.sp[k] * dt;
      for (let step = 0; step < 64 && s > 0; step++) {
        const r = rec[c];
        if (r < 0 || mask[c] === g) break;
        const L = (c % W !== r % W && ((c / W) | 0) !== ((r / W) | 0) ? Math.SQRT2 : 1) * cell;
        const left = (1 - t) * L;
        if (s < left) { t += s / L; s = 0; } else { s -= left; c = r; t = 0; }
      }
      if (rec[c] < 0 || mask[c] === g) { respawn(k); c = PT.cur[k]; t = PT.t[k]; }
      PT.cur[k] = c; PT.t[k] = t;
      const r = rec[c];
      const x0 = (c % W) * cell, z0 = ((c / W) | 0) * cell, x1 = (r % W) * cell, z1 = ((r / W) | 0) * cell;
      pos[k * 3] = x0 + (x1 - x0) * t;
      pos[k * 3 + 1] = zd[c] + (zd[r] - zd[c]) * t - zmin + 3;
      pos[k * 3 + 2] = z0 + (z1 - z0) * t;
    }
    partGeo.attributes.position.needsUpdate = true;
  }
  if (phase === 'debris' && srcLines) {
    PT.pulse += dt;
    srcLines.visible = true;
    srcLines.material.opacity = 0.35 + 0.65 * (0.5 + 0.5 * Math.sin(PT.pulse * 5));
  } else restoreSourceLines();
}
function restoreSourceLines() {
  if (!srcLines) return;
  srcLines.material.opacity = 1;
  srcLines.visible = srcOverlay.visible && $('srcMode').value === 'calc';
}

function clearPath() {
  if (pathLine) { world.remove(pathLine); pathLine.geometry.dispose(); pathLine = null; }
}

function showPath(i) {
  clearPath();
  const d = S.active;
  if (!d.axisSet || d.axisSetFor !== d.result) { d.axisSet = new Set(d.result.axisCells); d.axisSetFor = d.result; }
  const fp = flowPathTo(S.ctx, i, d.idx, 100000, d.axisSet);
  if (!fp) return null;
  const pts = [];
  for (const c of fp.path) { const p = cellXYZ(c, 2.5); pts.push(p.x, p.y, p.z); }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pts, 3));
  pathLine = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0x00f0ff, depthTest: false }));
  pathLine.renderOrder = 10;
  world.add(pathLine);
  return fp;
}

// 堆砂面のメッシュ (色 = 堆砂厚)
function buildDeposit(cells, depths, opt = {}) {
  if (!cells || cells.length === 0) return null;
  const { W, cell } = S.ctx;
  const z = S.zd;
  let c0 = Infinity, c1 = -1, r0 = Infinity, r1 = -1;
  for (const i of cells) {
    const c = i % W, rr = (i / W) | 0;
    if (c < c0) c0 = c; if (c > c1) c1 = c; if (rr < r0) r0 = rr; if (rr > r1) r1 = rr;
  }
  // まわりに 1 セル広げる (いちばん外の堆砂セルにも、へりの三角形を付けるため)
  c0 = Math.max(0, c0 - 1); r0 = Math.max(0, r0 - 1); c1 = Math.min(W - 1, c1 + 1); r1 = Math.min(S.ctx.H - 1, r1 + 1);
  const nx = c1 - c0 + 1, ny = r1 - r0 + 1;
  const dep = new Float32Array(nx * ny).fill(NaN);
  for (let k = 0; k < cells.length; k++) {
    const i = cells[k];
    dep[(((i / W) | 0) - r0) * nx + (i % W) - c0] = depths[k];
  }
  // 堰堤のセルも面に含める (堤の上流面まで面がつながるように)。天端より上には出さない
  let damK = -1;
  if (opt.dam !== undefined) {
    const dc = opt.dam % W - c0, dr = ((opt.dam / W) | 0) - r0;
    if (dc >= 0 && dc < nx && dr >= 0 && dr < ny) { damK = dr * nx + dc; dep[damK] = opt.damDepth; }
  }
  const pos = new Float32Array(nx * ny * 3), colr = new Float32Array(nx * ny * 3);
  let dmax = opt.dmax || 0;
  if (!dmax) for (const v of depths) if (v > dmax) dmax = v;
  dmax = Math.max(1, dmax);
  const tmp = new THREE.Color();
  const off = opt.ghost ? 0.05 : opt.color ? 0.12 : 0.2; // 地形とちらつかないよう少し浮かせる
  const zmin = S.meta.zmin;
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i, gi = (r0 + j) * W + (c0 + i);
      const d = dep[k];
      const ground = z[gi] - zmin;
      let y = ground + (d > 0 ? d : 0) + (k === damK ? -0.05 : off);
      if (!(d > 0)) {
        // たまっていない点: となりの堆砂面の高さ (平均) が地面より低ければ、その高さに置く。
        // へりの三角形は堆砂面のまま斜面の中へ入り、地面との交わりがきれいな境目になる (斜面をよじ登らない)
        let sum = 0, cnt = 0;
        for (let dj = -1; dj <= 1; dj++) {
          const jj = j + dj; if (jj < 0 || jj >= ny) continue;
          for (let di = -1; di <= 1; di++) {
            const ii = i + di; if (ii < 0 || ii >= nx || (!di && !dj)) continue;
            const kk = jj * nx + ii;
            if (dep[kk] > 0) { sum += z[(r0 + jj) * W + c0 + ii] - zmin + dep[kk]; cnt++; }
          }
        }
        if (cnt) y = Math.min(y, sum / cnt + off);
      }
      pos[k * 3] = (c0 + i) * cell;
      pos[k * 3 + 1] = y;
      pos[k * 3 + 2] = (r0 + j) * cell;
      const t = d > 0 ? Math.min(1, d / dmax) : 0;
      if (opt.ghost) tmp.setRGB(0.55, 0.8, 1.0);
      else if (opt.color) tmp.setRGB(...opt.color);
      else tmp.setHSL(0.11 - 0.09 * t, 0.85, 0.6 - 0.32 * t);
      colr[k * 3] = tmp.r; colr[k * 3 + 1] = tmp.g; colr[k * 3 + 2] = tmp.b;
    }
  }
  // 堤軸より下流側 (堤体の中・下流) の点は使わない (水通しから面がはみ出さないように)
  const down = new Uint8Array(nx * ny);
  if (opt.axis) {
    const a = opt.axis, reach = Math.max(a.wleft, a.wright) + 4;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const dc = (c0 + i - a.c) * cell, dr = (r0 + j - a.r) * cell;
      const u = dc * a.fx + dr * a.fy, sAx = Math.abs(dc * a.ax + dr * a.ay);
      if (u > 0.25 * cell && sAx <= reach) down[j * nx + i] = 1;
    }
  }
  const idx = [];
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, e = c + 1;
      // 1 点でもたまっていれば三角形を張る (へりは堆砂面のまま斜面の中へ)
      const A = dep[a] > 0, B = dep[b] > 0, C = dep[c] > 0, E = dep[e] > 0;
      if ((A || C || B) && !(down[a] || down[c] || down[b])) idx.push(a, c, b);
      if ((B || C || E) && !(down[b] || down[c] || down[e])) idx.push(b, c, e);
    }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('color', new THREE.BufferAttribute(colr, 3));
  g.setIndex(idx);
  g.computeVertexNormals();
  return new THREE.Mesh(g, new THREE.MeshLambertMaterial({
    vertexColors: true, transparent: true, opacity: opt.ghost ? 0.35 : (opt.opacity || 0.95), side: THREE.DoubleSide,
    depthWrite: !opt.ghost, polygonOffset: true, polygonOffsetFactor: opt.ghost ? -1 : -3,
  }));
}

// 堤体の見た目 (型式ごと)。計算の堤体積は、すき間も埋めた形の目安
const CONCRETE = 0x9aa3a8, STEEL = 0x8a5232;
function buildDamBody(r, p) {
  const { cell } = S.ctx;
  const { c, r: row, ax, ay, wleft, wright, half, wing, fx, fy } = r.axis;
  const cx = c * cell, cz = row * cell, zmin = S.meta.zmin;
  const crest = r.crest - zmin, zb = r.zb - zmin, yb = zb - 3;
  const cw = p.crestWidth, up = p.upSlope, dn = p.downSlope;
  const conc = [], steel = []; // 三角形の頂点 (x, y, z) の並び
  const P = (s, u, y) => [cx + ax * s + fx * u, y, cz + ay * s + fy * u];
  // 上端 ref の台形断面を yBot〜yTop で切った柱を、堤軸の s0〜s1 に置く
  const prism = (out, s0, s1, yBot, yTop, ref) => {
    if (!(s1 > s0 + 1e-6) || !(yTop > yBot + 1e-6)) return;
    const U = (y) => -(cw / 2 + up * (ref - y)), D = (y) => cw / 2 + dn * (ref - y);
    const sec = [[U(yBot), yBot], [D(yBot), yBot], [D(yTop), yTop], [U(yTop), yTop]];
    const A = sec.map(([u, y]) => P(s0, u, y)), B = sec.map(([u, y]) => P(s1, u, y));
    const quad = (q0, q1, q2, q3) => out.push(...q0, ...q1, ...q2, ...q0, ...q2, ...q3);
    quad(A[0], A[1], A[2], A[3]);
    quad(B[0], B[3], B[2], B[1]);
    for (let k = 0; k < 4; k++) { const k2 = (k + 1) % 4; quad(A[k], B[k], B[k2], A[k2]); }
  };
  // 鋼管 (円柱) を点 a から b へ
  const tmpM = new THREE.Matrix4(), tmpQ = new THREE.Quaternion(), Y = new THREE.Vector3(0, 1, 0);
  const tube = (a, b, rad) => {
    const va = new THREE.Vector3(...a), vb = new THREE.Vector3(...b), dir = vb.clone().sub(va);
    const len = dir.length(); if (!(len > 1e-3)) return;
    const g = new THREE.CylinderGeometry(rad, rad, len, 8, 1, false).toNonIndexed();
    tmpQ.setFromUnitVectors(Y, dir.normalize());
    tmpM.compose(va.clone().add(vb).multiplyScalar(0.5), tmpQ, new THREE.Vector3(1, 1, 1));
    g.applyMatrix4(tmpM);
    steel.push(...g.getAttribute('position').array);
    g.dispose();
  };
  // 堤軸の区間: 袖 (外側、天端 + 袖の高さ) と 水通し (中央、天端)
  const sL = wleft + 2, sR = -(wright + 2); // 袖を少し地山へ入れる
  const n0 = wing > 0 ? Math.max(-half, sR) : sR, n1 = wing > 0 ? Math.min(half, sL) : sL;
  if (wing > 0) {
    prism(conc, Math.max(half, sR), sL, yb, crest + wing, crest + wing);
    prism(conc, sR, Math.min(-half, sL), yb, crest + wing, crest + wing);
  }
  // 水通しの部分 (型式で変わる)
  const kind = r.damType === 'partial' ? 'partial' : r.damType === 'open' ? (p.look === 'slit' ? 'slit' : 'steel') : 'solid';
  const piers = (yBot) => { // スリット: 柱 (コンクリート) とすき間を交互に
    const Wz = n1 - n0, ws = Math.min(1.5, Wz / 3);
    let n = Math.max(1, Math.round((Wz - 2.5) / (2.5 + ws)));
    let wp = (Wz - n * ws) / (n + 1);
    while (n > 1 && wp < 0.8) { n--; wp = (Wz - n * ws) / (n + 1); }
    for (let k = 0; k <= n; k++) { const a = n0 + k * (wp + ws); prism(conc, a, a + wp, yBot, crest, crest); }
  };
  if (kind === 'solid') prism(conc, n0, n1, yb, crest, crest);
  else if (kind === 'partial') {
    const yp = crest - Math.max(0, r.permHeight); // 透過部の下端
    prism(conc, n0, n1, yb, yp, crest);
    piers(yp);
  } else if (kind === 'slit') {
    prism(conc, n0, n1, yb, zb, crest);
    piers(zb);
  } else {
    // 鋼製の格子: 上流・下流の 2 列の鋼管と、横の梁
    const yS = zb + 0.5;
    prism(conc, n0, n1, yb, yS, crest);
    const cols = [];
    const nC = Math.max(2, Math.round((n1 - n0 - 1.2) / 2) + 1);
    for (let k = 0; k < nC; k++) cols.push(n0 + 0.6 + (n1 - n0 - 1.2) * k / (nC - 1));
    const rows = [-Math.min(1.2, cw / 2 - 0.3), Math.min(1.2, cw / 2 - 0.3)];
    const levels = [];
    for (let y = yS + 2.5; y < crest - 0.5; y += 2.5) levels.push(y);
    levels.push(crest - 0.3);
    for (const s of cols) for (const u of rows) tube(P(s, u, yS), P(s, u, crest), 0.4);
    for (const y of levels) {
      for (const u of rows) tube(P(cols[0], u, y), P(cols[cols.length - 1], u, y), 0.25);
      for (const s of cols) tube(P(s, rows[0], y), P(s, rows[1], y), 0.25);
    }
  }
  const grp = new THREE.Group();
  for (const [arr, color] of [[conc, CONCRETE], [steel, STEEL]]) {
    if (!arr.length) continue;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(arr, 3));
    g.computeVertexNormals();
    grp.add(new THREE.Mesh(g, new THREE.MeshLambertMaterial({ color, side: THREE.DoubleSide })));
  }
  return grp;
}

function moveActive(stepM) {
  const d = S.active; if (!d) return;
  const { ctx } = S;
  let i = d.idx, L = 0;
  while (L < Math.abs(stepM)) {
    const j = stepM < 0 ? ctx.rec[i] : mainDonor(ctx, i); // 下流へ / 本川をさかのぼる
    if (j < 0 || !ctx.isCh[j]) break;
    L += ctx.cell * ((Math.abs(j - i) === 1 || Math.abs(j - i) === ctx.W) ? 1 : Math.SQRT2);
    i = j;
  }
  if (i !== d.idx) placeDam(i);
}

// ------------------------------------------------------------------ パネル
const row = ([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`;
const W_ = (t) => `<span class="warn">${t}</span>`;

/**
 * この地点で、堤体がとなりの谷をまたがず谷が閉じる有効高 H の上限 (H のスライダーの範囲・刻みで探す)。
 * 地点と袖・水通しの条件が同じなら使い回す
 */
function limitOf(d) {
  if (!d || !d.params) return null;
  const p = d.params, el = $('pH');
  const key = [d.idx, p.notchWidth, p.notchDepth, p.maxHalfLength, el.min, el.max, el.step].join(':');
  if (d.limKey !== key) {
    d.lim = heightLimit(S.ctx, d.idx, { ...p, minH: +el.min, maxH: +el.max, step: +el.step });
    d.limKey = key;
  }
  return d.lim;
}
const limitButton = (h) => ` <button type="button" class="bHLim" data-h="${h}">H を ${fmt(h, 1)} m に下げる</button>`;
function lowerToLimit(h) {
  $('pH').value = h;
  onParam(true);
}

/** 参考: 袖まで積もったときの量を、計画の右に並べる (V = この堰堤に来る量) */
function renderWing(d, V) {
  const w = d.wing, ok = !!w && w.V !== null;
  $('rBig').classList.toggle('two', ok);
  for (const id of ['rCols', 'rVW', 'rPassW']) $(id).hidden = !ok;
  $('rWingNote').hidden = !w;
  if (!w) return;
  if (ok) {
    $('rVW').textContent = fmtV(w.V) + (w.truncated ? '⚠' : '');
    $('rPassW').textContent = d.out.error ? '—' : fmtV(Math.max(0, V - w.V));
    $('rWingNote').textContent = `「袖まで」は、土砂が水通しを越えて、袖の上端 (水通し + ${fmt(w.rise, 1)} m) まで同じ傾きで積もった場合です。うまくいったときの目安で、指針の計画の量ではありません。`;
  } else {
    $('rWingNote').textContent = `袖まで積もったときの量は、この地点では出せません (${w.problem === 'cross' ? '堤体がとなりの谷をまたぐため' : '袖の高さまで谷が閉じないため'})。`;
  }
}

function renderPanel() {
  renderProtect();
  const d = S.active;
  $('resultBody').hidden = !d;
  // 入力がおかしいあいだは、前の結果をうすく表示する (計算し直していないので)
  $('resultBody').style.opacity = S.formErrors.length ? 0.35 : '';
  $('hint').hidden = !!d;
  if (!d || !d.result) $('hLimit').hidden = true;
  $('pHV').textContent = (+$('pH').value).toFixed(1) + ' m';
  $('pRatioV').textContent = (+$('pRatio').value).toFixed(2);
  $('exagV').textContent = (+$('exag').value).toFixed(1) + ' 倍';
  const tk = $('pType').value, closed = tk === 'closed' || tk === 'partial';
  for (const id of ['pRemRow', 'pNormRow', 'pNormHelp']) $(id).style.display = closed ? '' : 'none';
  $('pPermRow').style.display = tk === 'partial' ? '' : 'none';
  showProg(d);
  // 大雨の量と、来る土砂の関係 (水が運べる量で決まるか、上流で動ける土砂を使い切るか)
  const ro = d && d.result && d.out && !d.out.error ? d.out : null;
  $('rainHelp').hidden = !ro;
  if (ro) {
    $('rainHelp').innerHTML = ro.limitedBy === 'carry'
      ? `この雨で水が運べる土砂 <b>${fmtV(ro.Vcarry)}</b> が上流から流れ出します。雨がふえると だいだい色 (土石流の土砂) もふえます (上流で動ける土砂 ${fmtV(ro.Vmovable)} まで)。`
      : `この雨なら、上流で動ける土砂 <b>${fmtV(ro.Vmovable)}</b> を全部運べます (水が運べるのは ${fmtV(ro.Vcarry)})。これより雨をふやしても、来る量は同じです。`;
    // まとめて計算: 上流の堰堤でとめる分を引いた量が、この堰堤に来る
    const f = d.flow;
    if (S.series && f && f.upCaptured > 0) $('rainHelp').innerHTML += ` 上流の堰堤でとめる ${fmtV(f.upCaptured)} を引いて、この堰堤に来るのは <b>${fmtV(f.inflow)}</b>。`;
  }
  if (d && d.result) {
    const r = d.result, o = d.out, src = d.src;
    const [X, Y] = toXY(d.idx);
    $('damName').textContent = `堰堤 ${d.id}${d.kept ? '' : ' (編集中)'}`;
    $('rVLabel').textContent = 'ためられる量';
    $('rV').textContent = fmtV(r.Vtrap);
    $('rVd').textContent = fmtV(r.Vdam) + (r.open ? ' ⚠' : '');
    $('rE').textContent = r.Vdam > 0 && r.Vtrap > 0 ? fmt(r.efficiency, 1) + ' 倍' : '—';
    // 注意書き
    const warns = [];
    const lim = limitOf(d);
    if (r.crossing) {
      const c = r.crossing;
      let t = `堤体${r.axis.wing > 0 ? ' (袖の端まで)' : ''}が、堰堤から ${fmt(c.s)} m の所で尾根 (河床 + ${fmt(c.ridge - r.zb, 1)} m) を越えて、となりの谷をまたいでいます。`
        + 'この高さでは、この地点に 1 つの堰堤として建てるのはむずかしく、堤体積も大きく出ます。';
      if (lim && lim.hMax !== null) t += ` 谷の中に収まる高さは ${fmt(lim.hMax, 1)} m までです。` + limitButton(lim.hMax);
      else t += ' この地点では、いちばん低い高さでもまたぎます。両岸の尾根が高い所 (上流か下流) に置き直してください。';
      warns.push(t);
    }
    if (r.truncated) warns.push('堆砂の範囲がデータの端やデータの無い所で切れています。実際の容量はこれより大きい可能性があります。');
    if (r.edge) warns.push('堤軸 (堰堤の横の線) がデータの範囲の端・データの無い所にかかっています。堤体積は正しくありません。');
    else if (r.notClosed) warns.push('袖の先で地面がまた低くなっています (小さな高まりで止まっただけ)。谷が閉じていない可能性があります。');
    else if (r.open) warns.push('谷が開けすぎていて、堤軸が両岸に届きません。');
    else if (r.wingOpen) warns.push(`袖の上端の高さ (水通し天端 + ${fmt(r.axis.wing, 1)} m) では、袖の端が両岸の地山に届きません。堤体積と袖の端までの堤長は、袖を最大長まで延ばした概算です。水通しの深さを小さくするか、谷の狭い所に置いてください。`);
    const si = r.slopeInfo || {};
    if (si.adverse) warns.push('堰堤の上流の河床が堰堤より低い (逆勾配) ため、現渓床勾配を 0 としています。この地点の結果は使えません。');
    else if (si.short) warns.push(`上流の渓流が短く、現渓床勾配を ${fmt(si.length || 0)} m の区間でしか測れていません。渓流 (青い線) の上に置き直してください。`);
    if (r.damType !== 'open' && !r.removal && !(r.capture > 0) && r.depCapped) {
      warns.push(`河床が急 (${fmt(r.i0 * 100, 1)}%) なため、計画堆砂勾配が上限 1/6 で頭打ちになり、平常時堆砂勾配 (現渓床の ${fmt(d.params.normalRatio, 2)} 倍) と同じ高さになりました。除石なしの計画捕捉量は 0 です。除石で確保する場合は ${fmtV(r.Vnormal)}。`);
    } else if (!(r.Vtrap > 0)) warns.push('この条件ではためられる容量がありません (計画堆砂面が河床より下)。');
    if (r.axis.wing > 0 && d.params.notchWidth > r.crestLength) warns.push(`水通し幅 (${fmt(d.params.notchWidth, 1)} m) が、天端の高さでの谷の幅 (${fmt(r.crestLength, 1)} m) より広くなっています。`);
    if (r.damType === 'partial' && d.params.permHeight > r.height) warns.push(`透過部の高さが有効高 H より高いので、H (${fmt(r.height, 1)} m) として計算しました (透過型と同じ)。`);
    if (o.error) warns.push('流出土砂量を計算できません: ' + o.error.map(esc).join(' / '));
    if (src && src.truncated) warns.push('集水域がデータの範囲の端で切れています。流出土砂量は小さく出ています。');
    $('rWarn').hidden = !warns.length;
    $('rWarn').innerHTML = warns.length ? '<ul>' + warns.map((t) => `<li>${t}</li>`).join('') + '</ul>' : '';
    // 有効高 H の上限 (となりの谷をまたがず、谷が閉じる高さ)
    const hl = $('hLimit');
    hl.hidden = !lim;
    if (lim) {
      const H = +$('pH').value;
      if (lim.hMax !== null) {
        hl.innerHTML = `この地点の上限: <b>${fmt(lim.hMax, 1)} m</b> (これより高いと、となりの谷をまたぐか、谷が閉じません)`
          + (H > lim.hMax + 1e-9 && !r.crossing ? limitButton(lim.hMax) : ''); // またいでいるときのボタンは警告の中
      } else {
        hl.innerHTML = lim.reason === 'cross'
          ? `<span class="warn">この地点では、${fmt(+$('pH').min, 1)} m でも堤体がとなりの谷をまたぎます。</span>`
          : `<span class="warn">この地点では、どの高さでも谷が閉じません。</span>`;
      }
    }
    for (const b of document.querySelectorAll('.bHLim')) b.onclick = () => lowerToLimit(+b.dataset.h);
    const f = d.flow || { inflow: outV(d), captured: 0, passed: 0, upCaptured: 0 };
    const V = f.inflow, cap = f.captured, pass = f.passed;
    $('rOut').textContent = o.error ? '—' : fmtV(V);
    $('rCap').textContent = fmtV(cap) + (V > 0 ? ` (${fmt(100 * cap / V)}%)` : '');
    $('rPass').textContent = fmtV(pass);
    renderWing(d, V);
    $('rOutNote').hidden = !(S.series && f.upCaptured > 0);
    $('rOutNote').textContent = S.series && f.upCaptured > 0 ? `この地点の流出土砂量 ${fmtV(outV(d))} から、上流の堰堤でとめる ${fmtV(f.upCaptured)} を引いた量` : '';
    const fillPct = r.Vtrap > 0 ? Math.min(100, 100 * V / r.Vtrap) : 0;
    $('fillBar').style.width = fillPct + '%';
    if (!(r.Vtrap > 0)) $('fillTxt').textContent = 'ためられる容量がありません';
    else if (V >= r.Vtrap) $('fillTxt').textContent = `満砂 (容量の ${fmt(100 * V / r.Vtrap)}% の土砂が来る → あふれた分は下流へ)`;
    else $('fillTxt').textContent = `容量の ${fmt(fillPct)}% までたまる (上流から流れてきて、堰堤の手前で止まる)`;
    if (!o.error) {
      const oo = o.o;
      const bdRow = oo.bdMode === 'dem'
        ? (o.bdFallback ? W_('LP から推定できなかったので入力値を使用') + ` ${fmt(o.Bd, 1)} m`
          : `推定できた区間 ${fmt(src.bdOkLen)} m は区間ごとの幅 (平均 ${fmt(src.bdMean, 1)} m、10〜90% ${fmt(src.bdP10, 1)}〜${fmt(src.bdP90, 1)} m)。`
            + (src.bdBadLen > 0 ? `推定できなかった区間 ${fmt(src.bdBadLen)} m は平均幅で補う` : ''))
        : '入力値';
      $('oTable').innerHTML = [
        ['<b>計画流出土砂量の内訳</b>', (o.limitedBy === 'movable' ? '移動可能土砂量で決まる' : '運搬可能土砂量で決まる') + (o.minApplied ? '<br>' + W_('1,000 m³ の下限を適用 (計画基準点の扱い)') : '')],
        ['移動可能土砂量 V<sub>dy1</sub>', fmtV(o.Vmovable)],
        ['　渓床 V<sub>dy11</sub> = B<sub>d</sub>×D<sub>e</sub>×L<sub>dy11</sub>', `${fmt(o.Bd, 1)}×${fmt(oo.bedDepth, 1)}×${fmt(o.L11)} m = ${fmtV(o.Vbed)}`],
        ['　　L<sub>dy11</sub> (堰堤〜1次谷の最上流端、支流を含む)', `${fmt(o.L11)} m (最上流端 ${fmt(src.heads)} 箇所)`],
        ['　　B<sub>d</sub>', bdRow],
        ['　崩壊可能土砂量 V<sub>dy12</sub>', fmtV(o.Vslide)],
        ['　　0次谷', oo.slideMode === 'zero' ? `${fmt(oo.zeroWidth, 1)}×${fmt(oo.zeroDepth, 1)}×${fmt(o.L12)} m = ${fmtV(o.Vslide - o.Vslope)}` : oo.slideMode === 'survey' ? '調査値 ' + fmtV(o.Vslide) : '入れない'],
        ...(oo.slopeOn ? [['　　急斜面の崩壊 (参考)', slopeText(o)]] : []),
        ['　　L<sub>dy12</sub> の内訳', `0次谷の谷筋 ${fmt(src.L12valley - (src.L12added || 0))} m + 最上端〜分水嶺 ${fmt(src.L12head)} m (${fmt(src.zeroHeads)} 本)` + (src.L12added > 0 ? ` + 足した 0次谷 ${fmt(src.L12added)} m` : '')],
        ['運搬可能土砂量 V<sub>dy2</sub>', fmtV(o.Vcarry)],
        ['　流域面積 A', fmt(o.A, 3) + ' km²'],
        ['　土石流濃度 C<sub>d</sub>', fmt(o.Cd, 3)],
        ['　流出補正率 K<sub>f2</sub>', fmt(o.fr, 3)],
      ].map(row).join('');
    } else $('oTable').innerHTML = '';
    const deg = (t) => fmt(Math.atan(t) * 180 / Math.PI, 1);
    const typeRows = r.damType === 'open'
      ? [['計画捕捉量', fmtV(r.capture) + ' (いまの河床〜計画堆砂面)']]
      : [['計画捕捉量', fmtV(r.capture) + ' (平常時堆砂面〜計画堆砂面)'],
        ['計画堆積量 (いまの河床〜平常時堆砂面)', fmtV(r.Vnormal) + (r.removal ? ' 除石で確保 → 容量に含める' : ' 含めない (除石で確保するなら含める)')],
        ['平常時堆砂勾配', `${fmt(r.inorm * 100, 1)} % (${deg(r.inorm)}°)` + (r.damType === 'partial' ? `、透過部の下端 (天端 − ${fmt(r.permHeight, 1)} m) から` : '、天端から')]];
    const nt = r.axis.wing > 0 ? `幅 ${fmt(d.params.notchWidth, 1)} m・深さ ${fmt(r.axis.wing, 1)} m` : 'なし (天端は全部同じ高さ)';
    $('rTable').innerHTML = [
      ['型式', typeName(d.params)],
      ...typeRows,
      ['河床の標高', fmt(r.zb, 1) + ' m'],
      [`現渓床勾配 (上流 ${fmt(d.params.slopeWindow)} m の平均)`, `${fmt(r.i0 * 100, 1)} % (${fmt(r.slopeDeg, 1)}°) ${sectionName(r.slopeDeg)}`],
      ['計画堆砂勾配', `${fmt(r.idep * 100, 1)} % (${deg(r.idep)}°)` + (r.depCapped ? ' ' + W_('上限 1/6 で頭打ち') : '')],
      ['堆砂の長さ (渓流沿い)', fmt(r.length) + ' m'],
      ['堆砂の面積', fmt(r.Atrap) + ' m²'],
      ['最大堆砂厚', fmt(r.maxDepth, 1) + ' m'],
      ['堤長 (水通し天端の高さ)', fmt(r.crestLength, 1) + ' m' + (r.edge ? ' ' + W_('データ範囲の端') : r.notClosed ? ' ' + W_('谷が閉じていない') : r.open ? ' ' + W_('谷が開けすぎ') : '')],
      ['水通し', nt],
      ['堤長 (袖の端まで)', fmt(r.damLength, 1) + ' m' + (r.wingOpen ? ' ' + W_('袖が地山に届かない') : '')],
      ['集水面積 (堤軸で受ける範囲)', fmt((src ? src.total : r.catchment) / 1e6, 3) + ' km²'],
      ['渓流とみなす集水面積', fmt(S.ctx.chThreshold / 1e6, 3) + ' km²'],
      ['位置 (平面直角)', `X ${fmt(Y, 1)} / Y ${fmt(X, 1)}`],
    ].map(row).join('');
  }
  // 比較表
  const tb = document.querySelector('#cmp tbody');
  tb.innerHTML = S.dams.filter((x) => x.result).map((x) => `<tr data-id="${x.id}" class="${x === S.active ? 'active' : ''}">
    <td>${x.id}${x.kept ? '' : '*'}</td><td>${TYPE_OPTS[typeKey(x.params)].short}</td><td>${fmt(x.params.height, 1)}</td><td>${fmt(x.result.Vtrap)}${x.result.truncated ? '⚠' : ''}</td>
    <td>${fmt(x.result.Vdam)}${x.result.open ? '⚠' : ''}</td><td>${x.result.Vtrap > 0 && x.result.Vdam > 0 ? fmt(x.result.efficiency, 1) : '—'}</td><td>${x.out.error ? '—' : fmt(inflowOf(x))}</td></tr>`).join('');
  // まとめて計算したときの計画全体
  const pl = S.plan;
  $('planBox').hidden = !pl;
  if (pl) {
    const n = pl.dams.length, pct = pl.totalOut > 0 ? ` (${fmt(100 * pl.totalCaptured / pl.totalOut)}%)` : '';
    $('planBox').innerHTML = `<b>計画全体 (${n} 基)</b>`
      + `<div><span>いちばん下流の地点の流出土砂量</span><b>${fmtV(pl.totalOut)}</b></div>`
      + `<div><span>堰堤でとめる量 (合計)</span><b>${fmtV(pl.totalCaptured)}${pct}</b></div>`
      + `<div><span>下流へ出る量</span><b>${fmtV(pl.totalPassed)}</b></div>`
      + (pl.outlets.length > 1 ? `<div class="note">合流しない別々の谷に ${pl.outlets.length} つの出口があります (その合計)。</div>` : '')
      + pl.conflicts.map(([a, b]) => `<div class="note">${W_(`堰堤 ${pl.dams[a].id} と 堰堤 ${pl.dams[b].id} の堤軸が、おたがいの流れをまたいでいます (置き方が重なっています)。堰堤 ${pl.dams[a].id} を下流側として計算しました。置き直してください。`)}</div>`).join('');
  }
  tb.querySelectorAll('tr').forEach((tr) => tr.onclick = () => {
    const x = S.dams.find((y) => y.id === +tr.dataset.id);
    if (x) selectDam(x);
  });
}

function setForm(p, o) {
  $('pH').value = p.height; $('pRatio').value = p.ratio;
  $('pType').value = typeKey(p); $('pRem').checked = p.removal; $('pNorm').value = p.normalRatio;
  $('pPerm').value = p.permHeight;
  $('pWin').value = p.slopeWindow; $('pB').value = p.crestWidth;
  $('pUp').value = p.upSlope; $('pDn').value = p.downSlope;
  $('pNw').value = p.notchWidth; $('pNd').value = p.notchDepth;
  $('oRain').value = o.rain24; $('oRainR').value = o.rain24; $('oBd').value = o.bedWidth; $('oDe').value = o.bedDepth;
  $('oBdMode').value = o.bdMode; $('oSlMode').value = o.slideMode; $('oZb').value = o.zeroWidth; $('oZd').value = o.zeroDepth;
  $('oSv').value = o.slideSurvey; $('oMin').checked = o.baseMin;
  { const sd = OUTFLOW_DEFAULTS; // 前の版で作った堰堤には無い値
    $('oSlope').checked = o.slopeOn ?? sd.slopeOn; $('oSlT').value = o.slopeTarget ?? sd.slopeTarget;
    $('oSlR').value = +((o.slopeRatio ?? sd.slopeRatio) * 100).toFixed(4); $('oSlD').value = o.slopeDepth ?? sd.slopeDepth; $('oSlO').value = o.slopeOut ?? sd.slopeOut; }
  $('oKv').value = o.voids; $('oPhi').value = o.phi; $('oSig').value = o.sigma; $('oRho').value = o.rho; $('oCs').value = o.cStar;
  syncOutForm();
}

function selectDam(x) {
  // 入力したばかりで、まだ次の描画で反映していない変更は、選び直す前に今の堰堤へ入れる
  if (pending && S.active && S.active !== x && checkForm()) {
    S.active.params = params(); S.active.outParams = outParams(); refresh(S.active);
  }
  stopPlay();
  const old = S.active;
  S.active = x;
  setForm(x.params, x.outParams);
  checkForm();
  if (old && old !== x && S.dams.includes(old)) updateFill(old); // 前の堰堤は 100% の表示に戻す
  updateFill(x);
  renderPanel();
  updateSources();
  if (S.scan) drawChart();
}

// 東西 (x) と南北 (y) の平面直角座標 (m)。測量の X(北)/Y(東) と逆なので表示で入れ替える
function toXY(i) {
  const { W, cell } = S.ctx;
  return [S.meta.x0 + ((i % W) + 0.5) * cell, S.meta.y1 - (((i / W) | 0) + 0.5) * cell];
}

function exportCSV() {
  if (!checkForm()) return;
  const rows = [['id', 'kept', 'type', 'look', 'removal', 'perm_height_m', 'notch_width_m', 'notch_depth_m', 'east_m', 'north_m', 'bed_z', 'H', 'ratio', 'normal_ratio', 'i0', 'idep', 'inorm', 'section',
    'Vtrap_m3', 'capture_m3', 'deposit_m3', 'Vnormal_m3', 'Vdam_m3', 'efficiency', 'length_m', 'area_m2', 'crest_len_m', 'dam_len_m', 'catchment_km2', 'channel_thr_km2',
    'truncated', 'open', 'edge', 'not_closed',
    'Vout_m3', 'Vmovable_m3', 'Vcarry_m3', 'L11_m', 'L12_m', 'L12_added_m', 'slope_on', 'slope_target', 'slope_ratio', 'slope_depth_m', 'slope_out', 'slope_area_m2', 'Vslope_m3', 'Bd_m', 'bd_mode', 'plan', 'Vinflow_m3', 'Vupstream_captured_m3', 'Vcaptured_m3', 'Vpass_m3', 'Vwing_m3', 'Vpass_wing_m3']];
  for (const d of S.dams) {
    if (!d.result) continue;
    const r = d.result, o = d.out, [x, y] = toXY(d.idx), ok = !o.error, f = d.flow || {};
    rows.push([d.id, d.kept ? 1 : 0, r.damType, d.params.look || '', r.removal ? 1 : 0, r.damType === 'partial' ? r.permHeight : '', d.params.notchWidth, d.params.notchDepth,
      x.toFixed(1), y.toFixed(1), r.zb.toFixed(2), r.height, r.ratio, d.params.normalRatio,
      r.i0.toFixed(4), r.idep.toFixed(4), r.inorm.toFixed(4), sectionName(r.slopeDeg),
      r.Vtrap.toFixed(0), r.capture.toFixed(0), r.deposit.toFixed(0), r.Vnormal.toFixed(0), r.Vdam.toFixed(0), r.efficiency.toFixed(2),
      r.length.toFixed(0), r.Atrap.toFixed(0), r.crestLength.toFixed(1), r.damLength.toFixed(1), (r.catchment / 1e6).toFixed(4), (S.ctx.chThreshold / 1e6).toFixed(4),
      r.truncated ? 1 : 0, r.open ? 1 : 0, r.edge ? 1 : 0, r.notClosed ? 1 : 0,
      ok ? o.V.toFixed(0) : '', ok ? o.Vmovable.toFixed(0) : '', ok ? o.Vcarry.toFixed(0) : '', ok ? o.L11.toFixed(0) : '', ok ? o.L12.toFixed(0) : '', ok ? (getSources(d).L12added || 0).toFixed(0) : '',
      ...(() => { const u = ok && o.o.slopeOn && !o.slopeIgnored; return [u ? 1 : 0, u ? o.o.slopeTarget : '', u ? o.o.slopeRatio : '', u ? o.o.slopeDepth : '', u ? o.o.slopeOut : '']; })(), ok ? o.slopeArea.toFixed(0) : '', ok ? o.Vslope.toFixed(0) : '',
      ok ? o.Bd.toFixed(2) : '', d.outParams.bdMode, S.series ? 1 : 0,
      ok ? f.inflow.toFixed(0) : '', ok ? f.upCaptured.toFixed(0) : '', ok ? f.captured.toFixed(0) : '', ok ? f.passed.toFixed(0) : '',
      ...(() => { const v = d.wing ? d.wing.V : null; return [v !== null ? v.toFixed(0) : '', v !== null && ok ? Math.max(0, f.inflow - v).toFixed(0) : '']; })()]);
  }
  const blob = new Blob(['﻿' + rows.map((r) => r.join(',')).join('\n')], { type: 'text/csv' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob); a.download = `damsight_${S.ds}.csv`; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

// ------------------------------------------------------------------ 探索とグラフ
function invalidateScan() {
  S.scanGen++; // 走っている探索は次の区切りでやめる
  S.scanning = false;
  S.scan = null; S.best = [];
  $('chartWrap').hidden = true;
  $('bScan').disabled = !!S.formErrors.length;
}

async function runScan() {
  const d = S.active; if (!d || !checkForm()) return;
  const gen = ++S.scanGen;
  // 待つ前に条件を固める (まとめて計算するときは、ほかの堰堤の堤体で堆砂が止まる)。
  // グラフをクリックして動かすのは編集中の堰堤 (残した堰堤を選んでいるときも) なので、その堰堤の堤体は入れない
  const mover = d.kept ? S.dams.find((x) => !x.kept) : d;
  const barriers = S.series ? S.dams.filter((x) => x !== mover && x.wall).map((x) => x.wall) : null;
  const p = { ...d.params, barriers }, every = +$('pEvery').value, ctx = S.ctx;
  const prof = channelProfile(ctx, d.idx);
  S.scanning = true; $('bScan').disabled = true;
  S.scan = null; S.best = [];
  $('chartWrap').hidden = false;
  try {
    const res = await scanChannel(ctx, prof, p, every, (k, n) => {
      if (gen === S.scanGen) $('chartInfo').textContent = `計算中… ${Math.round(100 * k / n)}%`;
    }, () => gen !== S.scanGen || ctx !== S.ctx);
    if (!res || gen !== S.scanGen || ctx !== S.ctx) return;
    S.scan = { prof, res, params: p };
    S.best = pickBest(res, 3, 150);
    $('chartInfo').textContent = `${res.length} 地点を計算 (${typeName(p)}・H=${p.height} m)。グラフをクリックするとその地点へ移動します。`
      + (S.best.length ? '上位: ' + S.best.map((b, k) => `#${k + 1} 効率 ${fmt(b.efficiency, 1)} (${fmtV(b.Vtrap)})`).join(' / ')
        : '堤が両岸に届き、データの端で切れていない地点がありませんでした。');
    drawChart();
  } finally {
    if (gen === S.scanGen) { S.scanning = false; $('bScan').disabled = !!S.formErrors.length; }
  }
}

function drawChart() {
  const cv = $('chart'), sc = S.scan; if (!sc) return;
  const dpr = window.devicePixelRatio || 1;
  cv.width = cv.clientWidth * dpr; cv.height = cv.clientHeight * dpr;
  const g = cv.getContext('2d'); g.setTransform(dpr, 0, 0, dpr, 0, 0);
  const w = cv.clientWidth, h = cv.clientHeight, L = 50, R = 60, T = 12, B = 24;
  g.clearRect(0, 0, w, h);
  const res = sc.res; if (!res.length) return;
  const smax = res[res.length - 1].s || 1;
  const emax = Math.max(1, ...res.filter(usableResult).map((r) => r.efficiency));
  const vmax = Math.max(1, ...res.map((r) => r.Vtrap));
  const X = (s) => L + (w - L - R) * s / smax;
  // 区間 (元河床勾配) の色帯
  for (let k = 0; k < res.length; k++) {
    const r = res[k], x0 = X(r.s), x1 = k + 1 < res.length ? X(res[k + 1].s) : w - R;
    g.fillStyle = r.slopeDeg >= 20 ? '#fbd5b5' : r.slopeDeg >= 15 ? '#fde7b0' : r.slopeDeg >= 10 ? '#eef3c6' : r.slopeDeg >= 2 ? '#dcefd3' : '#e3eef9';
    g.fillRect(x0, T, x1 - x0 + 0.5, h - T - B);
  }
  // 軸
  g.strokeStyle = '#889'; g.fillStyle = '#334'; g.font = '11px sans-serif';
  g.beginPath(); g.moveTo(L, T); g.lineTo(L, h - B); g.lineTo(w - R, h - B); g.lineTo(w - R, T); g.stroke();
  for (let k = 0; k <= 4; k++) {
    const y = h - B - (h - T - B) * k / 4;
    g.fillText(fmt(emax * k / 4, 1), 4, y + 4);
    g.fillText(fmtV(vmax * k / 4), w - R + 4, y + 4);
  }
  const stepS = smax > 3000 ? 500 : smax > 1000 ? 200 : 100;
  for (let s = 0; s <= smax; s += stepS) g.fillText(s + ' m', X(s) - 10, h - 8);
  // 土砂量 (線)
  g.strokeStyle = '#2f6f9f'; g.lineWidth = 1.5; g.beginPath();
  res.forEach((r, k) => { const y = h - B - (h - T - B) * r.Vtrap / vmax; k ? g.lineTo(X(r.s), y) : g.moveTo(X(r.s), y); });
  g.stroke();
  // 効率 (棒)
  for (const r of res) {
    const y = h - B - (h - T - B) * Math.min(1, r.efficiency / emax);
    g.fillStyle = usableResult(r) ? '#c8551b' : '#bbb';
    g.fillRect(X(r.s) - 1.5, y, 3, h - B - y);
  }
  // 上位地点
  S.best.forEach((b, k) => {
    const x = X(b.s), y = h - B - (h - T - B) * b.efficiency / emax;
    g.fillStyle = '#18324a'; g.beginPath(); g.arc(x, y - 6, 8, 0, 7); g.fill();
    g.fillStyle = '#fff'; g.fillText(String(k + 1), x - 3, y - 2);
  });
  // いまの堰堤
  if (S.active) {
    const k = sc.prof.cells.indexOf(S.active.idx);
    if (k >= 0) { const x = X(sc.prof.dist[k]); g.strokeStyle = '#2f6f9f'; g.setLineDash([4, 3]); g.beginPath(); g.moveTo(x, T); g.lineTo(x, h - B); g.stroke(); g.setLineDash([]); }
  }
  g.fillStyle = '#556'; g.fillText('下流 ← 渓流沿いの距離 → 上流     棒: 効率 (左の目盛り) / 青線: 捕捉土砂量 (右の目盛り) / 灰色: 谷が閉じない・範囲の端・となりの谷をまたぐ / 背景: 青=2°未満 緑=2〜10° 黄緑=10〜15° 黄=15〜20° 橙=20°以上', L + 6, T + 12);
  cv.onclick = (e) => {
    const s = (e.offsetX - L) / (w - L - R) * smax;
    let best = res[0];
    for (const r of res) if (Math.abs(r.s - s) < Math.abs(best.s - s)) best = r;
    placeDam(best.dam);
  };
}

// ------------------------------------------------------------------ 家を守れる場所
/** 探索の結果が、いまの条件のものかを見分ける */
const protKey = () => JSON.stringify([params(), outParams(), S.zVer, S.ctx.chThreshold, S.ds, S.home, S.slide]);

function invalidateProtect(msg = '') {
  S.protGen++; // 走っている探索は次の区切りでやめる
  S.protBusy = false; S.prot = null; S.protMsg = msg;
  renderProtect();
}
function clearProtect() {
  S.home = -1; S.slide = -1; S.pickMode = null;
  invalidateProtect();
}
function setPickMode(kind) {
  endDraw(false);
  S.pickMode = S.pickMode === kind ? null : kind;
  renderProtect();
}
/** 家 (kind 'home') か、崩れそうな所 (kind 'slide') を、セル i にする */
function setPoint(kind, i) {
  if (kind === 'home') {
    const j = snapToChannel(S.ctx, i, 60);
    if (j < 0) { S.protMsg = 'そこから 60 m 以内に渓流 (青い線) がありません。家の近くの青い線のあたりを指してください。'; renderProtect(); return; }
    S.home = j;
  } else S.slide = i;
  S.pickMode = null;
  invalidateProtect();
}

/** 地点 dam の出どころ。堰堤を置いたときの getSources と同じ数え方 (home のときは r = null) */
function protSources(dam, r) {
  const op = { ...OUTFLOW_DEFAULTS, ...outParams() };
  const base = catchmentSources(S.ctx, dam, { zeroArea: op.zeroArea, zeroMode: op.zeroMode || 'head', roots: r ? r.axisCells : [] });
  const lines = zeroLinesOf();
  return lines.length ? withZeroLines(S.ctx, base, lines) : base;
}

async function runProtect() {
  if (S.home < 0 || !checkForm()) return;
  const gen = ++S.protGen, ctx = S.ctx, key = protKey(), p = params(), o = outParams();
  const stale = () => gen !== S.protGen || ctx !== S.ctx || key !== protKey();
  S.pickMode = null; S.prot = null; S.protBusy = true; S.protMsg = '計算中…';
  renderProtect();
  try {
    const res = await searchProtect(ctx, S.home, {
      dam: p, out: o, slideAt: S.slide, sourcesFor: protSources, isCancelled: stale,
      onProgress: (k, n) => { if (gen === S.protGen) { S.protMsg = `計算中… ${Math.round(100 * k / n)}% (1 分ほどかかることがあります)`; renderProtect(); } },
    });
    if (gen !== S.protGen) return;
    if (!res || stale()) { S.protMsg = '条件が変わったので、やめました。もう一度探してください。'; return; }
    S.prot = { ...res, key, params: p, rain: o.rain24 };
    S.protMsg = '';
  } catch (e) {
    if (gen === S.protGen) S.protMsg = '計算できませんでした: ' + e.message;
    console.error(e);
  } finally {
    if (gen === S.protGen) { S.protBusy = false; renderProtect(); }
  }
}

function goProt(b) {
  placeDam(b.dam);
  const p = cellXYZ(b.dam, 0); p.y *= world.scale.y;
  controls.target.copy(p);
  camera.position.set(p.x + 180, p.y + 230, p.z + 200);
  controls.update();
}

const PROT_ERRORS = {
  needSlide: '崩れる量を「調査値」で入れています。その土砂がどこで崩れるかを、「崩れそうな所を指す」で指してください。',
  slideNotAbove: '指した「崩れそうな所」の土砂は、この家のほうへは流れてきません。家か、崩れそうな所を指し直してください。',
  outflow: '流出土砂量を計算できません。「流出土砂量の条件」を確かめてください。',
};
function protHTML(p) {
  if (p.error) return `<div class="prot-verdict">${W_(PROT_ERRORS[p.error])}</div>`;
  if (!p.tried) return `<div class="prot-verdict">${W_('家より上流に、堰堤を置ける渓流がありません。家のいちばん山側を指し直してください。')}</div>`;
  if (!p.best.length) return `<div class="prot-verdict">${W_(`${fmt(p.tried)} か所を試しましたが、おすすめできる場所がありませんでした (谷が閉じない、ためられない、崩れそうな所より上、など)。高さ H や型式を変えてみてください。`)}</div>`;
  const pct = (v) => (p.base > 0 ? Math.round(100 * v / p.base) : 0);
  const left = p.best[0].remain;
  return `<div class="prot-base">何もしなければ、家へ <b>${fmtV(p.base)}</b></div>`
    + p.best.map((b, k) => `<button type="button" class="prot-card" data-k="${k}"><i>${k + 1}</i><span>家へ <b>${fmtV(b.remain)}</b> (${pct(b.captured)}% 減る)`
      + `<small>とめる ${fmtV(b.captured)} / コンクリート ${fmtV(b.Vdam)} / 家から ${fmt(b.dist)} m 上流${b.truncated ? ' ⚠ データの端' : ''}</small></span></button>`).join('')
    + `<div class="prot-verdict">${left < 1 ? '計算の上では、1 位の 1 基で受けきれます。' : `いちばん良い場所でも、<b>1 基では足りません</b> (あと ${fmtV(left)})。堰堤を足す、高くする、元の土砂をどける、などが要ります。`}`
    + (p.truncated ? ' ' + W_('流域がデータの端で切れているので、量は小さく出ています。') : '') + '</div>'
    + `<div class="help">${typeName(p.params)}・H ${fmt(p.params.height, 1)} m・雨 ${fmt(p.rain)} mm の堰堤 1 基で、${fmt(p.tried)} か所を試しました。場所を押すと、そこに置きます。家の数、土地、道、地盤は見ていないので、現地で確かめてください。</div>`;
}

function renderProtect() {
  if (!S.ctx) return;
  if (S.prot && S.prot.key !== protKey()) { S.prot = null; S.protMsg = '条件を変えたので、結果を消しました。もう一度探してください。'; }
  $('bHome').classList.toggle('on', S.pickMode === 'home');
  $('bSlide').classList.toggle('on', S.pickMode === 'slide');
  $('bProtect').disabled = S.home < 0 || S.protBusy || !!S.formErrors.length;
  $('bProtClear').hidden = S.home < 0 && S.slide < 0;
  let msg = S.protMsg;
  if (S.pickMode === 'home') msg = '地図で、家のある所 (いちばん山側) をクリックしてください。Esc でやめます。';
  else if (S.pickMode === 'slide') msg = '地図で、盛り土や崩れそうな斜面をクリックしてください。Esc でやめます。';
  else if (!msg && !S.prot && S.home >= 0) msg = S.slide >= 0 ? '家と、崩れそうな所を指しました。' : '家を指しました。盛り土など崩れそうな所があれば、それも指せます。';
  $('protState').textContent = msg;
  const html = S.prot ? protHTML(S.prot) : '';
  if ($('protOut').dataset.html !== html) {
    $('protOut').dataset.html = html; $('protOut').innerHTML = html;
    for (const b of document.querySelectorAll('#protOut .prot-card')) b.onclick = () => goProt(S.prot.best[+b.dataset.k]);
  }
}
$('bHome').onclick = () => setPickMode('home');
$('bSlide').onclick = () => setPickMode('slide');
$('bProtect').onclick = runProtect;
$('bProtClear').onclick = clearProtect;

// ------------------------------------------------------------------ ラベル (ピン)
const labelBox = $('labels');
function updateLabels() {
  const items = [];
  for (const d of S.dams) items.push({ i: d.idx, h: d.result.height + 4, text: `堰堤 ${d.id}`, cls: 'dam' + (d === S.active ? ' active' : ''), dam: d });
  S.best.forEach((b, k) => items.push({ i: b.dam, h: 6, text: `候補 ${k + 1}`, cls: '', best: b }));
  if (S.home >= 0) items.push({ i: S.home, h: 6, text: '家', cls: 'home' });
  if (S.slide >= 0) items.push({ i: S.slide, h: 6, text: '崩れそうな所', cls: 'slide' });
  if (S.prot) S.prot.best.forEach((b, k) => items.push({ i: b.dam, h: 14, text: `守る ${k + 1}`, cls: 'prot', prot: b }));
  // 土砂の出どころ: 谷ごとの割合 (地図に出しているとき・再生で土石流が流れてくるとき)
  if (S.active && srcLabels.length && ((srcOverlay.visible && $('srcMode').value === 'calc') || PT.phase === 'debris')) {
    const upNote = S.series && S.active && S.active.flow && S.active.flow.upCaptured > 0 ? ' (上流の堰堤より上も含む)' : '';
    for (const b of srcLabels) items.push({ i: b.label, h: 3, text: `${b.name} ${fmt(100 * b.share)}%${upNote}`, cls: 'src' });
  }
  // 0次谷の候補の番号 (クリックで足す・外す)
  if (S.active && srcOverlay.visible && $('srcMode').value === 'calc' && !$('zcBox').hidden && S.active.zc) {
    const d = S.active;
    d.zc.forEach((c, k) => {
      const on = candOn(c);
      items.push({ i: c.top, h: 2, text: `${on ? '✓' : '＋'}${k + 1}`, cls: 'zc' + (on ? ' on' : ''), zc: c, title: `0次谷の候補 ${k + 1} (${fmt(c.len)} m)。クリックで${on ? '外す' : '足す'}` });
    });
  }
  while (labelBox.children.length < items.length) {
    const el = document.createElement('div'); el.className = 'pin'; labelBox.appendChild(el);
  }
  const w = canvas.clientWidth, h = canvas.clientHeight;
  [...labelBox.children].forEach((el, k) => {
    const it = items[k];
    if (!it) { el.style.display = 'none'; return; }
    const p = cellXYZ(it.i, it.h); p.y *= world.scale.y; p.project(camera);
    if (p.z > 1) { el.style.display = 'none'; return; }
    el.style.display = '';
    el.style.left = ((p.x + 1) / 2 * w) + 'px'; el.style.top = ((1 - p.y) / 2 * h) + 'px';
    el.textContent = it.text; el.className = 'pin ' + it.cls; el.title = it.title || '';
    el.onclick = () => {
      if (it.dam) selectDam(it.dam);
      else if (it.best) placeDam(it.best.dam);
      else if (it.prot) goProt(it.prot);
      else if (it.zc && S.active && !drawing) toggleCand(it.zc);
    };
  });
}

// ------------------------------------------------------------------ 操作
const ray = new THREE.Raycaster();
// 回転・拡大の中心を、いま見ている地面の点 (画面の中央) にする (Google マップ・Google Earth と同じ)。
// 中心は視線の上で動かすだけなので、見た目は変わらない。移動したあとも、地面の上で回る
const center0 = new THREE.Vector2(0, 0);
controls.addEventListener('start', () => {
  if (!terrain) return;
  ray.setFromCamera(center0, camera);
  const hit = ray.intersectObject(terrain)[0];
  if (hit) controls.target.copy(hit.point);
});
function pick(e) {
  const rect = canvas.getBoundingClientRect();
  const m = new THREE.Vector2(((e.clientX - rect.left) / rect.width) * 2 - 1, -((e.clientY - rect.top) / rect.height) * 2 + 1);
  ray.setFromCamera(m, camera);
  const hit = ray.intersectObject(terrain)[0];
  if (!hit) return -1;
  const { W, H, cell } = S.ctx;
  const c = Math.round(hit.point.x / cell), r = Math.round(hit.point.z / cell);
  if (c < 0 || r < 0 || c >= W || r >= H) return -1;
  return r * W + c;
}
// 0次谷の線を自分で引く (地図をクリックして点を打つ)
let drawing = null, drawLine = null;
function drawPreview() {
  if (drawLine) { world.remove(drawLine); drawLine.geometry.dispose(); drawLine.material.dispose(); drawLine = null; }
  if (!drawing || !drawing.pts.length) return;
  const pos = [];
  for (const i of rasterLine(S.ctx, drawing.pts)) { const v = cellXYZ(i, 1.8); pos.push(v.x, v.y, v.z); }
  if (pos.length === 3) pos.push(pos[0], pos[1] + 0.01, pos[2]);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  drawLine = new THREE.Line(g, new THREE.LineBasicMaterial({ color: 0xffc400, depthTest: false }));
  drawLine.renderOrder = 7;
  world.add(drawLine);
}
function startDraw() {
  const d = S.active; if (!d || !d.result) return;
  if (S.pickMode) { S.pickMode = null; renderProtect(); }
  if (!$('srcOn').checked) { $('srcOn').checked = true; }
  $('srcMode').value = 'calc';
  drawing = { pts: [] };
  updateSources();
  $('status').textContent = '0次谷の線: 地図をクリックして点を打ち、「線を終える」(または Enter) で決めます。';
}
function endDraw(save) {
  if (!drawing) return;
  const pts = drawing.pts;
  drawing = null; drawPreview();
  if (save && pts.length >= 2) { S.zLines.push({ kind: 'draw', id: S.zVer, cells: rasterLine(S.ctx, pts) }); zeroChanged(); }
  else if (S.active) updateSources();
  else $('zcBox').hidden = true;
}

const activePts = new Set();
let down = null;
canvas.addEventListener('pointerdown', (e) => {
  activePts.add(e.pointerId);
  if (activePts.size > 1 || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey) {
    if (down) down.ok = false;
    else down = { id: e.pointerId, x: e.clientX, y: e.clientY, ok: false };
    return;
  }
  down = { id: e.pointerId, x: e.clientX, y: e.clientY, ok: true };
});
canvas.addEventListener('pointercancel', (e) => {
  activePts.delete(e.pointerId);
  if (down && down.id === e.pointerId) down.ok = false;
  if (activePts.size === 0) down = null;
});
canvas.addEventListener('pointerup', (e) => {
  activePts.delete(e.pointerId);
  const d = down;
  if (activePts.size === 0) down = null;
  if (!d || !d.ok || d.id !== e.pointerId || e.button !== 0 || e.shiftKey || e.ctrlKey || e.metaKey) return;
  if (Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4) return;
  const i = pick(e); if (i < 0) return;
  if (S.pickMode) { setPoint(S.pickMode, i); return; }
  if (drawing) {
    if (!S.active || !S.active.result) { endDraw(false); return; }
    drawing.pts.push(i); drawPreview(); renderZeroBox(S.active, true); return;
  }
  const j = snapToChannel(S.ctx, i, 25);
  if (j < 0) { $('status').textContent = '近くに渓流がありません。青い線の近くをクリックしてください。'; return; }
  placeDam(j);
});
let lastMove = 0;
canvas.addEventListener('pointermove', (e) => {
  if (down && down.ok && down.id === e.pointerId && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 4) down.ok = false;
  if (!S.ctx || performance.now() - lastMove < 60) return;
  lastMove = performance.now();
  const i = pick(e); if (i < 0) return;
  const [x, y] = toXY(i);
  const a = S.ctx.acc[i] * S.ctx.cell ** 2;
  if (!(S.ctx.z[i] === S.ctx.z[i])) { $('status').textContent = 'データの無い所です'; return; }
  let msg = `標高 ${fmt(S.ctx.z[i], 1)} m / 集水面積 ${a > 1e4 ? fmt(a / 1e6, 3) + ' km²' : fmt(a) + ' m²'} / X ${fmt(y, 0)} Y ${fmt(x, 0)}`;
  if (srcOverlay && srcOverlay.visible && S.active) {
    const fp = showPath(i);
    msg += fp ? ` / ここから堰堤まで 流れに沿って ${fmt(fp.length)} m・高低差 ${fmt(fp.drop)} m`
      : ' / ここの水は、この堰堤には流れ込みません';
  }
  $('status').textContent = msg;
});

let pending = false;
const DAM_IDS = ['pH', 'pRatio', 'pNorm', 'pPerm', 'pWin', 'pB', 'pUp', 'pDn', 'pNw', 'pNd'];
const OUT_IDS = ['oRain', 'oBd', 'oDe', 'oZb', 'oZd', 'oSv', 'oSlR', 'oSlD', 'oSlO', 'oKv', 'oPhi', 'oSig', 'oRho', 'oCs'];
function onParam(damChanged) {
  if (damChanged && (S.scan || S.scanning)) {
    invalidateScan();
    $('status').textContent = '堰堤の条件を変えたので、探索の結果を消しました。もう一度「最適位置を探す」を押してください。';
  }
  const ok = checkForm();
  renderPanel();
  if (!ok || pending || !S.active) return;
  pending = true;
  requestAnimationFrame(() => {
    pending = false;
    if (S.active && checkForm()) {
      stopPlay();
      S.active.params = params(); S.active.outParams = outParams();
      refresh(S.active); renderPanel();
    }
  });
}
for (const id of DAM_IDS) $(id).addEventListener('input', () => onParam(true));
for (const id of OUT_IDS) $(id).addEventListener('input', () => onParam(false));
for (const id of ['pType', 'pRem']) $(id).addEventListener('change', () => onParam(true));
$('planOn').addEventListener('change', () => {
  S.series = $('planOn').checked;
  stopPlay();
  if (S.dams.length) refresh();
  invalidateScan();
  renderPanel();
});
for (const id of ['oBdMode', 'oSlMode', 'oMin', 'oSlope', 'oSlT']) $(id).addEventListener('change', () => { syncOutForm(); onParam(false); });
// 大雨の量: スライダーと数字の欄は同じ値
$('oRainR').addEventListener('input', () => { $('oRain').value = $('oRainR').value; onParam(false); });
// 数字の欄が空・正しくないあいだは、スライダーを動かさない (空だとスライダーが真ん中に飛ぶ)
$('oRain').addEventListener('input', () => { const t = $('oRain').value, v = +t; if (t !== '' && v > 0) $('oRainR').value = v; });
$('pEvery').addEventListener('input', () => checkForm());
function syncOutForm() {
  $('oBdRow').style.display = $('oBdMode').value === 'manual' ? '' : 'none';
  document.querySelectorAll('[data-sl]').forEach((el) => { el.style.display = el.dataset.sl === $('oSlMode').value ? '' : 'none'; });
  // 急斜面の崩壊 (参考): 調査値のときは足さない (調査値が崩壊土砂量の全部)
  const survey = $('oSlMode').value === 'survey';
  $('oSlopeRow').style.display = survey ? 'none' : '';
  document.querySelectorAll('[data-slope]').forEach((el) => { el.style.display = !survey && $('oSlope').checked ? '' : 'none'; });
}
syncOutForm();
let progPending = false;
$('prog').addEventListener('input', () => {
  showProg(S.active);
  if (progPending || !S.active) return;
  progPending = true;
  requestAnimationFrame(() => { progPending = false; if (S.active) updateFill(S.active); });
});
let playing = null;
function stopPlay() {
  if (playing) cancelAnimationFrame(playing);
  playing = null;
  $('bPlay').textContent = '▶';
}
$('bPlay').onclick = () => {
  if (playing) { stopPlay(); return; }
  const d = S.active; if (!d) return;
  $('bPlay').textContent = '■';
  const t0 = performance.now(), dur = d.ntable ? 9000 : 6000;
  const tick = () => {
    if (S.active !== d) { stopPlay(); return; }
    const t = Math.min(1, (performance.now() - t0) / dur);
    $('prog').value = Math.round(t * 100); showProg(d);
    updateFill(d);
    if (t < 1) playing = requestAnimationFrame(tick); else stopPlay();
  };
  $('prog').value = 0; playing = requestAnimationFrame(tick);
};
$('chThr').addEventListener('change', () => updateChannels());
$('chThr').addEventListener('input', () => { $('chThrV').textContent = (+$('chThr').value).toFixed(3) + ' km²'; });
$('exag').addEventListener('input', () => { world.scale.y = +$('exag').value; renderPanel(); });
$('bUp').onclick = () => { moveActive(+10); if (S.scan) drawChart(); };
$('bDown').onclick = () => { moveActive(-10); if (S.scan) drawChart(); };
$('bScan').onclick = runScan;
$('bAdd').onclick = () => { if (S.active) { S.active.kept = true; renderPanel(); } };
$('bDel').onclick = () => {
  endDraw(false);
  const d = S.active; if (!d) return;
  stopPlay();
  disposeDam(d); S.dams = S.dams.filter((x) => x !== d);
  S.active = null;
  invalidateScan();
  const next = S.dams[S.dams.length - 1];
  // まとめて計算しているときは、残りの堰堤の堆砂 (堤体で止まる所) と土砂の流れが変わる
  if (S.series && next) refresh(); else { routeAll(); updatePatches(); }
  if (next) selectDam(next); else { S.plan = null; renderPanel(); updateSources(); }
};
$('bCsv').onclick = exportCSV;
$('srcOn').addEventListener('change', () => { if (!$('srcOn').checked) endDraw(false); updateSources(); });
$('srcMode').addEventListener('change', updateSources);
$('zcAll').addEventListener('click', () => {
  const d = S.active; if (!d) return;
  for (const c of getCands(d)) if (!candOn(c)) S.zLines.push({ kind: 'cand', id: c.id, cells: c.cells });
  zeroChanged();
});
$('zcNone').addEventListener('click', () => { S.zLines = []; zeroChanged(); });
$('zcUndo').addEventListener('click', () => {
  for (let k = S.zLines.length - 1; k >= 0; k--) if (S.zLines[k].kind === 'draw') { S.zLines.splice(k, 1); zeroChanged(); return; }
});
// ボタンで終えたあとに Enter を押しても、ボタンがもう一度押されないように (フォーカスを外す)
$('zcDraw').addEventListener('click', (e) => { e.currentTarget.blur(); if (drawing) endDraw(true); else startDraw(); });
$('bChartClose').onclick = () => invalidateScan();
window.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (drawing && e.key === 'Enter') endDraw(true);
  if (drawing && e.key === 'Escape') endDraw(false);
  if (S.pickMode && e.key === 'Escape') { S.pickMode = null; renderProtect(); }
  if (e.key === 'ArrowUp' && e.shiftKey) moveActive(+10);
  if (e.key === 'ArrowDown' && e.shiftKey) moveActive(-10);
});

// ------------------------------------------------------------------ 開始
world.scale.y = +$('exag').value;
setForm(DEFAULTS, OUTFLOW_DEFAULTS); // 入力欄の初期値を計算の標準値にそろえる
checkForm();
let lastFrame = performance.now();
renderer.setAnimationLoop(() => {
  const now = performance.now(), dt = Math.min(0.1, (now - lastFrame) / 1000);
  lastFrame = now;
  if (S.ctx) updateParticles(dt);
  controls.update(); renderer.render(scene, camera); updateLabels();
});
resize();
loadIndex().catch((e) => { $('loading').textContent = '読み込みに失敗しました: ' + e.message; console.error(e); });
// 「?」を押すと、その行の下に説明を出す (もう一度押すと消す)
document.addEventListener('click', (e) => {
  const q = e.target.closest('i.q'); if (!q) return;
  e.preventDefault(); e.stopPropagation();
  const host = q.closest('.row, .big > div, .kv2 > div') || q.parentElement;
  const next = host.nextElementSibling;
  if (next && next.classList.contains('qbox')) { next.remove(); q.classList.remove('on'); return; }
  const box = document.createElement('div'); box.className = 'qbox'; box.textContent = q.dataset.h;
  host.after(box); q.classList.add('on');
}, true);
window.DamSight = {
  S, placeDam, selectDam, runScan, setPoint, runProtect, setLayer, refresh, camera, controls,
  dbg: { centerGround: () => { ray.setFromCamera(center0, camera); const h = terrain && ray.intersectObject(terrain)[0]; return h ? [h.point.x, h.point.y, h.point.z].map(Math.round) : null; },
    patches: () => patches, holeRects, terrain: () => terrain, PT, parts, srcLabels: () => srcLabels, srcLines: () => srcLines, getShares },
}; // 確認・自動テスト用
