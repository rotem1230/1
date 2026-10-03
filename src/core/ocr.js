// OCR wrapper around Tesseract.js (self-hosted worker, core and language data).
//
// Tesseract binarises the page before recognition. Global Otsu loses text whose
// contrast is only local (light text on a light area of a gradient, dark text on
// a dark area...), adaptive Sauvola loses some other cases. We run both and keep
// the best reading of every line, then repair word spaces from symbol geometry.

import { createWorker, PSM } from 'tesseract.js';

const base = new URL(import.meta.env.BASE_URL || './', window.location.href);
const asset = (p) => new URL(p, base).href;

let workerPromise = null;
let currentLangs = '';
let progressHandler = null;

export function setOcrProgressHandler(fn) {
  progressHandler = fn;
}

async function getWorker(langs) {
  const key = langs.join('+');
  if (workerPromise && currentLangs === key) return workerPromise;
  if (workerPromise) {
    const w = await workerPromise.catch(() => null);
    await w?.terminate?.();
  }
  currentLangs = key;
  workerPromise = createWorker(langs, 1, {
    workerPath: asset('ocr/worker.min.js'),
    corePath: asset('ocr/core'),
    langPath: asset('ocr/lang'),
    logger: (m) => progressHandler?.(m),
    errorHandler: (e) => console.warn('OCR worker error', e),
  });
  workerPromise.catch(() => { workerPromise = null; });
  return workerPromise;
}

const BIDI = /[‎‏‪-‮⁦-⁩]/g;
const isRtl = (s) => /[֐-׿]/.test(s);
const median = (a) => {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[s.length >> 1];
};

