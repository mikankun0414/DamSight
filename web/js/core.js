// DamSight 計算コア (レベル1: 計画堆砂勾配による幾何計算)
// ブラウザと Node.js の両方で動く。DOM には触らない。
//
// 座標: セル番号 i = row * W + col。row は北→南、col は西→東。
// 標高 z の NaN は「データなし」。埋めずにそのまま持ち、計算では無効として扱う。
//
// 根拠: 国総研資料 第904号「砂防基本計画策定指針（土石流・流木対策編）解説」(H28)。
// ページ番号は資料に印刷された番号。

const SQ2 = Math.SQRT2;

/** データ一式から計算用の文脈を作る */
export function makeContext(meta, z, rec, acc) {
  const W = meta.width, H = meta.height, n = W * H;
  // 上流側 (自分に流れ込むセル) の一覧を CSR 形式で作る
  const cnt = new Int32Array(n + 1);
  for (let i = 0; i < n; i++) { const r = rec[i]; if (r >= 0) cnt[r + 1]++; }
  for (let i = 0; i < n; i++) cnt[i + 1] += cnt[i];
  const donors = new Int32Array(cnt[n]);
  const fill = cnt.slice(0, n);
  for (let i = 0; i < n; i++) { const r = rec[i]; if (r >= 0) donors[fill[r]++] = i; }
  // 有効セルと「範囲の端」(外周、または無効セルの隣) の印
  const valid = new Uint8Array(n), edge = new Uint8Array(n);
  for (let i = 0; i < n; i++) valid[i] = z[i] === z[i] ? 1 : 0;
  for (let r = 0; r < H; r++) {
    for (let c = 0; c < W; c++) {
      const i = r * W + c;
      if (!valid[i]) continue;
      if (r === 0 || c === 0 || r === H - 1 || c === W - 1) { edge[i] = 1; continue; }
      for (let dr = -1; dr <= 1 && !edge[i]; dr++) {
        for (let dc = -1; dc <= 1; dc++) if (!valid[i + dr * W + dc]) { edge[i] = 1; break; }
      }
    }
  }
  return {
    W, H, n, cell: meta.cell, meta, z, rec, acc, valid, edge,
    donorStart: cnt, donors,
    isCh: new Uint8Array(n), chThreshold: 0,
    // 作業用バッファ (毎回確保しない)
    mark: new Int32Array(n), gen: 0,
    chMark: new Int32Array(n), entryMark: new Int32Array(n), lch: new Float32Array(n),
    wall: new Int32Array(n),
    queue: new Int32Array(n), lq: new Float32Array(n),
    bdCache: new Float32Array(n).fill(NaN),
  };
}

function nextGen(ctx) {
  if (ctx.gen > 2e9) {
    ctx.mark.fill(0); ctx.chMark.fill(0); ctx.entryMark.fill(0); ctx.wall.fill(0);
    for (const k of ['catchMark', 'rootMark', 'bar', 'shMain', 'wallCut']) if (ctx[k]) ctx[k].fill(0);
    ctx.gen = 0;
  }
  return ++ctx.gen;
}

/** 渓流 (1次谷以上) とみなす集水面積のしきい値 (m2) を設定する */
export function setChannelThreshold(ctx, areaM2) {
  const thr = areaM2 / (ctx.cell * ctx.cell);
  const { acc, isCh, n, valid } = ctx;
  for (let i = 0; i < n; i++) isCh[i] = valid[i] && acc[i] >= thr ? 1 : 0;
  ctx.chThreshold = areaM2;
}

export function stepLen(ctx, a, b) {
  const W = ctx.W;
  const dr = Math.abs(((a / W) | 0) - ((b / W) | 0));
  const dc = Math.abs((a % W) - (b % W));
  return (dr && dc ? SQ2 : 1) * ctx.cell;
}

/** いちばん集水量の大きい上流セル (本川をさかのぼる) */
export function mainDonor(ctx, i) {
  const { donorStart, donors, acc } = ctx;
  let best = -1, ba = -1;
  for (let k = donorStart[i]; k < donorStart[i + 1]; k++) {
    const d = donors[k];
    if (acc[d] > ba) { ba = acc[d]; best = d; }
  }
  return best;
}

/**
 * 現渓床勾配: 計画地点から本川を上流へ length m (既定 200 m) の平均 (指針 p.25)。
 * 下流側は使わない (堰堤の下の滝や段差で跳ねないように)。
 */
export function bedSlopeInfo(ctx, i, length = 200) {
  const { z } = ctx;
  let cur = i, L = 0;
  while (L < length) {
    const d = mainDonor(ctx, cur);
    if (d < 0 || !ctx.isCh[d] || !ctx.valid[d]) break;
    L += stepLen(ctx, cur, d); cur = d;
  }
  if (L <= 0) return { i0: 0, length: 0, short: true, adverse: false };
  const s = (z[cur] - z[i]) / L;
  return { i0: Math.max(0, s), length: L, short: L < length * 0.5, adverse: s <= 0 };
}
export function bedSlope(ctx, i, length = 200) { return bedSlopeInfo(ctx, i, length).i0; }

/** 流れの向きの単位ベクトル (x=東, y=南) を前後 length m の区間から求める */
export function flowDirection(ctx, i, length = 30) {
  const W = ctx.W;
  let up = i, L = 0;
  while (L < length) { const d = mainDonor(ctx, up); if (d < 0) break; L += stepLen(ctx, up, d); up = d; }
  let dn = i; L = 0;
  while (L < length) { const r = ctx.rec[dn]; if (r < 0) break; L += stepLen(ctx, dn, r); dn = r; }
  const dx = (dn % W) - (up % W), dy = ((dn / W) | 0) - ((up / W) | 0);
  const len = Math.hypot(dx, dy) || 1;
  return [dx / len, dy / len];
}

/** 標高をセル座標 (col,row: 実数) で双一次補間。4隅のどれかが無効なら NaN */
export function sampleZ(ctx, c, r) {
  const { W, H, z } = ctx;
  if (c < 0 || r < 0 || c > W - 1 || r > H - 1) return NaN;
  const c0 = Math.min(W - 2, Math.floor(c)), r0 = Math.min(H - 2, Math.floor(r));
  const fc = c - c0, fr = r - r0, i = r0 * W + c0;
  return (z[i] * (1 - fc) + z[i + 1] * fc) * (1 - fr) + (z[i + W] * (1 - fc) + z[i + W + 1] * fc) * fr;
}

export const DEFAULTS = {
  height: 10,          // 有効高 H (m)
  ratio: 0.67,         // 計画堆砂勾配 = 現渓床勾配 × ratio (指針 1/2〜2/3、p.40)
  normalRatio: 0.5,    // 平常時堆砂勾配 = 現渓床勾配 × normalRatio (上限 1/2、p.40)
  damType: 'closed',   // 'closed' 不透過型 / 'partial' 部分透過型 / 'open' 透過型 (指針 図-13)
  removal: false,      // 不透過型・部分透過型で、除石により計画堆積量 (現渓床〜平常時堆砂面) も確保するか
  permHeight: 5,       // 部分透過型の透過部の高さ (m)。平常時堆砂面は透過部の下端 (天端 − この高さ) から始まる
  slopeWindow: 200,    // 現渓床勾配を測る区間 (m)。指針 p.25「概ね上流 200 m」
  depCap: 1 / 6,       // 計画堆砂勾配の上限 (tan)。指針 p.40
  crestWidth: 3,       // 天端幅 (m)
  upSlope: 0.5,        // 上流のり勾配 1:n
  downSlope: 0.2,      // 下流のり勾配 1:n
  notchWidth: 10,      // 水通し幅 (m)。堰堤のセルを中心に、この幅だけ天端が低い
  notchDepth: 2,       // 水通しの深さ (m) = 袖が水通し天端より高い分。0 なら袖なし (天端は全部同じ高さ)
  maxHalfLength: 400,  // 堤軸の片側の最大長 (m)
  keepCells: true,     // 表示用に堆砂セルを返すか
  barriers: null,      // 同じ計画のほかの堰堤 ([{cells, tops}])。その堤体を越えて堆砂は広がらない
};

/** 計算条件の確認。おかしい値があればその説明の配列を返す */
export function validateDamParams(p) {
  const e = [];
  const fin = (k) => Number.isFinite(p[k]);
  if (!fin('height') || p.height <= 0 || p.height > 100) e.push('有効高 H は 0〜100 m');
  if (!fin('ratio') || p.ratio <= 0 || p.ratio > 1) e.push('計画堆砂勾配の倍率は 0〜1');
  if (!fin('normalRatio') || p.normalRatio < 0 || p.normalRatio > 0.5) e.push('平常時堆砂勾配の倍率は 0〜0.5');
  if (!fin('slopeWindow') || p.slopeWindow < 10) e.push('勾配を測る区間は 10 m 以上');
  if (!fin('crestWidth') || p.crestWidth <= 0) e.push('天端幅は正の値');
  if (!fin('upSlope') || p.upSlope < 0 || !fin('downSlope') || p.downSlope < 0) e.push('のり勾配は 0 以上');
  if (!fin('notchWidth') || p.notchWidth < 0 || p.notchWidth > 200) e.push('水通し幅は 0〜200 m');
  if (!fin('notchDepth') || p.notchDepth < 0 || p.notchDepth > 20) e.push('水通しの深さは 0〜20 m');
  if (p.damType === 'partial' && (!fin('permHeight') || p.permHeight <= 0)) e.push('透過部の高さは正の値');
  return e;
}

/** 水通し (幅 notchWidth、深さ notchDepth) の半幅と袖の高さ。深さ 0 なら袖なし */
function notchOf(p) {
  const wing = Math.max(0, +p.notchDepth || 0);
  return { half: wing > 0 ? Math.max(0, +p.notchWidth || 0) / 2 : 0, wing };
}

/** 堤軸の上の点 s (m) を通るセルを、斜めのすき間ができないよう 4 連結で並べる。top(s) はその位置の堤の高さ */
function axisLine(ctx, c0, r0, ax, ay, sFrom, sTo, top) {
  const { W, H, cell } = ctx;
  const cells = [], tops = [];
  let prev = -1;
  for (let s = sFrom; s <= sTo; s += cell * 0.25) {
    const c = Math.round(c0 + ax * s / cell), r = Math.round(r0 + ay * s / cell);
    if (c < 0 || r < 0 || c >= W || r >= H) continue;
    const i = r * W + c;
    if (i === prev) continue;
    if (prev >= 0) {
      const pc = prev % W, pr = (prev / W) | 0;
      if (pc !== c && pr !== r) { cells.push(pr * W + c); tops.push(top(s)); }
    }
    cells.push(i); tops.push(top(s));
    prev = i;
  }
  return { cells, tops };
}

/**
 * 堤軸を求め、堤体積を積分し、堤軸のセルを「壁」として印を付ける。
 * 水通しの外 (袖) は天端が notchDepth だけ高い。堤体積は袖も含め、地面が堤の上端に届くところまで積分する。
 * 堆砂の計算に使う「谷が閉じる位置」(ends) は水通し天端の高さで決める。
 */
function damAxis(ctx, dam, crest, p, wallGen) {
  const { W, cell, wall } = ctx;
  const [fx, fy] = flowDirection(ctx, dam);
  const ax = -fy, ay = fx; // 直角方向
  const c0 = dam % W, r0 = (dam / W) | 0;
  const ds = 0.5; // m 刻み
  const k1 = p.crestWidth, k2 = 0.5 * (p.upSlope + p.downSlope);
  const { half, wing } = notchOf(p);
  const topAt = (s) => crest + (Math.abs(s) > half ? wing : 0);
  let Vdam = 0, edge = false, open = false, notClosed = false, wingOpen = false;
  const ends = [0, 0], wends = [0, 0];
  for (const sgn of [1, -1]) {
    let s = 0, closed = false, sClose = 0, done = false;
    for (; s <= p.maxHalfLength; s += ds) {
      const zz = sampleZ(ctx, c0 + sgn * ax * s / cell, r0 + sgn * ay * s / cell);
      if (zz !== zz) { if (closed) wingOpen = true; else edge = true; break; } // データ範囲の外・データなし
      if (!closed && !(zz < crest)) { closed = true; sClose = s; }
      const top = topAt(s);
      // 袖なし: 天端の高さで閉じたら終わり。袖あり: 水通しの外で、地面が袖の上端に届いたら終わり
      if (!(zz < top) && (wing === 0 || s > half)) { done = true; break; }
      if (zz < top) {
        const d = top - zz;
        // 単位長さあたりの断面積: 天端幅×高さ + のりの三角形
        Vdam += (k1 * d + k2 * d * d) * ds * (s === 0 ? 0.5 : 1);
      }
    }
    if (!closed && !edge) open = true; // 谷が (水通し天端の高さで) 閉じないまま最大長に達した
    else if (closed && !done) wingOpen = true; // 谷は閉じたが、袖の上端の高さでは地山に届かない
    ends[sgn > 0 ? 0 : 1] = closed ? sClose : s;
    wends[sgn > 0 ? 0 : 1] = Math.max(s, closed ? sClose : s);
    // 小さな高まりで止まっただけでないか、先を少し見る
    if (closed) {
      const look = Math.max(20, sClose * 0.5);
      for (let t = sClose + ds; t <= sClose + look; t += ds) {
        const zz = sampleZ(ctx, c0 + sgn * ax * t / cell, r0 + sgn * ay * t / cell);
        if (zz !== zz) break;
        if (zz < crest - 0.5) { notClosed = true; break; }
      }
    }
  }
  // 壁: 堤軸の線をセルに落とす
  const extra = 2 * cell;
  const wl = axisLine(ctx, c0, r0, ax, ay, -(ends[1] + extra), ends[0] + extra, topAt);
  const wallCells = wl.cells;
  for (const i of wallCells) wall[i] = wallGen;
  wall[dam] = wallGen; wallCells.push(dam);
  // ほかの堰堤の堆砂を止める線 (袖の端まで)。高さ = その位置の堤の上端
  const barrier = wing > 0 ? axisLine(ctx, c0, r0, ax, ay, -(wends[1] + extra), wends[0] + extra, topAt) : { cells: wallCells.slice(), tops: wallCells.map(() => crest) };
  return {
    Vdam, ends, wends, edge, open: open || edge || notClosed, notClosed, wingOpen, wallCells,
    barrier: { cells: Int32Array.from(barrier.cells), tops: Float32Array.from(barrier.tops) },
    axis: { c: c0, r: r0, ax, ay, left: ends[0], right: ends[1], wleft: wends[0], wright: wends[1], half, wing, fx, fy },
  };
}

