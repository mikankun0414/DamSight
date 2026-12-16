// 堰堤の種類・水通し (袖)・同じ計画の複数の堰堤 のテスト。
// V 字谷 (河床勾配 S、側壁 K) では、堰堤の位置で高さ A、勾配 g の面と河床の間の体積が
//   V(A, g) = A^3 / (3 K (S - g))
// になる (谷を横に水平に満たした場合)。これを答えにする。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalDam, fillTable, fillSurface, damWall, routePlan, validateDamParams, DEFAULTS } from '../web/js/core.js';
import { terrain } from './helpers.mjs';

const S = 0.1, K = 0.5, CELL = 2;
const W = 61, H = 400, cx = 30;
const ctx = terrain(W, H, CELL, (r, c) => 500 - S * r * CELL + K * Math.abs(c - cx) * CELL, 2000);
const Vth = (A, g) => (A > 0 ? A ** 3 / (3 * K * (S - g)) : 0);
const near = (a, b, tol) => Math.abs(a - b) <= tol * Math.max(1, Math.abs(b));
const damB = 350 * W + cx; // 下流の堰堤
const damA = 300 * W + cx; // 100 m 上流の堰堤

test('不透過型と部分透過型: 平常時堆砂面の始まる高さが違う (指針 図-13)', () => {
  const Hd = 10, ratio = 0.67, hp = 5; // ip = 0.067, inorm = 0.05
  const ip = S * ratio, inorm = S * 0.5;
  const closed = evalDam(ctx, damB, { height: Hd, ratio, damType: 'closed' });
  const partial = evalDam(ctx, damB, { height: Hd, ratio, damType: 'partial', permHeight: hp });
  const open = evalDam(ctx, damB, { height: Hd, ratio, damType: 'open' });
  const thC = Vth(Hd, ip) - Vth(Hd, inorm), thP = Vth(Hd, ip) - Vth(Hd - hp, inorm), thO = Vth(Hd, ip);
  console.log(`  不透過 ${closed.capture.toFixed(0)} (理論 ${thC.toFixed(0)}) / 部分透過 ${partial.capture.toFixed(0)} (理論 ${thP.toFixed(0)}) / 透過 ${open.capture.toFixed(0)} (理論 ${thO.toFixed(0)})`);
  assert.ok(near(closed.capture, thC, 0.06), 'closed');
  assert.ok(near(partial.capture, thP, 0.05), 'partial');
  assert.ok(near(open.capture, thO, 0.05), 'open');
  assert.ok(closed.capture < partial.capture && partial.capture < open.capture);
  assert.ok(near(partial.Vnormal, Vth(Hd - hp, inorm), 0.08), `平常時の堆積 ${partial.Vnormal}`);
  assert.equal(partial.nAnchor, partial.crest - hp);
  // 透過部が H より高いときは H で頭打ち (平常時の堆積なし = 透過型と同じ)
  const allPerm = evalDam(ctx, damB, { height: Hd, ratio, damType: 'partial', permHeight: 50 });
  assert.ok(near(allPerm.capture, open.capture, 0.01));
});

