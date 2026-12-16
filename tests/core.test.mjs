// 人工のV字谷で、計算結果が手計算の答えと合うかを確かめる
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { makeContext, setChannelThreshold, evalDam, bedSlope, channelProfile, scanChannel, pickBest } from '../web/js/core.js';

const dir = process.env.SYNTH_DIR;
if (!dir) throw new Error('SYNTH_DIR が未設定です。python -m pytest tests で実行してください (人工地形を作ってから呼びます)');
const meta = JSON.parse(readFileSync(join(dir, 'meta.json'), 'utf8'));
const buf = (f, T) => { const b = readFileSync(join(dir, f)); return new T(b.buffer, b.byteOffset, b.byteLength / T.BYTES_PER_ELEMENT); };
const ctx = makeContext(meta, buf('z.f32', Float32Array), buf('rec.i32', Int32Array), buf('acc.f32', Float32Array));
setChannelThreshold(ctx, 2000);
const { S, K, cx } = meta.synthetic;
const damRow = 400, dam = damRow * meta.width + cx;

test('河床勾配を正しく測る', () => {
  assert.ok(Math.abs(bedSlope(ctx, dam) - S) < 1e-3, `bedSlope=${bedSlope(ctx, dam)}`);
});

for (const [Hd, ratio] of [[10, 0.5], [6, 0.67], [15, 0.5]]) {
  test(`捕捉土砂量が理論値と合う H=${Hd} ratio=${ratio}`, () => {
    const r = evalDam(ctx, dam, { height: Hd, ratio, damType: 'open' });
    const Vth = Hd ** 3 / (3 * K * (1 - ratio) * S);
    const Lth = Hd / ((1 - ratio) * S);
    const err = Math.abs(r.Vtrap - Vth) / Vth;
    console.log(`  V=${r.Vtrap.toFixed(0)} 理論=${Vth.toFixed(0)} 誤差=${(err * 100).toFixed(1)}%  L=${r.length.toFixed(0)} 理論=${Lth.toFixed(0)}`);
    assert.ok(err < 0.05, `誤差 ${(err * 100).toFixed(1)}%`);
    assert.ok(Math.abs(r.length - Lth) <= 2 * meta.cell + 1e-6);
  });
}

test('堤体積が理論値と合う (袖なし)', () => {
  const Hd = 10, b = 3, n = 0.5 * (0.5 + 0.2);
  const r = evalDam(ctx, dam, { height: Hd, crestWidth: b, upSlope: 0.5, downSlope: 0.2, notchDepth: 0 });
  const Vth = 2 * (b * Hd * Hd / (2 * K) + n * Hd ** 3 / (3 * K));
  const err = Math.abs(r.Vdam - Vth) / Vth;
  console.log(`  Vdam=${r.Vdam.toFixed(0)} 理論=${Vth.toFixed(0)} 堤長=${r.crestLength.toFixed(1)}`);
  assert.ok(err < 0.03, `誤差 ${(err * 100).toFixed(1)}%`);
  assert.ok(Math.abs(r.crestLength - 2 * Hd / K) < 1.5);
});

test('堤体積: 水通しの外の袖 (天端 + 深さ D) も含めて積分する', () => {
  const Hd = 10, b = 3, n = 0.5 * (0.5 + 0.2), Bn = 10, D = 2;
  // 片側: 0〜Bn/2 は高さ Hd、その外は地面が Hd + D に届くまで高さ Hd + D
  const F = (T, s0, s1) => { const g = (s) => -b * (T - K * s) ** 2 / (2 * K) - n * (T - K * s) ** 3 / (3 * K); return g(s1) - g(s0); };
  const Vth = 2 * (F(Hd, 0, Bn / 2) + F(Hd + D, Bn / 2, (Hd + D) / K));
  const r = evalDam(ctx, dam, { height: Hd, crestWidth: b, upSlope: 0.5, downSlope: 0.2, notchWidth: Bn, notchDepth: D });
  const err = Math.abs(r.Vdam - Vth) / Vth;
  console.log(`  袖あり Vdam=${r.Vdam.toFixed(0)} 理論=${Vth.toFixed(0)} 堤長(袖の端まで)=${r.damLength.toFixed(1)}`);
  assert.ok(err < 0.03, `誤差 ${(err * 100).toFixed(1)}%`);
  assert.ok(Math.abs(r.damLength - 2 * (Hd + D) / K) < 1.5);
  assert.ok(Math.abs(r.crestLength - 2 * Hd / K) < 1.5, '堆砂に使う堤長は水通し天端の高さで決める');
  // 袖は堆砂の量を変えない (計画堆砂面は水通し天端から引く)
  const r0 = evalDam(ctx, dam, { height: Hd, damType: 'open', notchDepth: 0 });
  const r1 = evalDam(ctx, dam, { height: Hd, damType: 'open', notchWidth: Bn, notchDepth: D });
  assert.ok(Math.abs(r0.Vtrap - r1.Vtrap) < 1e-6 * r0.Vtrap + 1);
});

