// Font identification by render-and-compare.
// The (OCR-)known text is rendered with every candidate font / weight / style,
// scaled to the original's ink height, letter-spaced to its width, and compared
// pixel-wise (soft IoU of slightly blurred coverage maps). Coarse-to-fine search
// keeps it fast enough for hundreds of families.

import { createCanvas, ctx2d, gaussianBlur, resizeFloat, clamp, nextFrame } from './image.js';
import { inkBox } from './analysis.js';
import { coarseWeights, fontSpec } from './fonts.js';
import { hasLetterSpacing, renderFillAlpha, detectDirection } from './render.js';

const DEG = Math.PI / 180;
const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('he', { granularity: 'grapheme' }) : null;
export const graphemeCount = (s) => (segmenter ? [...segmenter.segment(s)].length : [...s].length);

/** Small canvas text rasteriser returning coverage + geometry. */
export class GlyphRenderer {
  constructor() {
    this.canvas = createCanvas(512, 128);
    this.ctx = ctx2d(this.canvas);
  }

  setup(css, weight, style, size, ls, dir) {
    const ctx = this.ctx;
    ctx.font = fontSpec(css, weight, style === 'italic', size);
    // toFixed: exponent notation ("1e-16px") is invalid CSS and would be ignored silently
    if (hasLetterSpacing) ctx.letterSpacing = `${(+ls || 0).toFixed(3)}px`;
    ctx.direction = dir;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'alphabetic';
    if ('fontKerning' in ctx) ctx.fontKerning = 'normal';
  }

  measure(css, weight, style, size, ls, text, dir) {
    this.setup(css, weight, style, size, ls, dir);
    return this.ctx.measureText(text);
  }

  /**
   * Renders `text`; origin (start of the advance box on the baseline) is (ox, oy).
   * fx/fy shift the rendering by a sub-pixel amount (exact anti-aliasing, no resampling).
   */
  render(css, weight, style, size, ls, slantDeg, text, dir, fx = 0, fy = 0) {
    const ctx = this.ctx;
    this.setup(css, weight, style, size, ls, dir);
    const m = ctx.measureText(text);
    const asc = Math.max(m.actualBoundingBoxAscent || 0, size * 0.2);
    const desc = Math.max(m.actualBoundingBoxDescent || 0, 0);
    const left = m.actualBoundingBoxLeft || 0;
    const right = m.actualBoundingBoxRight || m.width;
    const tanS = Math.tan((slantDeg || 0) * DEG);
    const minSh = Math.min(tanS * asc, -tanS * desc);
    const maxSh = Math.max(tanS * asc, -tanS * desc);
    const pad = 3 + Math.ceil(size * 0.06);
    const w = Math.ceil(left + right + maxSh - minSh + 2 * pad);
    const h = Math.ceil(asc + desc + 2 * pad);
    if (w > 8192 || h > 4096 || w < 1 || h < 1) return null;
    if (this.canvas.width < w || this.canvas.height < h) {
      this.canvas.width = Math.max(w, this.canvas.width);
      this.canvas.height = Math.max(h, this.canvas.height);
      this.setup(css, weight, style, size, ls, dir);
    }
    const ox = pad + left - minSh + fx;
    const oy = pad + asc + fy;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, w, h);
    ctx.setTransform(1, 0, -tanS, 1, ox, oy);
    ctx.fillStyle = '#000';
    ctx.fillText(text, 0, 0);
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    const d = ctx.getImageData(0, 0, w, h).data;
    const alpha = new Float32Array(w * h);
    for (let i = 0; i < alpha.length; i++) alpha[i] = d[i * 4 + 3] / 255;
    const ink = inkBox(alpha, w, h);
    return { alpha, w, h, ink, ox, oy, advance: m.width, mAsc: asc, mDesc: desc };
  }
}

