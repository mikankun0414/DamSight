// 土砂の出どころ (流出土砂量の計算に使う場所) を場所ごと・谷ごとに分けるテスト
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalDam, catchmentSources, outflowVolume, sourceShares, stepLen, mainDonor, zeroCandidates, withZeroLines, rasterLine, heightLimit, pickBest } from '../web/js/core.js';
import { terrain } from './helpers.mjs';

/** 渓流の上のはし h から、渓流でないセルを通って上流へ行く最長の道の長さ (テスト用に別に数える) */
function longestUp(ctx, h) {
  const { donorStart, donors, isCh } = ctx;
  const order = [h];
  for (let a = 0; a < order.length; a++) {
    const c = order[a];
    for (let q = donorStart[c]; q < donorStart[c + 1]; q++) if (!isCh[donors[q]]) order.push(donors[q]);
  }
  const up = new Map();
  for (let a = order.length - 1; a >= 0; a--) {
    const c = order[a];
    let m = 0;
    for (let q = donorStart[c]; q < donorStart[c + 1]; q++) {
      const d = donors[q]; if (isCh[d]) continue;
      const v = up.get(d) + stepLen(ctx, d, c); if (v > m) m = v;
    }
    up.set(c, m);
  }
  return up.get(h);
}
/** 集水域の中の、渓流の上のはし (渓流で、上流に渓流のセルが無い) */
function channelHeads(ctx, src) {
  const out = [];
  for (const c of src.cells) {
    if (!ctx.isCh[c]) continue;
    let ch = false;
    for (let q = ctx.donorStart[c]; q < ctx.donorStart[c + 1]; q++) if (ctx.isCh[ctx.donors[q]]) ch = true;
    if (!ch) out.push(c);
  }
  return out;
}

// 本川 (北→南へ流れる V 字谷) に、北東から支流が合流する地形
const W = 140, H = 200, cell = 2, c0 = 50, rj = 120;
const S = 0.12, St = 0.15, k = 0.5;
const floorMain = (r) => 100 + S * (H - 1 - r) * cell;
const ctx = terrain(W, H, cell, (r, c) => {
  const zm = floorMain(r) + k * Math.abs(c - c0) * cell;
  const s = ((r - rj) * -0.6 + (c - c0) * 0.8) * cell;   // 合流点から支流をさかのぼる向きの距離
  const d = Math.abs((r - rj) * 0.8 + (c - c0) * 0.6) * cell; // 支流の谷の線からの距離
  const zt = s > 0 ? floorMain(rj) + St * s + k * d : Infinity;
  return Math.min(zm, zt);
}, 4000);
const dam = 170 * W + c0;
const res = evalDam(ctx, dam, { height: 8 });
const src = catchmentSources(ctx, dam, { roots: res.axisCells }); // 0次谷は標準 (図-6 どおり)
const rel = (a, b) => Math.abs(a - b) / Math.max(1, Math.abs(b));
const sumSeg = (s, t) => { let v = 0; for (let q = 0; q < s.cells.length; q++) if (s.kind[q] === t) v += s.seg[q]; return v; };

test('出どころの場所: 種類ごとの長さの合計が L_dy11・0次谷の谷筋・最上端〜分水嶺と同じ (3 通りの数え方)', () => {
  for (const zeroMode of ['head', 'branch', 'all']) {
    const s = catchmentSources(ctx, dam, { zeroArea: 1000, zeroMode, roots: res.axisCells });
    assert.ok(s.L11 > 0 && s.L12head > 0, zeroMode);
    assert.ok(rel(sumSeg(s, 1), s.L11) < 1e-9, `${zeroMode} 渓床 ${sumSeg(s, 1)} vs ${s.L11}`);
    assert.ok(rel(sumSeg(s, 2), s.L12valley) < 1e-9, `${zeroMode} 0次谷の谷筋 ${sumSeg(s, 2)} vs ${s.L12valley}`);
    assert.ok(rel(sumSeg(s, 3), s.L12head) < 1e-5, `${zeroMode} 最上端〜分水嶺 ${sumSeg(s, 3)} vs ${s.L12head}`);
  }
  assert.equal(src.zeroMode, 'head');
});

