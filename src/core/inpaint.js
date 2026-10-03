// Inpainting: fills the "hole" (pixels of the removed text) from the surrounding
// background. Two engines:
//   - smooth: multigrid membrane (harmonic) interpolation + matched grain.
//             Perfect for flat colours and gradients (UI, posters, slides).
//   - texture: multi-scale PatchMatch with EM voting (Wexler et al. 2007,
//             Barnes et al. 2009). Reconstructs photographic texture.
// Pure functions on typed arrays -> runs in a worker or on the main thread.

import { rng, clamp } from './image.js';

/**
 * @param {object} p
 * @param {Uint8ClampedArray} p.data   RGBA pixels of the working region
 * @param {number} p.width
 * @param {number} p.height
 * @param {Uint8Array} p.mask          1 = hole (to be filled)
 * @param {Uint8Array} [p.avoid]       1 = never copy from here (e.g. other text)
 * @param {'auto'|'smooth'|'texture'} [p.method]
 * @param {(f:number)=>void} [p.onProgress]
 * @returns {{data: Uint8ClampedArray, method: string}}
 */
export function inpaint({ data, width: w, height: h, mask, avoid = null, method = 'auto', seed = 1, onProgress, tune = {} }) {
  const n = w * h;
  const img = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    img[i * 3] = data[i * 4];
    img[i * 3 + 1] = data[i * 4 + 1];
    img[i * 3 + 2] = data[i * 4 + 2];
  }
  let holeCount = 0;
  for (let i = 0; i < n; i++) holeCount += mask[i] ? 1 : 0;
  const out = new Uint8ClampedArray(data);
  if (!holeCount || holeCount === n) return { data: out, method: 'none' };

  const stats = surroundStats(img, w, h, mask);
  let chosen = method;
  if (method === 'auto') chosen = stats.texture < 2.2 ? 'smooth' : 'texture';

  let result;
  if (chosen === 'texture') {
    result = patchMatchInpaint(img, w, h, mask, avoid, seed, onProgress, tune);
    if (!result) chosen = 'smooth';
  }
  if (chosen === 'smooth') {
    result = harmonicFill(img, w, h, mask);
    if (stats.noise > 0.8) addGrain(result, w, h, mask, stats.noise, seed);
    onProgress?.(1);
  }
  for (let i = 0; i < n; i++) {
    if (!mask[i]) continue;
    out[i * 4] = result[i * 3];
    out[i * 4 + 1] = result[i * 3 + 1];
    out[i * 4 + 2] = result[i * 3 + 2];
    out[i * 4 + 3] = 255;
  }
  return { data: out, method: chosen };
}

/** Texture energy (mean |laplacian|) and noise sigma of the known band around the hole. */
function surroundStats(img, w, h, mask) {
  // band = known pixels within 6px of the hole
  const band = new Uint8Array(w * h);
  const R = 6;
  // cheap square dilation via running max per row/col
  const tmp = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    let last = -1e9;
    for (let x = 0; x < w; x++) { if (mask[y * w + x]) last = x; if (x - last <= R) tmp[y * w + x] = 1; }
    last = 1e9;
    for (let x = w - 1; x >= 0; x--) { if (mask[y * w + x]) last = x; if (last - x <= R) tmp[y * w + x] = 1; }
  }
  for (let x = 0; x < w; x++) {
    let last = -1e9;
    for (let y = 0; y < h; y++) { if (tmp[y * w + x]) last = y; if (y - last <= R) band[y * w + x] = 1; }
    last = 1e9;
    for (let y = h - 1; y >= 0; y--) { if (tmp[y * w + x]) last = y; if (last - y <= R) band[y * w + x] = 1; }
  }
  const lap = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      if (!band[i] || mask[i] || mask[i - 1] || mask[i + 1] || mask[i - w] || mask[i + w]) continue;
      const L = (k) => 0.299 * img[k * 3] + 0.587 * img[k * 3 + 1] + 0.114 * img[k * 3 + 2];
      lap.push(Math.abs(4 * L(i) - L(i - 1) - L(i + 1) - L(i - w) - L(i + w)) / 4);
    }
  }
  if (lap.length < 8) return { texture: 0, noise: 0 };
  lap.sort((a, b) => a - b);
  const mean = lap.reduce((s, v) => s + v, 0) / lap.length;
  // Median absolute laplacian -> gaussian noise sigma estimate (for 4-neighbour laplacian/4,
  // sigma_lap = sigma*sqrt(20)/4 ~ 1.118 sigma; median |N(0,s)| = 0.674 s)
  const med = lap[lap.length >> 1];
  const noise = med / (0.674 * 1.118);
  // Trimmed mean (drop top 10%) is more stable than the max for texture energy.
  const trimmed = lap.slice(0, Math.max(1, Math.floor(lap.length * 0.9)));
  const texture = trimmed.reduce((s, v) => s + v, 0) / trimmed.length;
  return { texture: Math.max(texture, mean * 0.5), noise };
}