/** Mass, centroid and spread (std-dev) of a coverage map. */
export function moments(alpha, w, h) {
  let m = 0, sx = 0, sy = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const a = alpha[row + x];
      if (a <= 0.02) continue;
      m += a; sx += a * x; sy += a * y;
    }
  }
  if (m <= 0) return { m: 0, cx: w / 2, cy: h / 2, sx: 1, sy: 1 };
  const cx = sx / m;
  const cy = sy / m;
  let vx = 0, vy = 0;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const a = alpha[row + x];
      if (a <= 0.02) continue;
      vx += a * (x - cx) * (x - cx);
      vy += a * (y - cy) * (y - cy);
    }
  }
  // +0.5 so pixel coordinates refer to pixel centres
  return { m, cx: cx + 0.5, cy: cy + 0.5, sx: Math.sqrt(vx / m), sy: Math.sqrt(vy / m) };
}

function prepareTarget(upright, Hn) {
  const { alpha, w, ink } = upright;
  const iw = Math.max(1, ink.x1 - ink.x0);
  const ih = Math.max(1, ink.y1 - ink.y0);
  const crop = new Float32Array(iw * ih);
  for (let y = 0; y < ih; y++) for (let x = 0; x < iw; x++) crop[y * iw + x] = alpha[(y + ink.y0) * w + x + ink.x0];
  // never upsample: small text is compared at its native resolution
  if (Hn >= ih) return { t: crop, Wn: iw, Hn: ih, iw, ih, native: true };
  const Wn = Math.max(4, Math.round((iw * Hn) / ih));
  const t = resizeFloat(crop, iw, ih, Wn, Hn);
  return { t, Wn, Hn, iw, ih, native: false };
}

function makeFrame(target, margin, sigma) {
  const W = target.Wn + 2 * margin;
  const H = target.Hn + 2 * margin;
  const T = new Float32Array(W * H);
  for (let y = 0; y < target.Hn; y++) for (let x = 0; x < target.Wn; x++) T[(y + margin) * W + x + margin] = target.t[y * target.Wn + x];
  const TB = gaussianBlur(T, W, H, sigma);
  const mo = moments(T, W, H);
  return { W, H, TB, sigma, mo, target };
}

/**
 * Soft IoU between the target frame and a rendered candidate. The candidate is
 * aligned on the target's ink centroid with sub-pixel (bilinear) precision.
 */
function scoreAgainst(frame, cand, cm) {
  const { W, H, TB } = frame;
  const shx = frame.mo.cx - cm.cx;
  const shy = frame.mo.cy - cm.cy;
  const ix = Math.floor(shx);
  const iy = Math.floor(shy);
  const fx = shx - ix;
  const fy = shy - iy;
  const w00 = (1 - fx) * (1 - fy), w10 = fx * (1 - fy), w01 = (1 - fx) * fy, w11 = fx * fy;
  const C = new Float32Array(W * H);
  let outside = 0;
  const { alpha, w, h } = cand;
  // forward-splat each candidate pixel into the frame pixels it overlaps
  const put = (X, Y, v) => {
    if (X < 0 || Y < 0 || X >= W || Y >= H) outside += v;
    else C[Y * W + X] += v;
  };
  const exact = (fx < 0.02 || fx > 0.98) && (fy < 0.02 || fy > 0.98);
  const ex = ix + (fx > 0.5 ? 1 : 0);
  const ey = iy + (fy > 0.5 ? 1 : 0);
  for (let y = 0; y < h; y++) {
    const Y = y + iy;
    for (let x = 0; x < w; x++) {
      const a = alpha[y * w + x];
      if (a <= 0) continue;
      const X = x + ix;
      if (exact) {
        put(x + ex, y + ey, a);
        continue;
      }
      put(X, Y, a * w00);
      put(X + 1, Y, a * w10);
      put(X, Y + 1, a * w01);
      put(X + 1, Y + 1, a * w11);
    }
  }
  const CB = gaussianBlur(C, W, H, frame.sigma);
  let inter = 0;
  let uni = outside;
  for (let i = 0; i < W * H; i++) {
    const a = TB[i];
    const b = CB[i];
    if (a < b) { inter += a; uni += b; } else { inter += b; uni += a; }
  }
  return uni > 0 ? inter / uni : 0;
}