test('0次谷 (図-6): 渓流の上のはしごとに、いちばん遠い分水嶺までの 1 本だけを数える', () => {
  const heads = channelHeads(ctx, src);
  assert.ok(heads.length >= 2, `上のはし ${heads.length}`);
  const expect = heads.reduce((a, h) => a + longestUp(ctx, h), 0);
  assert.equal(src.L12valley, 0);
  assert.equal(src.zeroHeads, heads.length);
  assert.ok(rel(src.L12, expect) < 1e-5, `${src.L12} vs ${expect}`);
  const br = catchmentSources(ctx, dam, { zeroArea: 1000, zeroMode: 'branch', roots: res.axisCells });
  const all = catchmentSources(ctx, dam, { zeroArea: 1000, zeroMode: 'all', roots: res.axisCells });
  // 'branch' の谷筋は 'all' の谷筋の一部なので、'all' より長くならない (小数の誤差 1e-6 まで)。
  // 'branch' は上のはしに谷筋が入ると上のはしからの最長の道を数えないので、'head' より短いこともある (順番は決めない)
  assert.ok(br.L12 <= all.L12 * (1 + 1e-6), `${br.L12} ${all.L12}`);
  assert.ok(br.L12valley > 0 && all.L12valley >= br.L12valley, `${br.L12valley} ${all.L12valley}`);
});

test('堤軸のセル (root) どうし・root から集水域へ流れ込んでも、前の計算の値に左右されない (上流から順に計算する)', () => {
  const heads = channelHeads(ctx, src);
  assert.ok(heads.length >= 2, `上のはし ${heads.length}`);
  const upDonor = (c) => {
    let b = -1, bv = -1;
    for (let q = ctx.donorStart[c]; q < ctx.donorStart[c + 1]; q++) {
      const d = ctx.donors[q]; if (ctx.isCh[d]) continue;
      const v = longestUp(ctx, d) + stepLen(ctx, d, c); if (v > bv) { bv = v; b = d; }
    }
    return b;
  };
  const [h1, h2] = heads;
  const p1 = upDonor(h1);                   // p1 → h1: root どうし (流れ込む側 p1 を先に並べる)
  const x2 = upDonor(h2), p2 = upDonor(x2); // p2 → x2 (root でない) → h2: root から集水域へ
  assert.ok(p1 >= 0 && x2 >= 0 && p2 >= 0);
  const roots = [...res.axisCells, p1, h1, p2];
  for (const fill of [0, 12345, -777]) {
    if (ctx.srcUp) ctx.srcUp.fill(fill);
    const s = catchmentSources(ctx, dam, { roots });
    // 集水域は同じなので、0次谷の長さも同じ
    assert.ok(rel(s.L12, src.L12) < 1e-6, `前の値 ${fill}: L12 ${s.L12} vs ${src.L12}`);
    assert.ok(rel(sumSeg(s, 3), s.L12head) < 1e-5, `前の値 ${fill}: 線の合計 ${sumSeg(s, 3)} vs ${s.L12head}`);
  }
});

test('0次谷 (図-6): 平らで長い斜面の平行な流れ筋は 0次谷に数えない (以前の数え方は斜面のしま模様を数えていた)', () => {
  // 平らな斜面が 300 m ずつ続く V 字谷 (5 m メッシュ)。D8 の平行な流れ筋は、0次谷とみなす集水面積 1,000 m² を超える
  const Wv = 121, Hv = 200, cv = 5, mid = 60;
  const v = terrain(Wv, Hv, cv, (r, c) => 50 + 0.1 * (Hv - 1 - r) * cv + 0.4 * Math.abs(c - mid) * cv, 20000);
  const damV = 190 * Wv + mid;
  const rv = evalDam(v, damV, { height: 6 });
  const head = catchmentSources(v, damV, { roots: rv.axisCells });
  const all = catchmentSources(v, damV, { zeroArea: 1000, zeroMode: 'all', roots: rv.axisCells });
  const heads = channelHeads(v, head);
  assert.equal(heads.length, 1, '渓流は谷の線 1 本');
  // 図-6: 渓流の上のはしから、流域のいちばん遠い分水嶺までの 1 本 (ここでは横の尾根のかど)
  const h = heads[0];
  assert.ok(rel(head.L12, longestUp(v, h)) < 1e-6, `L12 ${head.L12} vs ${longestUp(v, h)}`);
  assert.equal(head.zeroHeads, 1);
  // 印を付けた 0次谷のセルは、上のはしから上流へつながる 1 本の道
  let n3 = 0; for (const t of head.kind) if (t === 3) n3++;
  assert.ok(n3 > 0 && n3 <= head.L12 / v.cell + 1, `0次谷のセル ${n3}`);
  // 以前の数え方は、斜面の平行な流れ筋をたくさん数えて何倍にもなる
  assert.ok(all.L12 > head.L12 * 5, `以前 ${all.L12} / 図-6 ${head.L12}`);
  console.log(`平らな斜面の V 字谷: 図-6 ${head.L12.toFixed(0)} m / 以前 ${all.L12.toFixed(0)} m`);
});