// ------------------------------------------------------------- smooth fill

function downsampleKnown(img, w, h, mask) {
  const cw = Math.ceil(w / 2);
  const ch = Math.ceil(h / 2);
  const cimg = new Float32Array(cw * ch * 3);
  const cmask = new Uint8Array(cw * ch);
  for (let y = 0; y < ch; y++) {
    for (let x = 0; x < cw; x++) {
      let r = 0, g = 0, b = 0, c = 0;
      for (let dy = 0; dy < 2; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const xx = 2 * x + dx;
          const yy = 2 * y + dy;
          if (xx >= w || yy >= h) continue;
          const i = yy * w + xx;
          if (mask[i]) continue;
          r += img[i * 3]; g += img[i * 3 + 1]; b += img[i * 3 + 2]; c++;
        }
      }
      const j = y * cw + x;
      if (c) {
        cimg[j * 3] = r / c; cimg[j * 3 + 1] = g / c; cimg[j * 3 + 2] = b / c;
      } else cmask[j] = 1;
    }
  }
  return { img: cimg, w: cw, h: ch, mask: cmask };
}

/** Multigrid harmonic interpolation of the hole (Laplace equation, Dirichlet boundary). */
export function harmonicFill(img, w, h, mask) {
  const levels = [{ img: Float32Array.from(img), w, h, mask }];
  while (levels.length < 12) {
    const L = levels[levels.length - 1];
    let holes = 0;
    for (let i = 0; i < L.w * L.h; i++) holes += L.mask[i];
    if (!holes || (L.w <= 4 && L.h <= 4)) break;
    levels.push(downsampleKnown(L.img, L.w, L.h, L.mask));
  }
  // coarsest: fill holes with mean of known pixels
  const top = levels[levels.length - 1];
  {
    let r = 0, g = 0, b = 0, c = 0;
    for (let i = 0; i < top.w * top.h; i++) {
      if (top.mask[i]) continue;
      r += top.img[i * 3]; g += top.img[i * 3 + 1]; b += top.img[i * 3 + 2]; c++;
    }
    if (c) { r /= c; g /= c; b /= c; }
    for (let i = 0; i < top.w * top.h; i++) {
      if (!top.mask[i]) continue;
      top.img[i * 3] = r; top.img[i * 3 + 1] = g; top.img[i * 3 + 2] = b;
    }
    relax(top.img, top.w, top.h, top.mask, 200);
  }
  for (let l = levels.length - 2; l >= 0; l--) {
    const L = levels[l];
    const C = levels[l + 1];
    for (let y = 0; y < L.h; y++) {
      for (let x = 0; x < L.w; x++) {
        const i = y * L.w + x;
        if (!L.mask[i]) continue;
        // bilinear sample of coarse level at (x/2, y/2)
        const cx = clamp((x - 0.5) / 2, 0, C.w - 1);
        const cy = clamp((y - 0.5) / 2, 0, C.h - 1);
        const x0 = Math.floor(cx), y0 = Math.floor(cy);
        const x1 = Math.min(x0 + 1, C.w - 1), y1 = Math.min(y0 + 1, C.h - 1);
        const fx = cx - x0, fy = cy - y0;
        for (let k = 0; k < 3; k++) {
          L.img[i * 3 + k] =
            C.img[(y0 * C.w + x0) * 3 + k] * (1 - fx) * (1 - fy) +
            C.img[(y0 * C.w + x1) * 3 + k] * fx * (1 - fy) +
            C.img[(y1 * C.w + x0) * 3 + k] * (1 - fx) * fy +
            C.img[(y1 * C.w + x1) * 3 + k] * fx * fy;
        }
      }
    }
    relax(L.img, L.w, L.h, L.mask, l === 0 ? 60 : 40);
  }
  return levels[0].img;
}