/** 堰堤の堤軸 (ほかの堰堤の堆砂を止める線) だけを求める (同じ計画の堰堤を並べるときに使う) */
export function damWall(ctx, dam, opt = {}) {
  const p = { ...DEFAULTS, ...opt };
  return damAxis(ctx, dam, ctx.z[dam] + p.height, p, nextGen(ctx)).barrier;
}

/**
 * 堰堤から上流の渓流 (支流も含む) を、渓流沿いの距離 l つきで列挙する。
 * あわせて、渓流へ流れ込む斜面のセルに「合流点の距離」を付ける (面 crest + g·l より低い所だけ)。
 */
function upstreamChannels(ctx, dam, gen, lmax, crest, g, roots = [], barGen = 0) {
  const { W, donorStart, donors, isCh, chMark, entryMark, lch, z, rec, cell } = ctx;
  const bar = ctx.bar, barTop = ctx.barTop;
  // ほかの堰堤の堤体: 面がその堤の上端より低いあいだは越えない
  const blocked = (d, l) => barGen && bar[d] === barGen && crest + g * l <= barTop[d];
  if (!ctx.entRef) ctx.entRef = new Int32Array(ctx.n);
  const entRef = ctx.entRef;
  // 越えた堤体の列: xb[d] = d までの道で最後に越えた堤体のセル (無ければ -1)、xbPrev[b] = 堤体 b の手前で越えた堤体
  if (barGen && !ctx.xb) { ctx.xb = new Int32Array(ctx.n); ctx.xbPrev = new Int32Array(ctx.n); }
  const xb = barGen ? ctx.xb : null, xbPrev = barGen ? ctx.xbPrev : null;
  const passBar = (c, d) => {
    if (!xb) return;
    if (bar[d] === barGen) { xbPrev[d] = xb[c]; xb[d] = d; } else xb[d] = xb[c];
  };
  const [dfx, dfy] = flowDirection(ctx, dam);
  // 合流点 j での「上流向き」の単位ベクトル (堰堤なら流れの逆向き、渓流なら下流側の隣から j へ)
  const upDir = (j) => {
    if (j === dam || rec[j] < 0) return [-dfx, -dfy];
    const dx = (j % W) - (rec[j] % W), dy = ((j / W) | 0) - ((rec[j] / W) | 0);
    const L = Math.hypot(dx, dy) || 1;
    return [dx / L, dy / L];
  };
  const list = [];
  const stack = [dam];
  chMark[dam] = gen; lch[dam] = 0;
  if (xb) xb[dam] = -1;
  // 堤軸の他のセルも出発点にする (平らな谷底では、堰堤のセルと平行に別の流れ筋が堤軸を横切る)
  for (const r of roots) {
    if (r === dam || chMark[r] === gen || entryMark[r] === gen) continue;
    if (isCh[r]) { chMark[r] = gen; list.push(r); } else { entryMark[r] = gen; entRef[r] = r; }
    lch[r] = 0;
    if (xb) xb[r] = -1;
    stack.push(r);
  }
  while (stack.length) {
    const c = stack.pop();
    const onCh = chMark[c] === gen;
    for (let k = donorStart[c]; k < donorStart[c + 1]; k++) {
      const d = donors[k];
      if (chMark[d] === gen || entryMark[d] === gen) continue;
      if (isCh[d] && onCh) {
        const l = lch[c] + stepLen(ctx, c, d);
        if (l > lmax || blocked(d, l)) continue;
        chMark[d] = gen; lch[d] = l; passBar(c, d);
        list.push(d);
        stack.push(d);
      } else if (!isCh[d]) {
        // 斜面の流れ筋: 合流点の距離に、合流点での渓流の上流向きに進んだ分だけ足す
        // (横から入る斜面はほぼ同じ距離、平らな谷底で渓流と平行に流れる筋は上流ほど遠くなる)
        const ref = onCh ? c : entRef[c];
        const [ux, uy] = upDir(ref);
        const step = Math.max(0, ((d % W) - (c % W)) * ux + (((d / W) | 0) - ((c / W) | 0)) * uy) * cell;
        const l = lch[c] + step;
        if (!(z[d] < crest + g * l) || blocked(d, l)) continue; // 面より高いセルの先は見ない
        entryMark[d] = gen; lch[d] = l; entRef[d] = ref; passBar(c, d);
        stack.push(d);
      }
    }
  }
  list.sort((a, b) => lch[a] - lch[b]);
  return list;
}

/**
 * セルの集まり cells と、その上の面の高さ h を受け取り、隣どうしの傾きが slope を超えないよう
 * 高い側を下げた面を返す (h'(i) = min_j h(j) + slope × 距離)。低い順に広げる (ダイクストラ法)。
 * gen は cells に付いている印 (ctx.mark)。
 */
function envelope(ctx, cells, h, slope, gen) {
  const { W, H, mark, cell } = ctx;
  const n = cells.length;
  if (!ctx.envIdx || ctx.envIdx.length !== ctx.n) ctx.envIdx = new Int32Array(ctx.n);
  const idx = ctx.envIdx;
  for (let k = 0; k < n; k++) idx[cells[k]] = k;
  const out = Float64Array.from(h);
  const done = new Uint8Array(n);
  // 2 分ヒープ (高さの低い順)。要素は k
  const hk = [], hv = [];
  const push = (k, v) => {
    let q = hk.length; hk.push(k); hv.push(v);
    while (q) { const p = (q - 1) >> 1; if (hv[p] <= v) break; hk[q] = hk[p]; hv[q] = hv[p]; q = p; }
    hk[q] = k; hv[q] = v;
  };
  const pop = () => {
    const k = hk[0], v = hv[0], lk = hk.pop(), lv = hv.pop();
    if (hk.length) {
      let q = 0; const m = hk.length;
      for (;;) {
        const a = 2 * q + 1, b = a + 1; let c = -1, cv = lv;
        if (a < m && hv[a] < cv) { c = a; cv = hv[a]; }
        if (b < m && hv[b] < cv) { c = b; cv = hv[b]; }
        if (c < 0) break;
        hk[q] = hk[c]; hv[q] = hv[c]; q = c;
      }
      hk[q] = lk; hv[q] = lv;
    }
    return [k, v];
  };
  for (let k = 0; k < n; k++) push(k, out[k]);
  const s1 = slope * cell, s2 = slope * cell * Math.SQRT2;
  while (hk.length) {
    const [k, v] = pop();
    if (done[k] || v > out[k]) continue;
    done[k] = 1;
    const i = cells[k], c = i % W, r = (i / W) | 0;
    for (let dr = -1; dr <= 1; dr++) {
      const rr = r + dr; if (rr < 0 || rr >= H) continue;
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const cc = c + dc; if (cc < 0 || cc >= W) continue;
        const j = rr * W + cc;
        if (mark[j] !== gen) continue; // 同じ堆砂の範囲の中だけ
        const kj = idx[j];
        if (done[kj]) continue;
        const cand = v + (dr && dc ? s2 : s1);
        if (cand < out[kj]) { out[kj] = cand; push(kj, cand); }
      }
    }
  }
  return out;
}

/**
 * セル i の水が堤軸 (壁) を通って流れるか (堰堤の集水域の中か)。流れ先をたどり、結果を印 (gen / -gen) で覚える。
 * 堆砂は堰堤の集水域の中だけに入れる (低い鞍部を越えて隣の谷へ広がらないように)。
 * 堰堤の 1 セルではなく堤軸の線で判定するので、平らな谷底で流れ筋が平行に並んでいても入る。
 */
function inCatchment(ctx, i, wallGen, gen) {
  const cm = ctx.catchMark || (ctx.catchMark = new Int32Array(ctx.n));
  const path = ctx.catchPath || (ctx.catchPath = []);
  path.length = 0;
  let c = i, res;
  const cut = ctx.wallCut;
  for (;;) {
    // 堤軸のうち、となりの低い谷へ下りた先 (axisRun で外した所) を横切る流れは集水域の外
    if (ctx.wall[c] === wallGen) { res = cut && cut[c] === wallGen ? -gen : gen; break; }
    if (cm[c] === gen || cm[c] === -gen) { res = cm[c]; break; }
    path.push(c);
    c = ctx.rec[c];
    if (c < 0) { res = -gen; break; }
  }
  for (const q of path) cm[q] = res;
  return res === gen;
}

/**
 * 堆砂の範囲 R と、その上の 2 つの面を堰堤ごとに 1 度だけ求める。
 *  - 範囲 R と各セルの距離 l: 計画堆砂勾配の面がいちばん高いとき (天端 crest から勾配 ip) に、
 *    渓流のセルから周り (8 方向) へ広げて決める。堤軸の壁は越えない。
 *    斜面のセルは、広がってきた元の渓流セルの距離 l を引き継ぐ (谷を横に水平に満たす)。
 *  - 計画堆砂面 Pf = crest + ip·l、平常時堆砂面 Nf = nAnchor + inorm·l を、R の上で
 *    どの向きにも勾配を超えないようにならす (envelope)。同じ l から作るので、どのセルでも Nf ≤ Pf。
 * 途中の段階はこの面を上下に動かすだけにする (levelOf)。あとの段階は前の段階を必ず覆う。
 * ほかの堰堤の堤体 (st.barGen): 計画堆砂面が越える堤体だけ越えて広げ、越えた堤体の列をセルごとに覚える。
 * その段階の面が越えていない堤体の先のセルは、その段階では数えない。
 */
function surfaces(ctx, P) {
  if (P.surf) return P.surf;
  const { W, H, z, valid, edge, wall, mark, queue, lq, chMark, lch } = ctx;
  const { crest, ip, inorm, nAnchor, st } = P;
  const gen = nextGen(ctx);
  const { list, wallGen, axis, near, catchGen, barGen } = st;
  const bar = ctx.bar, barTop = ctx.barTop;
  if (!ctx.qTag || ctx.qTag.length !== ctx.n) ctx.qTag = new Int32Array(ctx.n);
  const qTag = ctx.qTag;
  const marked = (j) => chMark[j] === st.chGen || ctx.entryMark[j] === st.chGen;
  // 越えた堤体のセル b → [その位置の l, その手前 (堰堤側) で越えた堤体のセル]
  const barInfo = new Map();
  const seedTag = (j) => (barGen && marked(j) ? ctx.xb[j] : -1);
  let qt = 0;
  // 種 1: 堤軸 (壁) のすぐ上流側のセル (平らな谷底でも堤の幅いっぱいにたまる)
  // 種 2: 面より低い渓流セル (途中に高まりがあっても先の渓流から始める)
  const tryPush = (i, l, tag) => {
    if (mark[i] === gen || wall[i] === wallGen || !valid[i] || !inCatchment(ctx, i, wallGen, catchGen)) return;
    const top = crest + ip * l;
    if (barGen && bar[i] === barGen && top <= barTop[i]) return;
    if (top > z[i]) { mark[i] = gen; queue[qt] = i; lq[qt] = l; qTag[qt++] = tag; }
  };
  for (const w of st.wallCells) {
    const c = w % W, r = (w / W) | 0;
    for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
      const rr = r + dr, cc = c + dc;
      if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      if (dc * axis.fx + dr * axis.fy >= 0) continue; // 上流側だけ
      const j = rr * W + cc;
      tryPush(j, marked(j) ? lch[j] : 0, seedTag(j));
    }
  }
  for (const i of list) tryPush(i, lch[i], seedTag(i));
  let maxL = 0, truncated = false;
  const c0 = axis.c, r0 = axis.r, fx = axis.fx, fy = axis.fy;
  for (let qh = 0; qh < qt; qh++) {
    const i = queue[qh], l = lq[qh], tag = qTag[qh];
    if (chMark[i] === st.chGen && l > maxL) maxL = l;
    if (edge[i]) truncated = true;
    const c = i % W, r = (i / W) | 0;
    for (let dr = -1; dr <= 1; dr++) {
      const rr = r + dr; if (rr < 0 || rr >= H) continue;
      for (let dc = -1; dc <= 1; dc++) {
        if (!dr && !dc) continue;
        const cc = c + dc; if (cc < 0 || cc >= W) continue;
        const j = rr * W + cc;
        if (mark[j] === gen || wall[j] === wallGen) continue;
        if (!valid[j]) { truncated = true; continue; }
        // 堰堤のすぐ近くでは、堤軸より下流側へ回り込まない
        const ux = cc - c0, uy = rr - r0;
        if (ux * ux + uy * uy < near * near && ux * fx + uy * fy > 0.5) continue;
        if (!inCatchment(ctx, j, wallGen, catchGen)) continue;
        // 渓流・斜面の流れ筋の印が無いセルは、広がってきた元のセルの l を引き継ぐ
        const lj = marked(j) ? lch[j] : l;
        const tj = crest + ip * lj;
        let tg = tag;
        if (barGen && bar[j] === barGen) {
          if (tj <= barTop[j]) continue;
          if (!barInfo.has(j)) barInfo.set(j, [lj, tag]);
          tg = j;
        }
        if (!(tj > z[j])) continue;
        mark[j] = gen; queue[qt] = j; lq[qt] = lj; qTag[qt++] = tg;
      }
    }
  }
  const got = queue.slice(0, qt), gotL = lq.slice(0, qt);
  // 面をならす: 本川と支流など、別々の渓流から距離を受け取った境目で面が段にならないよう、
  // 面の傾きがどの向きにも勾配を超えないところまで高い側を下げる (下からの包絡面)
  const Pf = envelope(ctx, got, Array.from(gotL, (l) => crest + ip * l), ip, gen);
  const Nf = envelope(ctx, got, Array.from(gotL, (l) => nAnchor + inorm * l), inorm, gen);
  // 堤体の列から、そのセルまで面が届くのに要る「堰堤の位置での面の高さ」(計画・平常時の勾配それぞれ)
  const needP = new Float64Array(qt).fill(-Infinity), needN = new Float64Array(qt).fill(-Infinity);
  if (barGen) {
    const memo = new Map();
    const need = (b, depth = 0) => {
      if (b < 0 || depth > 64) return [-Infinity, -Infinity];
      let m = memo.get(b);
      if (m) return m;
      const info = barInfo.get(b) || [lch[b], ctx.xbPrev[b]];
      const pr = need(info[1], depth + 1);
      m = [Math.max(pr[0], barTop[b] - ip * info[0]), Math.max(pr[1], barTop[b] - inorm * info[0])];
      memo.set(b, m);
      return m;
    };
    for (let k = 0; k < qt; k++) {
      if (qTag[k] < 0) continue;
      const m = need(qTag[k]);
      needP[k] = m[0]; needN[k] = m[1];
    }
  }
  P.surf = { got, L: gotL, Pf, Nf, needP, needN, maxL, truncated };
  return P.surf;
}