test('出どころの量: 場所ごとの量を足すと 流出土砂量の式の V_dy11・V_dy12 と同じ (入力の幅・LP 推定・調査値)', () => {
  const o1 = outflowVolume(src, res.i0, { bedWidth: 4, bedDepth: 1.5, zeroWidth: 2, zeroDepth: 0.5 });
  const s1 = sourceShares(ctx, src, o1);
  assert.ok(rel(s1.Vbed, o1.Vbed) < 1e-9 && rel(s1.Vzero, o1.Vslide) < 1e-5, `${s1.Vbed}/${o1.Vbed} ${s1.Vzero}/${o1.Vslide}`);
  assert.ok(rel(s1.total, o1.Vmovable) < 1e-5);
  const o2 = outflowVolume(src, res.i0, { bdMode: 'dem' });
  const s2 = sourceShares(ctx, src, o2);
  assert.ok(rel(s2.Vbed, o2.Vbed) < 1e-6, `LP 推定 ${s2.Vbed} vs ${o2.Vbed}`);
  // 調査値の崩壊土砂量は場所が分からないので、場所ごとの量には入れない
  const o3 = outflowVolume(src, res.i0, { slideMode: 'survey', slideSurvey: 5000 });
  const s3 = sourceShares(ctx, src, o3);
  assert.equal(s3.Vzero, 0);
  assert.ok(rel(s3.total, o3.Vbed) < 1e-9);
});

test('谷ごとの割合: 本川と支流に分かれ、合計は 100%。支流のラベルは支流の上にある', () => {
  const o = outflowVolume(src, res.i0, {});
  const sh = sourceShares(ctx, src, o);
  const main = sh.branches.find((b) => b.name === '本川');
  const trib = sh.branches.find((b) => b.name === '支流 1');
  assert.ok(main && trib, sh.branches.map((b) => b.name).join(','));
  assert.ok(trib.share > 0.15, `支流の割合 ${trib.share}`);
  const sum = sh.branches.reduce((a, b) => a + b.share, 0) + sh.restShare;
  assert.ok(Math.abs(sum - 1) < 1e-9, `合計 ${sum}`);
  // 支流は北東 (列が大きく、行が合流点より上流) にある
  const tc = trib.label % W, tr = (trib.label / W) | 0;
  assert.ok(tc > c0 + 5 && tr < rj, `支流のラベル (${tr}, ${tc})`);
  // 本川のラベルは本川の谷の線の上
  assert.ok(Math.abs((main.label % W) - c0) <= 1, `本川のラベルの列 ${main.label % W}`);
});

