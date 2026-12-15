// DamSight 画面 (three.js)
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/OrbitControls.js';
import {
  makeContext, setChannelThreshold, evalDam, snapToChannel, channelProfile, mainDonor,
  scanChannel, pickBest, usableResult, catchmentSources, flowPathTo, SOURCE_CLASSES, sectionName,
  outflowVolume, fillTable, fillParam, fillSurface, validateDamParams, validateOutflow,
  DEFAULTS, OUTFLOW_DEFAULTS,
} from './core.js';

const $ = (id) => document.getElementById(id);
const fmt = (v, d = 0) => v.toLocaleString('ja-JP', { maximumFractionDigits: d, minimumFractionDigits: d });
const fmtV = (v) => (!Number.isFinite(v) ? '—' : v >= 1e5 ? fmt(v / 1e4, 1) + ' 万m³' : fmt(v) + ' m³');
const esc = (t) => String(t).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
const TYPE_NAME = { closed: '不透過型', partial: '部分透過型', open: '透過型' };

const LAYERS = {
  ortho: { label: '航空写真', file: 'ortho.jpg' },
  hillshade: { label: '陰影', file: 'hillshade.png' },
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
};

// ------------------------------------------------------------------ 3D 基本
const canvas = $('three');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: true });
renderer.setPixelRatio(Math.min(2, window.devicePixelRatio));
const scene = new THREE.Scene();
scene.background = new THREE.Color(0xcfdbe3);
const camera = new THREE.PerspectiveCamera(45, 1, 5, 50000);
const controls = new OrbitControls(camera, canvas);
controls.enableDamping = true;
controls.maxPolarAngle = Math.PI * 0.49;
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
  if (S.ctx) clearDams();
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

function buildTerrain() {
  if (terrain) { world.remove(terrain); terrain.geometry.dispose(); }
  const { W, H, cell } = S.ctx;
  const z = S.zd;
  const step = W * H > 1.5e6 ? 2 : 1; // 表示用に間引く (計算は元の解像度)
  const nx = Math.floor((W - 1) / step) + 1, ny = Math.floor((H - 1) / step) + 1;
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
  terrain = new THREE.Mesh(g, new THREE.MeshLambertMaterial({ map: S.textures[S.layer] }));
  world.add(terrain);
  // 土砂の出どころ用の重ね表示 (同じ形状に半透明の色を貼る)
  if (srcOverlay) { world.remove(srcOverlay); srcTex.dispose(); }
  srcTex = new THREE.DataTexture(new Uint8Array(W * H * 4), W, H, THREE.RGBAFormat);
  srcTex.colorSpace = THREE.SRGBColorSpace;
  srcOverlay = new THREE.Mesh(g, new THREE.MeshBasicMaterial({
    map: srcTex, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -4,
  }));
  srcOverlay.visible = false; srcKey = '';
  world.add(srcOverlay);
}

function setLayer(k) {
  S.layer = k;
  terrain.material.map = S.textures[k];
  terrain.material.needsUpdate = true;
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
  for (const d of S.dams) recompute(d);
  invalidateScan();
  renderPanel();
}

// ------------------------------------------------------------------ 堰堤
function params() {
  return {
    height: +$('pH').value, ratio: +$('pRatio').value,
    damType: $('pType').value, removal: $('pRem').checked, normalRatio: +$('pNorm').value,
    slopeWindow: +$('pWin').value, crestWidth: +$('pB').value,
    upSlope: +$('pUp').value, downSlope: +$('pDn').value,
  };
}

function outParams() {
  return {
    rain24: +$('oRain').value, bdMode: $('oBdMode').value, bedWidth: +$('oBd').value, bedDepth: +$('oDe').value,
    slideMode: $('oSlMode').value, zeroWidth: +$('oZb').value, zeroDepth: +$('oZd').value, zeroArea: +$('oZa').value,
    slideSurvey: +$('oSv').value, baseMin: $('oMin').checked,
    voids: +$('oKv').value, phi: +$('oPhi').value, sigma: +$('oSig').value, rho: +$('oRho').value, cStar: +$('oCs').value,
  };
}

