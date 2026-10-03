// Text region analysis: separates the text ink from its background and measures
// everything the matcher / renderer / eraser need:
//   colour of the text (and of an outline, if any), anti-aliased coverage (alpha),
//   rotation of the line, italic slant, stroke width, and the erase mask.

import {
  clamp, rgbToLab, kmeans, dilate, distanceTransform, connectedComponents,
  median, percentile, sampleBilinear,
} from './image.js';
import { harmonicFill } from './inpaint.js';

const DEG = Math.PI / 180;

/**
 * @param {{data:Uint8ClampedArray,width:number,height:number,offsetX:number,offsetY:number}} region
 *        RGBA pixels of the padded region around the text, and its position in the image.
 * @param {{x0:number,y0:number,x1:number,y1:number}} box  text box in image coordinates
 * @param {object} [opts]
 * @param {Array<{x0,y0,x1,y1}>} [opts.exclude] other text boxes (image coords) that must be ignored
 * @param {number} [opts.angleHint] rotation hint in degrees (e.g. from OCR baseline)
 * @param {number} [opts.eraseGrow] extra pixels added to the erase mask
 */
export function analyzeText(region, box, opts = {}) {
  const { data, width: w, height: h, offsetX: ox, offsetY: oy } = region;
  const n = w * h;
  const bx0 = Math.round(box.x0 - ox);
  const by0 = Math.round(box.y0 - oy);
  const bx1 = Math.round(box.x1 - ox);
  const by1 = Math.round(box.y1 - oy);
  const boxH = Math.max(4, by1 - by0);
  const boxW = Math.max(4, bx1 - bx0);

  // ---- masks: inside box / ring around it / excluded (other text)
  const excluded = new Uint8Array(n);
  for (const e of opts.exclude || []) {
    const ex0 = Math.max(0, Math.floor(e.x0 - ox) + 1);
    const ey0 = Math.max(0, Math.floor(e.y0 - oy) + 1);
    const ex1 = Math.min(w, Math.ceil(e.x1 - ox) - 1);
    const ey1 = Math.min(h, Math.ceil(e.y1 - oy) - 1);
    for (let y = ey0; y < ey1; y++) for (let x = ex0; x < ex1; x++) excluded[y * w + x] = 1;
  }
  const ringGap = Math.max(2, Math.round(boxH * 0.08));
  const inBox = new Uint8Array(n);
  const ring = new Uint8Array(n);
  let inCount = 0;
  let ringCount = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (x >= bx0 && x < bx1 && y >= by0 && y < by1) {
        inBox[i] = 1;
        inCount++;
      } else if ((x < bx0 - ringGap || x >= bx1 + ringGap || y < by0 - ringGap || y >= by1 + ringGap) && !excluded[i]) {
        ring[i] = 1;
        ringCount++;
      }
    }
  }

  // ---- colour clustering (Lab) on the inside of the box
  const lab = new Float32Array(n * 3);
  const tmp = [0, 0, 0];
  for (let i = 0; i < n; i++) {
    rgbToLab(data[i * 4], data[i * 4 + 1], data[i * 4 + 2], tmp);
    lab[i * 3] = tmp[0];
    lab[i * 3 + 1] = tmp[1];
    lab[i * 3 + 2] = tmp[2];
  }
  const stepIn = Math.max(1, Math.floor(inCount / 16000));
  const stepRing = Math.max(1, Math.floor(ringCount / 6000));
  const pts = [];
  let cIn = 0;
  let cRing = 0;
  for (let i = 0; i < n; i++) {
    if (inBox[i] && cIn++ % stepIn === 0) pts.push(lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]);
    else if (ring[i] && cRing++ % stepRing === 0) pts.push(lab[i * 3], lab[i * 3 + 1], lab[i * 3 + 2]);
  }
  const K = 5;
  const km = kmeans(Float32Array.from(pts), K, { iters: 14 });
  let centers = km.centers;
  // merge near-duplicate centres
  centers = mergeCenters(centers, 6);
  const k = centers.length;
  const assign = new Int8Array(n);
  for (let i = 0; i < n; i++) {
    let best = 0;
    let bd = Infinity;
    for (let j = 0; j < k; j++) {
      const c = centers[j];
      const d0 = lab[i * 3] - c[0];
      const d1 = lab[i * 3 + 1] - c[1];
      const d2 = lab[i * 3 + 2] - c[2];
      const d = d0 * d0 + d1 * d1 + d2 * d2;
      if (d < bd) { bd = d; best = j; }
    }
    assign[i] = best;
  }
  const nIn = new Float64Array(k);
  const nRing = new Float64Array(k);
  const rgbSum = Array.from({ length: k }, () => [0, 0, 0, 0]);
  for (let i = 0; i < n; i++) {
    const a = assign[i];
    if (inBox[i]) nIn[a]++;
    if (ring[i]) nRing[a]++;
    const s = rgbSum[a];
    s[0] += data[i * 4]; s[1] += data[i * 4 + 1]; s[2] += data[i * 4 + 2]; s[3]++;
  }
  const rgbC = rgbSum.map((s) => (s[3] ? [s[0] / s[3], s[1] / s[3], s[2] / s[3]] : [0, 0, 0]));
  const inFrac = Array.from(nIn, (v) => v / Math.max(1, inCount));
  const ringFrac = Array.from(nRing, (v) => v / Math.max(1, ringCount));
  const dist = (a, b) => Math.sqrt((a[0] - b[0]) ** 2 + (a[1] - b[1]) ** 2 + (a[2] - b[2]) ** 2);

  // background = the clusters dominating the ring
  let bgC = 0;
  for (let j = 1; j < k; j++) if (ringFrac[j] > ringFrac[bgC]) bgC = j;
  if (ringCount < 10) {
    // no ring (box covers the image) -> largest cluster is background
    for (let j = 1; j < k; j++) if (inFrac[j] > inFrac[bgC]) bgC = j;
  }

  // text candidates: clearly enriched inside the box compared to the ring
  let cand = [];
  for (let j = 0; j < k; j++) {
    if (j === bgC) continue;
    const enrich = inFrac[j] / Math.max(ringFrac[j], 0.004);
    if (inFrac[j] >= 0.01 && enrich >= 2.5) cand.push(j);
  }
  if (!cand.length) {
    // fall back to the cluster most over-represented inside the box
    let best = -1;
    let bestS = -Infinity;
    for (let j = 0; j < k; j++) {
      if (j === bgC) continue;
      const s = (inFrac[j] - ringFrac[j]) * dist(centers[j], centers[bgC]);
      if (s > bestS) { bestS = s; best = j; }
    }
    if (best >= 0) cand = [best];
  }
  // bg-ish clusters: everything not a candidate
  const bgSet = new Set([...Array(k).keys()].filter((j) => !cand.includes(j)));

  // anti-aliasing clusters lie between a background colour and an ink colour
  const isAA = (j) => {
    for (const ink of cand) {
      if (ink === j) continue;
      for (const b of bgSet) {
        const A = centers[b];
        const B = centers[ink];
        const P = centers[j];
        const AB = [B[0] - A[0], B[1] - A[1], B[2] - A[2]];
        const AP = [P[0] - A[0], P[1] - A[1], P[2] - A[2]];
        const L2 = AB[0] ** 2 + AB[1] ** 2 + AB[2] ** 2;
        if (L2 < 1) continue;
        const t = (AB[0] * AP[0] + AB[1] * AP[1] + AB[2] * AP[2]) / L2;
        const perp = Math.sqrt(Math.max(0, AP[0] ** 2 + AP[1] ** 2 + AP[2] ** 2 - t * t * L2));
        if (t > 0.08 && t < 0.92 && perp < 0.3 * Math.sqrt(L2) && dist(P, A) < dist(B, A)) return true;
      }
    }
    return false;
  };
  const aaSet = new Set(cand.filter(isAA));
  let ink = cand.filter((j) => !aaSet.has(j));
  if (!ink.length && cand.length) ink = [cand.reduce((a, b) => (dist(centers[a], centers[bgC]) > dist(centers[b], centers[bgC]) ? a : b))];

  // ---- fill vs outline (or shadow): the outline is the ink colour touching the background
  const isBgPix = (i) => bgSet.has(assign[i]) && !aaSet.has(assign[i]);
  const adj = (j) => {
    let tot = 0;
    let touch = 0;
    for (let y = 1; y < h - 1; y++) {
      for (let x = 1; x < w - 1; x++) {
        const i = y * w + x;
        if (assign[i] !== j || !inBox[i]) continue;
        tot++;
        if (isBgPix(i - 1) || isBgPix(i + 1) || isBgPix(i - w) || isBgPix(i + w)) touch++;
      }
    }
    return tot ? touch / tot : 1;
  };
  let fillSet = new Set(ink);
  let outlineC = -1;
  if (ink.length >= 2) {
    const sorted = ink
      .map((j) => ({ j, a: adj(j), size: nIn[j] }))
      .sort((p, q) => p.a - q.a);
    const f = sorted[0];
    const o = sorted[sorted.length - 1];
    if (o.a > f.a * 2.2 + 0.05 && f.a < 0.35) {
      // check that the candidate outline actually wraps the fill
      fillSet = new Set([f.j]);
      outlineC = o.j;
    } else {
      // multi-coloured text: keep the largest as the fill colour, erase all
      fillSet = new Set(ink);
    }
  }

  // ---- hard masks
  const boxGrow = Math.round(boxH * 0.18) + 2;
  const growX = Math.max(boxGrow, Math.round(opts.growX || 0));
  const nearBox = (x, y) => x >= bx0 - growX && x < bx1 + growX && y >= by0 - boxGrow && y < by1 + boxGrow;
  let fill = new Uint8Array(n);
  let outline = new Uint8Array(n);
  const aaMask = new Uint8Array(n);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!nearBox(x, y) || excluded[i]) continue;
      const a = assign[i];
      if (fillSet.has(a)) fill[i] = 1;
      else if (a === outlineC) outline[i] = 1;
      else if (aaSet.has(a)) aaMask[i] = 1;
    }
  }
  fill = cleanComponents(fill, w, h, { bx0: bx0 - growX + boxGrow, by0, bx1: bx1 + growX - boxGrow, by1 }, boxW * boxH);
  if (opts.masksOnly) return { region: { x: ox, y: oy, w, h }, fillMask: fill, fg: coreColor(data, fill, w, h) };
  if (outlineC >= 0) {
    // keep only outline pixels close to the fill
    const dFill = distanceTransform(fill, w, h);
    const sw = strokeWidthOf(fill, w, h);
    const lim = Math.max(3, sw * 1.6);
    let cnt = 0;
    for (let i = 0; i < n; i++) {
      if (outline[i] && dFill[i] > lim) outline[i] = 0;
      cnt += outline[i];
    }
    if (cnt < 8) { outlineC = -1; outline = new Uint8Array(n); }
  }
  let fillCount = 0;
  for (let i = 0; i < n; i++) fillCount += fill[i];

  // ---- colours
  const fg = coreColor(data, fill, w, h);
  const bgRGB = rgbC[bgC];
  let outlineInfo = null;
  if (outlineC >= 0) {
    const dFill = distanceTransform(fill, w, h);
    const ds = [];
    for (let i = 0; i < n; i++) if (outline[i]) ds.push(dFill[i]);
    outlineInfo = {
      color: coreColor(data, outline, w, h),
      width: Math.max(1, percentile(ds, 0.85)),
    };
  }

  // ---- text pixels incl. anti-aliasing. Thin strokes of small text never reach the
  // core text colour, so take every pixel near the text whose colour lies between the
  // background and the text colour.
  const anyInk = new Uint8Array(n);
  for (let i = 0; i < n; i++) anyInk[i] = fill[i] || outline[i] ? 1 : 0;
  // How uniform is the background around the text? (photos/textures: be conservative)
  let ringDev = 0;
  let ringN = 0;
  for (let i = 0; i < n; i += 3) {
    if (!ring[i]) continue;
    ringDev += Math.abs(data[i * 4] - bgRGB[0]) + Math.abs(data[i * 4 + 1] - bgRGB[1]) + Math.abs(data[i * 4 + 2] - bgRGB[2]);
    ringN++;
  }
  ringDev = ringN ? ringDev / ringN / 3 : 0;
  const uniformBg = ringDev < 10 && outlineC < 0;
  const nearInk = dilate(anyInk, w, h, uniformBg ? Math.max(2, Math.round(boxH * 0.3)) : 1.5);
  if (!uniformBg) {
    for (let i = 0; i < n; i++) if (aaMask[i] && nearInk[i]) anyInk[i] = 1;
  } else {
    const d0 = fg[0] - bgRGB[0], d1 = fg[1] - bgRGB[1], d2 = fg[2] - bgRGB[2];
    const L2 = d0 * d0 + d1 * d1 + d2 * d2;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        if (anyInk[i] || !nearInk[i] || excluded[i] || !nearBox(x, y)) continue;
        if (aaMask[i]) { anyInk[i] = 1; continue; }
        if (L2 < 400) continue;
        const v0 = data[i * 4] - bgRGB[0], v1 = data[i * 4 + 1] - bgRGB[1], v2 = data[i * 4 + 2] - bgRGB[2];
        const t = (v0 * d0 + v1 * d1 + v2 * d2) / L2;
        if (t < 0.14) continue;
        const p0 = v0 - t * d0, p1 = v1 - t * d1, p2 = v2 - t * d2;
        if ((p0 * p0 + p1 * p1 + p2 * p2) / L2 < 0.06) anyInk[i] = 1;
      }
    }
  }
  const holeForBg = dilate(anyInk, w, h, 2);
  const rgb = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    rgb[i * 3] = data[i * 4];
    rgb[i * 3 + 1] = data[i * 4 + 1];
    rgb[i * 3 + 2] = data[i * 4 + 2];
  }
  const bgImg = harmonicFill(rgb, w, h, holeForBg);

  const alpha = new Float32Array(n);
  const near = uniformBg ? dilate(anyInk, w, h, 1) : dilate(fill, w, h, 2);
  const oc = outlineInfo?.color;
  for (let i = 0; i < n; i++) {
    if (!near[i]) continue;
    const c0 = data[i * 4], c1 = data[i * 4 + 1], c2 = data[i * 4 + 2];
    let o0 = bgImg[i * 3], o1 = bgImg[i * 3 + 1], o2 = bgImg[i * 3 + 2];
    if (oc) {
      const dO = (c0 - oc[0]) ** 2 + (c1 - oc[1]) ** 2 + (c2 - oc[2]) ** 2;
      const dB = (c0 - o0) ** 2 + (c1 - o1) ** 2 + (c2 - o2) ** 2;
      if (outline[i] || dO < dB) { o0 = oc[0]; o1 = oc[1]; o2 = oc[2]; }
    }
    const d0 = fg[0] - o0, d1 = fg[1] - o1, d2 = fg[2] - o2;
    const L2 = d0 * d0 + d1 * d1 + d2 * d2;
    let a;
    if (L2 < 300) a = fill[i];
    else {
      const v0 = c0 - o0, v1 = c1 - o1, v2 = c2 - o2;
      a = (v0 * d0 + v1 * d1 + v2 * d2) / L2;
      // colour far from the text/background line: not text (texture, other objects)
      const p0 = v0 - a * d0, p1 = v1 - a * d1, p2 = v2 - a * d2;
      if (!fill[i] && (p0 * p0 + p1 * p1 + p2 * p2) / L2 > 0.12) a = 0;
    }
    alpha[i] = clamp(a, 0, 1);
  }
  // pixels well inside strokes are fully covered even if the colour drifts (gradient text)
  for (let i = 0; i < n; i++) if (fill[i] && alpha[i] < 0.5 && near[i]) alpha[i] = Math.max(alpha[i], 0.5);

  // ---- erase mask
  const strokeW = strokeWidthOf(fill, w, h);
  const grow = Math.max(2, Math.round(Math.min(boxH * 0.05, 5))) + (opts.eraseGrow || 0);
  const eraseSeed = new Uint8Array(n);
  for (let i = 0; i < n; i++) eraseSeed[i] = anyInk[i] || alpha[i] > 0.04 ? 1 : 0;
  const erase = dilate(eraseSeed, w, h, grow);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (excluded[i] && !anyInk[i]) erase[i] = 0;
      if (!nearBox(x, y)) erase[i] = 0;
    }
  }

  // ---- geometry: rotation, upright resampling, slant
  const angle = estimateAngle(alpha, w, h, opts.angleHint);
  const upright = makeUpright(alpha, w, h, angle, ox, oy);
  const slant = estimateSlant(upright.alpha, upright.w, upright.h);

  // contrast/confidence diagnostics
  const contrast = Math.sqrt((fg[0] - bgRGB[0]) ** 2 + (fg[1] - bgRGB[1]) ** 2 + (fg[2] - bgRGB[2]) ** 2);

  return {
    region: { x: ox, y: oy, w, h },
    box: { ...box },
    alpha,
    fillMask: fill,
    inkMask: anyInk,
    eraseMask: erase,
    fg,
    bg: bgRGB,
    bgImg,
    outline: outlineInfo,
    angle,
    slant,
    strokeWidth: strokeW,
    upright,
    contrast,
    fillCount,
  };
}