test('谷ごとのラベル: 幹をさかのぼっても、堤軸のセルを越えてほかの谷に入らない', () => {
  const sh0 = sourceShares(ctx, src, outflowVolume(src, res.i0, {}));
  const trib = sh0.branches.find((b) => b.name === '支流 1');
  // 支流の合流点から 10 セル上の渓流のセルを堤軸のセルに加える (曲がって堤軸に戻る谷と同じ形)。
  // その上は別の谷になり、下の 10 セルの谷のラベルは、そのセルを越えて上の谷に付いてはいけない
  let r = trib.mouth;
  for (let g = 0; g < 10; g++) r = mainDonor(ctx, r);
  const s = catchmentSources(ctx, dam, { roots: [...res.axisCells, r] });
  const sh = sourceShares(ctx, s, outflowVolume(s, res.i0, {}), { minShare: 0, maxBranches: 100 });
  const pos = new Map(); s.cells.forEach((c, k) => pos.set(c, k));
  const low = sh.branches.find((b) => b.mouth === trib.mouth);
  assert.ok(low, '支流の下の部分');
  for (const b of sh.branches) assert.equal(sh.branch[pos.get(b.label)], b.id, `${b.name} のラベルがほかの谷にある`);
  assert.ok(low.stemLength <= 10 * cell * Math.SQRT2 + 1e-9, `下の部分の幹 ${low.stemLength} m`);
});

test('出どころのどの場所からも、流れに沿って下ると堰堤 (堤軸) に着く (再生のつぶが迷わない)', () => {
  const roots = new Set(Array.from(src.cells.subarray(0, src.nRoot)));
  let n = 0;
  for (let q = 0; q < src.cells.length; q++) {
    if (!src.kind[q]) continue;
    let c = src.cells[q], g = 0;
    while (!roots.has(c) && c >= 0 && g++ < ctx.n) c = ctx.rec[c];
    assert.ok(roots.has(c), `セル ${src.cells[q]} が堰堤に着かない`);
    n++;
  }
  assert.ok(n > 50);
});

test('堰堤から流れを下った先にある堤軸のセルは出発点にしない (曲がった谷で堤軸が同じ川をもう一度横切る形)', () => {
  // 堰堤の 5 セル下流の川のセルを、堤軸のセルとして渡す。その間の区間が集水域・渓床長に入ってはいけない
  let down = dam;
  for (let g = 0; g < 5; g++) down = ctx.rec[down];
  const s = catchmentSources(ctx, dam, { roots: [...res.axisCells, down] });
  assert.equal(s.cells.length, src.cells.length);
  assert.ok(rel(s.L11, src.L11) < 1e-9, `L11 ${s.L11} vs ${src.L11}`);
  assert.ok(rel(s.L12, src.L12) < 1e-6);
});

test('堰堤の水が堤軸に沿って隣のセルへ流れるとき、そのセルは出発点のまま (自分の谷を外さない)', () => {
  // 堰堤のすぐ下流のセルも堤軸のセルとして渡す (堤軸から出る前の区間)。外すのは堤軸から出たあとに横切る所だけ
  const next = ctx.rec[dam];
  const s = catchmentSources(ctx, dam, { roots: [...res.axisCells, next] });
  assert.ok(Array.from(s.cells.subarray(0, s.nRoot)).includes(next), '堰堤のすぐ下流の堤軸のセルが出発点から外れた');
  assert.ok(s.cells.length >= src.cells.length);
});

test('長い堤軸がとなりの低い谷を横切っても、その谷の流れは数えない (堤軸は堰堤から続く谷の中だけ)', () => {
  // 谷 A (列 30) の右に、天端より低い尾根 (列 55、谷 A の河床 + 5 m) をはさんで、20 m 低い谷 B (列 80)。
  // 堰堤 (谷 A、高さ 10 m) の堤軸は尾根を越えて谷 B を横切り、その先で閉じる
  const Wd = 121, Hd = 400, C = 2, Sl = 0.1;
  const v = terrain(Wd, Hd, C, (r, c) => {
    const bed = 600 - Sl * r * C;
    if (c < 30) return bed + 0.5 * (30 - c) * C;
    if (c <= 55) return bed + 0.1 * (c - 30) * C;
    return bed - 20 + 0.5 * Math.abs(c - 80) * C;
  }, 2000);
  const damV = 300 * Wd + 30;
  const rv = evalDam(v, damV, { height: 10 });
  const cols = rv.axisCells.map((i) => i % Wd);
  assert.ok(Math.max(...cols) < 70, `堤軸の出発点が谷 B まで続いている (列 ${Math.max(...cols)})`);
  const only = catchmentSources(v, damV, { roots: [] });
  const s = catchmentSources(v, damV, { roots: rv.axisCells });
  // 谷 B の河床 (列 80) は集水域に入らない
  assert.ok(!Array.from(s.cells).some((i) => Math.abs((i % Wd) - 80) <= 2), '谷 B が集水域に入った');
  assert.ok(s.L11 <= only.L11 * 1.05 + 10, `L11 ${s.L11} vs 堰堤だけ ${only.L11}`);
  // 堆砂も出どころと同じく谷 A だけ (谷 B にたまる計算にしない)
  const inB = Array.from(rv.cells).filter((i) => (i % Wd) > 55);
  assert.equal(inB.length, 0, `谷 B に堆砂のセルが ${inB.length} 個`);
  const inSrc = new Set(s.cells);
  const outside = Array.from(rv.cells).filter((i) => !inSrc.has(i));
  assert.equal(outside.length, 0, `出どころの集水域の外に堆砂のセルが ${outside.length} 個`);
  assert.ok(rv.Vtrap > 0, '谷 A の捕捉量が 0');
});

