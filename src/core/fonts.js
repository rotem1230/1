// Font registry: every font that can be matched/rendered, regardless of source.
//   google - families from the bundled Google Fonts catalog (loaded on demand)
//   system - common OS fonts, detected at runtime (Arial, David, Times New Roman...)
//   local  - fonts installed on this computer (Local Font Access API, Chrome)
//   custom - font files uploaded by the user (TTF/OTF/WOFF/WOFF2)

import catalog from '../data/fonts.json';
import { createCanvas, ctx2d } from './image.js';

const GF_CSS = 'https://fonts.googleapis.com/css2';

const HEB_SAMPLE = 'אבגדהוזחטיכלמנסעפצקרשתךםןףץ';
const LAT_SAMPLE = 'AaBbGgHhKkMmQqRrWwXxYyZz0123456789';

/** Common OS fonts with the scripts they cover (Windows / macOS / Linux). */
const SYSTEM_FONTS = [
  // Hebrew-capable
  ['Arial', 'sans', 'hl'], ['Times New Roman', 'serif', 'hl'], ['Courier New', 'mono', 'hl'],
  ['Tahoma', 'sans', 'hl'], ['Segoe UI', 'sans', 'hl'], ['Microsoft Sans Serif', 'sans', 'hl'],
  ['Lucida Sans Unicode', 'sans', 'hl'], ['Lucida Grande', 'sans', 'hl'], ['Arial Unicode MS', 'sans', 'hl'],
  ['David', 'serif', 'hl'], ['Miriam', 'sans', 'hl'], ['Miriam Fixed', 'mono', 'hl'],
  ['Narkisim', 'sans', 'hl'], ['FrankRuehl', 'serif', 'hl'], ['Gisha', 'sans', 'hl'],
  ['Aharoni', 'sans', 'hl'], ['Levenim MT', 'sans', 'hl'], ['Rod', 'mono', 'hl'],
  ['Arial Hebrew', 'sans', 'h'], ['Arial Hebrew Scholar', 'sans', 'h'], ['Corsiva Hebrew', 'hand', 'h'],
  ['New Peninim MT', 'serif', 'h'], ['Raanana', 'sans', 'h'], ['Guttman Yad-Brush', 'hand', 'h'],
  ['Calibri', 'sans', 'hl'], ['DejaVu Sans', 'sans', 'hl'], ['DejaVu Serif', 'serif', 'hl'],
  ['Liberation Sans', 'sans', 'hl'], ['Liberation Serif', 'serif', 'hl'], ['FreeSans', 'sans', 'hl'],
  ['Culmus', 'sans', 'h'], ['Taamey Frank CLM', 'serif', 'h'], ['Nachlieli CLM', 'sans', 'h'],
  ['Aptos', 'sans', 'hl'],
  // Latin
  ['Helvetica', 'sans', 'l'], ['Helvetica Neue', 'sans', 'l'], ['Georgia', 'serif', 'l'],
  ['Verdana', 'sans', 'l'], ['Trebuchet MS', 'sans', 'l'], ['Cambria', 'serif', 'l'],
  ['Candara', 'sans', 'l'], ['Consolas', 'mono', 'l'], ['Constantia', 'serif', 'l'], ['Corbel', 'sans', 'l'],
  ['Franklin Gothic Medium', 'sans', 'l'], ['Garamond', 'serif', 'l'], ['Gill Sans', 'sans', 'l'],
  ['Gill Sans MT', 'sans', 'l'], ['Impact', 'display', 'l'], ['Comic Sans MS', 'hand', 'l'],
  ['Palatino Linotype', 'serif', 'l'], ['Palatino', 'serif', 'l'], ['Book Antiqua', 'serif', 'l'],
  ['Century Gothic', 'sans', 'l'], ['Futura', 'sans', 'l'], ['Avenir', 'sans', 'l'], ['Avenir Next', 'sans', 'l'],
  ['Optima', 'sans', 'l'], ['Didot', 'serif', 'l'], ['Baskerville', 'serif', 'l'], ['Hoefler Text', 'serif', 'l'],
  ['American Typewriter', 'serif', 'l'], ['Copperplate', 'serif', 'l'], ['Rockwell', 'serif', 'l'],
  ['Arial Black', 'sans', 'l'], ['Arial Narrow', 'sans', 'l'], ['Bahnschrift', 'sans', 'l'],
  ['Segoe Print', 'hand', 'l'], ['Segoe Script', 'hand', 'l'], ['Brush Script MT', 'hand', 'l'],
  ['Lucida Console', 'mono', 'l'], ['Menlo', 'mono', 'l'], ['Monaco', 'mono', 'l'], ['Marker Felt', 'hand', 'l'],
  ['Chalkboard', 'hand', 'l'], ['Noteworthy', 'hand', 'l'], ['Papyrus', 'display', 'l'], ['Sitka Text', 'serif', 'l'],
];

