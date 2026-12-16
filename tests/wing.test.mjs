// 袖まで積もったときの量 (参考) のテスト。
// V 字谷 (河床勾配 S、側壁 K) では、堰堤の位置で高さ A、勾配 g の面と河床の間の体積が V(A, g) = A^3 / (3 K (S - g))。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalDam, wingFill } from '../web/js/core.js';
import { terrain } from './helpers.mjs';

const S = 0.1, K = 0.5, CELL = 2;
const W = 61, H = 400, cx = 30;
const bed = (r) => 500 - S * r * CELL;
const ctx = terrain(W, H, CELL, (r, c) => bed(r) + K * Math.abs(c - cx) * CELL, 2000);
const Vth = (A, g) => A ** 3 / (3 * K * (S - g));
const dam = 350 * W + cx;
const Hd = 10, wing = 2, ratio = 0.67, ip = S * ratio, inorm = S * 0.5;
const base = { height: Hd, ratio, notchDepth: wing };
const run = (opt, c = ctx) => { const p = { ...base, ...opt }, r = evalDam(c, dam, p); return { r, w: wingFill(c, dam, p, r) }; };
const near = (a, b, tol, what) => assert.ok(Math.abs(a - b) <= tol * b, `${what}: ${a.toFixed(0)} (理論 ${b.toFixed(0)})`);

test('透過型: いまの河床から、袖の上端を通る計画勾配の面まで', () => {
  const { w } = run({ damType: 'open' });
  near(w.V, Vth(Hd + wing, ip), 0.05, '透過');
});

test('不透過型: ふだんの土砂は水通しまでのまま、その上から袖の上端の面まで', () => {
  const { w } = run({ damType: 'closed' });
  near(w.V, Vth(Hd + wing, ip) - Vth(Hd, inorm), 0.06, '不透過');
});

test('不透過型 + 除石: いまの河床から数える', () => {
  const { w } = run({ damType: 'closed', removal: true });
  near(w.V, Vth(Hd + wing, ip), 0.06, '除石');
});

test('部分透過型: ふだんの土砂は透過部の下端までのまま', () => {
  const { w } = run({ damType: 'partial', permHeight: 5 });
  near(w.V, Vth(Hd + wing, ip) - Vth(Hd - 5, inorm), 0.05, '部分透過');
});

test('増える分は、水通しまでの面と袖の上端までの面の差', () => {
  const { r, w } = run({ damType: 'closed' });
  near(w.V - r.Vtrap, Vth(Hd + wing, ip) - Vth(Hd, ip), 0.08, '増える分');
  assert.equal(w.problem, null);
});

test('袖なし (水通しの深さ 0) では出さない', () => {
  assert.equal(run({ notchDepth: 0 }).w, null);
});

test('水通しの高さでは閉じても、袖の高さで閉じない谷では、量を出さずに理由を返す', () => {
  // 谷の壁が河床 + 11 m で終わり、その外は平ら (H 10 m は閉じ、袖の上端 12 m は閉じない)
  const low = terrain(W, H, CELL, (r, c) => bed(r) + Math.min(11, K * Math.abs(c - cx) * CELL), 2000);
  const { r, w } = run({ damType: 'open' }, low);
  assert.ok(!r.open, '前提: 水通しの高さでは閉じる');
  assert.equal(w.problem, 'open');
  assert.equal(w.V, null);
});

test('水通しの高さですでに谷が閉じないときも、量を出さない', () => {
  const low = terrain(W, H, CELL, (r, c) => bed(r) + Math.min(6, K * Math.abs(c - cx) * CELL), 2000);
  assert.equal(run({ damType: 'open' }, low).w.problem, 'open');
});

test('袖の高さだけ尾根を越えて、となりの谷をまたぐときは、量を出さない', () => {
  // 右に尾根 (河床 + 11 m)、その向こうに深い谷。H 10 m では尾根に当たって止まり、袖の上端 12 m では越える
  const two = terrain(121, H, CELL, (r, c) => {
    const x = (c - cx) * CELL;
    if (x <= 22) return bed(r) + K * Math.abs(x);
    if (x <= 62) return bed(r) + 11;
    return bed(r) - 6 + K * Math.abs(x - 100);
  }, 2000);
  const d2 = 350 * 121 + cx, p = { ...base, damType: 'open' };
  const w = wingFill(two, d2, p, evalDam(two, d2, p));
  assert.ok(w.problem === 'cross' || w.problem === 'open', String(w.problem));
  assert.equal(w.V, null);
});
