// レビュー (Astra / Fable / Grok, 2026-12-15) で指摘された地形・入力での回帰テスト。
// 人工地形は JS の中で作る (Python 不要)。流れは単純な D8 (最急勾配) で付ける。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  makeContext, setChannelThreshold, evalDam, catchmentSources, outflowVolume, outflowCorrection,
  validateOutflow, bedSlope, pickBest,
} from '../web/js/core.js';

/** f(r, c) で標高を作り、D8 で流れ先と集水量を付けた ctx を返す */
function terrain(W, H, cell, f, chArea) {
  const n = W * H, z = new Float32Array(n), rec = new Int32Array(n).fill(-1), acc = new Float32Array(n);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) z[r * W + c] = f(r, c);
  // 前処理 (tools/prep_region.py) と同じく、くぼみを埋めた面 F で流れを付ける (標高 z はそのまま)
  const F = Float64Array.from(z), closed = new Uint8Array(n), heap = [];
  const push = (e, i) => { heap.push([e, i]); let k = heap.length - 1; while (k) { const p = (k - 1) >> 1; if (heap[p][0] <= heap[k][0]) break; [heap[p], heap[k]] = [heap[k], heap[p]]; k = p; } };
  const pop = () => { const t = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let k = 0; for (;;) { const a = 2 * k + 1, b = a + 1; let m = k; if (a < heap.length && heap[a][0] < heap[m][0]) m = a; if (b < heap.length && heap[b][0] < heap[m][0]) m = b; if (m === k) break; [heap[m], heap[k]] = [heap[k], heap[m]]; k = m; } } return t; };
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = r * W + c;
    if (z[i] !== z[i]) { closed[i] = 1; continue; }
    if (r === 0 || c === 0 || r === H - 1 || c === W - 1) { closed[i] = 1; push(F[i], i); }
  }
  while (heap.length) {
    const [e, i] = pop(); const r = (i / W) | 0, c = i % W;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const rr = r + dr, cc = c + dc; if ((!dr && !dc) || rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      const j = rr * W + cc; if (closed[j]) continue; closed[j] = 1;
      if (F[j] <= e) F[j] = e + 1e-3;
      push(F[j], j);
    }
  }
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const i = r * W + c; if (z[i] !== z[i]) continue;
      let best = 0, bj = -1;
      for (const [dr, dc] of [[1, 0], [0, -1], [0, 1], [-1, 0], [1, -1], [1, 1], [-1, -1], [-1, 1]]) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc; if (z[j] !== z[j]) continue;
        const s = (F[i] - F[j]) / (Math.hypot(dr, dc) * cell);
        if (s > best + 1e-12) { best = s; bj = j; }
      }
      rec[i] = bj;
    }
  }
  const order = [...Array(n).keys()].filter((i) => z[i] === z[i]).sort((a, b) => F[b] - F[a]);
  for (const i of order) acc[i] += 1;
  for (const i of order) if (rec[i] >= 0) acc[rec[i]] += acc[i];
  const ctx = makeContext({ width: W, height: H, cell }, z, rec, acc);
  setChannelThreshold(ctx, chArea);
  return ctx;
}

const S = 0.1, K = 0.5, CELL = 2;

test('平底 (台形) の谷: 捕捉量が理論値と合う [Fable 1 / Grok 1]', () => {
  // 底幅 20 m、側壁 1:2 (K=0.5)、縦断 10%。谷底は横に完全に平ら → D8 は平行に下る
  const W = 101, H = 500, cx = 50, half = 5; // 底: cx-5..cx+5 (セル中心の間で 20 m)
  const ctx = terrain(W, H, CELL, (r, c) => 500 - S * r * CELL + K * Math.max(0, Math.abs(c - cx) - half) * CELL, 1000);
  const dam = 350 * W + cx;
  for (const [Hd, ratio] of [[10, 0.5], [6, 0.67]]) {
    const r = evalDam(ctx, dam, { height: Hd, ratio, damType: 'open' });
    const m = (1 - ratio) * S, b = 2 * half * CELL; // セル中心で標高を取るので、連続した地形の底幅は 20 m
    const Vth = b * Hd * Hd / (2 * m) + Hd ** 3 / (3 * K * m);
    const err = Math.abs(r.Vtrap - Vth) / Vth;
    console.log(`  平底 H=${Hd}: V=${r.Vtrap.toFixed(0)} 理論=${Vth.toFixed(0)} 誤差=${(err * 100).toFixed(1)}%`);
    assert.ok(err < 0.06, `誤差 ${(err * 100).toFixed(1)}%`);
  }
});