/**
 * 面の高さ (堰堤の位置) を anchor にしたときの堆砂 (surfaces の面を上下に動かす)。
 *  kind 'planned': 計画堆砂勾配の面 (堰堤の位置で anchor) と地面の間
 *  kind 'normal' : 平常時堆砂勾配の面 (堰堤の位置で anchor) と地面の間
 *  kind 'grad'   : 計画堆砂勾配の面 (堰堤の位置で anchor) と、平常時堆砂面 (いちばん高いとき) の間
 * fill (たまる途中の表示): { front, coat, pool, s }。
 *   上流から来た土砂は、まず谷底を薄い層 (厚さ coat) でおおいながら堰堤へ進む (先端 front より上流のセルだけ)。
 *   堰堤に着いたら、堰堤の前から面 (堰堤の位置で高さ pool) が上がっていく。面ははじめ水平で、
 *   上がるにつれて最後の勾配に近づく (s = 0→1)。上流では薄い層につながる。
 *   どのセルも最後の面 (fin) は越えない。
 * 返り値の maxLe: 数えたセルのうち、いちばん上流の le (先端の出発点)
 */
function levelOf(ctx, P, kind, anchor, keepCells, fill = null) {
  const S = surfaces(ctx, P);
  const { got, L, Pf, Nf, needP, needN } = S;
  const z = ctx.z, area = ctx.cell * ctx.cell;
  const dropP = P.crest - anchor, dropN = P.nAnchor - anchor;
  const g = kind === 'normal' ? P.inorm : P.ip;
  const A0 = kind === 'normal' ? P.nAnchor : P.crest;
  // たまる途中の面: 堰堤の位置で fill.pool。傾きははじめ gBot (水平。平常時堆砂面の上ならその傾き) で、最後は g
  const gBot = kind === 'grad' ? P.inorm : 0;
  const ps = fill ? fill.s : 1, poolH = fill ? A0 - fill.pool : 0;
  let V = 0, A = 0, maxD = 0, maxLe = 0;
  const cells = [], depths = [];
  for (let k = 0; k < got.length; k++) {
    const i = got[k];
    let fin, top, bot = z[i];
    if (kind === 'normal') {
      if (!(anchor > needN[k])) continue; // 平常時の面が手前の堤体を越えていない
      fin = Nf[k]; top = fin - dropN;
    } else {
      if (!(anchor > needP[k])) continue;
      fin = Pf[k]; top = fin - dropP;
      if (kind === 'grad' && P.nAnchor > needN[k] && Nf[k] > bot) bot = Nf[k];
    }
    const le = g > 1e-6 ? Math.max(0, (fin - A0) / g) : L[k];
    if (fill) {
      // 薄い層が堰堤に着くまで (s = 0) は面は上がらない
      const pool = ps > 0 && fill.pool > (kind === 'normal' ? needN[k] : needP[k]) ? fin - poolH - (1 - ps) * (g - gBot) * le : -Infinity;
      const coat = le >= fill.front ? bot + fill.coat : -Infinity;
      top = Math.min(top, Math.max(pool, coat));
    }
    const dz = top - bot;
    if (!(dz > 0)) continue;
    V += dz * area; A += area;
    if (dz > maxD) maxD = dz;
    if (le > maxLe) maxLe = le;
    if (keepCells) { cells.push(i); depths.push(top - z[i]); }
  }
  return {
    V, A, maxD, maxLe, maxL: S.maxL, truncated: S.truncated,
    cells: keepCells ? Int32Array.from(cells) : null, depths: keepCells ? Float32Array.from(depths) : null,
  };
}

/** 堤軸の区間を、堰堤の河床からこれ以上低い所で切る (m) */
const AXIS_DIP = 1;
/** 低い所の流れが、堰堤から下流へこの距離 (m) 以内で堰堤の川に合流するなら、同じ谷の並んだ流れ筋として切らない */
const AXIS_JOIN = 100;

/**
 * 堤軸のセル (axisLine の並び + 最後に堰堤のセル) から、堰堤から左右へ続く谷の中の区間を返す。
 * 堰堤から左右へたどり、河床より AXIS_DIP m を超える高まり (尾根) を越えたあとで、河床より AXIS_DIP m 以上
 * 低い所 (となりの低い谷) に下りたら、そこから先は区間に入れない。高まりが無ければ (谷底が横に傾いているだけ) 切らない。
 * 低い所の流れが堰堤から下流 AXIS_JOIN m 以内で堰堤の川に合流するときも、谷底の州の向こうの流れ筋とみて切らない。
 * wallGen を渡すと、区間に入れなかった壁のセル (その先と、区間の中でも天端以上のセル) に ctx.wallCut の印を付ける。
 * 堆砂の計算 (inCatchment) はこの印の壁を横切る流れを集水域の外とし、出どころ (axisCells が出発点) とそろえる
 */
/** w から流れを下ると、堰堤から下流 AXIS_JOIN m 以内で堰堤の川に合流するか (堰堤ごとに作る関数) */
function rejoinsFn(ctx, dam) {
  let near = null;
  return (w) => {
    if (!near) {
      near = new Set([dam]);
      for (let c = dam, L = 0; ctx.rec[c] >= 0 && L <= AXIS_JOIN; c = ctx.rec[c]) { L += stepLen(ctx, c, ctx.rec[c]); if (L <= AXIS_JOIN) near.add(ctx.rec[c]); }
    }
    for (let c = w, L = 0; c >= 0 && L <= 2 * AXIS_JOIN; ) {
      if (near.has(c)) return true;
      const r = ctx.rec[c]; if (r < 0) break;
      L += stepLen(ctx, c, r); c = r;
    }
    return false;
  };
}

function axisRun(ctx, dam, wallCells, crest, wallGen = 0) {
  const { z, valid } = ctx;
  const line = wallCells.slice(0, -1); // 最後は堰堤のセル
  const ok = (w) => valid[w] && z[w] < crest;
  let k0 = line.indexOf(dam);
  if (k0 < 0) {
    // 堰堤のセルが線の上に無いときは、いちばん近いセルから
    const W = ctx.W, c0 = dam % W, r0 = (dam / W) | 0;
    let bd = Infinity;
    line.forEach((w, k) => { const d = (w % W - c0) ** 2 + (((w / W) | 0) - r0) ** 2; if (d < bd) { bd = d; k0 = k; } });
  }
  const out = [];
  if (wallGen && (!ctx.wallCut || ctx.wallCut.length !== ctx.n)) ctx.wallCut = new Int32Array(ctx.n);
  if (k0 < 0) return line.filter(ok);
  const floor = z[dam] - AXIS_DIP;
  const rise = z[dam] + AXIS_DIP;
  const cut = (w) => { if (wallGen && w !== dam) ctx.wallCut[w] = wallGen; };
  const rejoins = rejoinsFn(ctx, dam);
  for (const step of [-1, 1]) {
    let k = step < 0 ? k0 : k0 + 1, hi = -Infinity;
    for (; k >= 0 && k < line.length; k += step) {
      const w = line[k];
      if (!valid[w]) break; // データなし
      if (z[w] < floor && hi > rise && !rejoins(w)) break; // 尾根を越えて、となりの低い谷へ下りた
      if (ok(w)) out.push(w); else cut(w);
      if (z[w] > hi) hi = z[w];
    }
    for (; k >= 0 && k < line.length; k += step) cut(line[k]);
  }
  return out;
}

/**
 * 堤体 (袖の端まで) が尾根を越えて、となりの谷をまたいでいるか。
 * 堰堤から左右へ堤体の線をたどり、河床より AXIS_DIP m を超える高まり (尾根) を越えたあと、その最高の地面より
 * AXIS_DIP m 以上低い所 (尾根の向こうの谷) に下りて、
 * そこの流れが堰堤の川にすぐ (下流 AXIS_JOIN m 以内) 合流しないなら「またいでいる」。
 * 返り値: null (またいでいない) / { side: 0 (左 = +側) | 1, cell, s (堰堤からの距離 m), ridge (越えた尾根の高さ) }
 */
export function axisCrossing(ctx, dam, ax, rejoins = null) {
  const { W, cell, z, valid } = ctx;
  const a = ax.axis, line = ax.barrier.cells;
  const sOf = (i) => ((i % W) - a.c) * a.ax * cell + (((i / W) | 0) - a.r) * a.ay * cell;
  const sides = [[], []];
  for (const i of line) {
    if (i === dam) continue;
    const s = sOf(i);
    if (s > 0 && s <= a.wleft) sides[0].push([s, i]);
    else if (s < 0 && -s <= a.wright) sides[1].push([-s, i]);
  }
  rejoins = rejoins || rejoinsFn(ctx, dam);
  for (let k = 0; k < 2; k++) {
    sides[k].sort((p, q) => p[0] - q[0]);
    let hi = z[dam];
    for (const [s, i] of sides[k]) {
      if (!valid[i]) break;
      if (hi > z[dam] + AXIS_DIP && z[i] < hi - AXIS_DIP && !rejoins(i)) return { side: k, cell: i, s, ridge: hi };
      if (z[i] > hi) hi = z[i];
    }
  }
  return null;
}

/**
 * この地点で、堤体がとなりの谷をまたがず、谷が閉じる (open でない) いちばん高い有効高 H (m)。
 * H を maxH から step ずつ下げて調べる (袖の高さ・水通し幅・堤軸の最大長は opt のとおり)。
 * 返り値: { hMax (見つからなければ null), atCurrent: 今の H でまたいでいるか, reason }
 */
export function heightLimit(ctx, dam, opt = {}) {
  const p = { ...DEFAULTS, ...opt };
  const maxH = opt.maxH ?? 30, minH = opt.minH ?? 2, step = opt.step ?? 0.5;
  const zb = ctx.z[dam], rejoins = rejoinsFn(ctx, dam);
  // 見つからないときの理由は、いちばん低い H での結果 ('cross' = そこでもまたぐ / 'open' = 谷が閉じない)
  let reason = 'none';
  for (let H = maxH; H >= minH - 1e-9; H = Math.round((H - step) * 1e6) / 1e6) {
    const ax = damAxis(ctx, dam, zb + H, { ...p, height: H }, nextGen(ctx));
    if (axisCrossing(ctx, dam, ax, rejoins)) { reason = 'cross'; continue; }
    if (ax.open) { reason = 'open'; continue; }
    return { hMax: H };
  }
  return { hMax: null, reason };
}

/** 堰堤ごとの共通の下ごしらえ (堤軸・壁・上流の渓流・ほかの堰堤の堤体) */
function prepare(ctx, dam, p) {
  const zb = ctx.z[dam];
  const crest = zb + p.height;
  const si = bedSlopeInfo(ctx, dam, p.slopeWindow);
  const i0 = si.i0;
  const ipRaw = i0 * p.ratio;
  const ip = p.depCap > 0 ? Math.min(ipRaw, p.depCap) : ipRaw;
  const inorm = Math.min(i0 * p.normalRatio, i0 * 0.5, ip);
  // 平常時堆砂面の始まる高さ: 不透過型は天端、部分透過型は透過部の下端 (指針 図-13)
  const permHeight = p.damType === 'partial' ? Math.min(Math.max(0, p.permHeight), p.height) : 0;
  const nAnchor = crest - permHeight;
  const wallGen = nextGen(ctx);
  const ax = damAxis(ctx, dam, crest, p, wallGen);
  // ほかの堰堤の堤体に印を付ける (自分の壁と重なるセルは除く)
  let barGen = 0;
  if (p.barriers && p.barriers.length) {
    barGen = nextGen(ctx);
    if (!ctx.bar) { ctx.bar = new Int32Array(ctx.n); ctx.barTop = new Float32Array(ctx.n); }
    const { bar, barTop, wall } = ctx;
    for (const b of p.barriers) {
      for (let k = 0; k < b.cells.length; k++) {
        const i = b.cells[k];
        if (wall[i] === wallGen) continue;
        if (bar[i] === barGen && barTop[i] >= b.tops[k]) continue;
        bar[i] = barGen; barTop[i] = b.tops[k];
      }
    }
  }
  // 堆砂がとどきうる長さ: 面と河床の差が無くなる距離の 3 倍 (最大 5 km)
  const lmax = Math.min(5000, 3 * p.height / Math.max(i0 - ip, 0.003) + 50);
  const chGen = nextGen(ctx);
  // 堤軸のうち、堰堤から左右へ続く谷の中 (天端より低い) のセル: 堰堤の河床より AXIS_DIP m 以上低い所
  // (尾根を越えたとなりの低い谷) の手前まで。長い堤軸がとなりの谷を横切っても、その谷には堆砂を広げず、
  // 流出土砂量の出どころにも数えない (堆砂と出どころで同じ区間を使う)。その先の壁には ctx.wallCut の印
  let axisCells = axisRun(ctx, dam, ax.wallCells, crest, wallGen);
  // 堰堤から流れを下った線が、いったん堤軸から出たあとにもう一度横切る所 (曲がった谷・谷が閉じない長い堤軸) も外す。
  // catchmentSources の below と同じ決まり (堰堤から堤軸に沿って続く所は外さない)
  {
    const onWall = (c) => ctx.wall[c] === wallGen;
    let c = ctx.rec[dam], hit = false;
    for (let g = 0; c >= 0 && onWall(c) && g < 20000; g++) c = ctx.rec[c];
    for (let g = 0; c >= 0 && g < 20000; c = ctx.rec[c], g++) if (onWall(c) && c !== dam) { ctx.wallCut[c] = wallGen; hit = true; }
    if (hit) axisCells = axisCells.filter((w) => ctx.wallCut[w] !== wallGen);
  }
  const list = upstreamChannels(ctx, dam, chGen, lmax, crest, ip, axisCells, barGen);
  const near = (Math.max(ax.ends[0], ax.ends[1]) + 10) / ctx.cell;
  const catchGen = nextGen(ctx);
  return {
    zb, crest, si, i0, ip, ipRaw, inorm, permHeight, nAnchor, ax, axisCells,
    st: { list, wallGen, chGen, axis: ax.axis, near, wallCells: ax.wallCells, dam, catchGen, barGen },
  };
}