function mergeCenters(centers, thr) {
  const out = [];
  for (const c of centers) {
    if (out.some((o) => Math.hypot(o[0] - c[0], o[1] - c[1], o[2] - c[2]) < thr)) continue;
    out.push(c);
  }
  return out;
}

/** Removes noise blobs: components touching the region border or implausibly large. */
function cleanComponents(mask, w, h, b, boxArea) {
  const { labels, comps } = connectedComponents(mask, w, h);
  const keep = comps.map((c) => {
    const touchesBorder = c.x0 === 0 || c.y0 === 0 || c.x1 === w - 1 || c.y1 === h - 1;
    const tooBig = c.area > boxArea * 0.45;
    const outside = c.x1 < b.bx0 || c.x0 >= b.bx1 || c.y1 < b.by0 || c.y0 >= b.by1;
    return !(touchesBorder || tooBig || outside);
  });
  const out = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) if (labels[i] >= 0 && keep[labels[i]]) out[i] = 1;
  return out;
}

/** Robust colour of a mask: mean of pixels whose 4-neighbours are all in the mask. */
function coreColor(data, mask, w, h) {
  const acc = [0, 0, 0];
  let c = 0;
  const all = [0, 0, 0];
  let ca = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = y * w + x;
      if (!mask[i]) continue;
      all[0] += data[i * 4]; all[1] += data[i * 4 + 1]; all[2] += data[i * 4 + 2]; ca++;
      if (x > 0 && x < w - 1 && y > 0 && y < h - 1 && mask[i - 1] && mask[i + 1] && mask[i - w] && mask[i + w]) {
        acc[0] += data[i * 4]; acc[1] += data[i * 4 + 1]; acc[2] += data[i * 4 + 2]; c++;
      }
    }
  }
  if (c >= 12) return acc.map((v) => v / c);
  return ca ? all.map((v) => v / ca) : [0, 0, 0];
}