const CATEGORY_LABELS = { sans: 'Sans', serif: 'Serif', display: 'Display', hand: 'כתב יד', mono: 'Mono' };
export { CATEGORY_LABELS };

/**
 * @typedef {object} FontInfo
 * @property {string} key       unique key (source:family)
 * @property {string} family    display name
 * @property {string} css       CSS font-family name used for rendering
 * @property {'google'|'system'|'local'|'custom'} source
 * @property {string} category
 * @property {string[]} scripts  'hebrew' | 'latin'
 * @property {boolean} variable
 * @property {number[]} weights  [lo,hi] when variable, else list of weights
 * @property {boolean|number[]|number} italic
 */

export class FontRegistry {
  constructor() {
    /** @type {Map<string, FontInfo>} */
    this.fonts = new Map();
    this.matchCache = new Map(); // family|chars -> {alias, faces}
    this.matchInflight = new Map(); // family|chars -> Promise (shared by concurrent loads)
    this.fullLoaded = new Map(); // key -> Promise
    this.cssCache = new Map();
    this.fullReady = new Set();
    this.systemDetected = false;
    for (const e of catalog) {
      const info = {
        key: `google:${e.f}`,
        family: e.f,
        css: `TM ${e.f}`,
        source: 'google',
        category: e.c,
        scripts: e.s,
        variable: !!e.v,
        weights: e.w,
        italic: e.i || false,
        popularity: e.p ?? 999,
      };
      this.fonts.set(info.key, info);
    }
  }

  get(key) {
    return this.fonts.get(key);
  }

  list() {
    return [...this.fonts.values()];
  }

  /** Detect which common OS fonts exist on this machine (cheap, synchronous). */
  detectSystemFonts() {
    if (this.systemDetected) return;
    this.systemDetected = true;
    const c = createCanvas(10, 10);
    const ctx = ctx2d(c);
    const width = (font, s) => {
      ctx.font = font;
      return ctx.measureText(s).width;
    };
    const has = (name, sample) => {
      for (const fb of ['monospace', 'serif', 'sans-serif']) {
        const base = width(`40px ${fb}`, sample);
        const test = width(`40px "${name}", ${fb}`, sample);
        if (Math.abs(base - test) > 0.5) return true;
      }
      return false;
    };
    for (const [name, cat, scr] of SYSTEM_FONTS) {
      const scripts = [];
      if (scr.includes('h') && has(name, HEB_SAMPLE)) scripts.push('hebrew');
      if (scr.includes('l') && has(name, LAT_SAMPLE)) scripts.push('latin');
      if (!scripts.length) continue;
      const key = `system:${name}`;
      this.fonts.set(key, {
        key, family: name, css: name, source: 'system', category: cat, scripts,
        variable: false, weights: [300, 400, 600, 700, 900], italic: [400, 700], popularity: 50,
      });
    }
  }