/**
 * @param {object} upright   analysis.upright (alpha, ink box ...)
 * @param {string} text      the text shown in the image
 * @param {object} o
 * @param {import('./fonts.js').FontRegistry} o.registry
 * @param {Array} [o.fonts]  candidate FontInfos (default: all able to render text)
 * @param {number} [o.slant] estimated slant
 * @param {string} [o.charset] characters to include in font subsets (cache reuse)
 */
export async function matchFont(upright, text, o) {
  const { registry, onProgress = () => {}, isCancelled = () => false } = o;
  text = text.replace(/\s+/g, ' ').trim();
  if (!text) throw new Error('empty text');
  const dir = detectDirection(text);
  const nG = graphemeCount(text);
  const slantHint = o.slant || 0;
  const wantItalic = Math.abs(slantHint) >= 4;
  const fonts = (o.fonts || registry.candidatesFor(text)).filter(Boolean);
  const R = new GlyphRenderer();

  const inkH = upright.ink.y1 - upright.ink.y0;
  if (inkH < 3) throw new Error('text too small');
  const small = inkH < 30;
  const coarse = makeFrame(prepareTarget(upright, 30), 4, small ? 0.6 : 0.9);
  const fineH = clamp(Math.round(inkH), 36, 64);
  const fine = makeFrame(prepareTarget(upright, fineH), 6, small ? 0.55 : 0.8);

  const finish = (r, frame, ls, S, exactShift = null) => {
    let cm = moments(r.alpha, r.w, r.h);
    if (exactShift) {
      // re-render at the sub-pixel position that puts the centroid on the target's
      const dx = frame.mo.cx - cm.cx;
      const dy = frame.mo.cy - cm.cy;
      const fx = dx - Math.round(dx);
      const fy = dy - Math.round(dy);
      if (Math.abs(fx) > 0.02 || Math.abs(fy) > 0.02) {
        const r2 = exactShift(fx, fy);
        if (r2 && !r2.ink.empty) {
          r = r2;
          cm = moments(r.alpha, r.w, r.h);
        }
      }
    }
    const lsEm = ls / S;
    let score = scoreAgainst(frame, r, cm);
    score -= 0.15 * Math.max(0, Math.abs(lsEm) - 0.03);
    return { score, S, ls, lsEm, sizePerInk: S / frame.target.Hn };
  };

  /** Quick evaluation (2 renders): size & spacing predicted from one render's moments. */
  const evalFast = (frame, entry, weight, style, slant) => {
    const T = frame.target;
    const tm = frame.mo;
    const m = R.measure(entry.css, weight, style, 100, 0, text, dir);
    const h0 = (m.actualBoundingBoxAscent || 0) + (m.actualBoundingBoxDescent || 0);
    if (!(h0 > 1)) return null;
    // aspect prefilter: how much tracking would be needed to match the width?
    const w0 = (m.actualBoundingBoxLeft || 0) + (m.actualBoundingBoxRight || m.width);
    const S0 = (100 * T.Hn) / h0;
    const needEm = nG > 1 ? (T.Wn - (w0 * S0) / 100) / (nG - 1) / S0 : 0;
    if (needEm < -0.1 || needEm > 0.4) return null;
    let r = R.render(entry.css, weight, style, S0, 0, slant, text, dir);
    if (!r || r.ink.empty) return null;
    const cm = moments(r.alpha, r.w, r.h);
    const f = tm.sy / cm.sy;
    const S = S0 * f;
    let ls = 0;
    if (nG > 1 && hasLetterSpacing) {
      const W0 = Math.max(1, (r.ink.x1 - r.ink.x0) * f);
      ls = clamp(((tm.sx / (cm.sx * f) - 1) * W0) / (nG - 1), -0.12 * S, 0.6 * S);
    }
    r = R.render(entry.css, weight, style, S, ls, slant, text, dir);
    if (!r || r.ink.empty) return null;
    return finish(r, frame, ls, S);
  };

  /** Careful evaluation: iterates size (vertical spread) and tracking (horizontal spread). */
  const evalOne = (frame, entry, weight, style, slant) => {
    const T = frame.target;
    const tm = frame.mo;
    const m = R.measure(entry.css, weight, style, 100, 0, text, dir);
    const h0 = (m.actualBoundingBoxAscent || 0) + (m.actualBoundingBoxDescent || 0);
    if (!(h0 > 1)) return null;
    let S = (100 * T.Hn) / h0;
    let ls = 0;
    let r = null;
    for (let pass = 0; pass < 2; pass++) {
      r = R.render(entry.css, weight, style, S, 0, slant, text, dir);
      if (!r || r.ink.empty) return null;
      const f = tm.sy / moments(r.alpha, r.w, r.h).sy;
      S *= f;
      if (Math.abs(f - 1) < 0.004) break;
    }
    r = R.render(entry.css, weight, style, S, 0, slant, text, dir);
    if (!r || r.ink.empty) return null;
    if (nG > 1 && hasLetterSpacing) {
      const W0 = Math.max(1, r.ink.x1 - r.ink.x0);
      for (let pass = 0; pass < 2; pass++) {
        const cm = moments(r.alpha, r.w, r.h);
        const want = ls + ((tm.sx / cm.sx - 1) * (W0 + ls * (nG - 1))) / (nG - 1);
        const next = clamp(want, -0.12 * S, 0.6 * S);
        if (pass && Math.abs(next - ls) < 0.05) break;
        ls = next;
        r = R.render(entry.css, weight, style, S, ls, slant, text, dir);
        if (!r || r.ink.empty) return null;
      }
    }
    const res = finish(r, frame, ls, S, (fx, fy) => R.render(entry.css, weight, style, S, ls, slant, text, dir, fx, fy));
    o.trace?.push({ css: entry.css, weight, style, slant, S, ls, score: res.score });
    return res;
  };

  // ---------- stage A: every family, a handful of weights (tiered)
  const times = { start: performance.now() };
  const tier1 = fonts.filter((f) => f.source !== 'google' || f.scripts.includes('hebrew') || (f.popularity ?? 999) <= 110);
  const tier2 = fonts.filter((f) => !tier1.includes(f));
  const familyBest = [];
  let tick = performance.now();

  const coarseTier = async (list, p0, p1) => {
    const loaded = await registry.loadForMatching(list, text, {
      italic: wantItalic,
      charset: o.charset,
      onProgress: (p) => onProgress(p0 + p * (p1 - p0) * 0.5, 'fonts'),
    });
    if (isCancelled()) return false;
    const entries = list.map((f) => [f, loaded.get(f.key)]).filter(([, e]) => e && e.faces.length);
    let i = 0;
    for (const [info, entry] of entries) {
      if (isCancelled()) return false;
      let weights = coarseWeights(info, entry.faces);
      if (info.variable && weights.length > 5) {
        const [lo, hi] = info.weights;
        weights = [...new Set([0, 0.25, 0.5, 0.75, 1].map((t) => clamp(Math.round((lo + (hi - lo) * t) / 50) * 50, lo, hi)))];
      }
      const variants = weights.map((w) => ({ weight: w, style: 'normal', slant: wantItalic ? slantHint : 0 }));
      if (wantItalic) {
        for (const f of entry.faces.filter((x) => x.style === 'italic')) {
          for (const w of Array.isArray(f.weight) ? weights : [f.weight]) variants.push({ weight: w, style: 'italic', slant: 0 });
        }
      }
      let best = null;
      for (const v of variants) {
        const ev = evalFast(coarse, entry, v.weight, v.style, v.slant);
        if (ev && (!best || ev.score > best.score)) best = { ...ev, ...v };
      }
      if (best) familyBest.push({ info, entry, ...best });
      i++;
      if (performance.now() - tick > 30) {
        onProgress(p0 + (p1 - p0) * (0.5 + (0.5 * i) / entries.length), 'compare');
        await nextFrame();
        tick = performance.now();
      }
    }
    return true;
  };

  onProgress(0.02, 'fonts');
  const split = tier2.length ? 0.55 : 0.8;
  if (!(await coarseTier(tier1, 0.02, split))) return null;
  familyBest.sort((a, b) => b.score - a.score);
  times.tier1 = performance.now() - times.start;
  // Is tier 1 already convincing? Check its best candidates at full resolution.
  let confident = false;
  for (const c of familyBest.slice(0, 2)) {
    const ev = evalOne(fine, c.entry, c.weight, c.style, c.slant);
    if (ev && ev.score >= 0.9) confident = true;
  }
  if (tier2.length && !confident) {
    if (!(await coarseTier(tier2, split, 0.8))) return null;
    familyBest.sort((a, b) => b.score - a.score);
    times.tier2 = performance.now() - times.start;
  }
  times.coarse = performance.now() - times.start;

  // ---------- stage B: refine weight (and slant) of the best families at higher resolution
  const top = familyBest.slice(0, 12);
  const refined = [];
  for (let k = 0; k < top.length; k++) {
    if (isCancelled()) return null;
    const c = top[k];
    const { info, entry } = c;
    const evalV = (weight, style, slant) => {
      const ev = evalOne(fine, entry, weight, style, slant);
      return ev ? { ...ev, weight, style, slant } : null;
    };
    let best = evalV(c.weight, c.style, c.slant);
    if (!best) continue;
    const isVarFace = info.variable || entry.faces.some((f) => Array.isArray(f.weight));
    if (isVarFace) {
      const [lo, hi] = info.variable ? info.weights : [100, 900];
      for (const step of [100, 50, 25, 10]) {
        let improved = true;
        while (improved) {
          improved = false;
          for (const d of [-step, step]) {
            const wgt = clamp(best.weight + d, lo, hi);
            if (wgt === best.weight) continue;
            const ev = evalV(wgt, best.style, best.slant);
            if (ev && ev.score > best.score + 1e-4) { best = ev; improved = true; }
          }
        }
      }
    } else {
      const ws = entry.faces.filter((f) => f.style === best.style).map((f) => f.weight);
      for (const wgt of ws) {
        if (wgt === best.weight) continue;
        const ev = evalV(wgt, best.style, best.slant);
        if (ev && ev.score > best.score) best = ev;
      }
    }
    if (best.style === 'normal' && (wantItalic || Math.abs(best.slant) > 0)) {
      for (const step of [3, 1.5, 0.75]) {
        for (const d of [-step, step]) {
          const sl = clamp(best.slant + d, -25, 35);
          const ev = evalV(best.weight, best.style, sl);
          if (ev && ev.score > best.score) best = ev;
        }
      }
    }
    refined.push({ info, entry, ...best });
    onProgress(0.8 + (0.2 * (k + 1)) / top.length, 'refine');
    await nextFrame();
  }
  refined.sort((a, b) => b.score - a.score);
  const rest = familyBest.slice(12).map((c) => ({ ...c, score: c.score - 0.02 }));
  const results = [...refined, ...rest].map((r) => ({
    font: r.info,
    css: r.info.css,
    weight: Math.round(r.weight),
    italic: r.style === 'italic',
    slant: r.slant,
    score: r.score,
    sizePerInk: r.sizePerInk,
    lsEm: r.lsEm,
  }));
  onProgress(1, 'done');
  times.total = performance.now() - times.start;
  return { results, dir, text, times };
}