/** Gauss-Seidel / SOR relaxation of hole pixels towards the average of their 4-neighbours. */
function relax(img, w, h, mask, iters) {
  const idx = [];
  for (let i = 0; i < w * h; i++) if (mask[i]) idx.push(i);
  const omega = 1.6;
  for (let it = 0; it < iters; it++) {
    const order = it % 2 ? -1 : 1;
    for (let t = 0; t < idx.length; t++) {
      const i = idx[order > 0 ? t : idx.length - 1 - t];
      const x = i % w;
      const y = (i - x) / w;
      let c = 0, r = 0, g = 0, b = 0;
      if (x > 0) { const j = (i - 1) * 3; r += img[j]; g += img[j + 1]; b += img[j + 2]; c++; }
      if (x < w - 1) { const j = (i + 1) * 3; r += img[j]; g += img[j + 1]; b += img[j + 2]; c++; }
      if (y > 0) { const j = (i - w) * 3; r += img[j]; g += img[j + 1]; b += img[j + 2]; c++; }
      if (y < h - 1) { const j = (i + w) * 3; r += img[j]; g += img[j + 1]; b += img[j + 2]; c++; }
      if (!c) continue;
      const k = i * 3;
      img[k] += omega * (r / c - img[k]);
      img[k + 1] += omega * (g / c - img[k + 1]);
      img[k + 2] += omega * (b / c - img[k + 2]);
    }
  }
}

/** Adds luminance grain matching the estimated sensor/JPEG noise of the surroundings. */
function addGrain(img, w, h, mask, sigma, seed) {
  const rand = rng(seed * 7919 + 17);
  const gauss = () => {
    let u = 0, v = 0;
    while (u === 0) u = rand();
    v = rand();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  };
  const s = Math.min(sigma, 12) * 0.9;
  for (let i = 0; i < w * h; i++) {
    if (!mask[i]) continue;
    const nL = gauss() * s;
    for (let k = 0; k < 3; k++) img[i * 3 + k] = clamp(img[i * 3 + k] + nL + gauss() * s * 0.25, 0, 255);
  }
}

// ------------------------------------------------------------- PatchMatch

function maxHoleThickness(mask, w, h) {
  // Chamfer distance inside the hole -> 2*max = thickness
  const d = new Float32Array(w * h);
  const INF = 1e9;
  for (let i = 0; i < w * h; i++) d[i] = mask[i] ? INF : 0;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const i = y * w + x;
    if (!d[i]) continue;
    let v = d[i];
    if (x > 0) v = Math.min(v, d[i - 1] + 1);
    if (y > 0) v = Math.min(v, d[i - w] + 1);
    d[i] = v;
  }
  let mx = 0;
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const i = y * w + x;
    if (!d[i]) continue;
    let v = d[i];
    if (x < w - 1) v = Math.min(v, d[i + 1] + 1);
    if (y < h - 1) v = Math.min(v, d[i + w] + 1);
    d[i] = v;
    if (v > mx) mx = v;
  }
  return 2 * mx;
}

function downsampleLevel(L) {
  const D = downsampleKnown(L.img, L.w, L.h, L.mask);
  // avoid: coarse pixel avoided if any child avoided
  let avoid = null;
  if (L.avoid) {
    avoid = new Uint8Array(D.w * D.h);
    for (let y = 0; y < L.h; y++) for (let x = 0; x < L.w; x++) {
      if (L.avoid[y * L.w + x]) avoid[(y >> 1) * D.w + (x >> 1)] = 1;
    }
  }
  return { ...D, avoid };
}

/**
 * Multi-scale PatchMatch inpainting. Returns filled Float32 RGB or null when there
 * is not enough valid source texture.
 */