test('渓流上の 1 セルの高まりで上流の堆砂が消えない [Grok 2]', () => {
  const W = 61, H = 400, cx = 30;
  const base = (r, c) => 500 - S * r * CELL + K * Math.abs(c - cx) * CELL;
  const a = terrain(W, H, CELL, base, 2000);
  const spike = terrain(W, H, CELL, (r, c) => base(r, c) + (r === 290 && c === cx ? 12 : 0), 2000);
  const dam = 300 * W + cx;
  const r0 = evalDam(a, dam, { height: 10, ratio: 0.5, damType: 'open' });
  const r1 = evalDam(spike, dam, { height: 10, ratio: 0.5, damType: 'open' });
  console.log(`  高まりなし ${r0.Vtrap.toFixed(0)} / あり ${r1.Vtrap.toFixed(0)} m3`);
  assert.ok(r1.Vtrap > r0.Vtrap * 0.9, `${r1.Vtrap} vs ${r0.Vtrap}`);
});

test('堤軸上のデータの穴: 堤体積が膨らまず「範囲の端」になる [全員]', () => {
  const W = 61, H = 300, cx = 30;
  const ctx = terrain(W, H, CELL, (r, c) => (r >= 199 && r <= 201 && c === cx + 4 ? NaN : 500 - S * r * CELL + K * Math.abs(c - cx) * CELL), 2000);
  const dam = 200 * W + cx;
  const r = evalDam(ctx, dam, { height: 10, ratio: 0.5, damType: 'open' });
  assert.ok(r.edge && r.open, '穴で edge/open になる');
  assert.ok(r.Vdam < 2000, `Vdam=${r.Vdam}`); // 穴なしの理論 1,067 m3 程度に収まる
  assert.equal(pickBest([{ ...r, s: 0 }], 1).length, 0, '候補から外れる');
});

test('堰堤の下流の滝で現渓床勾配が跳ねない [Grok 3]', () => {
  const W = 61, H = 400, cx = 30;
  const ctx = terrain(W, H, CELL, (r, c) => 500 - S * r * CELL - (r > 300 ? 40 : 0) + K * Math.abs(c - cx) * CELL, 2000);
  const dam = 300 * W + cx;
  assert.ok(Math.abs(bedSlope(ctx, dam) - S) < 1e-3, `i0=${bedSlope(ctx, dam)}`);
});

test('上流がデータの端で切れると truncated になり、候補から外れる [Fable 3 / Astra 7]', () => {
  const W = 61, H = 200, cx = 30;
  const ctx = terrain(W, H, CELL, (r, c) => 500 - S * r * CELL + K * Math.abs(c - cx) * CELL, 2000);
  const dam = 60 * W + cx; // 上流端まで 120 m、堆砂長は理論 300 m
  const r = evalDam(ctx, dam, { height: 15, ratio: 0.5, damType: 'open' });
  assert.ok(r.truncated);
  assert.ok(catchmentSources(ctx, dam).truncated);
  assert.equal(pickBest([{ ...r, s: 0 }], 1).length, 0);
});

test('不透過型の計画捕捉量 = 計画堆砂面と平常時堆砂面の間 (指針 p.40 図-13)', () => {
  const W = 81, H = 600, cx = 40;
  const ctx = terrain(W, H, CELL, (r, c) => 500 - S * r * CELL + K * Math.abs(c - cx) * CELL, 2000);
  const dam = 450 * W + cx, Hd = 10;
  const th = (ratio) => Hd ** 3 / (3 * K * (1 - ratio) * S);
  const open = evalDam(ctx, dam, { height: Hd, ratio: 0.67, damType: 'open' });
  const closed = evalDam(ctx, dam, { height: Hd, ratio: 0.67, normalRatio: 0.5, damType: 'closed' });
  const removal = evalDam(ctx, dam, { height: Hd, ratio: 0.67, normalRatio: 0.5, damType: 'closed', removal: true });
  const expCap = th(0.67) - th(0.5);
  console.log(`  透過 ${open.Vtrap.toFixed(0)} (理論 ${th(0.67).toFixed(0)}) / 不透過 捕捉 ${closed.capture.toFixed(0)} (理論 ${expCap.toFixed(0)}) / 除石あり ${removal.Vtrap.toFixed(0)}`);
  assert.ok(Math.abs(open.Vtrap - th(0.67)) / th(0.67) < 0.03);
  assert.ok(Math.abs(closed.capture - expCap) / expCap < 0.05);
  assert.equal(closed.deposit, 0);
  assert.ok(Math.abs(removal.Vtrap - open.Vtrap) < 1, '除石ありは現渓床〜計画堆砂面の全体');
});