/** 入力欄の値を確かめる。おかしければ一覧を出し、計算・探索・CSV を止める */
function checkForm() {
  const e = [...validateDamParams({ ...DEFAULTS, ...params() }), ...validateOutflow({ ...OUTFLOW_DEFAULTS, ...outParams() })];
  if (!(+$('oZa').value > 0)) e.push('0次谷とみなす集水面積は正の値');
  if (!(+$('pEvery').value >= 2)) e.push('探索の間隔は 2 m 以上');
  S.formErrors = e;
  const box = $('errBox');
  box.hidden = !e.length;
  box.innerHTML = e.length ? '<b>入力を確認してください (この値では計算しません)</b><ul>' + e.map((t) => `<li>${esc(t)}</li>`).join('') + '</ul>' : '';
  $('bScan').disabled = !!e.length || S.scanning;
  $('bCsv').disabled = !!e.length;
  return !e.length;
}

// 集水域の解析は位置・渓流の基準・0次谷の面積が同じなら使い回す
function getSources(d) {
  const za = d.outParams ? d.outParams.zeroArea : OUTFLOW_DEFAULTS.zeroArea;
  // 出発点は堰堤のセルと堤軸のうち谷の中のセル (平らな谷底では平行な流れ筋も堤軸で受ける)
  const roots = d.result ? d.result.axisCells : [];
  const key = d.idx + ':' + S.ctx.chThreshold + ':' + za + ':' + roots.length + ':' + (roots[0] ?? '') + ':' + (roots[roots.length - 1] ?? '');
  if (d.srcKey !== key) { d.src = catchmentSources(S.ctx, d.idx, { zeroArea: za, roots }); d.srcKey = key; }
  return d.src;
}

function clearDams() {
  stopPlay();
  for (const d of S.dams) disposeDam(d);
  S.dams = []; S.active = null;
  invalidateScan();
  renderPanel();
}

function disposeDam(d) {
  for (const k of ['deposit', 'body', 'fill', 'normal']) {
    const m = d[k];
    if (m) { world.remove(m); m.geometry.dispose(); m.material.dispose(); }
    d[k] = null;
  }
}

/** 編集中の堰堤を地点 idx へ置く (比較に残した堰堤は動かさず、編集中の堰堤を 1 つだけ使う) */
function placeDam(idx) {
  if (!checkForm()) return;
  stopPlay();
  let d = S.active;
  if (!d || d.kept) {
    const old = d;
    d = S.dams.find((x) => !x.kept);
    if (!d) { d = { id: S.nextId++, idx, kept: false }; S.dams.push(d); }
    S.active = d;
    if (old) updateFill(old); // 前の堰堤は 100% の表示に戻す
  }
  d.idx = idx;
  recompute(d, params(), outParams());
  renderPanel();
  if (S.scan) drawChart();
}

/** 堰堤 d を計算し直す。p・o を渡したときはそれを条件にする (入力欄が正しいときだけ渡す) */
function recompute(d, p = d.params, o = d.outParams) {
  d.params = { ...p }; d.outParams = { ...o };
  d.result = evalDam(S.ctx, d.idx, d.params);
  d.out = outflowVolume(getSources(d), d.result.i0, d.outParams);
  d.table = fillTable(S.ctx, d.idx, d.params, 24);
  disposeDam(d);
  d.deposit = buildDeposit(d.result.cells, d.result.depths, { ghost: true, dam: d.idx, damDepth: d.result.height });
  if (d.result.damType !== 'open' && !d.result.removal) {
    // 不透過型 (除石なし): ふだんから平常時堆砂勾配までたまっている部分
    d.normal = buildDeposit(d.result.normalCells, d.result.normalDepths, { color: [0.55, 0.52, 0.48], dam: d.idx, damDepth: d.result.height, opacity: 0.9 });
  }
  d.body = buildDamBody(d.result, d.params);
  for (const m of [d.deposit, d.normal, d.body]) if (m) world.add(m);
  updateFill(d);
  if (d === S.active) updateSources();
}