/** Splits a word where the gap between two symbols is clearly a word space. */
function repairSpaces(word) {
  const sy = (word.symbols || []).filter((s) => s.bbox && s.text && s.text.trim());
  const text = word.text.replace(BIDI, '');
  if (sy.length < 3 || sy.map((s) => s.text).join('') !== text.replace(/\s+/g, '')) return text;
  const rtl = isRtl(text);
  const hs = sy.map((s) => s.bbox.y1 - s.bbox.y0);
  const mh = median(hs);
  const gaps = [];
  for (let i = 0; i < sy.length - 1; i++) {
    const a = sy[i].bbox;
    const b = sy[i + 1].bbox;
    const forwardRtl = rtl && !/[0-9A-Za-z%]/.test(sy[i + 1].text);
    gaps.push(forwardRtl ? a.x0 - b.x1 : b.x0 - a.x1);
  }
  const typical = median(gaps.map((g) => Math.max(0, g)));
  const thr = Math.max(0.3 * mh, typical * 2.6 + 1);
  let out = '';
  for (let i = 0; i < sy.length; i++) {
    out += sy[i].text;
    const joiner = /[-\u05BE'"\u05F3\u05F4]/.test(sy[i].text) || (i + 1 < sy.length && /[-\u05BE.,:;!?)\]'"]/.test(sy[i + 1].text));
    if (i < gaps.length && gaps[i] > thr && !joiner) out += ' ';
  }
  return out;
}

/** Splits a recognised line where two words are separated by a column-sized gap. */
function splitColumns(words) {
  if (words.length < 2) return [words];
  const hs = words.map((w) => w.bbox.y1 - w.bbox.y0);
  const h = median(hs);
  const order = words.map((w, i) => i).sort((a, b) => words[a].bbox.x0 - words[b].bbox.x0);
  const gaps = [];
  for (let k = 1; k < order.length; k++) gaps.push(words[order[k]].bbox.x0 - words[order[k - 1]].bbox.x1);
  const typical = median(gaps.filter((g) => g > 0));
  const thr = Math.max(h * 1.6, typical * 4);
  const groups = [[words[order[0]]]];
  for (let k = 1; k < order.length; k++) {
    if (gaps[k - 1] > thr) groups.push([]);
    groups[groups.length - 1].push(words[order[k]]);
  }
  if (groups.length === 1) return [words];
  // restore logical order inside each group
  return groups.map((g) => g.sort((a, b) => words.indexOf(a) - words.indexOf(b)));
}

function parseBlocks(blocks, tr) {
  const lines = [];
  for (const block of blocks || []) {
    for (const para of block.paragraphs || []) {
      for (const line of para.lines || []) {
        const all = (line.words || [])
          .map((w) => ({ text: repairSpaces(w), conf: w.confidence, bbox: tr(w.bbox) }))
          .filter((w) => w.text && w.text.trim())
          // stray marks (|, _, ~ ...) recognised from edges and noise
          .filter((w) => !(/^[|\\/_~`^°•·]+$/.test(w.text.trim()) && w.conf < 85));
        if (!all.length) continue;
        const bl = line.baseline;
        let angle = 0;
        if (bl && bl.has_baseline !== false && bl.x1 !== bl.x0) angle = (Math.atan2(bl.y1 - bl.y0, bl.x1 - bl.x0) * 180) / Math.PI;
        if (Math.abs(angle) > 45) angle = 0;
        for (const words of splitColumns(all)) {
          const text = words.map((w) => w.text).join(' ').replace(/\s+/g, ' ').trim();
          if (!text || !/[\p{L}\p{N}]/u.test(text)) continue;
          const meanConf = words.reduce((s, w) => s + w.conf, 0) / words.length;
          const letters = [...text.replace(/\s/g, '')].length;
          if (meanConf < 45 && letters <= 3) continue; // junk
          if (meanConf < 30) continue;
          const bbox = words.reduce((b, w) => ({ x0: Math.min(b.x0, w.bbox.x0), y0: Math.min(b.y0, w.bbox.y0), x1: Math.max(b.x1, w.bbox.x1), y1: Math.max(b.y1, w.bbox.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
          lines.push({
            text,
            conf: meanConf,
            quality: words.reduce((s, w) => s + (w.conf / 100) * [...w.text].length, 0),
            bbox,
            angle,
            words,
          });
        }
      }
    }
  }
  return lines;
}

function overlapOfSmaller(a, b) {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const aa = (a.x1 - a.x0) * (a.y1 - a.y0);
  const ab = (b.x1 - b.x0) * (b.y1 - b.y0);
  return (ix * iy) / Math.max(1, Math.min(aa, ab));
}

/** Keeps the best reading of each physical line across runs. */
function mergeRuns(runs) {
  const all = runs.flat().sort((a, b) => b.quality - a.quality);
  const kept = [];
  for (const l of all) {
    if (kept.some((k) => overlapOfSmaller(k.bbox, l.bbox) > 0.45)) continue;
    kept.push(l);
  }
  return kept.sort((a, b) => a.bbox.y0 - b.bbox.y0 || a.bbox.x0 - b.bbox.x0);
}

/** Groups lines into paragraphs: stacked, similar height, overlapping horizontally. */
function groupParagraphs(lines) {
  const paras = [];
  for (const l of lines) {
    const h = l.bbox.y1 - l.bbox.y0;
    let target = null;
    for (const p of paras) {
      const last = p.lines[p.lines.length - 1];
      const lh = last.bbox.y1 - last.bbox.y0;
      const gap = l.bbox.y0 - last.bbox.y1;
      const ratio = Math.max(h, lh) / Math.max(1, Math.min(h, lh));
      const ox = Math.min(l.bbox.x1, last.bbox.x1) - Math.max(l.bbox.x0, last.bbox.x0);
      if (gap > -0.3 * h && gap < 0.9 * Math.min(h, lh) && ratio < 1.45 && ox > 0.25 * Math.min(l.bbox.x1 - l.bbox.x0, last.bbox.x1 - last.bbox.x0)) {
        target = p;
        break;
      }
    }
    if (!target) {
      target = { id: `p${paras.length}`, lines: [] };
      paras.push(target);
    }
    target.lines.push(l);
  }
  for (const p of paras) {
    p.bbox = p.lines.reduce((b, l) => ({ x0: Math.min(b.x0, l.bbox.x0), y0: Math.min(b.y0, l.bbox.y0), x1: Math.max(b.x1, l.bbox.x1), y1: Math.max(b.y1, l.bbox.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
    p.lines.forEach((l) => { l.paragraphId = p.id; });
  }
  return paras;
}

/**
 * Recognises text and returns paragraphs / lines / words in image coordinates
 * (scaled back if the image was resampled for OCR).
 */
export async function recognize(canvas, { langs = ['heb', 'eng'], psm = PSM.AUTO, scale = 1, offsetX = 0, offsetY = 0, methods = ['2', '0'], onRun } = {}) {
  const worker = await getWorker(langs);
  const tr = (b) => ({
    x0: b.x0 / scale + offsetX, y0: b.y0 / scale + offsetY,
    x1: b.x1 / scale + offsetX, y1: b.y1 / scale + offsetY,
  });
  const runs = [];
  for (let i = 0; i < methods.length; i++) {
    onRun?.(i, methods.length);
    await worker.setParameters({ tessedit_pageseg_mode: psm, preserve_interword_spaces: '1', thresholding_method: methods[i] });
    const { data } = await worker.recognize(canvas, {}, { blocks: true, text: false });
    runs.push(parseBlocks(data.blocks, tr));
  }
  const lines = mergeRuns(runs);
  lines.forEach((l, i) => { l.id = `l${i}`; });
  const paragraphs = groupParagraphs(lines);
  return { paragraphs, lines };
}

export { PSM };