test('Y 字の渓流: L_dy11 は堰堤より上流だけ、支流を含む。0次谷の長さも数える [全員]', () => {
  // 本川 (南へ 10%) に、東から支流が合流する。谷は V 字。
  const W = 121, H = 300, cx = 40;
  const f = (r, c) => {
    const main = 500 - S * r * CELL + K * Math.abs(c - cx) * CELL;
    // 支流: 行 150 で合流、東へ向かって上る (北東方向)
    const tr = 150 - (c - cx); // 支流の中心線 (斜め 45°)
    const trib = c > cx && r <= 150 ? 500 - S * 150 * CELL + S * (c - cx) * CELL * Math.SQRT2 + K * Math.abs(r - tr) * CELL / Math.SQRT2 : Infinity;
    return Math.min(main, trib);
  };
  const ctx = terrain(W, H, CELL, f, 4000);
  const dam = 250 * W + cx;
  const src = catchmentSources(ctx, dam);
  assert.ok(src.heads >= 2, `渓流の上端の数 ${src.heads}`);
  // 堰堤の下流の 1 区間は入らない: 本川だけでも 250 行 × 2 m に近い長さ、それ以上は支流ぶん
  const mainOnly = (250 - 2) * CELL;
  assert.ok(src.L11 > mainOnly, `L11=${src.L11}`);
  assert.ok(src.L12 > 0);
  // 堰堤セル自身の下流区間を数えていないこと
  const one = catchmentSources(ctx, dam);
  assert.equal(one.L11, src.L11);
});

test('運搬可能土砂量 V_dy2 の数値と、律速の切り替え [Astra]', () => {
  // A = 1 km2、雨量 100 mm、Kv = 0.4、Cd = 0.30 (下限)、K_f2 = 0.25 → 17,857.14 m3
  const src = { L11: 1000, L12: 0, bdOkLen: 0, bdMean: 0, total: 1e6, area: [] };
  const o = outflowVolume(src, Math.tan(3 * Math.PI / 180), { rain24: 100, bedWidth: 100, bedDepth: 1, slideMode: 'none' });
  assert.ok(Math.abs(o.Cd - 0.3) < 1e-9 && Math.abs(o.fr - 0.25) < 1e-9);
  assert.ok(Math.abs(o.Vcarry - 17857.142857) < 0.01, `Vcarry=${o.Vcarry}`);
  assert.equal(o.limitedBy, 'carry'); assert.equal(o.V, o.Vcarry);
  const o2 = outflowVolume(src, Math.tan(3 * Math.PI / 180), { rain24: 100, bedWidth: 5, bedDepth: 1, slideMode: 'none' });
  assert.equal(o2.limitedBy, 'movable'); assert.equal(o2.V, 5000);
  // 補助基準点 (既定) では 1,000 m3 の下限を使わない
  const small = outflowVolume({ ...src, L11: 10 }, 0.3, { bedWidth: 3, bedDepth: 1, slideMode: 'none' });
  assert.equal(small.V, 30); assert.equal(small.minApplied, false);
});

test('K_f2 の両端と、おかしな入力をはじく [Fable 15/16/17, Astra 3]', () => {
  assert.equal(outflowCorrection(0.05), 0.5);
  assert.equal(outflowCorrection(100), 0.1);
  assert.equal(outflowCorrection(1e4), 0.1);
  for (const bad of [{ voids: 1.1 }, { voids: 1 }, { cStar: 0.2 }, { sigma: 1000 }, { rain24: NaN }, { bedWidth: 0 }]) {
    assert.ok(validateOutflow({ ...outflowVolume.length && {}, rain24: 300, bedWidth: 5, bedDepth: 1, zeroWidth: 2, zeroDepth: 0.5, slideSurvey: 0, voids: 0.4, phi: 35, sigma: 2600, rho: 1200, cStar: 0.6, ...bad }).length > 0, JSON.stringify(bad));
    const r = outflowVolume({ L11: 10, L12: 0, total: 1e5 }, 0.2, bad);
    assert.ok(r.error, `error for ${JSON.stringify(bad)}`);
  }
});