test('探索が全地点を評価し、上位を返す', async () => {
  const prof = channelProfile(ctx, dam);
  const res = await scanChannel(ctx, prof, { height: 10, damType: 'open', ratio: 0.5 }, 20);
  assert.ok(res.length > 20);
  const best = pickBest(res, 3);
  assert.ok(best.length >= 1);
});

import { debrisConcentration, outflowCorrection, fillTable, fillParam, fillSurface, OUTFLOW_DEFAULTS } from '../web/js/core.js';

test('土石流濃度と流出補正率が式どおり', () => {
  const o = OUTFLOW_DEFAULTS;
  // θ=15°: 1200*0.2679/(1400*(0.7002-0.2679)) = 0.531 → 上限 0.54 未満なのでそのまま
  assert.ok(Math.abs(debrisConcentration(Math.tan(15 * Math.PI / 180), o) - 0.5312) < 2e-3);
  assert.equal(debrisConcentration(Math.tan(3 * Math.PI / 180), o), 0.3);   // 下限
  assert.equal(debrisConcentration(Math.tan(25 * Math.PI / 180), o), 0.54); // 上限 0.9C*
  // A=0.36 km²: 0.05*(log10 0.36 - 2)^2 + 0.05 = 0.348
  assert.ok(Math.abs(outflowCorrection(0.36) - 0.348) < 2e-3);
  assert.equal(outflowCorrection(1000), 0.1);
});

test('たまる様子: はじめは谷底を薄い層でおおい、そのあと堰堤の前から下から上がる', () => {
  const p = { height: 10, ratio: 0.5, damType: 'open' };
  const t = fillTable(ctx, dam, p);
  assert.equal(t.mode, 'onBed');
  const Vfull = t.vs[t.vs.length - 1];
  assert.ok(Math.abs(Vfull - evalDam(ctx, dam, p).Vfull) < 1e-6 * Vfull, '表のおわり = 計画堆砂面まで');
  for (let k = 1; k < t.vs.length; k++) assert.ok(t.vs[k] >= t.vs[k - 1] - 1e-6, '単調に増える');
  // 薄い層の間 (t ≤ 0.25) は、全体のごく一部
  const coat = fillSurface(ctx, dam, p, 'onBed', 0.25);
  assert.ok(coat.V < 0.15 * Vfull, `薄い層 ${coat.V} / ${Vfull}`);
  assert.ok(coat.maxD <= 0.5 + 1e-9, `薄い層の厚さ ${coat.maxD}`);
  // そのあと、堰堤の位置の面が下から上がる
  let prev = 0;
  for (const x of [0.4, 0.6, 0.8, 1]) {
    const f = fillSurface(ctx, dam, p, 'onBed', x);
    const a = f.anchor - ctx.z[dam];
    assert.ok(a >= prev - 1e-9, `t=${x}: 堰堤の位置の面が下がった`);
    prev = a;
  }
  assert.ok(Math.abs(prev - 10) < 1e-6, `最後は天端 (${prev})`);
});

import { bedWidthAt, outflowVolume, makeContext as mk } from '../web/js/core.js';

test('計画堆砂勾配は 1/6 を上限にする (指針 p.40)', () => {
  // 河床勾配 0.1 × 比率 0.67 = 0.067 (上限未満)
  assert.equal(evalDam(ctx, dam, { ratio: 0.67, damType: 'open' }).depCapped, false);
  // 上限を 0.03 にすると頭打ち
  const r = evalDam(ctx, dam, { ratio: 0.67, depCap: 0.03, damType: 'open' });
  assert.ok(r.depCapped && Math.abs(r.idep - 0.03) < 1e-9);
});

test('渓床幅 Bd を台形の谷で正しく推定する', () => {
  // 底幅 10 m の平らな谷 + 側壁 40°、南へ 10% で下る
  const W = 81, H = 60, cell = 1, cx = 40, half = 5, side = Math.tan(40 * Math.PI / 180);
  const z = new Float32Array(W * H), rec = new Int32Array(W * H), acc = new Float32Array(W * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = r * W + c, dx = Math.max(0, Math.abs(c - cx) - half);
    z[i] = 100 - 0.1 * r + side * dx;
    rec[i] = r < H - 1 ? i + W : -1; acc[i] = r + 1;
  }
  const c2 = mk({ width: W, height: H, cell }, z, rec, acc);
  const b = bedWidthAt(c2, 30 * W + cx);
  assert.ok(b.ok && Math.abs(b.width - 11) <= 1.5, `Bd=${b.width}`); // 10 m の底 + 両端の半セル
});

test('流出土砂量: 入力の Bd と 1,000 m3 の下限', () => {
  const src = { L11: 100, L12: 0, bdOkLen: 0, bdMean: 0, total: 0.01e6, area: [0, 0, 0, 0] };
  const o = outflowVolume(src, 0.3, { bdMode: 'manual', bedWidth: 3, bedDepth: 1, slideMode: 'none', baseMin: true });
  assert.equal(o.Vbed, 300);
  assert.equal(o.V, 1000); assert.ok(o.minApplied);
  const o2 = outflowVolume(src, 0.3, { bdMode: 'manual', bedWidth: 3, bedDepth: 1, slideMode: 'none', baseMin: false });
  assert.equal(o2.V, 300);
});