test('堤体がとなりの谷をまたぐと知らせ、またがない高さの上限 (尾根の高さ − 袖) を出す', () => {
  // 上と同じ地形: 谷 A (列 30) の右に、列 55 で河床 + 5 m の尾根、その先に 20 m 低い谷 B
  const Wd = 121, Hd = 400, C = 2, Sl = 0.1;
  const v = terrain(Wd, Hd, C, (r, c) => {
    const bed = 600 - Sl * r * C;
    if (c < 30) return bed + 0.5 * (30 - c) * C;
    if (c <= 55) return bed + 0.1 * (c - 30) * C;
    return bed - 20 + 0.5 * Math.abs(c - 80) * C;
  }, 2000);
  const damV = 300 * Wd + 30;
  const rv = evalDam(v, damV, { height: 10 }); // 袖の上端 = 河床 + 12 m > 尾根
  assert.ok(rv.crossing, 'またいでいるのに知らせない');
  assert.ok(Math.abs(rv.crossing.ridge - (rv.zb + 5)) < 0.3, `尾根の高さ ${rv.crossing.ridge - rv.zb}`);
  const lim = heightLimit(v, damV, { height: 10 });
  assert.equal(lim.hMax, 3); // 河床 + 5 m の尾根 − 袖 2 m
  const ok = evalDam(v, damV, { height: lim.hMax });
  assert.equal(ok.crossing, null);
  assert.ok(!ok.open, '上限の高さで谷が閉じない');
  assert.ok(evalDam(v, damV, { height: lim.hMax + 0.5 }).crossing, '上限より高いのにまたがない');
  // 最適位置の探索: またぐ地点は候補にしない (上限の高さなら候補になる)
  assert.equal(pickBest([{ ...rv, s: 0 }], 1).length, 0, 'またぐ地点が候補に入った');
  assert.equal(pickBest([{ ...ok, s: 0 }], 1).length, 1, '上限の高さでも候補にならない');
  // 袖なし: またがないのは尾根の高さ (5 m) まで。ただし尾根の先 20 m 以内で地面が下がると「小さな高まりで止まっただけ」
  // (谷が閉じない) とみなすので、上限はそれより低い 3 m になる
  const lim0 = heightLimit(v, damV, { notchDepth: 0 });
  assert.equal(lim0.hMax, 3);
  assert.ok(evalDam(v, damV, { height: 5, notchDepth: 0 }).notClosed);
  // となりの谷が無い V 字谷 (はじめの地形) はまたがない
  assert.equal(res.crossing, null);
  assert.ok(heightLimit(ctx, dam).hMax >= 10);
});