  /** Adds fonts installed on this computer (Chrome/Edge, needs user permission). */
  async addLocalFonts() {
    if (!('queryLocalFonts' in window)) throw new Error('unsupported');
    const fonts = await window.queryLocalFonts();
    const groups = new Map();
    for (const f of fonts) {
      if (!groups.has(f.family)) groups.set(f.family, []);
      groups.get(f.family).push(f);
    }
    const c = createCanvas(10, 10);
    const ctx = ctx2d(c);
    let added = 0;
    for (const [family, faces] of groups) {
      const key = `local:${family}`;
      if (this.fonts.has(key) || this.fonts.has(`system:${family}`)) continue;
      const weights = new Set();
      const italics = new Set();
      for (const f of faces) {
        const wgt = styleToWeight(f.style);
        if (/italic|oblique/i.test(f.style)) italics.add(wgt);
        else weights.add(wgt);
      }
      if (!weights.size) weights.add(400);
      ctx.font = `40px "${family}", monospace`;
      const hw = ctx.measureText(HEB_SAMPLE).width;
      ctx.font = '40px monospace';
      const hb = ctx.measureText(HEB_SAMPLE).width;
      const scripts = ['latin'];
      if (Math.abs(hw - hb) > 0.5) scripts.unshift('hebrew');
      this.fonts.set(key, {
        key, family, css: family, source: 'local', category: guessCategory(family), scripts,
        variable: false, weights: [...weights].sort((a, b) => a - b),
        italic: italics.size ? [...italics].sort((a, b) => a - b) : false, popularity: 40,
      });
      added++;
    }
    return added;
  }

  /** Registers an uploaded font file. Returns the FontInfo. */
  async addCustomFont(file) {
    const buf = await file.arrayBuffer();
    const meta = parseFontMeta(buf) || {};
    const family = (meta.family || file.name.replace(/\.(ttf|otf|woff2?|ttc)$/i, '').replace(/[-_](regular|bold|light|medium|black|thin|italic|semibold|extrabold|extralight|heavy|book)$/gi, '')).trim() || 'Custom';
    const weight = meta.weight || styleToWeight(file.name);
    const italic = meta.italic ?? /italic|oblique/i.test(file.name);
    const key = `custom:${family}`;
    const css = `TMU ${family}`;
    const face = new FontFace(css, buf, { weight: String(weight), style: italic ? 'italic' : 'normal' });
    await face.load();
    document.fonts.add(face);
    let info = this.fonts.get(key);
    if (!info) {
      info = {
        key, family, css, source: 'custom', category: 'sans', scripts: [], variable: false,
        weights: [], italic: false, popularity: -1,
      };
      this.fonts.set(key, info);
    }
    if (italic) info.italic = [...new Set([...(Array.isArray(info.italic) ? info.italic : []), weight])].sort((a, b) => a - b);
    else info.weights = [...new Set([...info.weights, weight])].sort((a, b) => a - b);
    if (!info.weights.length) info.weights = [weight];
    // script coverage
    const c = createCanvas(10, 10);
    const ctx = ctx2d(c);
    const cover = (sample) => {
      ctx.font = `40px "${css}", monospace`;
      const a = ctx.measureText(sample).width;
      ctx.font = '40px monospace';
      return Math.abs(a - ctx.measureText(sample).width) > 0.5;
    };
    info.scripts = [cover(HEB_SAMPLE) && 'hebrew', cover(LAT_SAMPLE) && 'latin'].filter(Boolean);
    if (!info.scripts.length) info.scripts = ['latin'];
    return info;
  }

  /** Fonts able to render all scripts present in `text`. */
  candidatesFor(text) {
    const needH = /[\u0590-\u05FF]/.test(text);
    const needL = /[A-Za-z]/.test(text);
    return this.list().filter((f) => (!needH || f.scripts.includes('hebrew')) && (!needL || f.scripts.includes('latin')));
  }

  // ------------------------------------------------------------- loading

  async fetchCss(url) {
    if (this.cssCache.has(url)) return this.cssCache.get(url);
    const p = fetch(url, { mode: 'cors' }).then((r) => {
      if (!r.ok) throw new Error(`fonts css ${r.status}`);
      return r.text();
    });
    this.cssCache.set(url, p);
    p.catch(() => this.cssCache.delete(url));
    return p;
  }