/**
 * 堰堤を地点 dam に置いたときの計算 (指針 p.40 図-13)。
 *  - 透過型: 計画捕捉量 = 現渓床と計画堆砂勾配の面の間
 *  - 不透過型: 計画捕捉量 = 平常時堆砂勾配の面 (天端から) と計画堆砂勾配の面の間
 *  - 部分透過型: 平常時堆砂勾配の面を透過部の下端から引く。計画捕捉量はその面と計画堆砂勾配の面の間
 *  除石で確保する場合は、現渓床と平常時堆砂面の間を計画堆積量として加える (p.47)。
 */
export function evalDam(ctx, dam, opt = {}) {
  const p = { ...DEFAULTS, ...opt };
  const area = ctx.cell * ctx.cell;
  const P = prepare(ctx, dam, p);
  const { zb, crest, i0, ip, inorm, nAnchor, ax, st } = P;
  // 計画堆砂勾配の面より下の全体 (現渓床から)
  const full = levelOf(ctx, P, 'planned', crest, p.keepCells);
  let capture, deposit, normal = null;
  if (p.damType === 'open') {
    capture = full.V; deposit = 0;
  } else {
    // 平常時堆砂面より下 (計画堆積量) と、平常時堆砂面〜計画堆砂面の間 (計画捕捉量)
    normal = levelOf(ctx, P, 'normal', nAnchor, p.keepCells);
    capture = levelOf(ctx, P, 'grad', crest, false).V;
    deposit = p.removal ? normal.V : 0;
  }
  const Vtrap = capture + deposit;
  return {
    dam, zb, crest, height: p.height, ratio: p.ratio, damType: p.damType, removal: p.removal,
    permHeight: P.permHeight, nAnchor,
    i0, idep: ip, inorm, depCapped: ip < P.ipRaw, slopeDeg: Math.atan(i0) * 180 / Math.PI,
    slopeInfo: P.si,
    Vtrap, capture, deposit, Vfull: full.V, Vnormal: normal ? normal.V : 0,
    Atrap: full.A, maxDepth: full.maxD, length: full.maxL,
    truncated: full.truncated,
    Vdam: ax.Vdam, crestLength: ax.ends[0] + ax.ends[1], damLength: ax.wends[0] + ax.wends[1],
    open: ax.open, edge: ax.edge, notClosed: ax.notClosed, wingOpen: ax.wingOpen,
    crossing: axisCrossing(ctx, dam, ax), // 堤体が尾根を越えてとなりの谷をまたいでいるか (null = いない)
    efficiency: ax.Vdam > 0 ? Vtrap / ax.Vdam : 0,
    axis: ax.axis,
    axisCells: P.axisCells, // 堤軸のうち、堰堤から続く谷の中のセル (流出土砂量の集水域の出発点に使う)
    barrier: ax.barrier,    // ほかの堰堤の堆砂を止める線
    catchment: ctx.acc[dam] * area,
    cells: full.cells, depths: full.depths,
    normalCells: normal ? normal.cells : null, normalDepths: normal ? normal.depths : null,
  };
}

/**
 * 参考: 土砂が水通しを越えて、袖の上端 (水通し天端 + 水通しの深さ) まで計画堆砂勾配の面で積もったときの量。
 * ためられる量 r.Vtrap に、面を水通し天端から袖の上端へ持ち上げて増える分を足す。指針の計画の量ではない (アプリの決め)。
 * r = 同じ条件の evalDam の結果。
 * 返り値: null (袖なし) / { rise: 持ち上げる高さ (m), V: 量 (出せなければ null),
 *   problem: null | 'open' (谷が閉じない) | 'cross' (となりの谷をまたぐ), truncated: データの端で切れている }
 */
export function wingFill(ctx, dam, opt, r) {
  const p = { ...DEFAULTS, ...opt };
  const { wing } = notchOf(p);
  if (!(wing > 0)) return null;
  const no = (problem) => ({ rise: wing, V: null, problem, truncated: false });
  if (r.crossing) return no('cross');
  if (r.open) return no('open');
  const top = evalDam(ctx, dam, { ...p, height: p.height + wing, notchDepth: 0, damType: 'open', removal: false, keepCells: false });
  if (top.crossing) return no('cross');
  if (top.open) return no('open');
  return { rise: wing, V: r.Vtrap + Math.max(0, top.Vfull - r.Vfull), problem: null, truncated: top.truncated || r.truncated };
}

/**
 * 土砂がたまる様子 (表示用)。段階 t (0〜1) ごとの体積の表を作り、流入量からその段階を逆算する。
 * どの段階も、土砂は上流から流れてきて、まず谷底を薄い層でおおいながら堰堤へ進み (t = 0〜0.25)、
 * そのあと堰堤の前から下から順に面が上がってたまる (t = 0.25〜1。上流ほど薄く、最後は計画の面)。
 *  phase 'normal' (ふだんの土砂): 平常時堆砂面まで (mode 'normal')
 *  phase 'debris' (土石流):
 *    - 不透過型・部分透過型 (除石なし): 平常時堆砂面の上に、計画堆砂面まで (mode 'onNormal')
 *    - 透過型・除石あり: 河床の上に、計画堆砂面まで (mode 'onBed')
 */
export function fillTable(ctx, dam, opt = {}, levels = 24, phase = 'debris') {
  const p = { ...DEFAULTS, ...opt };
  const P = prepare(ctx, dam, p);
  const mode = phase === 'normal' ? 'normal' : p.damType !== 'open' && !p.removal ? 'onNormal' : 'onBed';
  const xs = [0], vs = [0];
  for (let k = 1; k <= levels; k++) {
    const t = k / levels;
    xs.push(t);
    vs.push(fillAt(ctx, P, mode, t, false).V);
  }
  return { mode, xs, vs, p };
}

const KIND = { normal: 'normal', onNormal: 'grad', onBed: 'planned' };

/** たまる途中の表示: はじめの COAT_T の間は薄い層が上流から堰堤へ進み、そのあと堰堤の前から面が上がる */
const COAT_T = 0.25;

function fillAt(ctx, P, mode, t, keep) {
  const kind = KIND[mode] || 'planned';
  const A0 = kind === 'normal' ? P.nAnchor : P.crest;
  const base = kind === 'grad' ? P.nAnchor : P.zb; // 堰堤の位置で、たまり始める高さ
  // 先端の出発点 = 堆砂のいちばん上流のはし
  if (!P.lEnd) P.lEnd = {};
  if (P.lEnd[kind] === undefined) P.lEnd[kind] = levelOf(ctx, P, kind, A0, false).maxLe;
  const h = Math.max(0, A0 - base);
  const coatMax = Math.min(0.5, Math.max(0.15, 0.05 * h)); // 薄い層の厚さ (最後)
  let front = 0, coat, pool = base, s = 0;
  if (t < COAT_T) {
    front = P.lEnd[kind] * (1 - t / COAT_T);
    coat = coatMax * 0.5;
  } else {
    s = (t - COAT_T) / (1 - COAT_T);
    coat = coatMax * (0.5 + 0.5 * s);
    pool = base + h * s;
  }
  const res = levelOf(ctx, P, kind, A0, keep, { front, coat, pool, s });
  // 堰堤の位置の面の高さ (表示用)。土砂がまだ堰堤に着いていなければ河床 (= 堰堤のセルは描かない)
  const atDam = front > 0 ? base : Math.min(A0, Math.max(pool, base + coat));
  res.anchor = atDam > base + 1e-6 ? atDam : P.zb;
  return res;
}

/** 表から、体積 Vin がたまる段階 t (0〜1) を返す */
export function fillParam(table, Vin) {
  const { xs, vs } = table;
  if (!(Vin > 0)) return 0;
  for (let k = 1; k < vs.length; k++) {
    if (vs[k] >= Vin) {
      const a = vs[k - 1], b = vs[k];
      return xs[k - 1] + (xs[k] - xs[k - 1]) * (b > a ? (Vin - a) / (b - a) : 1);
    }
  }
  return 1;
}

/** 段階 t のたまり方 (表示用のセルと厚さ)。再生中に何度も呼ばれるので、面は同じ条件なら使い回す */
const surfCache = new WeakMap(); // ctx → [{ key, P }] (新しい順)
const barIds = new WeakMap();
let barSeq = 0;
function surfKey(ctx, dam, p) {
  let bid = 0;
  if (p.barriers) { bid = barIds.get(p.barriers); if (!bid) barIds.set(p.barriers, (bid = ++barSeq)); }
  return [dam, ctx.chThreshold, p.height, p.ratio, p.normalRatio, p.depCap, p.slopeWindow, p.damType, p.permHeight,
    p.notchWidth, p.notchDepth, p.maxHalfLength, bid].join('|');
}
export function fillSurface(ctx, dam, opt, mode, t) {
  const p = { ...DEFAULTS, ...opt };
  const key = surfKey(ctx, dam, p);
  let list = surfCache.get(ctx);
  if (!list) surfCache.set(ctx, (list = []));
  let k = list.findIndex((e) => e.key === key);
  let ent;
  if (k >= 0) ent = list.splice(k, 1)[0];
  else ent = { key, P: prepare(ctx, dam, p) };
  list.unshift(ent);
  if (list.length > 8) list.pop();
  return fillAt(ctx, ent.P, mode, t, true);
}

/** 地点 i の近く (radius m) で、いちばん近い渓流セルを探す */
export function snapToChannel(ctx, i, radius = 20) {
  const { W, H, isCh, acc, cell } = ctx;
  const R = Math.ceil(radius / cell);
  const c0 = i % W, r0 = (i / W) | 0;
  let best = -1, bs = Infinity;
  for (let dr = -R; dr <= R; dr++) {
    for (let dc = -R; dc <= R; dc++) {
      const r = r0 + dr, c = c0 + dc;
      if (r < 0 || c < 0 || r >= H || c >= W) continue;
      const j = r * W + c;
      if (!isCh[j]) continue;
      // 近さ優先、同程度なら集水量の大きい方
      const s = Math.hypot(dr, dc) - 0.1 * Math.log(acc[j]);
      if (s < bs) { bs = s; best = j; }
    }
  }
  return best;
}

/** 地点から本川沿いの下流端〜上流端の流路セル列 (下流→上流) */
export function channelProfile(ctx, i) {
  const down = [];
  let cur = i;
  while (ctx.rec[cur] >= 0 && ctx.isCh[ctx.rec[cur]]) { cur = ctx.rec[cur]; down.push(cur); }
  down.reverse();
  const up = [i];
  cur = i;
  for (;;) { const d = mainDonor(ctx, cur); if (d < 0 || !ctx.isCh[d]) break; up.push(d); cur = d; }
  const cellsArr = down.concat(up);
  const dist = new Float32Array(cellsArr.length);
  for (let k = 1; k < cellsArr.length; k++) dist[k] = dist[k - 1] + stepLen(ctx, cellsArr[k - 1], cellsArr[k]);
  return { cells: cellsArr, dist, index: down.length };
}

/**
 * 本川に沿って every m ごとに堰堤を置いて評価する (最適位置探索)。
 * onProgress(k, total) を呼びながら少しずつ進めるため async。
 * isCancelled() が true を返したら途中でやめて null を返す。
 */
export async function scanChannel(ctx, profile, opt = {}, every = 10, onProgress, isCancelled) {
  const res = [];
  let next = 0;
  const total = profile.cells.length;
  let t0 = Date.now();
  for (let k = 0; k < total; k++) {
    if (profile.dist[k] < next) continue;
    next = profile.dist[k] + every;
    const r = evalDam(ctx, profile.cells[k], { ...opt, keepCells: false });
    r.s = profile.dist[k];
    res.push(r);
    if (Date.now() - t0 > 30) { // 画面を固めない
      if (onProgress) onProgress(k, total);
      await new Promise((ok) => setTimeout(ok, 0));
      if (isCancelled && isCancelled()) return null;
      t0 = Date.now();
    }
  }
  return res;
}

/** 探索の候補に使えるか (堤が閉じていて、範囲の端で切れていない) */
// 最適位置の候補にできる結果: 谷が閉じ、範囲の端で切れず、堤体がとなりの谷をまたがない
export const usableResult = (r) => !r.open && !r.truncated && !r.crossing && r.Vdam > 0;

/** 評価列から、互いに minGap m 以上離れた上位 n 地点を選ぶ */
export function pickBest(results, n = 3, minGap = 150, key = 'efficiency', filter = usableResult) {
  const sorted = results.filter(filter).sort((a, b) => b[key] - a[key]);
  const out = [];
  for (const r of sorted) {
    if (out.every((o) => Math.abs(o.s - r.s) >= minGap)) out.push(r);
    if (out.length >= n) break;
  }
  return out;
}

// ------------------------------------------------------------------ 土砂の出どころ
/**
 * 地点 from より上流の渓流 (支流も含む) から、堰堤を置いてみる地点を、渓流沿いに every m ごとに選ぶ。
 * from から minDist m 以内は選ばない。maxSites を超えるときは間隔を広げる。返り値: [{ cell, dist: from からの距離 m }]
 */
export function upstreamSites(ctx, from, opt = {}) {
  const { every = 10, minDist = 30, maxSites = 300 } = opt;
  const { donorStart, donors, isCh } = ctx;
  const cells = [from], dist = [0], parent = [-1];
  for (let h = 0; h < cells.length; h++) {
    const c = cells[h];
    for (let k = donorStart[c]; k < donorStart[c + 1]; k++) {
      const d = donors[k];
      if (!isCh[d]) continue;
      cells.push(d); dist.push(dist[h] + stepLen(ctx, c, d)); parent.push(h);
    }
  }
  for (let step = every; ; step *= 1.25) {
    const slot = (x) => (x < minDist ? -1 : Math.floor((x - minDist) / step));
    const out = [];
    for (let k = 1; k < cells.length; k++) if (slot(dist[k]) > slot(dist[parent[k]])) out.push({ cell: cells[k], dist: dist[k] });
    if (out.length <= maxSites || step > 1e6) return out;
  }
}

/**
 * 守る所 (家など。渓流のセル home) へ来る土砂が、いちばん減る堰堤の位置を探す (アプリの決め)。
 * home より上流の渓流の各地点に、同じ条件 (dam) の堰堤を 1 基置いてみて
 *   とめる量 = min(その地点の流出土砂量, ためられる量)、家へ来る量 = base − とめる量
 * base (堰堤なしで家へ来る量) は、家の地点の流出土砂量と、試した地点の流出土砂量のうち大きいもの
 * (家のあたりは勾配がゆるく、式では上流より小さく出ることがあるため)。
 * 崩れそうな所 slideAt を指したときは、調査値はそこを集水域に含む地点にだけ入れ、おすすめ (best) もその地点だけから選ぶ
 * (崩れそうな所より上流の堰堤や別の支流の堰堤は、崩れた土砂をとめられない)。
 * sourcesFor(地点, evalDam の結果 | null) は、その地点の出どころ (catchmentSources の結果) を返す関数。
 * 返り値: { error: null | 'needSlide' | 'slideNotAbove' | 'outflow', base, sites, best, tried, skipped, truncated } / 途中でやめたら null
 */