function patchMatchInpaint(img0, w0, h0, mask0, avoid0, seed, onProgress, tune = {}) {
  const thick = maxHoleThickness(mask0, w0, h0);
  let nLevels = 1;
  while (nLevels < 6 && thick / 2 ** (nLevels - 1) > 6 && Math.min(w0, h0) / 2 ** nLevels >= 24) nLevels++;

  const levels = [{ img: Float32Array.from(img0), w: w0, h: h0, mask: mask0, avoid: avoid0 }];
  for (let l = 1; l < nLevels; l++) levels.push(downsampleLevel(levels[l - 1]));

  const rand = rng(seed);
  let nnf = null;
  let prev = null;
  const totalWork = levels.reduce((s, L, i) => s + L.w * L.h * (i === 0 ? 2 : 3), 0);
  let done = 0;

  for (let l = nLevels - 1; l >= 0; l--) {
    const L = levels[l];
    const pr = tune.pr ?? (l === 0 ? 3 : 2); // patch radius
    const ctx = setupLevel(L, pr);
    if (!ctx.sources.length) return null;

    if (l === nLevels - 1) {
      // initialise the hole smoothly at the coarsest scale
      const filled = harmonicFill(L.img, L.w, L.h, L.mask);
      L.img.set(filled);
      nnf = randomNNF(ctx, rand);
    } else {
      nnf = upsampleNNF(prev, levels[l + 1], ctx, rand);
      vote(ctx, nnf, true);
    }
    const emIters = l === 0 ? (tune.emFine ?? 2) : l === nLevels - 1 ? 5 : (tune.emMid ?? 3);
    for (let em = 0; em < emIters; em++) {
      computeCosts(ctx, nnf);
      patchMatch(ctx, nnf, rand, l === 0 ? 3 : 4);
      vote(ctx, nnf, false, tune.pct ?? 0.75);
    }
    if (l === 0 && tune.finalBest) {
      computeCosts(ctx, nnf);
      patchMatch(ctx, nnf, rand, 2);
      voteBest(ctx, nnf);
    }
    prev = { nnf, ctx };
    done += L.w * L.h * (l === 0 ? 2 : 3);
    onProgress?.(Math.min(0.99, done / totalWork));
  }
  return levels[0].img;
}

function setupLevel(L, pr) {
  const { w, h, mask, avoid } = L;
  // valid source centres: whole patch inside image, no hole, no avoided pixel
  const bad = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) bad[i] = mask[i] || (avoid && avoid[i]) ? 1 : 0;
  // integral image of bad pixels for O(1) patch tests
  const W = w + 1;
  const integ = new Int32Array(W * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += bad[y * w + x];
      integ[(y + 1) * W + x + 1] = integ[y * W + x + 1] + row;
    }
  }
  const valid = new Uint8Array(w * h);
  const sources = [];
  for (let y = pr; y < h - pr; y++) {
    for (let x = pr; x < w - pr; x++) {
      const x0 = x - pr, y0 = y - pr, x1 = x + pr + 1, y1 = y + pr + 1;
      const s = integ[y1 * W + x1] - integ[y0 * W + x1] - integ[y1 * W + x0] + integ[y0 * W + x0];
      if (s === 0) { valid[y * w + x] = 1; sources.push(y * w + x); }
    }
  }
  // targets: centres whose patch touches the hole
  const targets = [];
  const isTarget = new Uint8Array(w * h);
  const W2 = w + 1;
  const hint = new Int32Array(W2 * (h + 1));
  for (let y = 0; y < h; y++) {
    let row = 0;
    for (let x = 0; x < w; x++) {
      row += mask[y * w + x];
      hint[(y + 1) * W2 + x + 1] = hint[y * W2 + x + 1] + row;
    }
  }
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const x0 = Math.max(0, x - pr), y0 = Math.max(0, y - pr);
      const x1 = Math.min(w, x + pr + 1), y1 = Math.min(h, y + pr + 1);
      const s = hint[y1 * W2 + x1] - hint[y0 * W2 + x1] - hint[y1 * W2 + x0] + hint[y0 * W2 + x0];
      if (s > 0) { isTarget[y * w + x] = 1; targets.push(y * w + x); }
    }
  }
  return { L, pr, valid, sources, targets: Int32Array.from(targets), isTarget, cost: new Float32Array(w * h) };
}