test('谷底が横に傾いているだけ (尾根が無い) なら、堤軸は低い側まで続き、堆砂も削らない', () => {
  // 幅 40 m の谷底 (列 20〜40) が左へ 3.2 m 傾く。堰堤は高い側 (列 39) の溝 (深さ 0.5 m)
  const Wd = 61, Hd = 400, C = 2, Sl = 0.1, tilt = 3.2;
  const v = terrain(Wd, Hd, C, (r, c) => {
    const bed = 600 - Sl * r * C;
    if (c < 20) return bed + 0.5 * (20 - c) * C;
    if (c > 40) return bed + tilt + 0.5 * (c - 40) * C;
    const f = bed + tilt * (c - 20) / 20;
    return c === 39 ? f - 0.5 : f;
  }, 1000);
  const damV = 300 * Wd + 39;
  assert.ok(v.isCh[damV], '溝が渓流になっていない');
  const rv = evalDam(v, damV, { height: 10 });
  const cols = rv.axisCells.map((i) => i % Wd);
  assert.ok(Math.min(...cols) <= 21, `堤軸の出発点が低い側まで続いていない (列 ${Math.min(...cols)})`);
  // 低い側の谷底 (列 20〜25) にも堆砂がある
  const low = Array.from(rv.cells).filter((i) => (i % Wd) <= 25 && (i % Wd) >= 20);
  assert.ok(low.length > 100, `低い側の堆砂のセル ${low.length}`);
  const s = catchmentSources(v, damV, { roots: rv.axisCells });
  const inSrc = new Set(s.cells);
  assert.equal(Array.from(rv.cells).filter((i) => !inSrc.has(i)).length, 0, '出どころの集水域の外に堆砂がある');
});

test('谷底の小さな州の向こうの低い流れ筋が、すぐ下流で堰堤の川に合流するなら、同じ谷として切らない', () => {
  // 幅 40 m の谷底 (列 20〜40)。堰堤は列 36 の溝。列 30 に高さ 1.5 m の州 (1 セル幅)、その左の谷底は 2 m 低い。
  // 30 m 下流 (行 315〜) で州が切れ、谷底は列 25 へ向かってすぼまる (2 本の流れ筋が合流する)
  const Wd = 61, Hd = 400, C = 2, Sl = 0.1;
  const v = terrain(Wd, Hd, C, (r, c) => {
    const bed = 600 - Sl * r * C;
    if (c < 20) return bed - 2 + 0.5 * (20 - c) * C;
    if (c > 40) return bed + 0.5 * (c - 40) * C;
    if (r >= 315) return bed - 2 + 0.1 * Math.abs(c - 25) * C;
    if (c === 30) return bed + 1.5;
    if (c < 30) return bed - 2;
    return c === 36 ? bed - 0.3 : bed;
  }, 1000);
  const damV = 300 * Wd + 36;
  assert.ok(v.isCh[damV], '溝が渓流になっていない');
  const rv = evalDam(v, damV, { height: 10 });
  const cols = rv.axisCells.map((i) => i % Wd);
  assert.ok(Math.min(...cols) <= 22, `堤軸の出発点が州の向こうへ続いていない (列 ${Math.min(...cols)})`);
  const left = Array.from(rv.cells).filter((i) => (i % Wd) < 30 && (i % Wd) >= 20);
  assert.ok(left.length > 100, `州の向こうの堆砂のセル ${left.length}`);
  const inSrc = new Set(catchmentSources(v, damV, { roots: rv.axisCells }).cells);
  assert.equal(Array.from(rv.cells).filter((i) => !inSrc.has(i)).length, 0, '出どころの集水域の外に堆砂がある');
});

test('同じ平らな谷底を並んで流れる流れ筋は 1 本だけ数える', () => {
  // 幅 20 m の平らな谷底に、堤軸を別々の所で横切る 2 本の溝 (列 28 と 34、深さ 0.2 m) が並ぶ。下流 (堤軸の先) で合流する
  const Wd = 61, Hd = 400, C = 2, Sl = 0.1;
  const v = terrain(Wd, Hd, C, (r, c) => {
    const bed = 600 - Sl * r * C;
    const d = Math.abs(c - 31);
    if (d > 5) return bed + 0.5 * (d - 5) * C;
    if (r < 320 && (c === 28 || c === 34)) return bed - 0.2;
    if (r >= 320 && c === 31) return bed - 0.2;
    return bed;
  }, 2000);
  const damV = 300 * Wd + 34;
  const rv = evalDam(v, damV, { height: 10 });
  const off = catchmentSources(v, damV, { roots: rv.axisCells, floorRadius: 0 });
  const on = catchmentSources(v, damV, { roots: rv.axisCells });
  assert.ok(on.dupCells > 50, `重なりの印 ${on.dupCells}`);
  assert.ok(on.L11 < off.L11 * 0.7, `L11 ${on.L11} (重なりを数えると ${off.L11})`);
  assert.ok(on.heads <= off.heads);
  assert.equal(on.total, off.total); // 集水面積は変えない
});