test('たまる様子の表: ふだんの土砂も土石流も上流から来る。土石流は平常時堆砂面の上にたまる', () => {
  const p = { height: 10, ratio: 0.67, damType: 'partial', permHeight: 5 };
  const r = evalDam(ctx, damB, p);
  const tn = fillTable(ctx, damB, p, 12, 'normal');
  const td = fillTable(ctx, damB, p, 12, 'debris');
  assert.equal(tn.mode, 'normal');
  assert.equal(td.mode, 'onNormal');
  const last = (t) => t.vs[t.vs.length - 1];
  // 表のおわり = 計算結果 (同じ面から数えるので一致する)
  assert.ok(near(last(tn), r.Vnormal, 1e-9), `ふだん ${last(tn)} vs ${r.Vnormal}`);
  assert.ok(near(last(td), r.capture, 1e-9), `土石流 ${last(td)} vs ${r.capture}`);
  assert.ok(near(r.capture, r.Vfull - r.Vnormal, 1e-9), '計画捕捉量 = 計画堆砂面まで − 平常時堆砂面まで');
  // どちらも単調に増える
  for (const t of [tn, td]) for (let k = 1; k < t.vs.length; k++) assert.ok(t.vs[k] >= t.vs[k - 1] - 1e-6);
  // 上流から来る: はじめ (t < 0.25) は薄い層の先端が上流から堰堤へ進む。そのあと堰堤の前から面が上がる
  for (const [mode, opt] of [['normal', p], ['onNormal', p], ['onBed', { ...p, damType: 'open' }]]) {
    let prevNear = Infinity, prevFar = 0, prevA = -Infinity;
    for (const t of [0.05, 0.15, 0.25, 0.5, 0.75, 1]) {
      const f = fillSurface(ctx, damB, opt, mode, t);
      const dist = Array.from(f.cells, (i) => (350 - Math.floor(i / W)) * CELL);
      const nearest = Math.min(...dist), farthest = Math.max(...dist);
      if (t <= 0.15) assert.ok(nearest >= 30, `${mode} t=${t}: 堰堤から ${nearest} m の所にもうたまっている`);
      assert.ok(nearest <= prevNear + 1e-9, `${mode} t=${t}: 先端が上流へ戻った`);
      assert.ok(farthest >= prevFar - 2 * CELL, `${mode} t=${t}: 上流の端が下がった`);
      assert.ok(f.anchor >= prevA - 1e-9, `${mode} t=${t}: 堰堤の位置の面が下がった`);
      prevNear = nearest; prevFar = farthest; prevA = f.anchor;
    }
    assert.ok(prevNear <= 2 * CELL, `${mode}: 最後に堰堤まで届いていない (${prevNear} m)`);
  }
  // 除石ありは河床から計画堆砂面まで
  const tr = fillTable(ctx, damB, { ...p, removal: true }, 12, 'debris');
  assert.equal(tr.mode, 'onBed');
});

test('たまる様子: あとの段階は前の段階の土砂をすべて覆う (途中で浮いた堆砂が出ない)', () => {
  // 堰堤の近くの斜面に、上流で本川へ合流する水路 (上流へ流れる) がある谷。
  // 水路のセルは合流点の距離 l (約 120 m) を受け継ぐので、途中の段階で堰堤の近くが範囲から外れると、
  // 面をならせず、水路の所だけ堆砂が浮いていた (実地形の堰堤の両はしの「ひれ」と同じ)。
  const rJ = 290, rE = 346, cd = cx + 12; // 合流する行・水路の下流端・水路の列
  const zd = (r) => 442.5 + 0.01 * (r - rJ) * CELL; // 水路の底 (下流ほど高い = 上流へ流れる)
  const ctx2 = terrain(W, H, CELL, (r, c) => {
    const z0 = 500 - S * r * CELL + K * Math.abs(c - cx) * CELL;
    if (r === rJ && c > cx && c <= cd) return Math.min(z0, 442 + 0.5 * (c - cx) / (cd - cx)); // 本川へ下りる溝
    if (r > rJ && r <= rE) {
      if (c === cd) return zd(r);
      if (c === cd - 1 || c === cd + 1) return Math.max(z0, zd(r) + 0.5); // 水路の両側の土手
    }
    return z0;
  }, 2000);
  const cases = [
    [ctx, { height: 10, ratio: 0.67, damType: 'closed' }, 'onNormal'],
    [ctx, { height: 10, ratio: 0.67, damType: 'partial', permHeight: 5 }, 'onNormal'],
    [ctx, { height: 10, ratio: 0.67, damType: 'closed' }, 'normal'],
    [ctx, { height: 10, ratio: 0.5, damType: 'open' }, 'onBed'],
    [ctx2, { height: 10, ratio: 0.67, damType: 'closed' }, 'onNormal'],
    [ctx2, { height: 10, ratio: 0.67, damType: 'closed' }, 'normal'],
    [ctx2, { height: 10, ratio: 0.67, damType: 'open' }, 'onBed'],
  ];
  for (const [cx_, p, mode] of cases) {
    const name = `${cx_ === ctx ? 'V字谷' : '水路つき'} ${p.damType} ${mode}`;
    let prev = null;
    for (const t of [0.2, 0.4, 0.6, 0.8, 0.9, 1]) {
      const f = fillSurface(cx_, damB, p, mode, t);
      const top = new Map();
      for (let k = 0; k < f.cells.length; k++) top.set(f.cells[k], cx_.z[f.cells[k]] + f.depths[k]);
      if (prev) {
        for (const [i, v] of prev) {
          assert.ok(top.has(i), `${name} t=${t}: 前の段階のセル ${i} が消えた`);
          assert.ok(top.get(i) >= v - 1e-6, `${name} t=${t}: セル ${i} の面が下がった`);
        }
      }
      prev = top;
    }
  }
});