export async function searchProtect(ctx, home, opt = {}) {
  const { dam: damOpt = {}, out: outOpt = {}, slideAt = -1, sourcesFor, every = 15, minGap = 100, onProgress, isCancelled } = opt;
  const o = { ...OUTFLOW_DEFAULTS, ...outOpt };
  const fail = (error) => ({ error, base: 0, sites: [], best: [], tried: 0, skipped: 0, truncated: false });
  const survey = o.slideMode === 'survey' && o.slideSurvey > 0;
  if (survey && slideAt < 0) return fail('needSlide');
  const outFor = (src, tan) => outflowVolume(src, tan, survey && !src.cells.includes(slideAt) ? { ...o, slideSurvey: 0 } : o);
  const homeSrc = sourcesFor(home, null);
  if (slideAt >= 0 && !homeSrc.cells.includes(slideAt)) return fail('slideNotAbove');
  const homeOut = outFor(homeSrc, bedSlope(ctx, home));
  if (homeOut.error) return fail('outflow');
  const cand = upstreamSites(ctx, home, { every, minDist: opt.minDist ?? 30, maxSites: opt.maxSites ?? 300 });
  const sites = [];
  let base = homeOut.V, truncated = !!homeSrc.truncated, t0 = Date.now();
  for (let k = 0; k < cand.length; k++) {
    if (Date.now() - t0 > 30) { // 画面を固めない
      if (onProgress) onProgress(k, cand.length);
      await new Promise((ok) => setTimeout(ok, 0));
      t0 = Date.now();
    }
    if (isCancelled && isCancelled()) return null;
    const dam = cand[k].cell;
    const r = evalDam(ctx, dam, { ...damOpt, keepCells: false });
    if (!usableResult(r) || !(r.Vtrap > 0)) continue;
    const src = sourcesFor(dam, r), out = outFor(src, r.i0);
    if (out.error) continue;
    base = Math.max(base, out.V);
    sites.push({ dam, dist: cand[k].dist, Vtrap: r.Vtrap, Vdam: r.Vdam, inflow: out.V, captured: Math.min(out.V, r.Vtrap), truncated: r.truncated, below: slideAt < 0 || src.cells.includes(slideAt) });
  }
  for (const x of sites) x.remain = base - x.captured;
  const best = [], { W, cell } = ctx;
  for (const x of [...sites].sort((p, q) => q.captured - p.captured || p.Vdam - q.Vdam)) {
    if (best.length >= 3 || !(x.captured > 0)) break;
    if (!x.below) continue;
    if (best.every((y) => Math.hypot(x.dam % W - y.dam % W, ((x.dam / W) | 0) - ((y.dam / W) | 0)) * cell >= minGap)) best.push(x);
  }
  return { error: null, base, sites, best, tried: cand.length, skipped: cand.length - sites.length, truncated };
}

export const SOURCE_CLASSES = [
  { key: 'other', label: '集水域 (その他)', color: [235, 240, 245] },
  { key: 'bedSteep', label: '渓床 15°以上 (土石流の発生区間の目安)', color: [215, 48, 31] },
  { key: 'bedGentle', label: '渓床 15°未満 (流下・堆積区間)', color: [70, 140, 220] },
  { key: 'wetSteep', label: '水が集まる急斜面 (表層崩壊の起点候補)', color: [150, 70, 190] },
  { key: 'steep', label: '30°以上の急斜面 (崩れやすい)', color: [250, 140, 50] },
  { key: 'gully', label: '削る力の強い小さな谷 (SPI上位)', color: [250, 215, 70] },
];

/** 渓床勾配による区間の呼び名 (指針 図-2: 2°, 10°, 15°, 20°) */
export function sectionName(deg) {
  if (deg >= 20) return '土石流の発生区間';
  if (deg >= 15) return '発生・流下区間';
  if (deg >= 10) return '流下区間';
  if (deg >= 2) return '堆積区間';
  return '掃流区間';
}

/** セルの勾配 (tan)。無効な隣は使わない */
export function cellSlope(ctx, i) {
  const { W, H, z, cell, valid } = ctx;
  const c = i % W, r = (i / W) | 0;
  const ok = (j) => valid[j] === 1;
  const cl = c > 0 && ok(i - 1) ? i - 1 : i, cr = c < W - 1 && ok(i + 1) ? i + 1 : i;
  const ru = r > 0 && ok(i - W) ? i - W : i, rd = r < H - 1 && ok(i + W) ? i + W : i;
  const gx = cr !== cl ? (z[cr] - z[cl]) / ((cr - cl) * cell) : 0;
  const gy = rd !== ru ? (z[rd] - z[ru]) / (((rd - ru) / W) * cell) : 0;
  return Math.hypot(gx, gy);
}

/** SPI と TWI の「上位」のしきい値を、有効セルから間引いて求める */
export function indexThresholds(ctx, spiPct = 0.95, twiPct = 0.9) {
  const { n, acc, cell, valid } = ctx;
  const m = Math.min(n, 200000), step = n / m;
  const spi = [], twi = [];
  for (let k = 0; k < m; k++) {
    const i = Math.floor(k * step);
    if (!valid[i] || !(acc[i] > 0)) continue;
    const t = cellSlope(ctx, i), As = acc[i] * cell;
    spi.push(Math.log(As * Math.max(t, 1e-4)));
    twi.push(Math.log(As / Math.max(t, 1e-3)));
  }
  spi.sort((a, b) => a - b); twi.sort((a, b) => a - b);
  ctx.spiThr = spi.length ? spi[Math.floor(spi.length * spiPct)] : Infinity;
  ctx.twiThr = twi.length ? twi[Math.floor(twi.length * twiPct)] : Infinity;
  return { spi: ctx.spiThr, twi: ctx.twiThr };
}

/**
 * LP の地形から渓床の幅 Bd を推定する (参考値)。
 * 指針 p.14「渓流断面における渓岸斜面の角度の変化 … を参考に山腹と渓床堆積土砂を区分」を地形で近似:
 * 流れに直角な断面を左右へたどり、横断勾配 (上り・下りとも) が bankDeg を超えるか、
 * 河床との高さの差が maxRise m を超えた所までを渓床とみなす。
 * 片側でも maxHalf m まで切れ目がなければ「推定できない」(ok=false)。
 */
export function bedWidthAt(ctx, i, bankDeg = 15, maxRise = 0.5, maxHalf = 40) {
  const { W, cell } = ctx;
  const [fx, fy] = flowDirection(ctx, i, 10);
  const ax = -fy, ay = fx, c0 = i % W, r0 = (i / W) | 0;
  const zb = ctx.z[i], tb = Math.tan(bankDeg * Math.PI / 180), ds = 0.5;
  let width = 0, ok = true;
  for (const sg of [1, -1]) {
    let prev = zb, s = ds, hit = false;
    for (; s <= maxHalf; s += ds) {
      const zz = sampleZ(ctx, c0 + sg * ax * s / cell, r0 + sg * ay * s / cell);
      if (zz !== zz) { hit = true; break; }
      if (Math.abs(zz - prev) / ds > tb || Math.abs(zz - zb) > maxRise) { hit = true; break; }
      prev = zz;
    }
    if (!hit) ok = false;
    width += s - ds;
  }
  return { width: Math.max(cell, width), ok };
}

/** 渓流セルの Bd (結果を覚えておく。推定できないものは負の値で覚える) */
function bedWidthCached(ctx, i) {
  let v = ctx.bdCache[i];
  if (v !== v) { const b = bedWidthAt(ctx, i); v = b.ok ? b.width : -b.width; ctx.bdCache[i] = v; }
  return v;
}

/**
 * 同じ谷底を並んで流れる渓流のセルに印を付ける (catchmentSources の cells の並びで 1 = 数えない)。
 * 渓流のセル i が、ほかの出発点 (堤軸を別の所で横切る流れ) へ流れる渓流のセル j と
 *  - 横に radius m 以内、高さの差が 1 m 以内で、
 *  - 間 (まっすぐ結んだ線の上) の地面が、どちらよりも 1 m を超えて高くも低くもない (尾根や別の谷が無い)
 * とき、集水面積の小さいほう (同じなら番号の大きいほう) を「同じ谷底の重なり」として数えない。
 * 出発点が 1 つだけ (堤軸を横切る流れが 1 本) なら何もしない。
 */
function sameFloorDuplicates(ctx, cells, nRoot, rootMark, rootGen, radius) {
  const { W, H, cell, isCh, z, acc, rec } = ctx;
  const n = cells.length, dup = new Uint8Array(n);
  if (nRoot < 2 || !(radius > 0)) return dup;
  // 出発点ごとの番号。流れを下った先にほかの出発点があれば (同じ流れの線の上)、いちばん下流の出発点にまとめる
  const pos = ctx.srcPos, rootOf = new Int32Array(n);
  // 下った道のセル → その先のいちばん下流の出発点 (-1 = もう出発点が無い) を覚えて、同じ道を何度もたどらない
  const seen = new Map();
  for (let k = 0; k < nRoot; k++) {
    const path = [];
    let tail = -1;
    for (let c = rec[cells[k]], g = 0; c >= 0 && g < 50000; c = rec[c], g++) {
      const m = seen.get(c);
      if (m !== undefined) { tail = m; break; }
      path.push(c);
    }
    for (let q = path.length - 1; q >= 0; q--) {
      if (rootMark[path[q]] === rootGen && tail < 0) tail = path[q];
      seen.set(path[q], tail);
    }
    rootOf[k] = tail >= 0 ? tail : cells[k];
  }
  for (let k = nRoot; k < n; k++) rootOf[k] = rootOf[pos[rec[cells[k]]]];
  let multi = false;
  for (let k = 1; k < n && !multi; k++) if (isCh[cells[k]] && rootOf[k] !== rootOf[0]) multi = true;
  if (!multi) return dup;
  const R = Math.max(1, Math.round(radius / cell)), R2 = R * R;
  const inSet = (c) => pos[c] < n && cells[pos[c]] === c;
  const flat = (a, b) => {
    const ca = a % W, ra = (a / W) | 0, cb = b % W, rb = (b / W) | 0;
    const lo = Math.min(z[a], z[b]) - 1, hi = Math.max(z[a], z[b]) + 1;
    const m = Math.max(Math.abs(cb - ca), Math.abs(rb - ra));
    for (let s = 1; s < m; s++) {
      const q = Math.round(ra + (rb - ra) * s / m) * W + Math.round(ca + (cb - ca) * s / m);
      if (!(z[q] >= lo && z[q] <= hi)) return false;
    }
    return true;
  };
  // 重なりの組には、堰堤の出発点 (g0) 以外へ流れる渓流のセルが必ず入る。そのセルのまわりだけを見て、
  // 組のうち集水面積の小さいほうに印を付ける (堰堤へ流れる多くのセルは見なくてよい)
  const g0 = rootOf[0];
  for (let k = 0; k < n; k++) {
    const i = cells[k];
    if (!isCh[i] || rootOf[k] === g0) continue;
    const c = i % W, r = (i / W) | 0;
    for (let dr = -R; dr <= R; dr++) {
      const rr = r + dr; if (rr < 0 || rr >= H) continue;
      for (let dc = -R; dc <= R; dc++) {
        if (dr * dr + dc * dc > R2) continue;
        const cc = c + dc; if (cc < 0 || cc >= W) continue;
        const j = rr * W + cc;
        if (!isCh[j] || !inSet(j)) continue;
        const kj = pos[j];
        if (rootOf[kj] === rootOf[k]) continue;
        const jBig = acc[j] > acc[i] || (acc[j] === acc[i] && j < i);
        // i が大きいときは、j が堰堤へ流れるセルのときだけここで印を付ける (ほかは j の側で見る)
        if (!jBig && rootOf[kj] !== g0) continue;
        if ((jBig ? dup[k] : dup[kj]) || !(Math.abs(z[i] - z[j]) <= 1) || !flat(i, j)) continue;
        if (jBig) dup[k] = 1; else dup[kj] = 1;
      }
    }
  }
  return dup;
}

/**
 * 地点 dam の集水域 (上流で水が流れ込む範囲全部) を求め、
 *  - 各セルを「土砂の出どころ」の種類に分ける
 *  - L_dy11: 計算地点〜1次谷等の最上流端の渓流長 (支流を含む、堰堤より上流だけ) (p.14 式(2))
 *  - L_dy12: 0次谷の長さ (p.17-18 式(4)、図-6)。opt.zeroMode で数え方を選ぶ:
 *      'all'    = 0次谷の谷筋 (集水面積 zeroArea 以上の非渓流、集水域のどこでも) の長さ
 *                 + 各谷筋の最上端から分水嶺までの最長の道筋
 *      'head'   = 1次谷の最上流端 (渓流の上のはし) ごとに、分水嶺までの最長の道筋 1 本 (図-6 の形)。
 *                 指針の「支渓がある場合はその長さも加える」の支渓は入れていない (足すなら別に認定して加える)
 *      'branch' = 最上流端に流れ込む谷筋 (支渓。集水面積 zeroArea 以上) の長さ + 各谷筋の最上端から分水嶺まで。
 *                 谷筋が入らない最上流端は 'head' と同じ。谷筋が入る最上流端は、最上流端からの最長の道筋の
 *                 代わりに谷筋で数えるので、'head' より短くなることもある ('all' 以下にはなる)。比べる用 (画面では使わない)
 *  堤軸のセル (opt.roots) も出発点にする。上流から順に計算するので、堤軸のセルどうしが流れ込んでいても答えは同じ。
 *  広い平らな谷底では、堤軸を別々の所で横切る流れ筋が同じ谷底を並んで流れる (D8 の流れ筋)。
 *  同じ谷底の区間 (sameFloorDuplicates) は、水のいちばん多い 1 本だけを渓床・渓流の上のはしに数える
 *  - Bd の LP 推定 (区間の長さで重み付け)
 */
