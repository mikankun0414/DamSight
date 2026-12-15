// テスト用の人工地形 (JS の中で作る。Python 不要)
import { makeContext, setChannelThreshold } from '../web/js/core.js';

/** f(r, c) で標高を作り、D8 で流れ先と集水量を付けた ctx を返す */
export function terrain(W, H, cell, f, chArea) {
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