/** Median stroke width = 2 * distance-transform value along the medial axis. */
export function strokeWidthOf(mask, w, h) {
  const inv = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) inv[i] = mask[i] ? 0 : 1;
  const dt = distanceTransform(inv, w, h);
  const vals = [];
  for (let y = 1; y < h - 1; y++) {
    for (let x = 1; x < w - 1; x++) {
      const i = y * w + x;
      const d = dt[i];
      if (!mask[i] || d < 0.5) continue;
      // ridge: not smaller than horizontal or vertical neighbours
      if ((d >= dt[i - 1] && d >= dt[i + 1]) || (d >= dt[i - w] && d >= dt[i + w])) vals.push(d);
    }
  }
  return vals.length ? Math.max(1, 2 * median(vals) - 1) : 1;
}

/** Rotation of the text line (degrees, clockwise positive) via projection-profile sharpness. */
export function estimateAngle(alpha, w, h, hint) {
  const pts = [];
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const a = alpha[y * w + x];
    if (a > 0.25) pts.push(x - w / 2, y - h / 2, a);
  }
  if (pts.length < 30) return 0;
  const score = (deg) => {
    const t = deg * DEG;
    const s = Math.sin(t);
    const c = Math.cos(t);
    const bins = new Map();
    let total = 0;
    for (let i = 0; i < pts.length; i += 3) {
      const v = Math.round(-pts[i] * s + pts[i + 1] * c);
      bins.set(v, (bins.get(v) || 0) + pts[i + 2]);
      total += pts[i + 2];
    }
    let sq = 0;
    for (const b of bins.values()) sq += b * b;
    return sq / (total * total);
  };
  const center = Number.isFinite(hint) ? hint : 0;
  const range = Number.isFinite(hint) ? 5 : 12;
  let best = center;
  let bestS = -1;
  for (let d = center - range; d <= center + range + 1e-9; d += 0.5) {
    const s = score(d);
    if (s > bestS) { bestS = s; best = d; }
  }
  const coarse = best;
  for (let d = coarse - 0.5; d <= coarse + 0.5 + 1e-9; d += 0.1) {
    const s = score(d);
    if (s > bestS) { bestS = s; best = d; }
  }
  // ignore sub-degree noise: snap tiny angles to 0 unless clearly better
  if (Math.abs(best) < 0.6 && score(0) >= bestS * 0.985) return 0;
  return Math.round(best * 10) / 10;
}