export function catchmentSources(ctx, dam, opt = {}) {
  const zeroArea = opt.zeroArea ?? 1000; // m2 ('all' / 'branch' のときだけ使う)
  // 標準は 'head' (指針 図-6)。'all' は以前の数え方: 2 m メッシュでは、平らで長い斜面の平行な流れ筋まで
  // 0次谷に数えてしまい (斜面のしま模様)、0次谷の量が数倍になる
  const zeroMode = opt.zeroMode ?? 'head';
  if (ctx.spiThr === undefined) indexThresholds(ctx);
  const { donorStart, donors, isCh, acc, cell, z, rec, edge } = ctx;
  const a1 = cell * cell, zeroThr = zeroArea / a1;
  // 出発点: 堰堤のセルと、堤軸のうち谷の中のセル (opt.roots)。平らな谷底では堤軸を平行な流れ筋が横切る
  if (!ctx.rootMark) ctx.rootMark = new Int32Array(ctx.n);
  const rootGen = nextGen(ctx), rootMark = ctx.rootMark;
  const cells = [dam];
  rootMark[dam] = rootGen;
  // 堰堤から流れを下った線の上にある堤軸のセルは外す (曲がった谷で堤軸が同じ川を下流でもう一度横切るとき、
  // その間の区間が集水域に入らないように)。ただし堰堤から堤軸に沿って続く所 (線が堤軸から出る前) は外さない
  // (堰堤の水が隣の堤軸のセルへ流れるときも、そこへ流れ込む自分の谷を数える)。prepare の wallCut と同じ決まり
  let below = null;
  if (opt.roots && opt.roots.length) {
    below = new Set();
    const rs = new Set(opt.roots);
    let c = rec[dam];
    for (let g = 0; c >= 0 && rs.has(c) && g < 20000; g++) c = rec[c];
    for (let g = 0; c >= 0 && g < 20000; c = rec[c], g++) below.add(c);
  }
  for (const r of opt.roots || []) if (rootMark[r] !== rootGen && ctx.valid[r] && !below.has(r)) { rootMark[r] = rootGen; cells.push(r); }
  const nRoot = cells.length;
  for (let h = 0; h < cells.length; h++) {
    const c = cells[h];
    for (let k = donorStart[c]; k < donorStart[c + 1]; k++) {
      const d = donors[k];
      if (rootMark[d] !== rootGen) cells.push(d);
    }
  }
  if (!ctx.srcDist) { ctx.srcDist = new Float32Array(ctx.n); ctx.srcUp = new Float32Array(ctx.n); }
  const dist = ctx.srcDist, up = ctx.srcUp;
  for (let k = 0; k < nRoot; k++) dist[cells[k]] = 0;
  const cls = new Uint8Array(cells.length);
  // 急斜面の崩壊 (参考) の対象の印 (渓流でない斜面のセルだけ): 1 = 30° 以上、2 = 水が集まる急斜面、4 = 山腹 (斜面) のセル
  const steep = new Uint8Array(cells.length);
  // 流出土砂量の計算に使う「出どころ」の場所: kind 1 = 渓床 (L_dy11)、2 = 0次谷の谷筋、3 = 0次谷の最上端〜分水嶺 (L_dy12)。
  // seg = その区間の長さ (下流のセルまで)。kind ごとの seg の合計が L11・L12valley・L12head と同じになる
  const kind = new Uint8Array(cells.length), seg = new Float64Array(cells.length);
  if (!ctx.srcPos) ctx.srcPos = new Int32Array(ctx.n);
  const pos = ctx.srcPos;
  for (let k = 0; k < cells.length; k++) pos[cells[k]] = k;
  const area = new Float64Array(SOURCE_CLASSES.length);
  const chLen = { bedSteep: 0, bedGentle: 0 };
  const deg30 = Math.tan(30 * Math.PI / 180), deg20 = Math.tan(20 * Math.PI / 180), deg15 = Math.tan(15 * Math.PI / 180);
  let zmax = -Infinity, far = 0, truncated = false;
  // 堰堤までの流れの距離 (上流ほど後に出てくるので、前から順に足せる)
  for (let k = nRoot; k < cells.length; k++) {
    const i = cells[k], r = rec[i];
    dist[i] = dist[r] + stepLen(ctx, i, r);
  }
  const dup = sameFloorDuplicates(ctx, cells, nRoot, rootMark, rootGen, opt.floorRadius ?? 30);
  for (let k = 0; k < cells.length; k++) {
    const i = cells[k], t = cellSlope(ctx, i), As = acc[i] * cell;
    if (edge[i]) truncated = true;
    let c = 0;
    if (isCh[i]) {
      // 渓床は局所勾配がばらつくので、流路沿いの勾配で判定
      const r = rec[i];
      const bt = r >= 0 ? Math.max(0, (z[i] - z[r]) / stepLen(ctx, i, r)) : t;
      const sm = 0.5 * (bt + Math.min(t, bt * 2 + 0.05));
      c = sm >= deg15 ? 1 : 2;
      if (r >= 0 && rootMark[i] !== rootGen && !dup[k]) {
        const L = stepLen(ctx, i, r);
        chLen[c === 1 ? 'bedSteep' : 'bedGentle'] += L;
        kind[k] = 1; seg[k] = L;
      }
    } else if (t >= deg20 && Math.log(As / Math.max(t, 1e-3)) >= ctx.twiThr) c = 3;
    else if (t >= deg30) c = 4;
    else if (Math.log(As * Math.max(t, 1e-4)) >= ctx.spiThr) c = 5;
    if (!isCh[i] && k >= nRoot) steep[k] = 4 | (t >= deg30 ? 1 : 0) | (c === 3 ? 2 : 0);
    cls[k] = c;
    area[c] += a1;
    if (z[i] > zmax) zmax = z[i];
    if (dist[i] > far) far = dist[i];
  }
  // 0次谷と Bd
  let L12valley = 0, L12head = 0, zeroHeads = 0, heads = 0;
  let bdOkSum = 0, bdOkLen = 0, bdBadLen = 0;
  const bdList = [];
  // 'branch': 渓流の上のはし (渓流の上流セルが無い渓流セル) に流れ込む所だけを 0次谷の谷筋にする
  let under = null;
  if (zeroMode === 'branch') {
    under = new Uint8Array(cells.length);
    for (let k = nRoot; k < cells.length; k++) {
      const i = cells[k];
      if (isCh[i]) continue;
      const r = rec[i];
      if (isCh[r]) {
        let head = 1;
        for (let q = donorStart[r]; q < donorStart[r + 1]; q++) if (isCh[donors[q]]) { head = 0; break; }
        under[k] = head;
      } else under[k] = under[pos[r]];
    }
  }
  // 谷筋の最上端 h から分水嶺までの最長の道筋 (L12head に足した長さ m と同じ道) に印を付ける
  const traceHead = (h) => {
    for (let cur = h; ;) {
      let best = -1, bv = -1;
      for (let q = donorStart[cur]; q < donorStart[cur + 1]; q++) {
        const d = donors[q];
        if (isCh[d]) continue;
        const v = up[d] + stepLen(ctx, d, cur);
        if (v > bv) { bv = v; best = d; }
      }
      if (best < 0) break;
      const kb = pos[best];
      kind[kb] = 3; seg[kb] = stepLen(ctx, best, cur);
      cur = best;
    }
  };
  // 上流から順の並び。cells (BFS 順) の逆では、堤軸のセルどうし (root → root) や、
  // root から集水域のセルへ流れる所で上流が後になり、前の計算の up[] を読んでしまう
  const m0 = cells.length, inSet = (c) => pos[c] < m0 && cells[pos[c]] === c;
  const indeg = new Int32Array(m0), order = new Int32Array(m0);
  for (let k = 0; k < m0; k++) { const r = rec[cells[k]]; if (r >= 0 && inSet(r)) indeg[pos[r]]++; }
  let oh = 0, ot = 0;
  for (let k = 0; k < m0; k++) if (indeg[k] === 0) order[ot++] = k;
  while (oh < ot) {
    const r = rec[cells[order[oh++]]];
    if (r >= 0 && inSet(r) && --indeg[pos[r]] === 0) order[ot++] = pos[r];
  }
  // 流れの向きに輪は無いはずだが、もしあっても全部のセルを 1 回ずつ見る
  if (ot < m0) for (let k = m0 - 1; k >= 0; k--) if (indeg[k] > 0) order[ot++] = k;
  for (let o = 0; o < ot; o++) {
    const k = order[o], i = cells[k];
    let m = 0, hasChDonor = false, hasZeroDonor = false;
    for (let q = donorStart[i]; q < donorStart[i + 1]; q++) {
      const d = donors[q];
      if (isCh[d]) { hasChDonor = true; continue; }
      if (acc[d] >= zeroThr) hasZeroDonor = true;
      const v = up[d] + stepLen(ctx, d, i);
      if (v > m) m = v;
    }
    up[i] = isCh[i] ? 0 : m;
    const isZero = zeroMode !== 'head' && !isCh[i] && acc[i] >= zeroThr && (zeroMode === 'all' || under[k] === 1);
    if (isZero) {
      const L = stepLen(ctx, i, rec[i]);
      L12valley += L;
      kind[k] = 2; seg[k] = L;
      if (!hasZeroDonor) { L12head += m; zeroHeads++; traceHead(i); }
    }
    if (isCh[i] && !hasChDonor && !dup[k]) {
      heads++;
      // 渓流の最上端から直接分水嶺へ ('head' は谷筋の有無にかかわらず、いちばん遠い分水嶺まで 1 本)
      if (zeroMode === 'head' || !hasZeroDonor) { L12head += m; zeroHeads++; traceHead(i); }
    }
    if (isCh[i] && rootMark[i] !== rootGen && !dup[k]) {
      const L = stepLen(ctx, i, rec[i]);
      const b = bedWidthCached(ctx, i);
      if (b > 0) { bdOkSum += b * L; bdOkLen += L; bdList.push(b); } else bdBadLen += L;
    }
  }
  bdList.sort((a, b) => a - b);
  const q = (f) => (bdList.length ? bdList[Math.min(bdList.length - 1, Math.floor(bdList.length * f))] : 0);
  return {
    dam, cells: Int32Array.from(cells), nRoot, cls, kind, seg, steep, area: Array.from(area), chLen,
    total: cells.length * a1, relief: zmax - z[dam], farthest: far, truncated,
    L11: chLen.bedSteep + chLen.bedGentle, dupCells: dup.reduce((a, b) => a + b, 0),
    L12: L12valley + L12head, L12valley, L12head, heads, zeroHeads, zeroArea, zeroMode,
    chThreshold: ctx.chThreshold,
    bdMean: bdOkLen > 0 ? bdOkSum / bdOkLen : 0, bdOkLen, bdBadLen, bdOkSum,
    bdMedian: q(0.5), bdP10: q(0.1), bdP90: q(0.9),
  };
}

/**
 * 流出土砂量の「出どころ」を場所ごと・谷ごとに分ける (表示用)。
 *  - 渓床 (kind 1) の体積 = B_d × D_e × 区間の長さ (B_d は LP 推定なら区間ごと、推定できない区間は平均)
 *  - 0次谷 (kind 2, 3) の体積 = 0次谷の B_d × D_e × 長さ (「0次谷の式」のときだけ。調査値は場所が無いので入れない)
 *  合計は outflowVolume の V_dy11 (Vbed)・V_dy12 (Vslide) と同じになる。
 * 谷ごと: 本川 (堰堤から集水量のいちばん大きい渓流をさかのぼった線と、そこへ直接流れ込む所) と、
 *         本川 (または堤軸) に合流する支流ごとに足して、割合 share を出す。
 * out: outflowVolume の結果 (条件 out.o を使う)
 */
export function sourceShares(ctx, src, out, opt = {}) {
  const o = { ...OUTFLOW_DEFAULTS, ...((out && out.o) || {}) };
  const { rec, isCh, n } = ctx;
  const { cells, kind, seg } = src;
  const N = cells.length, nRoot = src.nRoot || 1;
  const demBd = o.bdMode === 'dem' && src.bdOkLen > 0;
  const zeroOn = o.slideMode === 'zero';
  // 急斜面の崩壊 (参考): 対象のセル 1 つあたりの量
  const slopeV = slopeUsed(o) ? (src.total / src.cells.length) * o.slopeRatio * o.slopeDepth * o.slopeOut : 0;
  let VslopeSum = 0;
  if (!ctx.shMain) { ctx.shMain = new Int32Array(n); ctx.shBr = new Int32Array(n); }
  const gen = nextGen(ctx), main = ctx.shMain, brOf = ctx.shBr;
  // 本川
  for (let c = src.dam; c >= 0 && isCh[c];) {
    main[c] = gen;
    const d = mainDonor(ctx, c);
    if (d < 0 || !isCh[d]) break;
    c = d;
  }
  const vol = new Float64Array(N), branch = new Int32Array(N);
  const mouths = [src.dam];
  for (let k = 0; k < N; k++) {
    const i = cells[k];
    let b = 0;
    if (k < nRoot) brOf[i] = -1; // 堤軸 (出発点)
    else {
      // 上流ほど後ろにあるので、流れ先 rec[i] の谷はもう決まっている
      const r = rec[i];
      if (main[i] === gen) b = 0;
      else if (main[r] === gen || brOf[r] === -1) { if (isCh[i]) { b = mouths.length; mouths.push(i); } }
      else b = brOf[r];
      brOf[i] = b;
    }
    branch[k] = b;
    const t = kind[k];
    if (t === 1) {
      let w = o.bedWidth;
      if (demBd) { const c = ctx.bdCache[i]; w = c > 0 ? c : src.bdMean; }
      vol[k] = w * o.bedDepth * seg[k];
    } else if ((t === 2 || t === 3) && zeroOn) vol[k] = o.zeroWidth * o.zeroDepth * seg[k];
    else if (slopeV > 0 && slopeCell(src, k, o)) { vol[k] = slopeV; VslopeSum += slopeV; }
  }
  const nb = mouths.length;
  const bV = new Float64Array(nb), bBed = new Float64Array(nb);
  let Vbed = 0, Vzero = 0;
  for (let k = 0; k < N; k++) {
    const v = vol[k]; if (!(v > 0)) continue;
    bV[branch[k]] += v;
    if (kind[k] === 1) { bBed[branch[k]] += v; Vbed += v; } else Vzero += v;
  }
  const total = Vbed + Vzero;
  // ラベルの位置: その谷の幹 (合流点から集水量の大きいほうへさかのぼる線) の真ん中。
  // 幹は同じ谷 (branch) の中だけ。堤軸のセル (brOf -1) やほかの谷に入ったら止める (曲がって堤軸に戻る谷など)
  const stemMid = (start, b) => {
    const path = [start], lens = [0];
    let L = 0;
    for (let c = start, g = 0; g < n; g++) {
      const d = mainDonor(ctx, c);
      if (d < 0 || !isCh[d] || (b === 0 ? main[d] !== gen : brOf[d] !== b)) break;
      L += stepLen(ctx, c, d); path.push(d); lens.push(L); c = d;
    }
    let k = 0;
    while (k < lens.length - 1 && lens[k] < L / 2) k++;
    return { cell: path[k], length: L };
  };
  const minShare = opt.minShare ?? 0.05, maxN = opt.maxBranches ?? 6;
  const ids = [];
  for (let b = 0; b < nb; b++) if (bV[b] > 0) ids.push(b);
  ids.sort((a, b) => bV[b] - bV[a]);
  const branches = [];
  let rest = 0, restN = 0, trib = 0;
  for (const b of ids) {
    const share = total > 0 ? bV[b] / total : 0;
    if (b === 0 || (branches.length < maxN && share >= minShare)) {
      const st = stemMid(mouths[b], b);
      branches.push({
        id: b, name: b === 0 ? '本川' : `支流 ${++trib}`, share, V: bV[b], Vbed: bBed[b], Vzero: bV[b] - bBed[b],
        mouth: mouths[b], label: st.cell, stemLength: st.length,
      });
    } else { rest += bV[b]; restN++; }
  }
  branches.sort((a, b) => b.V - a.V);
  return { total, Vbed, Vzero, Vslope: VslopeSum, zeroOn, vol, branch, branches, rest, restShare: total > 0 ? rest / total : 0, restN };
}