test('上流の堰堤の堤体を越えて堆砂は広がらない (同じ計画の堰堤)', () => {
  const Hd = 10, ratio = 0.5, g = S * ratio; // 堆砂長 200 m、上流の堰堤は 100 m 上流
  const alone = evalDam(ctx, damB, { height: Hd, ratio, damType: 'open' });
  const wallA = damWall(ctx, damA, { height: 10 });
  const blocked = evalDam(ctx, damB, { height: Hd, ratio, damType: 'open', barriers: [wallA] });
  // 100 m までの体積: (A^3 - (A - (S-g)·100)^3) / (3K(S-g))
  const th = (Hd ** 3 - (Hd - (S - g) * 100) ** 3) / (3 * K * (S - g));
  console.log(`  単独 ${alone.Vtrap.toFixed(0)} (理論 ${Vth(Hd, g).toFixed(0)}) / 上流に堰堤 ${blocked.Vtrap.toFixed(0)} (理論 ${th.toFixed(0)}) 長さ ${blocked.length.toFixed(0)} m`);
  assert.ok(near(alone.Vtrap, Vth(Hd, g), 0.05));
  assert.ok(near(blocked.Vtrap, th, 0.05));
  assert.ok(blocked.length <= 100 + 2 * CELL);
  // 上流の堰堤が低く (袖なし H=3)、面がその上を越えるときは止めない
  const lowA = damWall(ctx, damA, { height: 3, notchDepth: 0 });
  const over = evalDam(ctx, damB, { height: Hd, ratio, damType: 'open', barriers: [lowA] });
  assert.ok(near(over.Vtrap, alone.Vtrap, 0.03), `越える場合 ${over.Vtrap} vs ${alone.Vtrap}`);
});

test('上流の堰堤: 計画堆砂面は越えるが平常時堆砂面は越えないとき、平常時の堆砂はその先に入れない', () => {
  // B (H=10, 計画 0.067, 平常時 0.05)、100 m 上流に A (袖なし H=6)。A の位置で 計画堆砂面 16.7 m > A の上端 16 m > 平常時堆砂面 15 m
  const p = { height: 10, ratio: 0.67, damType: 'closed', keepCells: true };
  const wallA = damWall(ctx, damA, { height: 6, notchDepth: 0 });
  const r = evalDam(ctx, damB, { ...p, barriers: [wallA] });
  const g = S * 0.5, thN = (10 ** 3 - (10 - (S - g) * 100) ** 3) / (3 * K * (S - g)); // 平常時は A で止まる
  console.log(`  平常時 ${r.Vnormal.toFixed(0)} (A で止まる理論 ${thN.toFixed(0)}) / 計画捕捉量 ${r.capture.toFixed(0)}`);
  assert.ok(near(r.Vnormal, thN, 0.05), `平常時 ${r.Vnormal} vs ${thN}`);
  const behind = (cells) => Array.from(cells).filter((i) => Math.floor(i / W) < 300).length;
  assert.equal(behind(r.normalCells), 0, '平常時の堆砂が A の先にある');
  assert.ok(behind(r.cells) > 0, '計画堆砂面は A を越えるので、その先にも入る');
  assert.ok(near(r.capture, r.Vfull - r.Vnormal, 1e-9));
  // 途中の段階: ふだんの土砂は A を越えないので、どの段階も A の先に入れない。
  // 土石流は計画堆砂面が A を越えるので、上流 (A の先) から来てたまる。表は単調に増え、あとの段階は前を覆う
  for (const [opt, mode] of [[{ ...p, barriers: [wallA] }, 'onNormal'], [{ ...p, barriers: [wallA] }, 'normal'], [{ ...p, damType: 'open', barriers: [wallA] }, 'onBed']]) {
    let prev = null;
    for (const t of [0.2, 0.4, 0.6, 0.8, 0.9, 0.95, 1]) {
      const f = fillSurface(ctx, damB, opt, mode, t);
      const top = new Map();
      for (let k = 0; k < f.cells.length; k++) top.set(f.cells[k], ctx.z[f.cells[k]] + f.depths[k]);
      if (prev) for (const [i, v] of prev) assert.ok(top.has(i) && top.get(i) >= v - 1e-6, `${mode} t=${t} セル ${i}`);
      if (mode === 'normal') assert.equal(behind(f.cells), 0, `t=${t}: ふだんの土砂が A の先にたまった`);
      prev = top;
    }
    const tb = fillTable(ctx, damB, opt, 12, mode === 'normal' ? 'normal' : 'debris');
    for (let k = 1; k < tb.vs.length; k++) assert.ok(tb.vs[k] >= tb.vs[k - 1] - 1e-6, `${mode} 表が減った`);
  }
});