/**
 * Resamples the alpha map into an upright frame (text horizontal). Returns the
 * upright alpha, its ink box and transforms between frames.
 */
export function makeUpright(alpha, w, h, angleDeg, ox, oy) {
  const t = angleDeg * DEG;
  const c = Math.cos(t);
  const s = Math.sin(t);
  const cx = w / 2;
  const cy = h / 2;
  // bounding box of the rotated region
  const corners = [[0, 0], [w, 0], [0, h], [w, h]].map(([x, y]) => {
    const dx = x - cx;
    const dy = y - cy;
    return [dx * c + dy * s, -dx * s + dy * c];
  });
  const u0 = Math.floor(Math.min(...corners.map((p) => p[0])));
  const u1 = Math.ceil(Math.max(...corners.map((p) => p[0])));
  const v0 = Math.floor(Math.min(...corners.map((p) => p[1])));
  const v1 = Math.ceil(Math.max(...corners.map((p) => p[1])));
  const W = u1 - u0;
  const H = v1 - v0;
  const out = new Float32Array(W * H);
  if (Math.abs(angleDeg) < 1e-6) {
    // fast path: identity
    for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
      const x = u + u0 + cx;
      const y = v + v0 + cy;
      if (x >= 0 && y >= 0 && x < w && y < h) out[v * W + u] = alpha[Math.floor(y) * w + Math.floor(x)];
    }
  } else {
    for (let v = 0; v < H; v++) {
      for (let u = 0; u < W; u++) {
        const uu = u + u0 + 0.5;
        const vv = v + v0 + 0.5;
        const x = cx + uu * c - vv * s - 0.5;
        const y = cy + uu * s + vv * c - 0.5;
        out[v * W + u] = sampleBilinear(alpha, w, h, x, y);
      }
    }
  }
  const ink = inkBox(out, W, H);
  // upright (u,v) -> image (x,y)
  const toImage = (u, v) => {
    const uu = u + u0;
    const vv = v + v0;
    return { x: ox + cx + uu * c - vv * s, y: oy + cy + uu * s + vv * c };
  };
  const fromImage = (x, y) => {
    const dx = x - ox - cx;
    const dy = y - oy - cy;
    return { u: dx * c + dy * s - u0, v: -dx * s + dy * c - v0 };
  };
  return { alpha: out, w: W, h: H, ink, toImage, fromImage, angle: angleDeg };
}