/** 0次谷の候補を探す条件 (zeroCandidates) */
export const ZC_DEFAULTS = {
  rho: 0.12,         // 等高線の凹み b/a (奥行 ÷ 間口) がこれ以上で「へこんでいる」(指針 図-5)
  radii: [8, 14, 20],// 間口の半分 R (m)。いくつかの大きさで測って大きいほうを使う
  minCross: 0.15,    // これより浅い凹み (m) は DEM のばらつきとして見ない
  minArea: 400,      // 流れ筋とみなす集水面積 (m2)
  wc: 5,             // 集まり方 = 集水面積 ÷ (セル幅 × 上流の長さ)。平らな斜面の流れ筋は 1 くらい
  buf: 12,           // 渓流・図-6 の線からこの距離 (m) までは、大きな谷の一部とみなして候補にしない
  conn: 60,          // 候補の下のはしから渓流までつなぐ長さの上限 (m)
  minLen: 30,        // 候補にする長さの下限 (へこんだ部分の長さ、m)
};

/**
 * 0次谷の候補 (渓流の横から入る浅い谷 = 指針の「支渓」) を地形から探す (表示と選択用。選ぶまでは計算に入れない)。
 *  - 等高線に沿って左右 ±R の高さの平均と、そこの高さの差 cross を測る。等高線が奥へ b だけ凹んでいると
 *    cross ≒ b × 勾配 s なので、b / a ≒ cross / (s × 2R)。平らな斜面やすそ野では cross ≒ 0 (候補にならない)
 *  - 凹んでいて、水が集まり (集水面積と集まり方)、渓流・図-6 の線から離れているセルを「谷の芯」にする
 *  - 芯の下のはしから、流れに沿って渓流 (または図-6 の線・堤軸) まで conn m 以内ならつなぐ
 *  - 下流で 1 つにまとまる線の集まりを 1 本の候補にする (渓流までつながらないものは入れない)。長さ = 芯とつなぎの長さ (尾根までは伸ばさない。
 *    横の 0次谷は凹みの部分だけを数える方針。上のはしから尾根までの分は catchmentSources の L_dy12 で数えている)
 * 返り値: [{ id (出口のセル), cells (Int32Array、下流から), len, coreLen, maxRho, top (いちばん上のセル) }] 長い順
 */
export function zeroCandidates(ctx, src, opt = {}) {
  const P = { ...ZC_DEFAULTS, ...opt };
  const { W, H, cell, acc, isCh, rec, z, donorStart, donors } = ctx;
  const cells = src.cells, N = cells.length, nRoot = src.nRoot || 1;
  if (!ctx.zcPos || ctx.zcPos.length !== ctx.n) { ctx.zcPos = new Int32Array(ctx.n).fill(-1); }
  const inC = ctx.zcPos;
  for (let k = 0; k < N; k++) inC[cells[k]] = k;
  const at = (i) => (inC[i] >= 0 && inC[i] < N && cells[inC[i]] === i ? inC[i] : -1);
  try {
    // 凹みの度合い rho
    const K = 2, rho = new Float32Array(N);
    for (let k = nRoot; k < N; k++) {
      const i = cells[k];
      if (isCh[i] || src.kind[k] !== 0) continue;
      const c = i % W, r = (i / W) | 0;
      const gx = (sampleZ(ctx, c + K, r) - sampleZ(ctx, c - K, r)) / (2 * K * cell);
      const gy = (sampleZ(ctx, c, r + K) - sampleZ(ctx, c, r - K)) / (2 * K * cell);
      const sl = Math.hypot(gx, gy);
      if (!(sl > 0.02)) continue;
      const tx = -gy / sl, ty = gx / sl;
      let best = 0;
      for (const R of P.radii) {
        const q = R / cell;
        const za = sampleZ(ctx, c + tx * q, r + ty * q), zb = sampleZ(ctx, c - tx * q, r - ty * q);
        if (!(za === za && zb === zb)) continue;
        const cross = (za + zb) / 2 - z[i];
        if (cross < P.minCross) continue;
        const v = cross / (sl * 2 * R);
        if (v > best) best = v;
      }
      rho[k] = best;
    }
    // 渓流・図-6 の線 (kind 3)・堤軸からの距離 (m)。集水域を囲む四角の中で 2 回なめる (chamfer)
    let c0 = W, c1 = 0, r0 = H, r1 = 0;
    for (const i of cells) { const cc = i % W, rr = (i / W) | 0; if (cc < c0) c0 = cc; if (cc > c1) c1 = cc; if (rr < r0) r0 = rr; if (rr > r1) r1 = rr; }
    const BW = c1 - c0 + 1, BH = r1 - r0 + 1;
    // すでに数えている所 (渓流・0次谷の谷筋 kind 2・図-6 の線 kind 3・堤軸) を線とみなす
    const isLine = (k) => k >= 0 && (isCh[cells[k]] || src.kind[k] === 2 || src.kind[k] === 3 || k < nRoot);
    const dist = new Float32Array(BW * BH).fill(1e9);
    for (let k = 0; k < N; k++) if (isLine(k)) { const i = cells[k]; dist[(((i / W) | 0) - r0) * BW + (i % W) - c0] = 0; }
    const D1 = cell, D2 = cell * Math.SQRT2;
    for (let r = 0; r < BH; r++) for (let c = 0; c < BW; c++) {
      const j = r * BW + c; let v = dist[j];
      if (c > 0) v = Math.min(v, dist[j - 1] + D1);
      if (r > 0) { v = Math.min(v, dist[j - BW] + D1); if (c > 0) v = Math.min(v, dist[j - BW - 1] + D2); if (c < BW - 1) v = Math.min(v, dist[j - BW + 1] + D2); }
      dist[j] = v;
    }
    for (let r = BH - 1; r >= 0; r--) for (let c = BW - 1; c >= 0; c--) {
      const j = r * BW + c; let v = dist[j];
      if (c < BW - 1) v = Math.min(v, dist[j + 1] + D1);
      if (r < BH - 1) { v = Math.min(v, dist[j + BW] + D1); if (c < BW - 1) v = Math.min(v, dist[j + BW + 1] + D2); if (c > 0) v = Math.min(v, dist[j + BW - 1] + D2); }
      dist[j] = v;
    }
    const dAt = (i) => dist[(((i / W) | 0) - r0) * BW + (i % W) - c0];
    // 上流のいちばん長い道 (渓流は通らない)。cells は下流から並ぶので後ろから
    const upLen = new Float64Array(N);
    for (let k = N - 1; k >= 0; k--) {
      const i = cells[k]; let m = 0;
      for (let q = donorStart[i]; q < donorStart[i + 1]; q++) {
        const d = donors[q], kd = at(d);
        if (kd < 0 || isCh[d]) continue;
        const v = upLen[kd] + stepLen(ctx, d, i); if (v > m) m = v;
      }
      upLen[k] = m;
    }
    const a1 = cell * cell, aThr = P.minArea / a1;
    const hollowNear = (i) => {
      const c = i % W, r = (i / W) | 0;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const kk = at(rr * W + cc);
        if (kk >= 0 && rho[kk] >= P.rho) return true;
      }
      return false;
    };
    const line = new Uint8Array(N); // 1 = 谷の芯、2 = 渓流までのつなぎ
    for (let k = nRoot; k < N; k++) {
      const i = cells[k];
      if (isCh[i] || src.kind[k] !== 0 || acc[i] < aThr) continue;
      const wc = acc[i] * a1 / (cell * Math.max(upLen[k], cell));
      if (wc < P.wc || dAt(i) < P.buf) continue;
      if (hollowNear(i)) line[k] = 1;
    }
    for (let k = nRoot; k < N; k++) {
      if (line[k] !== 1) continue;
      const kr = at(rec[cells[k]]);
      if (kr >= 0 && line[kr]) continue;
      const path = []; let cur = cells[k], L = 0, ok = false;
      for (;;) {
        const nx = rec[cur], kn = at(nx);
        if (nx < 0 || kn < 0) break;
        if (isLine(kn) || line[kn]) { ok = true; break; }
        L += stepLen(ctx, cur, nx); if (L > P.conn) break;
        path.push(kn); cur = nx;
      }
      if (ok) for (const kk of path) line[kk] = 2;
    }
    // 下流で 1 つにまとまる線の集まりを 1 本の候補に (cells は下流から順なので、流れ先の候補はもう決まっている)
    const tree = new Int32Array(N).fill(-1), trees = [];
    for (let k = nRoot; k < N; k++) {
      if (!line[k]) continue;
      const i = cells[k], r = rec[i], kr = at(r);
      if (kr >= 0 && line[kr] && tree[kr] >= 0) tree[k] = tree[kr];
      else { tree[k] = trees.length; trees.push({ id: i, cells: [], len: 0, coreLen: 0, maxRho: 0, top: i, topUp: -1, joins: isLine(kr) }); }
      const t = trees[tree[k]], L = stepLen(ctx, i, r);
      t.cells.push(i); t.len += L; if (line[k] === 1) t.coreLen += L;
      if (rho[k] > t.maxRho) t.maxRho = rho[k];
      if (upLen[k] > t.topUp && line[k] === 1) { t.topUp = upLen[k]; }
      // いちばん上 (出口から流れに沿っていちばん遠い) のセル: 後ろほど上流なので最後のセルで更新
      t.top = i;
    }
    // 渓流 (または図-6 の線・堤軸) まで conn m 以内でつながらない凹みは、支渓ではないので候補にしない
    const out = trees.filter((t) => t.coreLen >= P.minLen && t.joins).map((t) => ({
      id: t.id, cells: Int32Array.from(t.cells), len: t.len, coreLen: t.coreLen, maxRho: t.maxRho, top: t.top,
    }));
    out.sort((a, b) => b.len - a.len || a.id - b.id);
    return out;
  } finally {
    for (let k = 0; k < N; k++) inC[cells[k]] = -1;
  }
}

/**
 * 選んだ 0次谷の線 (候補や、自分で引いた線) を L_dy12 に足した出どころを返す (src は変えない)。
 * lines: [{ cells: セルの並び (線に沿って), kind: 'cand' | 'draw' }]
 *  - 'cand': 各セルから流れ先 (rec) までの長さを足す (zeroCandidates の len と同じ)
 *  - 'draw': 並びのとなりどうしの距離を、後ろのセルに足す (引いた線の長さ)
 * 集水域の外のセル、すでに渓床・0次谷として数えているセル、堤軸のセルは足さない (二重に数えない)。
 * 足したセルは kind 2 (0次谷の谷筋) になるので、地図・割合・再生のつぶにもそのまま入る。
 */
export function withZeroLines(ctx, src, lines) {
  const { W, rec } = ctx;
  const N = src.cells.length, nRoot = src.nRoot || 1;
  if (!ctx.zcPos || ctx.zcPos.length !== ctx.n) ctx.zcPos = new Int32Array(ctx.n).fill(-1);
  const inC = ctx.zcPos;
  for (let k = 0; k < N; k++) inC[src.cells[k]] = k;
  const at = (i) => (i >= 0 && inC[i] >= 0 && inC[i] < N && src.cells[inC[i]] === i ? inC[i] : -1);
  const kind = src.kind.slice(), seg = src.seg.slice();
  let added = 0, outside = 0;
  const perLine = [];
  try {
    for (const ln of lines) {
      let L = 0;
      const cs = ln.cells;
      for (let q = 0; q < cs.length; q++) {
        const i = cs[q], k = at(i);
        let len;
        if (ln.kind === 'draw') {
          if (q === 0) continue;
          const a = cs[q - 1];
          len = Math.hypot((i % W) - (a % W), ((i / W) | 0) - ((a / W) | 0)) * ctx.cell;
        } else len = rec[i] >= 0 ? stepLen(ctx, i, rec[i]) : 0;
        if (k < 0) { outside += len; continue; }
        if (k < nRoot || kind[k] !== 0) continue;
        kind[k] = 2; seg[k] = len; L += len;
      }
      added += L; perLine.push(L);
    }
  } finally {
    for (let k = 0; k < N; k++) inC[src.cells[k]] = -1;
  }
  return { ...src, kind, seg, L12: src.L12 + added, L12valley: src.L12valley + added, L12added: added, L12addedLines: perLine, L12outside: outside, base: src };
}

/** 地図の上の点の並び (セル) を、となりどうしが 8 方向でつながるセルの並びにする (引いた線用) */
export function rasterLine(ctx, pts) {
  const { W } = ctx;
  const out = [];
  for (let q = 0; q < pts.length; q++) {
    const b = pts[q];
    if (q === 0) { out.push(b); continue; }
    const a = pts[q - 1], ca = a % W, ra = (a / W) | 0, cb = b % W, rb = (b / W) | 0;
    const m = Math.max(Math.abs(cb - ca), Math.abs(rb - ra));
    for (let s = 1; s <= m; s++) {
      const i = Math.round(ra + (rb - ra) * s / m) * W + Math.round(ca + (cb - ca) * s / m);
      if (i !== out[out.length - 1]) out.push(i);
    }
  }
  return out;
}