test('同じ計画の堰堤: 上流でとめた分を下流の堰堤に来る量から引く', () => {
  const rA = evalDam(ctx, damA, { height: 8, damType: 'open' });
  const rB = evalDam(ctx, damB, { height: 10, damType: 'open' });
  const dams = [
    { idx: damB, cells: rB.axisCells, Vout: 50000, Vtrap: 30000 },
    { idx: damA, cells: rA.axisCells, Vout: 40000, Vtrap: 12000 },
  ];
  const plan = routePlan(ctx, dams);
  const [b, a] = plan.per;
  assert.equal(a.down, 0, 'A のすぐ下流は B');
  assert.equal(b.down, -1);
  assert.equal(a.inflow, 40000); assert.equal(a.captured, 12000); assert.equal(a.passed, 28000);
  assert.equal(b.inflow, 50000 - 12000); assert.equal(b.captured, 30000); assert.equal(b.passed, 8000);
  assert.deepEqual(plan.outlets, [0]);
  assert.equal(plan.totalOut, 50000); assert.equal(plan.totalCaptured, 42000); assert.equal(plan.totalPassed, 8000);
  // 上流でとめた量が下流の流出土砂量より多くても、来る量は 0 未満にしない
  const p2 = routePlan(ctx, [{ ...dams[0], Vout: 5000 }, dams[1]]);
  assert.equal(p2.per[0].inflow, 0);
  assert.deepEqual(plan.conflicts, []);
});

test('同じ計画の堰堤: 堰堤のセルの集水面積が小さくても、流れの順 (上流から) に計算する', () => {
  // 下流の堰堤 B の地点を谷底の脇 (集水面積が小さいセル) にしても、堤軸で本川を受ければ A の下流
  const rA = evalDam(ctx, damA, { height: 8, damType: 'open' });
  const rB = evalDam(ctx, damB, { height: 10, damType: 'open' });
  const side = 350 * W + cx + 2;
  assert.ok(ctx.acc[side] < ctx.acc[damA], '前提: B の地点の集水面積が A より小さい');
  const plan = routePlan(ctx, [
    { idx: side, cells: rB.axisCells, Vout: 50000, Vtrap: 40000 },
    { idx: damA, cells: rA.axisCells, Vout: 40000, Vtrap: 30000 },
  ]);
  assert.equal(plan.per[1].down, 0);
  assert.equal(plan.per[0].inflow, 20000, '上流の A でとめた 30,000 を引く');
  assert.equal(plan.totalCaptured, 50000);
  assert.ok(plan.totalCaptured <= plan.totalOut);
});

test('同じ計画の堰堤: 堤軸がおたがいの流れをまたぐ (重なる) ときは輪を切って注意を返す', () => {
  const rA = evalDam(ctx, damA, { height: 8, damType: 'open' });
  const rB = evalDam(ctx, damB, { height: 10, damType: 'open' });
  // A の堤軸に、B より下流の本川のセルを足す (B の流れが A の堤軸に当たる)
  const plan = routePlan(ctx, [
    { idx: damB, cells: rB.axisCells, Vout: 50000, Vtrap: 10000 },
    { idx: damA, cells: [...rA.axisCells, 360 * W + cx], Vout: 40000, Vtrap: 30000 },
  ]);
  assert.deepEqual(plan.conflicts, [[0, 1]], '集水面積の大きい B を下流として切る');
  assert.deepEqual(plan.outlets, [0]);
  assert.equal(plan.per[1].down, 0);
  assert.equal(plan.per[0].upCaptured, 30000);
  assert.equal(plan.per[1].upCaptured, 0, '自分でとめた量を自分に足さない');
  assert.ok(plan.totalCaptured <= plan.totalOut);
});

test('入力の確認: 水通しと透過部の高さ', () => {
  assert.deepEqual(validateDamParams({ ...DEFAULTS }), []);
  assert.ok(validateDamParams({ ...DEFAULTS, notchDepth: -1 }).length === 1);
  assert.ok(validateDamParams({ ...DEFAULTS, notchWidth: NaN }).length === 1);
  assert.ok(validateDamParams({ ...DEFAULTS, damType: 'partial', permHeight: 0 }).length === 1);
  assert.deepEqual(validateDamParams({ ...DEFAULTS, damType: 'closed', permHeight: 0 }), []);
});