const outV = (d) => (d.out && !d.out.error ? d.out.V : 0);

// 流れてきた土砂がたまった部分 (濃い色) を作り直す
function updateFill(d) {
  if (d.fill) { world.remove(d.fill); d.fill.geometry.dispose(); d.fill.material.dispose(); d.fill = null; }
  if (!d.result) return;
  const prog = d === S.active ? +$('prog').value / 100 : 1;
  const r = d.result;
  const Vin = outV(d) * prog;
  const full = r.Vtrap > 0 && Vin >= r.Vtrap;
  if (d.deposit) d.deposit.visible = !full;
  if (!(Vin > 0) || !(r.Vtrap > 0)) return;
  let cells, depths, damDepth = r.height;
  if (full) { cells = r.cells; depths = r.depths; } else {
    const t = fillParam(d.table, Vin);
    if (t <= 1e-3) return;
    const f = fillSurface(S.ctx, d.idx, d.params, d.table.mode, t);
    cells = f.cells; depths = f.depths;
    if (d.table.mode === 'height') damDepth = r.height * t;
  }
  d.fill = buildDeposit(cells, depths, { dmax: r.maxDepth, dam: d.idx, damDepth });
  if (d.fill) world.add(d.fill);
}

// ------------------------------------------------------------------ 土砂の出どころ
function updateSources() {
  const on = $('srcOn').checked && S.active;
  $('srcBox').hidden = !on;
  srcOverlay.visible = !!on;
  if (!on) { clearPath(); return; }
  const key = S.active.idx + ':' + S.ctx.chThreshold;
  if (key === srcKey) return;
  srcKey = key;
  const src = getSources(S.active);
  const { W, H } = S.ctx;
  const data = srcTex.image.data;
  data.fill(0);
  const alpha = [70, 235, 220, 200, 170, 190];
  for (let k = 0; k < src.cells.length; k++) {
    const i = src.cells[k], c = src.cls[k];
    const r = (i / W) | 0, col = i % W;
    // DataTexture は下の行が先頭なので上下を入れ替える
    const p = ((H - 1 - r) * W + col) * 4;
    const rgb = SOURCE_CLASSES[c].color;
    data[p] = rgb[0]; data[p + 1] = rgb[1]; data[p + 2] = rgb[2]; data[p + 3] = alpha[c];
  }
  // 渓床は細いので、まわり1セルも同じ色で太らせる
  for (let k = 0; k < src.cells.length; k++) {
    const c = src.cls[k]; if (c !== 1 && c !== 2) continue;
    const i = src.cells[k], r = (i / W) | 0, col = i % W;
    for (const [dr, dc] of [[0, 1], [0, -1], [1, 0], [-1, 0]]) {
      const rr = r + dr, cc = col + dc;
      if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      const p = ((H - 1 - rr) * W + cc) * 4;
      if (data[p + 3] === alpha[1] || data[p + 3] === 0) continue;
      const rgb = SOURCE_CLASSES[c].color;
      data[p] = rgb[0]; data[p + 1] = rgb[1]; data[p + 2] = rgb[2]; data[p + 3] = alpha[c];
    }
  }
  srcTex.needsUpdate = true;
  const ha = (m2) => fmt(m2 / 1e4, 2) + ' ha';
  const pct = (m2) => fmt(100 * m2 / src.total, 1) + '%';
  const chip = (c) => `<i style="background:rgb(${SOURCE_CLASSES[c].color.join(',')})"></i>`;
  const rows = [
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
  $('srcTable').innerHTML = rows.map(([k, v]) => `<tr><td>${k}</td><td>${v}</td></tr>`).join('');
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
  const nx = c1 - c0 + 1, ny = r1 - r0 + 1;
  const dep = new Float32Array(nx * ny).fill(NaN);
  for (let k = 0; k < cells.length; k++) {
    const i = cells[k];
    dep[(((i / W) | 0) - r0) * nx + (i % W) - c0] = depths[k];
  }
  // 堰堤のセルも面に含める (堤の上流面まで面がつながるように)
  if (opt.dam !== undefined) {
    const dc = opt.dam % W - c0, dr = ((opt.dam / W) | 0) - r0;
    if (dc >= 0 && dc < nx && dr >= 0 && dr < ny) dep[dr * nx + dc] = opt.damDepth;
  }
  const pos = new Float32Array(nx * ny * 3), colr = new Float32Array(nx * ny * 3);
  let dmax = opt.dmax || 0;
  if (!dmax) for (const v of depths) if (v > dmax) dmax = v;
  dmax = Math.max(1, dmax);
  const tmp = new THREE.Color();
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const k = j * nx + i, gi = (r0 + j) * W + (c0 + i);
      const d = dep[k];
      pos[k * 3] = (c0 + i) * cell;
      // たまっていない点は地面の高さに置く (へりが地面につながり、すき間が見えない)
      pos[k * 3 + 1] = z[gi] - S.meta.zmin + (d > 0 ? d : 0) + (opt.ghost ? 0.05 : opt.color ? 0.12 : 0.2);
      pos[k * 3 + 2] = (r0 + j) * cell;
      const t = d > 0 ? Math.min(1, d / dmax) : 0;
      if (opt.ghost) tmp.setRGB(0.55, 0.8, 1.0);
      else if (opt.color) tmp.setRGB(...opt.color);
      else tmp.setHSL(0.11 - 0.09 * t, 0.85, 0.6 - 0.32 * t);
      colr[k * 3] = tmp.r; colr[k * 3 + 1] = tmp.g; colr[k * 3 + 2] = tmp.b;
    }
  }
  const idx = [];
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, e = c + 1;
      // 1 点でもたまっていれば三角形を張る (へりは地面へ下りる)
      const A = dep[a] > 0, B = dep[b] > 0, C = dep[c] > 0, E = dep[e] > 0;
      if (A || C || B) idx.push(a, c, b);
      if (B || C || E) idx.push(b, c, e);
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