  /**
   * Loads tiny Google Fonts subsets containing only the characters of `text` for
   * each family, under private alias names. Non-google fonts are used directly.
   * @returns {Promise<Map<string,{css:string, faces:{weight:number|number[], style:string}[]}>>}
   */
  async loadForMatching(infos, text, { italic = false, onProgress, charset = '' } = {}) {
    const need = [...new Set([...text.replace(/\s+/g, '')])];
    // Prefer a shared charset (e.g. all text found in the image) so later lines hit the cache.
    const shared = [...new Set([...charset.replace(/\s+/g, '')])];
    const sharedSet = new Set(shared);
    const useShared = shared.length && need.every((c) => sharedSet.has(c)) && shared.length <= 400;
    const chars = (useShared ? shared : need).sort().join('') || 'a';
    const out = new Map();
    const google = [];
    const waits = [];
    for (const info of infos) {
      if (info.source !== 'google') {
        out.set(info.key, { css: info.css, faces: facesOf(info, italic) });
        continue;
      }
      const ck = `${info.key}|${chars}|${italic ? 1 : 0}`;
      if (this.matchCache.has(ck)) out.set(info.key, this.matchCache.get(ck));
      else if (this.matchInflight.has(ck)) waits.push(this.matchInflight.get(ck).then((e) => { if (e) out.set(info.key, e); }));
      else google.push(info);
    }
    // register in-flight promises so concurrent callers (e.g. background preload) share the work
    const resolvers = new Map();
    for (const info of google) {
      const ck = `${info.key}|${chars}|${italic ? 1 : 0}`;
      this.matchInflight.set(ck, new Promise((res) => resolvers.set(info.key, res)));
    }
    const settle = (info, entry) => {
      const ck = `${info.key}|${chars}|${italic ? 1 : 0}`;
      this.matchInflight.delete(ck);
      resolvers.get(info.key)?.(entry || null);
    };
    const batches = [];
    for (let i = 0; i < google.length; i += 20) batches.push(google.slice(i, i + 20));
    let done = 0;
    const total = google.length || 1;
    const loadBatch = async (batch) => {
      let css;
      try {
        css = await this.fetchCss(`${GF_CSS}?${batch.map((f) => `family=${familyParam(f, italic)}`).join('&')}&text=${encodeURIComponent(chars)}&display=block`);
      } catch {
        // one bad family breaks the whole request -> retry one by one
        const parts = await Promise.all(batch.map((f) => this.fetchCss(`${GF_CSS}?family=${familyParam(f, italic)}&text=${encodeURIComponent(chars)}&display=block`).catch(() => '')));
        css = parts.join('\n');
      }
      const blocks = parseFontFaceCss(css);
      const byFamily = new Map();
      for (const b of blocks) {
        if (!byFamily.has(b.family)) byFamily.set(b.family, []);
        byFamily.get(b.family).push(b);
      }
      await Promise.all(batch.map(async (info) => {
        const bl = byFamily.get(info.family) || [];
        const alias = `TMm ${info.family} ${hash(chars)}`;
        const faces = [];
        await Promise.all(bl.map(async (b) => {
          try {
            const face = new FontFace(alias, `url(${b.url})`, { weight: b.weight, style: b.style });
            await withTimeout(face.load(), 15000);
            document.fonts.add(face);
            faces.push({ weight: parseWeight(b.weight), style: b.style });
          } catch { /* skip face */ }
        }));
        let entry = null;
        if (faces.length) {
          entry = { css: alias, faces };
          this.matchCache.set(`${info.key}|${chars}|${italic ? 1 : 0}`, entry);
          out.set(info.key, entry);
        }
        settle(info, entry);
        done++;
        onProgress?.(done / total);
      }));
    };
    // limited concurrency
    const queue = batches.slice();
    const workers = Array.from({ length: Math.min(4, queue.length) }, async () => {
      while (queue.length) {
        const batch = queue.shift();
        try {
          await loadBatch(batch);
        } finally {
          for (const info of batch) settle(info, this.matchCache.get(`${info.key}|${chars}|${italic ? 1 : 0}`));
        }
      }
    });
    await Promise.all([...workers, ...waits]);
    return out;
  }