/**
 * Places a matched font onto the analysed text: returns layer geometry
 * (anchor, size, spacing, rotation) in image coordinates.
 */
export function placeText(analysis, match, text, align, fixed = null) {
  const up = analysis.upright;
  const inkH = up.ink.y1 - up.ink.y0;
  const size = fixed ? fixed.size : match.sizePerInk * inkH;
  const ls = hasLetterSpacing ? (fixed ? fixed.letterSpacing : match.lsEm * size) : 0;
  const dir = detectDirection(text);
  const R = new GlyphRenderer();
  const css = match.css || match.font.css;
  const r = R.render(css, match.weight, match.italic ? 'italic' : 'normal', size, ls, match.slant, text, dir);
  if (!r) return null;
  const tm = moments(up.alpha, up.w, up.h);
  const cm = moments(r.alpha, r.w, r.h);
  const originU = tm.cx + (r.ox - cm.cx);
  const originV = tm.cy + (r.oy - cm.cy);
  const anchorU = originU + (align === 'right' ? r.advance : align === 'center' ? r.advance / 2 : 0);
  const p = up.toImage(anchorU, originV);
  return { x: p.x, y: p.y, size, letterSpacing: ls, rotation: up.angle, direction: dir };
}

/**
 * Fine-tunes position / size / spacing of a layer so its fill matches the
 * original coverage exactly, then estimates the softness (blur) of the original.
 */