// 堤体 (台形断面を堤軸方向に伸ばした柱)
function buildDamBody(r, p) {
  const { cell } = S.ctx;
  const { c, r: row, ax, ay, left, right, fx, fy } = r.axis;
  const cx = c * cell, cz = row * cell;
  const yb = r.zb - S.meta.zmin - 3, yt = r.crest - S.meta.zmin;
  const h = yt - yb;
  const up = p.crestWidth / 2 + p.upSlope * h, dn = p.crestWidth / 2 + p.downSlope * h;
  // 断面 (u: 下流方向, v: 高さ)
  const sec = [[-up, yb], [dn, yb], [p.crestWidth / 2, yt], [-p.crestWidth / 2, yt]];
  const L1 = left + 2, L2 = right + 2; // 袖を少し地山へ入れる
  const P = [];
  for (const s of [L1, -L2]) {
    for (const [u, v] of sec) P.push(cx + ax * s + fx * u, v, cz + ay * s + fy * u);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setIndex([0, 1, 2, 0, 2, 3, 4, 6, 5, 4, 7, 6, 0, 4, 5, 0, 5, 1, 1, 5, 6, 1, 6, 2, 2, 6, 7, 2, 7, 3, 3, 7, 4, 3, 4, 0]);
  const g2 = g.toNonIndexed(); g2.computeVertexNormals();
  return new THREE.Mesh(g2, new THREE.MeshLambertMaterial({ color: 0x9aa3a8, side: THREE.DoubleSide }));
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

function renderPanel() {
  const d = S.active;
  $('resultBody').hidden = !d;
  // 入力がおかしいあいだは、前の結果をうすく表示する (計算し直していないので)
  $('resultBody').style.opacity = S.formErrors.length ? 0.35 : '';
  $('hint').hidden = !!d;
  $('pHV').textContent = (+$('pH').value).toFixed(1) + ' m';
  $('pRatioV').textContent = (+$('pRatio').value).toFixed(2);
  $('exagV').textContent = (+$('exag').value).toFixed(1) + ' 倍';
  const closed = $('pType').value !== 'open';
  for (const id of ['pRemRow', 'pNormRow', 'pNormHelp']) $(id).style.display = closed ? '' : 'none';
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
    if (r.truncated) warns.push('堆砂の範囲がデータの端やデータの無い所で切れています。実際の容量はこれより大きい可能性があります。');
    if (r.edge) warns.push('堤軸 (堰堤の横の線) がデータの範囲の端・データの無い所にかかっています。堤体積は正しくありません。');
    else if (r.notClosed) warns.push('袖の先で地面がまた低くなっています (小さな高まりで止まっただけ)。谷が閉じていない可能性があります。');
    else if (r.open) warns.push('谷が開けすぎていて、堤軸が両岸に届きません。');
    const si = r.slopeInfo || {};
    if (si.adverse) warns.push('堰堤の上流の河床が堰堤より低い (逆勾配) ため、現渓床勾配を 0 としています。この地点の結果は使えません。');
    else if (si.short) warns.push(`上流の渓流が短く、現渓床勾配を ${fmt(si.length || 0)} m の区間でしか測れていません。渓流 (青い線) の上に置き直してください。`);
    if (r.damType !== 'open' && !r.removal && !(r.capture > 0) && r.depCapped) {
      warns.push(`河床が急 (${fmt(r.i0 * 100, 1)}%) なため、計画堆砂勾配が上限 1/6 で頭打ちになり、平常時堆砂勾配 (現渓床の ${fmt(d.params.normalRatio, 2)} 倍) と同じ高さになりました。除石なしの計画捕捉量は 0 です。除石で確保する場合は ${fmtV(r.Vnormal)}。`);
    } else if (!(r.Vtrap > 0)) warns.push('この条件ではためられる容量がありません (計画堆砂面が河床より下)。');
    if (o.error) warns.push('流出土砂量を計算できません: ' + o.error.map(esc).join(' / '));
    if (src && src.truncated) warns.push('集水域がデータの範囲の端で切れています。流出土砂量は小さく出ています。');
    $('rWarn').hidden = !warns.length;
    $('rWarn').innerHTML = warns.length ? '<ul>' + warns.map((t) => `<li>${t}</li>`).join('') + '</ul>' : '';
    const V = outV(d), cap = Math.min(V, r.Vtrap), pass = Math.max(0, V - r.Vtrap);
    $('rOut').textContent = o.error ? '—' : fmtV(V);
    $('rCap').textContent = fmtV(cap) + (V > 0 ? ` (${fmt(100 * cap / V)}%)` : '');
    $('rPass').textContent = fmtV(pass);
    const fillPct = r.Vtrap > 0 ? Math.min(100, 100 * V / r.Vtrap) : 0;
    $('fillBar').style.width = fillPct + '%';
    if (!(r.Vtrap > 0)) $('fillTxt').textContent = 'ためられる容量がありません';
    else if (V >= r.Vtrap) $('fillTxt').textContent = `満砂 (容量の ${fmt(100 * V / r.Vtrap)}% の土砂が来る → あふれた分は下流へ)`;
    else {
      const t = fillParam(d.table, V);
      $('fillTxt').textContent = d.table.mode === 'height'
        ? `容量の ${fmt(fillPct)}% までたまる (堰堤の所で高さ 約 ${fmt(r.height * t, 1)} m / H ${fmt(r.height, 1)} m)`
        : `容量の ${fmt(fillPct)}% までたまる (平常時の堆砂面の上に、勾配 約 ${fmt((r.inorm + (r.idep - r.inorm) * t) * 100, 1)}% までたまる)`;
    }
    $('progV').textContent = $('prog').value + '%';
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
        ['　0次谷 V<sub>dy12</sub>', oo.slideMode === 'zero' ? `${fmt(oo.zeroWidth, 1)}×${fmt(oo.zeroDepth, 1)}×${fmt(o.L12)} m = ${fmtV(o.Vslide)}` : oo.slideMode === 'survey' ? '調査値 ' + fmtV(o.Vslide) : '入れない'],
        ['　　L<sub>dy12</sub> の内訳', `0次谷の谷筋 ${fmt(src.L12valley)} m + 最上端〜分水嶺 ${fmt(src.L12head)} m (${fmt(src.zeroHeads)} 本)`],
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
        ['平常時堆砂勾配', `${fmt(r.inorm * 100, 1)} % (${deg(r.inorm)}°)`]];
    $('rTable').innerHTML = [
      ['型式', TYPE_NAME[r.damType]],
      ...typeRows,
      ['河床の標高', fmt(r.zb, 1) + ' m'],
      [`現渓床勾配 (上流 ${fmt(d.params.slopeWindow)} m の平均)`, `${fmt(r.i0 * 100, 1)} % (${fmt(r.slopeDeg, 1)}°) ${sectionName(r.slopeDeg)}`],
      ['計画堆砂勾配', `${fmt(r.idep * 100, 1)} % (${deg(r.idep)}°)` + (r.depCapped ? ' ' + W_('上限 1/6 で頭打ち') : '')],
      ['堆砂の長さ (渓流沿い)', fmt(r.length) + ' m'],
      ['堆砂の面積', fmt(r.Atrap) + ' m²'],
      ['最大堆砂厚', fmt(r.maxDepth, 1) + ' m'],
      ['堤長 (天端)', fmt(r.crestLength, 1) + ' m' + (r.edge ? ' ' + W_('データ範囲の端') : r.notClosed ? ' ' + W_('谷が閉じていない') : r.open ? ' ' + W_('谷が開けすぎ') : '')],
      ['集水面積 (堤軸で受ける範囲)', fmt((src ? src.total : r.catchment) / 1e6, 3) + ' km²'],
      ['渓流とみなす集水面積', fmt(S.ctx.chThreshold / 1e6, 3) + ' km²'],
      ['位置 (平面直角)', `X ${fmt(Y, 1)} / Y ${fmt(X, 1)}`],
    ].map(row).join('');
  }
  // 比較表
  const tb = document.querySelector('#cmp tbody');
  tb.innerHTML = S.dams.filter((x) => x.result).map((x) => `<tr data-id="${x.id}" class="${x === S.active ? 'active' : ''}">
    <td>${x.id}${x.kept ? '' : '*'}</td><td>${{ open: '透過', partial: '部分透過', closed: '不透過' }[x.result.damType]}</td><td>${fmt(x.params.height, 1)}</td><td>${fmt(x.result.Vtrap)}${x.result.truncated ? '⚠' : ''}</td>
    <td>${fmt(x.result.Vdam)}${x.result.open ? '⚠' : ''}</td><td>${x.result.Vtrap > 0 && x.result.Vdam > 0 ? fmt(x.result.efficiency, 1) : '—'}</td><td>${x.out.error ? '—' : fmt(outV(x))}</td></tr>`).join('');
  tb.querySelectorAll('tr').forEach((tr) => tr.onclick = () => {
    const x = S.dams.find((y) => y.id === +tr.dataset.id);
    if (x) selectDam(x);
  });
}