test('0次谷の候補: 渓流の横の浅い谷は見つかり、平らな斜面では見つからない。足すと L_dy12 と出どころの量が増える', () => {
  // V 字谷 (列 40) の右の斜面に、斜面を下る深さ dep m の溝 (行 150、幅 ±8 行)
  const Wd = 101, Hd = 300, C = 2;
  const make = (dep) => terrain(Wd, Hd, C, (r, c) => {
    let z = 600 - 0.1 * r * C + 0.5 * Math.abs(c - 40) * C;
    if (c > 46) z -= dep * Math.max(0, 1 - Math.abs(r - 150) / 8);
    return z;
  }, 8000);
  const run = (dep) => {
    const v = make(dep), damV = 280 * Wd + 40;
    const rv = evalDam(v, damV, { height: 6 });
    const s = catchmentSources(v, damV, { roots: rv.axisCells });
    return { v, s, rv, cs: zeroCandidates(v, s) };
  };
  assert.equal(run(0).cs.length, 0, '平らな斜面に候補が出た');
  const { v, s, rv, cs } = run(2);
  assert.equal(cs.length, 1);
  const c = cs[0];
  assert.ok(c.len > 80 && c.len < 130, `長さ ${c.len}`);
  for (const i of c.cells) assert.ok(Math.abs(((i / Wd) | 0) - 150) <= 8, '溝の外のセル');
  // 尾根 (列 100) までは伸ばさない (凹みの部分だけ)
  assert.ok(Math.max(...Array.from(c.cells, (i) => i % Wd)) < 99);
  // 足す: L_dy12 が候補の長さだけ増え、流出土砂量 (0次谷の分) と出どころの合計も同じだけ増える
  const w = withZeroLines(v, s, [{ cells: c.cells, kind: 'cand' }]);
  assert.ok(rel(w.L12 - s.L12, c.len) < 1e-6, `${w.L12 - s.L12} vs ${c.len}`);
  assert.ok(rel(w.L12added, c.len) < 1e-6);
  const o0 = outflowVolume(s, rv.i0), o1 = outflowVolume(w, rv.i0);
  assert.ok(rel(o1.Vslide - o0.Vslide, c.len * 2 * 0.5) < 1e-6);
  const sh = sourceShares(v, w, o1);
  assert.ok(rel(sh.total, o1.Vmovable) < 1e-6, `出どころの合計 ${sh.total} vs ${o1.Vmovable}`);
  // もとの出どころは変えない。同じ線を 2 回足しても二重に数えない
  assert.equal(s.L12added, undefined);
  const w2 = withZeroLines(v, s, [{ cells: c.cells, kind: 'cand' }, { cells: c.cells, kind: 'cand' }]);
  assert.ok(rel(w2.L12added, c.len) < 1e-6);
  // 自分で引いた線: 長さはとなりどうしの距離の合計。集水域の外の分は数えない
  const a = 150 * Wd + 60, b = 150 * Wd + 80;
  const ln = rasterLine(v, [a, b]);
  assert.equal(ln.length, 21);
  const wd = withZeroLines(v, s, [{ cells: ln, kind: 'draw' }]);
  assert.ok(rel(wd.L12added, 40) < 1e-6, `引いた線 ${wd.L12added}`);
  // 堰堤より下流 (集水域の外) に引いた線は数えない
  const outside = withZeroLines(v, s, [{ cells: rasterLine(v, [292 * Wd + 30, 292 * Wd + 50]), kind: 'draw' }]);
  assert.equal(outside.L12added, 0);
  assert.ok(outside.L12outside > 30);
});