/** 地点 i から流れに沿って下り、dam に届くならその経路を返す */
export function flowPathTo(ctx, i, dam, maxSteps = 100000, targets = null) {
  const path = [i];
  let cur = i, L = 0;
  const hit = (c) => c === dam || (targets && targets.has(c)); // targets: 堤軸のセルの Set
  for (let k = 0; k < maxSteps && !hit(cur); k++) {
    const r = ctx.rec[cur];
    if (r < 0) return null;
    L += stepLen(ctx, cur, r); cur = r; path.push(cur);
  }
  return hit(cur) ? { path, length: L, drop: ctx.z[i] - ctx.z[cur] } : null;
}

/**
 * 同じ計画の堰堤をまとめて考える (上流→下流の順に土砂を流す)。
 * 上流の堰堤でとめた土砂は、下流の堰堤に来る量から引く:
 *   来る量 = その地点の流出土砂量 − 上流の堰堤でとめた量の合計 (0 未満にはしない)
 *   とめる量 = min(来る量, ためられる量)、下流へ出る量 = 来る量 − とめる量
 * dams: [{ idx, cells (堤軸のうち谷の中のセル), Vout, Vtrap }]
 * 返り値: per[k] = { inflow, captured, passed, upCaptured, down (すぐ下流の堰堤の番号、無ければ -1) } と合計。
 * conflicts: 堤軸が互いに相手の流れをまたいでいる組 [a, b] (配置が重なっている)。
 *   輪の中で集水面積のいちばん大きい堰堤 a をいちばん下流として、a → b の「すぐ下流」を切って計算する
 */
export function routePlan(ctx, dams) {
  const n = dams.length;
  const owner = new Map();
  dams.forEach((d, k) => { for (const c of d.cells) if (!owner.has(c)) owner.set(c, k); owner.set(d.idx, k); });
  // 流れをたどって、最初に当たる別の堰堤の堤軸 = すぐ下流の堰堤
  const down = new Array(n).fill(-1);
  for (let k = 0; k < n; k++) {
    let c = dams[k].idx;
    for (let s = 0; c >= 0 && s < ctx.n; s++) {
      const o = owner.get(c);
      if (o !== undefined && o !== k) { down[k] = o; break; }
      c = ctx.rec[c];
    }
  }
  // 堤軸が互いに相手の流れをまたぐと「すぐ下流」が輪になる (置き方が重なっている)。
  // 輪の中で集水面積のいちばん大きい堰堤をいちばん下流とみなし、その「すぐ下流」を切る
  const accOf = (k) => ctx.acc[dams[k].idx];
  const conflicts = [];
  for (let k = 0; k < n; k++) {
    for (;;) {
      const seen = new Set();
      let c = k;
      while (c >= 0 && !seen.has(c)) { seen.add(c); c = down[c]; }
      if (c < 0) break;
      let worst = c;
      for (let o = down[c]; o !== c; o = down[o]) if (accOf(o) > accOf(worst)) worst = o;
      conflicts.push([worst, down[worst]]);
      down[worst] = -1;
    }
  }
  // 上流から順に計算する (自分へ流れ込む堰堤をすべて計算してから)。集水面積の順だと、
  // 広い谷底や合流点で堰堤のセルが細い流れの上にあると順番が逆になる
  const indeg = new Array(n).fill(0);
  for (let k = 0; k < n; k++) if (down[k] >= 0) indeg[down[k]]++;
  const order = [], stack = [];
  for (let k = n - 1; k >= 0; k--) if (!indeg[k]) stack.push(k);
  while (stack.length) {
    const k = stack.pop();
    order.push(k);
    const o = down[k];
    if (o >= 0 && --indeg[o] === 0) stack.push(o);
  }
  const per = dams.map((d, k) => ({ inflow: 0, captured: 0, passed: 0, upCaptured: 0, down: down[k] }));
  for (const k of order) {
    const d = dams[k], r = per[k];
    r.inflow = Math.max(0, (d.Vout || 0) - r.upCaptured);
    r.captured = Math.min(r.inflow, Math.max(0, d.Vtrap || 0));
    r.passed = r.inflow - r.captured;
    for (let o = down[k], g = 0; o >= 0 && g < n; o = down[o], g++) per[o].upCaptured += r.captured;
  }
  const outlets = per.map((r, k) => (r.down < 0 ? k : -1)).filter((k) => k >= 0);
  return {
    per,
    outlets,
    conflicts,
    totalOut: outlets.reduce((a, k) => a + (dams[k].Vout || 0), 0),   // いちばん下流の堰堤の地点の流出土砂量
    totalCaptured: per.reduce((a, r) => a + r.captured, 0),
    totalPassed: outlets.reduce((a, k) => a + per[k].passed, 0),
  };
}

// ------------------------------------------------------------------ 流出土砂量
// 国総研資料 第904号 (H28) による。
//   流出土砂量 = min(V_dy1, V_dy2)                                 … p.14
//   V_dy1 = V_dy11 + V_dy12  (移動可能土砂量)                       … 式(1)
//   V_dy11 = B_d × D_e × L_dy11  (計算地点〜1次谷等の最上流端)        … 式(2)(3)
//   V_dy12 ≒ Σ B_d × D_e × L_dy12 (0次谷: 1次谷最上端〜流域の最遠点の分水嶺、図-6) … 式(4)(5)
//            L_dy12 は catchmentSources の zeroMode 'head' (1次谷の最上流端ごとに 1 本)。
//            または調査で推定した崩壊土砂量 (1-1)
//   令和7年3月の一部改定 (国総研の変更箇所の対照表) でも、この式と 0次谷の数え方は変わっていない
//   V_dy2 = 10^3 P_p A / (1-K_v) × C_d/(1-C_d) × K_f2  (運搬可能土砂量)  … 式(6)
//   計画基準点で 1,000 m3 以下なら 1,000 m3。補助基準点には適用しない     … p.11
export const OUTFLOW_DEFAULTS = {
  rain24: 300,      // 計画規模の24時間雨量 P_p (mm)
  bdMode: 'manual', // 'manual' = 入力値 (指針: 現地調査で推定) / 'dem' = LP から推定 (参考)
  bedWidth: 5,      // B_d 入力値 (m)
  bedDepth: 1.0,    // D_e (m)  指針に標準値なし。事例 0.7〜3.9 m (p.16)
  zeroWidth: 2,     // 0次谷の B_d (m)
  zeroDepth: 0.5,   // 0次谷の D_e (m)
  zeroMode: 'head', // 0次谷の数え方 (catchmentSources の説明)。'head' = 図-6 の形 (上のはしごとに最長 1 本、支渓は入れない)
  zeroArea: 1000,   // 0次谷の谷筋とみなす集水面積 (m2)。zeroMode 'all' / 'branch' のときだけ使う
  slideMode: 'zero',// 'zero' = 0次谷の式(4) / 'survey' = 調査値 / 'none'
  slideSurvey: 0,   // 調査で推定した崩壊土砂量 (m3)
  // 急斜面の崩壊 (参考): V = 対象の面積 × 新規崩壊面積比 × 平均崩壊深 × 河道流出率 を V_dy12 に足す
  // (指針 p.17 (1-1)「発生位置、面積、崩壊深を推定」、中部地整 砂防施設設計要領 第4編 4-1 の豪雨型小規模崩壊の式)。
  // 値はどれも仮。新規崩壊面積比は既往の豪雨の崩壊地の判読、崩壊深は現地調査で決める
  slopeOn: false,
  slopeTarget: 'steepWet', // 'steep' = 30° 以上 / 'steepWet' = 30° 以上 + 水が集まる急斜面 / 'all' = 山腹全体 (渓流以外)
  slopeRatio: 0.02, // 新規崩壊面積比 (0〜1)
  slopeDepth: 1.0,  // 平均崩壊深 (m)。山梨県 土木工事設計マニュアル 砂防編 p.3-63「1〜2 m を標準」(山腹工の効果量の文脈)
  slopeOut: 1.0,    // 河道流出率 (0〜1)。崩れた土砂のうち渓流まで出る割合
  baseMin: false,   // 計画基準点として 1,000 m3 の下限を使う (堰堤地点=補助基準点では使わない)
  voids: 0.4,       // 空隙率 K_v (0.4 程度)
  phi: 35,          // 内部摩擦角 φ (一般に 35°)
  sigma: 2600,      // 礫の密度 σ
  rho: 1200,        // 泥水の密度 ρ (指針の記号説明では「水の密度 1,200 程度」)
  cStar: 0.6,       // 容積濃度 C*
};

/** 流出土砂量の入力の確認。おかしい値があればその説明の配列を返す */
export function validateOutflow(o) {
  const e = [];
  const fin = (k) => Number.isFinite(o[k]);
  if (!fin('rain24') || o.rain24 <= 0) e.push('24時間雨量は正の値');
  else if (o.rain24 > 1500) e.push('24時間雨量は 1,500 mm まで');
  if (!fin('bedWidth') || o.bedWidth <= 0) e.push('B_d は正の値');
  if (!fin('bedDepth') || o.bedDepth < 0) e.push('D_e は 0 以上');
  if (!fin('zeroWidth') || o.zeroWidth < 0 || !fin('zeroDepth') || o.zeroDepth < 0) e.push('0次谷の B_d・D_e は 0 以上');
  if (!fin('slideSurvey') || o.slideSurvey < 0) e.push('崩壊土砂量は 0 以上');
  if (slopeUsed(o)) { // 調査値のときは足さないので、隠れた欄の値では止めない
    if (!Object.hasOwn(SLOPE_BITS, o.slopeTarget)) e.push('急斜面の崩壊の対象がおかしい');
    if (!fin('slopeRatio') || o.slopeRatio < 0 || o.slopeRatio > 1) e.push('新規崩壊面積比は 0〜100%');
    if (!fin('slopeDepth') || o.slopeDepth < 0 || o.slopeDepth > 10) e.push('平均崩壊深は 0〜10 m');
    if (!fin('slopeOut') || o.slopeOut < 0 || o.slopeOut > 1) e.push('河道流出率は 0〜1');
  }
  if (!fin('voids') || o.voids <= 0 || o.voids >= 1) e.push('空隙率は 0〜1 の間');
  if (!fin('phi') || o.phi <= 10 || o.phi >= 60) e.push('内部摩擦角は 10〜60°');
  if (!fin('sigma') || !fin('rho') || o.sigma <= o.rho || o.rho <= 0) e.push('σ > ρ > 0');
  if (!fin('cStar') || o.cStar * 0.9 < 0.3 || o.cStar * 0.9 >= 1) e.push('C* は 0.34〜1.1 (0.9C* が 0.30 以上 1 未満)');
  return e;
}

/** 土石流濃度 C_d (式(12)、下限 0.30・上限 0.9C*) */
export function debrisConcentration(tanTheta, o) {
  const tp = Math.tan(o.phi * Math.PI / 180);
  const cd = tanTheta >= tp ? Infinity : (o.rho * tanTheta) / ((o.sigma - o.rho) * (tp - tanTheta));
  return Math.min(0.9 * o.cStar, Math.max(0.3, cd));
}

/** 流出補正率 K_f2 (図-7、流域面積 A km²、0.1〜0.5。100 km² 以上は 0.1) */
export function outflowCorrection(Akm2) {
  if (Akm2 >= 100) return 0.1;
  const f = 0.05 * (Math.log10(Akm2) - 2.0) ** 2 + 0.05;
  return Math.min(0.5, Math.max(0.1, f));
}

/** 急斜面の崩壊 (参考) の対象: catchmentSources の steep の印 */
const SLOPE_BITS = { steep: 1, steepWet: 3, all: 4 };
/** 急斜面の崩壊を足すか (調査値のときは、調査値を崩壊土砂量の全部とみなして足さない) */
const slopeUsed = (o) => !!o.slopeOn && o.slideMode !== 'survey';
/** 出どころの k 番目のセルを急斜面の崩壊に数えるか (0次谷の式で 0次谷に数えたセルは二重に数えない) */
function slopeCell(src, k, o) {
  if (!src.steep || !(src.steep[k] & SLOPE_BITS[o.slopeTarget])) return false;
  return !(o.slideMode === 'zero' && src.kind[k] !== 0);
}

/** 集水域の解析結果 src と現渓床勾配から流出土砂量を求める */
export function outflowVolume(src, tanTheta, opt = {}) {
  const o = { ...OUTFLOW_DEFAULTS, ...opt };
  const errors = validateOutflow(o);
  if (!Number.isFinite(tanTheta)) errors.push('渓床勾配が求められない');
  if (errors.length) return { error: errors, o };
  const L11 = src.L11;
  // B_d: LP 推定なら、推定できた区間は区間ごとの幅、できなかった区間は推定できた区間の平均幅
  let Bd, Vbed;
  if (o.bdMode === 'dem' && src.bdOkLen > 0) {
    Bd = src.bdMean;
    Vbed = (src.bdOkSum + src.bdBadLen * src.bdMean) * o.bedDepth;
  } else {
    Bd = o.bedWidth;
    Vbed = o.bedWidth * o.bedDepth * L11;
  }
  let Vslide = 0;
  if (o.slideMode === 'zero') Vslide = o.zeroWidth * o.zeroDepth * src.L12;
  else if (o.slideMode === 'survey') Vslide = o.slideSurvey;
  // 急斜面の崩壊 (参考)
  let slopeArea = 0, Vslope = 0;
  if (slopeUsed(o)) {
    const a1 = src.total / src.cells.length;
    for (let k = 0; k < src.cells.length; k++) if (slopeCell(src, k, o)) slopeArea += a1;
    Vslope = slopeArea * o.slopeRatio * o.slopeDepth * o.slopeOut;
    Vslide += Vslope;
  }
  const Vmovable = Vbed + Vslide;
  const A = src.total / 1e6;
  const Cd = debrisConcentration(tanTheta, o);
  const fr = outflowCorrection(A);
  const Vcarry = (1e3 * o.rain24 * A / (1 - o.voids)) * (Cd / (1 - Cd)) * fr;
  const Vraw = Math.min(Vmovable, Vcarry);
  const V = o.baseMin ? Math.max(1000, Vraw) : Vraw;
  return {
    V, Vraw, minApplied: V > Vraw, Vmovable, Vbed, Vslide, Vslope, slopeArea, slopeIgnored: !!o.slopeOn && !slopeUsed(o),
    L11, L12: src.L12, Bd,
    bdFallback: o.bdMode === 'dem' && !(src.bdOkLen > 0),
    Vcarry, Cd, fr, A, limitedBy: Vmovable <= Vcarry ? 'movable' : 'carry', o, truncated: src.truncated,
  };
}