/** Robust ink bounding box using projection profiles. */
export function inkBox(alpha, w, h, thr = 0.2) {
  const col = new Float64Array(w);
  const row = new Float64Array(h);
  let total = 0;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const a = alpha[y * w + x];
      if (a < thr) continue;
      col[x] += a;
      row[y] += a;
      total += a;
    }
  }
  if (total <= 0) return { x0: 0, y0: 0, x1: w, y1: h, empty: true };
  const lim = Math.max(0.35, total * 0.0004);
  let x0 = 0;
  while (x0 < w - 1 && col[x0] < lim) x0++;
  let x1 = w - 1;
  while (x1 > x0 && col[x1] < lim) x1--;
  let y0 = 0;
  while (y0 < h - 1 && row[y0] < lim) y0++;
  let y1 = h - 1;
  while (y1 > y0 && row[y1] < lim) y1--;
  return { x0, y0, x1: x1 + 1, y1: y1 + 1 };
}

/** Italic slant (degrees, positive = leaning right) from vertical-projection sharpness. */
export function estimateSlant(alpha, w, h) {
  const ib = inkBox(alpha, w, h);
  if (ib.empty) return 0;
  const pts = [];
  const vb = ib.y1;
  for (let y = ib.y0; y < ib.y1; y++) for (let x = ib.x0; x < ib.x1; x++) {
    const a = alpha[y * w + x];
    if (a > 0.3) pts.push(x, vb - y, a);
  }
  if (pts.length < 60) return 0;
  const score = (deg) => {
    const k = Math.tan(deg * DEG);
    const bins = new Map();
    let tot = 0;
    for (let i = 0; i < pts.length; i += 3) {
      const u = Math.round(pts[i] - k * pts[i + 1]);
      bins.set(u, (bins.get(u) || 0) + pts[i + 2]);
      tot += pts[i + 2];
    }
    let sq = 0;
    for (const b of bins.values()) sq += b * b;
    return sq / (tot * tot);
  };
  let best = 0;
  let bestS = score(0);
  for (let d = -16; d <= 32; d += 1) {
    const s = score(d);
    if (s > bestS) { bestS = s; best = d; }
  }
  const c = best;
  for (let d = c - 1; d <= c + 1 + 1e-9; d += 0.25) {
    const s = score(d);
    if (s > bestS) { bestS = s; best = d; }
  }
  // upright text: be conservative, only report clear slants
  if (Math.abs(best) < 3.5 || bestS < score(0) * 1.04) return 0;
  return Math.round(best * 4) / 4;
}

/** Contains Hebrew letters? */
export const hasHebrew = (s) => /[\u0590-\u05FF\uFB1D-\uFB4F]/.test(s);
export const hasLatin = (s) => /[A-Za-z\u00C0-\u024F]/.test(s);