  /** Makes the complete family (all characters) available under info.css. */
  ensureFull(info) {
    if (info.source !== 'google') return Promise.resolve();
    if (this.fullLoaded.has(info.key)) return this.fullLoaded.get(info.key);
    const p = (async () => {
      const css = await this.fetchCss(`${GF_CSS}?family=${familyParam(info, !!info.italic)}&display=block`);
      for (const b of parseFontFaceCss(css)) {
        const desc = { weight: b.weight, style: b.style };
        if (b.unicodeRange) desc.unicodeRange = b.unicodeRange;
        document.fonts.add(new FontFace(info.css, `url(${b.url})`, desc));
      }
    })();
    this.fullLoaded.set(info.key, p);
    p.then(() => this.fullReady.add(info.key), () => this.fullLoaded.delete(info.key));
    return p;
  }

  isFull(info) {
    return info.source !== 'google' || this.fullReady.has(info.key);
  }

  /** Ensures the glyphs needed for `text` in the given face are loaded. */
  async ensureText(info, weight, italic, text) {
    await this.ensureFull(info);
    const spec = `${italic ? 'italic ' : ''}${Math.round(weight)} 40px "${info.css}"`;
    const sample = text && text.trim() ? text : 'A';
    if (!document.fonts.check(spec, sample)) await withTimeout(document.fonts.load(spec, sample), 15000).catch(() => {});
  }
}

export function fontSpec(css, weight, italic, size) {
  return `${italic ? 'italic ' : ''}${Math.round(weight)} ${(+size).toFixed(3)}px "${css}", "Noto Sans Hebrew", sans-serif`;
}

/** Weights to try for a font (coarse search). */
export function coarseWeights(info, faces) {
  if (faces && faces.length && !info.variable) {
    return [...new Set(faces.filter((f) => f.style === 'normal').map((f) => (Array.isArray(f.weight) ? f.weight[0] : f.weight)))].sort((a, b) => a - b);
  }
  if (info.variable) {
    const [lo, hi] = info.weights;
    const pts = [lo, 300, 400, 500, 600, 700, 800, 900, hi].filter((x) => x >= lo && x <= hi);
    return [...new Set(pts)].sort((a, b) => a - b);
  }
  return info.weights.slice();
}

function facesOf(info, italic) {
  const faces = [];
  if (info.variable) {
    faces.push({ weight: info.weights.slice(), style: 'normal' });
    if (italic && info.italic) faces.push({ weight: info.weights.slice(), style: 'italic' });
  } else {
    for (const w of info.weights) faces.push({ weight: w, style: 'normal' });
    if (italic && Array.isArray(info.italic)) for (const w of info.italic) faces.push({ weight: w, style: 'italic' });
  }
  return faces;
}

function familyParam(info, italic) {
  const name = encodeURIComponent(info.family).replace(/%20/g, '+');
  const wantItalic = italic && info.italic;
  if (info.variable) {
    const [lo, hi] = info.weights;
    const r = lo === hi ? `${lo}` : `${lo}..${hi}`;
    return wantItalic ? `${name}:ital,wght@0,${r};1,${r}` : `${name}:wght@${r}`;
  }
  const ws = info.weights;
  const iws = wantItalic ? (Array.isArray(info.italic) ? info.italic : ws) : [];
  if (ws.length === 1 && ws[0] === 400 && !iws.length) return name;
  const tuples = [...ws.map((w) => `0,${w}`), ...iws.map((w) => `1,${w}`)];
  return `${name}:ital,wght@${tuples.join(';')}`;
}