function randomNNF(ctx, rand) {
  const { L, sources, targets } = ctx;
  const nnf = new Int32Array(L.w * L.h).fill(-1);
  for (let t = 0; t < targets.length; t++) nnf[targets[t]] = sources[Math.floor(rand() * sources.length)];
  return nnf;
}

function upsampleNNF(prev, C, ctx, rand) {
  const { L, valid, sources, targets } = ctx;
  const nnf = new Int32Array(L.w * L.h).fill(-1);
  for (let t = 0; t < targets.length; t++) {
    const p = targets[t];
    const x = p % L.w;
    const y = (p - x) / L.w;
    const cx = Math.min(x >> 1, C.w - 1);
    const cy = Math.min(y >> 1, C.h - 1);
    const cq = prev.nnf[cy * C.w + cx];
    let q = -1;
    if (cq >= 0) {
      const qx = (cq % C.w) * 2 + (x & 1);
      const qy = Math.floor(cq / C.w) * 2 + (y & 1);
      if (qx >= 0 && qy >= 0 && qx < L.w && qy < L.h && valid[qy * L.w + qx]) q = qy * L.w + qx;
    }
    nnf[p] = q >= 0 ? q : sources[Math.floor(rand() * sources.length)];
  }
  return nnf;
}

/** SSD between patch at p (target) and q (source), normalised per pixel; early exit above `limit`. */
function patchDist(ctx, p, q, limit) {
  const { L, pr } = ctx;
  const { img, w, h } = L;
  const px = p % w, py = (p - px) / w;
  const qx = q % w, qy = (q - qx) / w;
  let sum = 0;
  let cnt = 0;
  const lim = limit * (2 * pr + 1) * (2 * pr + 1);
  for (let dy = -pr; dy <= pr; dy++) {
    const ty = py + dy;
    if (ty < 0 || ty >= h) continue;
    const trow = ty * w;
    const srow = (qy + dy) * w;
    for (let dx = -pr; dx <= pr; dx++) {
      const tx = px + dx;
      if (tx < 0 || tx >= w) continue;
      const a = (trow + tx) * 3;
      const b = (srow + qx + dx) * 3;
      const d0 = img[a] - img[b];
      const d1 = img[a + 1] - img[b + 1];
      const d2 = img[a + 2] - img[b + 2];
      sum += d0 * d0 + d1 * d1 + d2 * d2;
      cnt++;
    }
    if (sum > lim) return Infinity;
  }
  return cnt ? sum / cnt : Infinity;
}

function computeCosts(ctx, nnf) {
  const { targets, cost } = ctx;
  for (let t = 0; t < targets.length; t++) {
    const p = targets[t];
    cost[p] = patchDist(ctx, p, nnf[p], Infinity);
  }
}

function patchMatch(ctx, nnf, rand, iters) {
  const { L, valid, targets, isTarget, cost } = ctx;
  const { w, h } = L;
  const maxR = Math.max(w, h);
  for (let it = 0; it < iters; it++) {
    const fwd = it % 2 === 0;
    const step = fwd ? 1 : -1;
    for (let t = fwd ? 0 : targets.length - 1; fwd ? t < targets.length : t >= 0; t += step) {
      const p = targets[t];
      const x = p % w;
      const y = (p - x) / w;
      let best = nnf[p];
      let bestCost = cost[p];
      // propagation from the already-visited neighbours
      const nx = x - step;
      if (nx >= 0 && nx < w && isTarget[p - step]) {
        const cand = nnf[p - step] + step;
        const cx = cand % w;
        if (cand >= 0 && cand < w * h && Math.abs(cx - (nnf[p - step] % w)) === 1 && valid[cand] && cand !== best) {
          const c = patchDist(ctx, p, cand, bestCost);
          if (c < bestCost) { bestCost = c; best = cand; }
        }
      }
      const ny = y - step;
      if (ny >= 0 && ny < h && isTarget[p - step * w]) {
        const cand = nnf[p - step * w] + step * w;
        if (cand >= 0 && cand < w * h && valid[cand] && cand !== best) {
          const c = patchDist(ctx, p, cand, bestCost);
          if (c < bestCost) { bestCost = c; best = cand; }
        }
      }
      // random search around the current best
      const bx = best % w;
      const by = (best - bx) / w;
      for (let r = maxR; r >= 1; r >>= 1) {
        const sx = clamp(Math.round(bx + (rand() * 2 - 1) * r), 0, w - 1);
        const sy = clamp(Math.round(by + (rand() * 2 - 1) * r), 0, h - 1);
        const cand = sy * w + sx;
        if (!valid[cand] || cand === best) continue;
        const c = patchDist(ctx, p, cand, bestCost);
        if (c < bestCost) { bestCost = c; best = cand; }
      }
      nnf[p] = best;
      cost[p] = bestCost;
    }
  }
}