function setForm(p, o) {
  $('pH').value = p.height; $('pRatio').value = p.ratio;
  $('pType').value = p.damType; $('pRem').checked = p.removal; $('pNorm').value = p.normalRatio;
  $('pWin').value = p.slopeWindow; $('pB').value = p.crestWidth;
  $('pUp').value = p.upSlope; $('pDn').value = p.downSlope;
  $('oRain').value = o.rain24; $('oBd').value = o.bedWidth; $('oDe').value = o.bedDepth;
  $('oBdMode').value = o.bdMode; $('oSlMode').value = o.slideMode; $('oZb').value = o.zeroWidth; $('oZd').value = o.zeroDepth;
  $('oZa').value = o.zeroArea; $('oSv').value = o.slideSurvey; $('oMin').checked = o.baseMin;
  $('oKv').value = o.voids; $('oPhi').value = o.phi; $('oSig').value = o.sigma; $('oRho').value = o.rho; $('oCs').value = o.cStar;
  syncOutForm();
}

function selectDam(x) {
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
  const rows = [['id', 'kept', 'type', 'removal', 'east_m', 'north_m', 'bed_z', 'H', 'ratio', 'normal_ratio', 'i0', 'idep', 'inorm', 'section',
    'Vtrap_m3', 'capture_m3', 'deposit_m3', 'Vnormal_m3', 'Vdam_m3', 'efficiency', 'length_m', 'area_m2', 'crest_len_m', 'catchment_km2', 'channel_thr_km2',
    'truncated', 'open', 'edge', 'not_closed',
    'Vout_m3', 'Vmovable_m3', 'Vcarry_m3', 'L11_m', 'L12_m', 'Bd_m', 'bd_mode', 'Vcaptured_m3', 'Vpass_m3']];
  for (const d of S.dams) {
    if (!d.result) continue;
    const r = d.result, o = d.out, [x, y] = toXY(d.idx), ok = !o.error;
    rows.push([d.id, d.kept ? 1 : 0, r.damType, r.removal ? 1 : 0, x.toFixed(1), y.toFixed(1), r.zb.toFixed(2), r.height, r.ratio, d.params.normalRatio,
      r.i0.toFixed(4), r.idep.toFixed(4), r.inorm.toFixed(4), sectionName(r.slopeDeg),
      r.Vtrap.toFixed(0), r.capture.toFixed(0), r.deposit.toFixed(0), r.Vnormal.toFixed(0), r.Vdam.toFixed(0), r.efficiency.toFixed(2),
      r.length.toFixed(0), r.Atrap.toFixed(0), r.crestLength.toFixed(1), (r.catchment / 1e6).toFixed(4), (S.ctx.chThreshold / 1e6).toFixed(4),
      r.truncated ? 1 : 0, r.open ? 1 : 0, r.edge ? 1 : 0, r.notClosed ? 1 : 0,
      ok ? o.V.toFixed(0) : '', ok ? o.Vmovable.toFixed(0) : '', ok ? o.Vcarry.toFixed(0) : '', ok ? o.L11.toFixed(0) : '', ok ? o.L12.toFixed(0) : '',
      ok ? o.Bd.toFixed(2) : '', d.outParams.bdMode,
      ok ? Math.min(o.V, r.Vtrap).toFixed(0) : '', ok ? Math.max(0, o.V - r.Vtrap).toFixed(0) : '']);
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
  const p = { ...d.params }, every = +$('pEvery').value, ctx = S.ctx; // 待つ前に条件を固める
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
    $('chartInfo').textContent = `${res.length} 地点を計算 (${TYPE_NAME[p.damType]}・H=${p.height} m)。グラフをクリックするとその地点へ移動します。`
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
  g.fillStyle = '#556'; g.fillText('下流 ← 渓流沿いの距離 → 上流     棒: 効率 (左の目盛り) / 青線: 捕捉土砂量 (右の目盛り) / 灰色: 谷が閉じない・範囲の端 / 背景: 青=2°未満 緑=2〜10° 黄緑=10〜15° 黄=15〜20° 橙=20°以上', L + 6, T + 12);
  cv.onclick = (e) => {
    const s = (e.offsetX - L) / (w - L - R) * smax;
    let best = res[0];
    for (const r of res) if (Math.abs(r.s - s) < Math.abs(best.s - s)) best = r;
    placeDam(best.dam);
  };
}

// ------------------------------------------------------------------ ラベル (ピン)
const labelBox = $('labels');
function updateLabels() {
  const items = [];
  for (const d of S.dams) items.push({ i: d.idx, h: d.result.height + 4, text: `堰堤 ${d.id}`, cls: 'dam' + (d === S.active ? ' active' : ''), dam: d });
  S.best.forEach((b, k) => items.push({ i: b.dam, h: 6, text: `候補 ${k + 1}`, cls: '', best: b }));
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
    el.textContent = it.text; el.className = 'pin ' + it.cls;
    el.onclick = () => {
      if (it.dam) selectDam(it.dam);
      else placeDam(it.best.dam);
    };
  });
}