export function parseFontFaceCss(css) {
  const out = [];
  const re = /@font-face\s*{([^}]*)}/g;
  let m;
  while ((m = re.exec(css))) {
    const body = m[1];
    const get = (prop) => {
      const mm = new RegExp(`${prop}\\s*:\\s*([^;]+);`).exec(body);
      return mm ? mm[1].trim() : '';
    };
    const fam = get('font-family').replace(/^['"]|['"]$/g, '');
    const url = /url\(([^)]+)\)/.exec(body)?.[1]?.replace(/^['"]|['"]$/g, '');
    if (!fam || !url) continue;
    out.push({
      family: fam,
      style: get('font-style') || 'normal',
      weight: get('font-weight') || '400',
      url,
      unicodeRange: get('unicode-range'),
    });
  }
  return out;
}

function parseWeight(w) {
  const parts = String(w).trim().split(/\s+/).map(Number);
  return parts.length > 1 ? parts : parts[0];
}

const hash = (s) => {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
};

const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

export function styleToWeight(style = '') {
  const s = style.toLowerCase().replace(/[\s_-]/g, '');
  if (/hairline|thin/.test(s)) return 100;
  if (/extralight|ultralight/.test(s)) return 200;
  if (/light/.test(s)) return 300;
  if (/semibold|demibold|demi/.test(s)) return 600;
  if (/extrabold|ultrabold/.test(s)) return 800;
  if (/black|heavy/.test(s)) return 900;
  if (/bold/.test(s)) return 700;
  if (/medium/.test(s)) return 500;
  return 400;
}

function guessCategory(name) {
  const n = name.toLowerCase();
  if (/mono|code|courier|console/.test(n)) return 'mono';
  if (/serif|times|roman|garamond|david|frank|georgia|book|antiqua|bodoni|caslon|baskerville|peninim/.test(n) && !/sans/.test(n)) return 'serif';
  if (/script|hand|brush|marker|yad|comic/.test(n)) return 'hand';
  return 'sans';
}

/** Minimal sfnt (TTF/OTF) parser: family name, weight class, italic flag. */
export function parseFontMeta(buf) {
  try {
    const dv = new DataView(buf);
    const tag = dv.getUint32(0);
    if (tag !== 0x00010000 && tag !== 0x4f54544f && tag !== 0x74727565) return null; // only raw sfnt
    const numTables = dv.getUint16(4);
    const tables = {};
    for (let i = 0; i < numTables; i++) {
      const off = 12 + i * 16;
      const t = String.fromCharCode(dv.getUint8(off), dv.getUint8(off + 1), dv.getUint8(off + 2), dv.getUint8(off + 3));
      tables[t] = { offset: dv.getUint32(off + 8), length: dv.getUint32(off + 12) };
    }
    const meta = {};
    if (tables['OS/2']) {
      const o = tables['OS/2'].offset;
      meta.weight = dv.getUint16(o + 4);
      const fsSelection = dv.getUint16(o + 62);
      meta.italic = !!(fsSelection & 1);
    }
    if (tables.name) {
      const o = tables.name.offset;
      const count = dv.getUint16(o + 2);
      const strOff = o + dv.getUint16(o + 4);
      const names = {};
      for (let i = 0; i < count; i++) {
        const r = o + 6 + i * 12;
        const platform = dv.getUint16(r);
        const nameId = dv.getUint16(r + 6);
        const len = dv.getUint16(r + 8);
        const off = dv.getUint16(r + 10);
        if (nameId !== 1 && nameId !== 16) continue;
        let s = '';
        if (platform === 3 || platform === 0) {
          for (let j = 0; j < len; j += 2) s += String.fromCharCode(dv.getUint16(strOff + off + j));
        } else {
          for (let j = 0; j < len; j++) s += String.fromCharCode(dv.getUint8(strOff + off + j));
        }
        if (!names[nameId] || platform === 3) names[nameId] = s;
      }
      meta.family = names[16] || names[1];
    }
    return meta;
  } catch {
    return null;
  }
}
