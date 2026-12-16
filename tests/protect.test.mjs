// 「家を守れる場所」の探索のテスト。
// 地形: 上 (北) から 2 本の V 字谷が r = 200 で合流し、南へ 1 本で流れる Y 字の谷。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { evalDam, catchmentSources, outflowVolume, bedSlope, usableResult, upstreamSites, searchProtect } from '../web/js/core.js';
import { terrain } from './helpers.mjs';

const S = 0.1, K = 0.5, CELL = 2;
const W = 121, H = 420, cx = 60, JOIN = 200;
const axisOf = (r, side) => cx + side * (r < JOIN ? 30 * (1 - r / JOIN) : 0);
const ctx = terrain(W, H, CELL, (r, c) => {
  const d = Math.min(Math.abs(c - axisOf(r, -1)), Math.abs(c - axisOf(r, 1)));
  return 500 - S * r * CELL + K * d * CELL;
}, 4000);
const home = 380 * W + cx;
const flowsTo = (a, b) => { for (let c = a, g = 0; c >= 0 && g < ctx.n; c = ctx.rec[c], g++) if (c === b) return true; return false; };
const sourcesFor = (dam, r) => catchmentSources(ctx, dam, { roots: r ? Array.from(r.axisCells) : [] });
const dam = { height: 6, damType: 'open' };
const search = (out = {}, extra = {}) => searchProtect(ctx, home, { dam, out, every: 40, sourcesFor, ...extra });

test('試す地点: 家より上流の渓流の上だけ。家のすぐ上は入れない', () => {
  const sites = upstreamSites(ctx, home, { every: 40, minDist: 30 });
  assert.ok(sites.length > 5);
  for (const s of sites) {
    assert.ok(ctx.isCh[s.cell], '渓流の上');
    assert.ok(flowsTo(s.cell, home), '家より上流');
    assert.ok(s.dist >= 30, `家から ${s.dist} m`);
  }
});

test('試す地点: 合流より上の、左右どちらの支流も入る', () => {
  const up = upstreamSites(ctx, home, { every: 40, minDist: 30 }).filter((s) => ((s.cell / W) | 0) < JOIN - 30);
  assert.ok(up.some((s) => s.cell % W < cx - 5), '左の支流');
  assert.ok(up.some((s) => s.cell % W > cx + 5), '右の支流');
});

test('試す地点: 多すぎるときは間隔を広げて、上限に収める', () => {
  const sites = upstreamSites(ctx, home, { every: 2, minDist: 30, maxSites: 40 });
  assert.ok(sites.length > 10 && sites.length <= 40, String(sites.length));
});

test('家へ来る量 = 堰堤なしの量 − その堰堤でとめる量。とめる量 = min(来る量, ためられる量)', async () => {
  const res = await search();
  assert.equal(res.error, null);
  assert.ok(res.base > 0 && res.sites.length > 0);
  for (const s of res.sites) {
    const r = evalDam(ctx, s.dam, dam), o = outflowVolume(sourcesFor(s.dam, r), r.i0, {});
    assert.ok(usableResult(r));
    assert.ok(Math.abs(s.inflow - o.V) < 1e-6, '来る量は、そこに置いたときの計算と同じ');
    assert.ok(Math.abs(s.captured - Math.min(o.V, r.Vtrap)) < 1e-6);
    assert.ok(Math.abs(s.remain - (res.base - s.captured)) < 1e-6);
    assert.ok(s.remain >= s.inflow - s.captured - 1e-6, '堰堤からあふれた分より少なくはならない');
  }
  const hs = sourcesFor(home, null);
  assert.ok(res.base >= outflowVolume(hs, bedSlope(ctx, home), {}).V - 1e-6);
});

test('順位: 家へ来る量がいちばん減る地点が 1 位。上位どうしは離れている', async () => {
  const res = await search({}, { minGap: 100 });
  assert.equal(res.best[0].captured, Math.max(...res.sites.map((s) => s.captured)));
  for (let k = 1; k < res.best.length; k++) assert.ok(res.best[k].captured <= res.best[k - 1].captured);
  for (const a of res.best) for (const b of res.best) {
    if (a === b) continue;
    assert.ok(Math.hypot(a.dam % W - b.dam % W, ((a.dam / W) | 0) - ((b.dam / W) | 0)) * CELL >= 100);
  }
});

test('崩れる量 (調査値) は、崩れそうな所より下の堰堤にだけ来る。上流の堰堤・別の支流の堰堤には来ない', async () => {
  const slideAt = 110 * W + Math.round(axisOf(110, -1)); // 左の支流の中ほど
  const survey = { slideMode: 'survey', slideSurvey: 500000, rain24: 1500 };
  const res = await search(survey, { slideAt });
  assert.equal(res.error, null);
  let below = 0, other = 0;
  for (const s of res.sites) {
    const r = evalDam(ctx, s.dam, dam), src = sourcesFor(s.dam, r);
    const has = src.cells.includes(slideAt);
    const want = outflowVolume(src, r.i0, { ...survey, slideSurvey: has ? 500000 : 0 }).V;
    assert.ok(Math.abs(s.inflow - want) < 1e-6, `堰堤 ${s.dam} (崩れそうな所を${has ? '含む' : '含まない'})`);
    if (has) below++; else other++;
  }
  assert.ok(below > 0 && other > 0, `下 ${below} / それ以外 ${other}`);
});

test('調査値なのに崩れそうな所を指していないときは、探さずに理由を返す', async () => {
  const res = await search({ slideMode: 'survey', slideSurvey: 500000 });
  assert.equal(res.error, 'needSlide');
});

test('崩れそうな所の土砂が家へ流れてこないときは、探さずに理由を返す', async () => {
  const res = await search({ slideMode: 'survey', slideSurvey: 500000 }, { slideAt: 410 * W + cx });
  assert.equal(res.error, 'slideNotAbove');
});

test('堰堤にできる地形が無いときは、候補なしと、試した数を返す', async () => {
  const res = await searchProtect(ctx, home, { dam: { ...dam, maxHalfLength: 3 }, out: {}, every: 40, sourcesFor });
  assert.equal(res.best.length, 0);
  assert.ok(res.tried > 0 && res.tried === res.skipped);
});

test('途中でやめると null', async () => {
  assert.equal(await search({}, { isCancelled: () => true }), null);
});

test('崩れそうな所を指したときは、おすすめはそれより下の地点だけ (上流の堰堤は崩れた土砂をとめられない)', async () => {
  // 崩れそうな所は家の少し上。下にある地点は短い区間だけなので、何もしなければ 2 位・3 位に上流の地点が入る
  const slideAt = 335 * W + cx;
  const res = await search({ slideMode: 'survey', slideSurvey: 3000, rain24: 1500 }, { slideAt, every: 10, minGap: 100 });
  assert.equal(res.error, null);
  assert.ok(res.best.length > 0);
  assert.ok(res.sites.some((s) => !sourcesFor(s.dam, evalDam(ctx, s.dam, dam)).cells.includes(slideAt) && s.captured > 0), '前提: 下にない地点も、谷底の土砂はとめる');
  for (const b of res.best) assert.ok(sourcesFor(b.dam, evalDam(ctx, b.dam, dam)).cells.includes(slideAt), `堰堤 ${b.dam}`);
});