// ------------------------------------------------------------------ 操作
const ray = new THREE.Raycaster();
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
let down = null;
canvas.addEventListener('pointerdown', (e) => { down = [e.clientX, e.clientY]; });
canvas.addEventListener('pointerup', (e) => {
  if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 4 || e.button !== 0) return;
  const i = pick(e); if (i < 0) return;
  const j = snapToChannel(S.ctx, i, 25);
  if (j < 0) { $('status').textContent = '近くに渓流がありません。青い線の近くをクリックしてください。'; return; }
  placeDam(j);
});
let lastMove = 0;
canvas.addEventListener('pointermove', (e) => {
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
const DAM_IDS = ['pH', 'pRatio', 'pNorm', 'pWin', 'pB', 'pUp', 'pDn'];
const OUT_IDS = ['oRain', 'oBd', 'oDe', 'oZb', 'oZd', 'oZa', 'oSv', 'oKv', 'oPhi', 'oSig', 'oRho', 'oCs'];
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
    if (S.active && checkForm()) { stopPlay(); recompute(S.active, params(), outParams()); renderPanel(); }
  });
}
for (const id of DAM_IDS) $(id).addEventListener('input', () => onParam(true));
for (const id of OUT_IDS) $(id).addEventListener('input', () => onParam(false));
for (const id of ['pType', 'pRem']) $(id).addEventListener('change', () => onParam(true));
for (const id of ['oBdMode', 'oSlMode', 'oMin']) $(id).addEventListener('change', () => { syncOutForm(); onParam(false); });
$('pEvery').addEventListener('input', () => checkForm());
function syncOutForm() {
  $('oBdRow').style.display = $('oBdMode').value === 'manual' ? '' : 'none';
  document.querySelectorAll('[data-sl]').forEach((el) => { el.style.display = el.dataset.sl === $('oSlMode').value ? '' : 'none'; });
}
syncOutForm();
let progPending = false;
$('prog').addEventListener('input', () => {
  $('progV').textContent = $('prog').value + '%';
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
  const t0 = performance.now(), dur = 5000;
  const tick = () => {
    if (S.active !== d) { stopPlay(); return; }
    const t = Math.min(1, (performance.now() - t0) / dur);
    $('prog').value = Math.round(t * 100); $('progV').textContent = $('prog').value + '%';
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
  const d = S.active; if (!d) return;
  stopPlay();
  disposeDam(d); S.dams = S.dams.filter((x) => x !== d);
  S.active = null;
  const next = S.dams[S.dams.length - 1];
  if (next) selectDam(next); else { renderPanel(); updateSources(); }
};
$('bCsv').onclick = exportCSV;
$('srcOn').addEventListener('change', updateSources);
$('bChartClose').onclick = () => invalidateScan();
window.addEventListener('keydown', (e) => {
  if (['INPUT', 'SELECT', 'TEXTAREA'].includes(e.target.tagName)) return;
  if (e.key === 'ArrowUp' && e.shiftKey) moveActive(+10);
  if (e.key === 'ArrowDown' && e.shiftKey) moveActive(-10);
});

// ------------------------------------------------------------------ 開始
world.scale.y = +$('exag').value;
setForm(DEFAULTS, OUTFLOW_DEFAULTS); // 入力欄の初期値を計算の標準値にそろえる
checkForm();
renderer.setAnimationLoop(() => { controls.update(); renderer.render(scene, camera); updateLabels(); });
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
window.DamSight = { S, placeDam, selectDam, runScan, setLayer, camera, controls }; // 確認・自動テスト用