export function fitLayer(analysis, layer, css, { weightRange = null, weights = null } = {}) {
  const reg = analysis.region;
  // restrict comparison to the ink area (+margin) for speed
  let x0 = reg.w, y0 = reg.h, x1 = 0, y1 = 0;
  for (let y = 0; y < reg.h; y++) for (let x = 0; x < reg.w; x++) {
    if (analysis.alpha[y * reg.w + x] > 0.1) {
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
  }
  if (x1 <= x0 || y1 <= y0) return { layer, error: 1 };
  const m = Math.max(4, Math.round(layer.size * 0.25));
  const sub = {
    x: reg.x + Math.max(0, x0 - m), y: reg.y + Math.max(0, y0 - m),
    w: Math.min(reg.w, x1 + m + 1) - Math.max(0, x0 - m), h: Math.min(reg.h, y1 + m + 1) - Math.max(0, y0 - m),
  };
  const tgt = new Float32Array(sub.w * sub.h);
  for (let y = 0; y < sub.h; y++) for (let x = 0; x < sub.w; x++) {
    tgt[y * sub.w + x] = analysis.alpha[(y + sub.y - reg.y) * reg.w + x + sub.x - reg.x];
  }
  let tsum = 0;
  for (let i = 0; i < tgt.length; i++) tsum += tgt[i] * tgt[i];
  const err = (L, sigma = 0) => {
    let a = renderFillAlpha(L, css, sub);
    if (sigma > 0.05) a = gaussianBlur(a, sub.w, sub.h, sigma);
    let e = 0;
    for (let i = 0; i < a.length; i++) {
      const d = a[i] - tgt[i];
      e += d * d;
    }
    return e / Math.max(1, tsum);
  };
  const t = (layer.rotation || 0) * DEG;
  const ux = Math.cos(t), uy = Math.sin(t);
  // moments along the text axes (u = baseline direction, v = perpendicular)
  const momUV = (a) => {
    let mm = 0, mx = 0, my = 0;
    for (let y = 0; y < sub.h; y++) for (let x = 0; x < sub.w; x++) {
      const v = a[y * sub.w + x];
      if (v <= 0.02) continue;
      mm += v; mx += v * (x + 0.5); my += v * (y + 0.5);
    }
    if (mm <= 0) return null;
    const cx = mx / mm, cy = my / mm;
    let su = 0, sv = 0;
    for (let y = 0; y < sub.h; y++) for (let x = 0; x < sub.w; x++) {
      const v = a[y * sub.w + x];
      if (v <= 0.02) continue;
      const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
      const pu = dx * ux + dy * uy;
      const pv = -dx * uy + dy * ux;
      su += v * pu * pu; sv += v * pv * pv;
    }
    return { cx, cy, su: Math.sqrt(su / mm), sv: Math.sqrt(sv / mm) };
  };
  const tmo = momUV(tgt);
  const nG = Math.max(1, graphemeCount(String(layer.text).replace(/\n/g, '')));

  /** Moment matching: size from the vertical spread, tracking from the horizontal one, then centroid. */
  const align = (L0) => {
    let cur = { ...L0 };
    if (!tmo) return cur;
    for (let it = 0; it < 4; it++) {
      let cmo = momUV(renderFillAlpha(cur, css, sub));
      if (!cmo) break;
      const f = tmo.sv / cmo.sv;
      cur = { ...cur, size: cur.size * f, letterSpacing: (cur.letterSpacing || 0) * f };
      if (hasLetterSpacing && nG > 1) {
        cmo = momUV(renderFillAlpha(cur, css, sub));
        if (!cmo) break;
        const wInk = Math.sqrt(12) * cmo.su;
        cur.letterSpacing = (cur.letterSpacing || 0) + ((tmo.su / cmo.su - 1) * wInk) / (nG - 1);
      }
      cmo = momUV(renderFillAlpha(cur, css, sub));
      if (!cmo) break;
      cur = { ...cur, x: cur.x + (tmo.cx - cmo.cx), y: cur.y + (tmo.cy - cmo.cy) };
      if (Math.abs(f - 1) < 0.002 && Math.hypot(tmo.cx - cmo.cx, tmo.cy - cmo.cy) < 0.1) break;
    }
    return cur;
  };

  /** Coordinate descent over (u, v) position, size and tracking. */
  const descend = (L0, steps) => {
    let best = L0;
    let bestE = err(best);
    const tryL = (L) => {
      const e = err(L);
      if (e < bestE - 1e-6) { best = L; bestE = e; return true; }
      return false;
    };
    for (const st of steps) {
      for (let round = 0; round < 4; round++) {
        let any = false;
        for (const [du, dv] of [[st, 0], [-st, 0], [0, st], [0, -st]]) {
          any = tryL({ ...best, x: best.x + du * ux - dv * uy, y: best.y + du * uy + dv * ux }) || any;
        }
        for (const f of [1 + 0.01 * st, 1 - 0.01 * st]) {
          any = tryL({ ...best, size: best.size * f, letterSpacing: (best.letterSpacing || 0) * f }) || any;
        }
        if (hasLetterSpacing && nG > 1) {
          for (const d of [0.4 * st, -0.4 * st]) any = tryL({ ...best, letterSpacing: (best.letterSpacing || 0) + d }) || any;
        }
        if (!any) break;
      }
    }
    return { L: best, e: bestE };
  };

  let best = descend(align(layer), [1, 0.5, 0.25]);
  const start = descend({ ...layer }, [0.5]);
  if (start.e < best.e) best = start;

  // weight refinement: every candidate weight gets its own alignment
  const tryWeight = (w) => {
    const c = descend(align({ ...best.L, weight: w }), [0.5, 0.25]);
    if (c.e < best.e - 1e-5) { best = c; return true; }
    return false;
  };
  if (weightRange) {
    const [lo, hi] = weightRange;
    for (const step of [40, 20, 10]) {
      let improved = true;
      let guard = 0;
      while (improved && guard++ < 6) {
        improved = false;
        for (const d of [-step, step]) {
          const w = clamp(Math.round(best.L.weight + d), lo, hi);
          if (w !== best.L.weight && tryWeight(w)) { improved = true; break; }
        }
      }
    }
  } else if (weights && weights.length > 1) {
    const cur = best.L.weight;
    const sorted = [...weights].sort((a, b) => Math.abs(a - cur) - Math.abs(b - cur));
    for (const w of sorted.slice(1, 3)) tryWeight(w);
  }

  // softness of the original edges (prefer crisp unless blur clearly helps)
  let bestSigma = 0;
  let bestSE = best.e;
  for (const sg of [0.3, 0.5, 0.7, 0.9, 1.2, 1.6, 2.1, 2.8, 3.6]) {
    const e = err(best.L, sg);
    if (e < bestSE * 0.95) { bestSE = e; bestSigma = sg; } else if (sg > bestSigma + 1) break;
  }
  return { layer: { ...best.L, blur: bestSigma }, error: bestSE };
}