/** EM "voting": each hole pixel becomes the weighted mean of the overlapping source patches. */
/** Sharp voting: every hole pixel copies the centre-most pixel of its best-matching patch. */
function voteBest(ctx, nnf) {
  const { L, pr, cost } = ctx;
  const { img, w, h, mask } = L;
  const bestC = new Float32Array(w * h).fill(Infinity);
  const out = new Float32Array(img);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const ti = y * w + x;
    if (!mask[ti]) continue;
    for (let dy = -pr; dy <= pr; dy++) {
      const py = y - dy;
      if (py < 0 || py >= h) continue;
      for (let dx = -pr; dx <= pr; dx++) {
        const px = x - dx;
        if (px < 0 || px >= w) continue;
        const p = py * w + px;
        const q = nnf[p];
        if (q < 0) continue;
        // prefer low cost, and patches whose centre is close to this pixel
        const c = cost[p] * (1 + 0.15 * (Math.abs(dx) + Math.abs(dy)));
        if (c < bestC[ti]) {
          bestC[ti] = c;
          const qx = q % w, qy = (q - qx) / w;
          const si = ((qy + dy) * w + qx + dx) * 3;
          out[ti * 3] = img[si]; out[ti * 3 + 1] = img[si + 1]; out[ti * 3 + 2] = img[si + 2];
        }
      }
    }
  }
  img.set(out);
}

function vote(ctx, nnf, uniform, pct = 0.75) {
  const { L, pr, targets, cost, isTarget } = ctx;
  const { img, w, h, mask } = L;
  let sigma2 = 1;
  if (!uniform) {
    const cs = [];
    for (let t = 0; t < targets.length; t += Math.max(1, (targets.length / 2000) | 0)) {
      const c = cost[targets[t]];
      if (Number.isFinite(c)) cs.push(c);
    }
    cs.sort((a, b) => a - b);
    sigma2 = Math.max(1, cs.length ? cs[Math.floor(cs.length * pct)] : 1);
  }
  const acc = new Float32Array(w * h * 4);
  for (let t = 0; t < targets.length; t++) {
    const p = targets[t];
    const q = nnf[p];
    if (q < 0) continue;
    const c = cost[p];
    const wt = uniform || !Number.isFinite(c) ? 1 : Math.exp(-c / (2 * sigma2)) + 1e-6;
    const px = p % w, py = (p - px) / w;
    const qx = q % w, qy = (q - qx) / w;
    for (let dy = -pr; dy <= pr; dy++) {
      const ty = py + dy;
      if (ty < 0 || ty >= h) continue;
      for (let dx = -pr; dx <= pr; dx++) {
        const tx = px + dx;
        if (tx < 0 || tx >= w) continue;
        const ti = ty * w + tx;
        if (!mask[ti]) continue;
        const si = ((qy + dy) * w + qx + dx) * 3;
        acc[ti * 4] += wt * img[si];
        acc[ti * 4 + 1] += wt * img[si + 1];
        acc[ti * 4 + 2] += wt * img[si + 2];
        acc[ti * 4 + 3] += wt;
      }
    }
  }
  for (let i = 0; i < w * h; i++) {
    if (!mask[i] || acc[i * 4 + 3] <= 0) continue;
    const s = acc[i * 4 + 3];
    img[i * 3] = acc[i * 4] / s;
    img[i * 3 + 1] = acc[i * 4 + 1] / s;
    img[i * 3 + 2] = acc[i * 4 + 2] / s;
  }
  void isTarget;
}