test('曲がった V 字谷 (半径 60 m で 90° 曲がる): 渓流沿いの距離で引いた面と合う [Grok 再レビュー 中1]', () => {
  // 渓流: 堰堤から北へ 20 m、半径 60 m の円弧で東へ曲がり、その先は東へまっすぐ。
  // 標高 = 300 + S × 沿川距離 s + K × 渓流までの距離。堰堤より下流は南へ (s が負)
  const W = 260, H = 220, r0 = 200, c0 = 40, R = 30; // R はセル (60 m)
  const pts = []; // [行, 列, s(m)]
  for (let t = -60; t <= 10; t += 0.5) pts.push([r0 - t, c0, t * CELL]);
  const cr = r0 - 10, cc0 = c0 + R; // 円弧の中心
  for (let a = 0; a <= Math.PI / 2; a += 0.5 / R) pts.push([cr - R * Math.sin(a), cc0 - R * Math.cos(a), (10 + R * a) * CELL]);
  const s0 = (10 + R * Math.PI / 2) * CELL;
  for (let t = 0.5; t <= 200; t += 0.5) pts.push([cr - R, cc0 + t, s0 + t * CELL]);
  const near = new Float64Array(W * H * 2);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    let bd = Infinity, bs = 0;
    for (const [pr, pc, ps] of pts) { const d = (pr - r) ** 2 + (pc - c) ** 2; if (d < bd) { bd = d; bs = ps; } }
    near[(r * W + c) * 2] = Math.sqrt(bd) * CELL; near[(r * W + c) * 2 + 1] = bs;
  }
  const f = (r, c) => 300 + S * near[(r * W + c) * 2 + 1] + K * near[(r * W + c) * 2];
  const ctx = terrain(W, H, CELL, f, 2000);
  const dam = r0 * W + c0, Hd = 10, ratio = 0.5;
  const res = evalDam(ctx, dam, { height: Hd, ratio, damType: 'open' });
  // 参照: 堤軸より上流で、渓流沿いの距離 s の面より低いセルの体積
  const g = S * ratio, crest = f(r0, c0) + Hd;
  let Vref = 0;
  for (let r = 0; r < r0; r++) for (let c = 0; c < W; c++) {
    const d = crest + g * near[(r * W + c) * 2 + 1] - f(r, c);
    if (d > 0) Vref += d * CELL * CELL;
  }
  // 参照は「谷を横には水平」とした面。計算は、面がどの向きにも勾配 g を超えないようにならすので、
  // 曲がりの内側の岸 (渓流より短い道のりで堰堤に近い) が少し低くなり、参照より小さめに出る。10% 以内を許す。
  const err = Math.abs(res.Vtrap - Vref) / Vref;
  console.log(`  曲がった谷: V=${res.Vtrap.toFixed(0)} 参照=${Vref.toFixed(0)} 誤差=${(err * 100).toFixed(1)}% 堆砂長=${res.length.toFixed(0)} m i0=${res.i0.toFixed(4)}`);
  assert.ok(err < 0.10 && res.Vtrap <= Vref * 1.02, `誤差 ${(err * 100).toFixed(1)}%`);
});

test('堰堤のすぐ横の斜面に、天端より高く積もらない [ユーザー指摘: 斜面に上がらず、くぼみにたまる]', () => {
  // 面の高さは、堰堤からの距離 × 計画堆砂勾配 より高くならない (どの向きにも勾配 g を超えない)
  const W = 61, H = 300, cx = 30;
  const ctx = terrain(W, H, CELL, (r, c) => 500 - S * r * CELL + K * Math.abs(c - cx) * CELL, 2000);
  const dam = 200 * W + cx, g = S * 0.5;
  const res = evalDam(ctx, dam, { height: 10, ratio: 0.5, damType: 'open' });
  const crest = ctx.z[dam] + 10;
  let worst = 0;
  for (let k = 0; k < res.cells.length; k++) {
    const i = res.cells[k];
    const top = ctx.z[i] + res.depths[k];
    const dist = Math.hypot(i % W - cx, ((i / W) | 0) - 200) * CELL;
    worst = Math.max(worst, top - (crest + g * dist * 1.0825)); // 8 方向の距離の誤差 (最大 8.25%)
  }
  assert.ok(worst < 0.05, `面が ${worst.toFixed(2)} m 高すぎる`);
});

test('底幅 80 m の平らな谷: 流出土砂量の集水域が堤軸で受ける範囲になる [Grok 再レビュー 中4]', () => {
  const W = 101, H = 400, cx = 50, half = 20;
  const ctx = terrain(W, H, CELL, (r, c) => 500 - S * r * CELL + K * Math.max(0, Math.abs(c - cx) - half) * CELL, 2000);
  // 集水量のいちばん大きい渓流セル (片方の岸ぎわ) に置く
  let dam = -1;
  for (let c = 0; c < W; c++) { const i = 300 * W + c; if (dam < 0 || ctx.acc[i] > ctx.acc[dam]) dam = i; }
  const r = evalDam(ctx, dam, { height: 10, ratio: 0.5, damType: 'open' });
  const one = catchmentSources(ctx, dam);
  const axis = catchmentSources(ctx, dam, { roots: r.axisCells });
  // 堤軸の上流は谷全体 (堤軸が両岸に届いている) → 約 300 行 × W
  const whole = 300 * W * CELL * CELL;
  console.log(`  80 m 平底: 堰堤セルだけ ${(one.total / 1e4).toFixed(2)} ha / 堤軸 ${(axis.total / 1e4).toFixed(2)} ha / 谷全体 ${(whole / 1e4).toFixed(2)} ha`);
  assert.ok(axis.total > 0.85 * whole, `${axis.total} vs ${whole}`);
  assert.ok(axis.L11 >= one.L11);
});