test('急斜面の崩壊 (参考): 対象の面積 × 新規崩壊面積比 × 平均崩壊深 × 河道流出率 を V_dy12 に足す', () => {
  // 谷 (列 40) の左の斜面は 35° (tan 0.7)、右の斜面は 22° (tan 0.4)
  const Wd = 81, Hd = 260, C = 2, Sl = 0.12;
  const v = terrain(Wd, Hd, C, (r, c) => 300 + Sl * (Hd - 1 - r) * C + (c < 40 ? 0.7 : 0.4) * Math.abs(c - 40) * C, 2000);
  const damV = 220 * Wd + 40;
  const rv = evalDam(v, damV, { height: 8 });
  const s = catchmentSources(v, damV, { roots: rv.axisCells });
  const tan = Math.tan(0.6);
  const base = outflowVolume(s, tan, {});
  assert.equal(base.Vslope, 0); // はじめは足さない (いまの結果を変えない)
  const opt = { slopeOn: true, slopeRatio: 0.02, slopeDepth: 1.5, slopeOut: 0.8 };
  const outs = {};
  for (const t of ['steep', 'steepWet', 'all']) outs[t] = outflowVolume(s, tan, { ...opt, slopeTarget: t });
  // 面積の大小: 30° 以上 ≤ 30° 以上 + 水が集まる急斜面 ≤ 山腹全体。左の斜面 (35°) は 30° 以上に入り、右 (22°) は入らない
  assert.ok(outs.steep.slopeArea > 0 && outs.steep.slopeArea <= outs.steepWet.slopeArea && outs.steepWet.slopeArea <= outs.all.slopeArea);
  assert.ok(outs.steep.slopeArea < outs.all.slopeArea * 0.8, `30° 以上 ${outs.steep.slopeArea} / 全体 ${outs.all.slopeArea}`);
  for (const t in outs) {
    const o = outs[t];
    assert.ok(Math.abs(o.Vslope - o.slopeArea * 0.02 * 1.5 * 0.8) < 1e-6, t);
    assert.ok(Math.abs(o.Vslide - (base.Vslide + o.Vslope)) < 1e-6, `${t}: 0次谷の分に足す`);
    assert.ok(Math.abs(o.Vmovable - (o.Vbed + o.Vslide)) < 1e-6);
    // 場所ごとの量 (出どころの地図・割合) の合計も同じ
    const sh = sourceShares(v, s, o);
    assert.ok(Math.abs(sh.total - o.Vmovable) < 1e-3 * o.Vmovable, `${t}: 場所ごとの合計 ${sh.total} vs ${o.Vmovable}`);
    assert.ok(Math.abs(sh.Vslope - o.Vslope) < 1e-6 * Math.max(1, o.Vslope));
  }
  // 0次谷として数えたセルは、急斜面の崩壊に二重に数えない
  const all = outs.all, z = s.kind.reduce((a, t, k) => a + ((t === 2 || t === 3) ? 1 : 0), 0);
  assert.ok(z > 0, '0次谷のセルが無い地形');
  const none = outflowVolume(s, tan, { ...opt, slopeTarget: 'all', slideMode: 'none' });
  assert.ok(Math.abs(none.slopeArea - all.slopeArea - z * C * C) < 1e-6, `0次谷を数えないときはそのセルも斜面に入る (${none.slopeArea} vs ${all.slopeArea})`);
  // 調査値のときは足さない (調査値が崩壊土砂量の全部)
  const sv = outflowVolume(s, tan, { ...opt, slideMode: 'survey', slideSurvey: 500 });
  assert.equal(sv.Vslope, 0); assert.equal(sv.Vslide, 500); assert.ok(sv.slopeIgnored);
  // 入力の確かめ
  assert.ok(outflowVolume(s, tan, { ...opt, slopeRatio: 1.5 }).error);
  assert.ok(outflowVolume(s, tan, { ...opt, slopeDepth: -1 }).error);
  assert.ok(outflowVolume(s, tan, { ...opt, slopeOut: 2 }).error);
  assert.ok(outflowVolume(s, tan, { ...opt, slopeTarget: 'x' }).error);
  assert.ok(outflowVolume(s, tan, { ...opt, slopeTarget: 'toString' }).error);
  // 調査値のときは足さないので、隠れた欄のおかしな値では止めない
  assert.ok(!outflowVolume(s, tan, { ...opt, slideMode: 'survey', slideSurvey: 500, slopeRatio: 1.5 }).error);
});
