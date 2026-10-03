// Application controller: wires the document, viewer, panel and processing pipeline.

import { T } from './strings.js';
import { h, icon, Toasts, download } from './ui.js';
import { Viewer } from './viewer.js';
import { Doc, defaultLayer, makePatch, newId, cloneLayer } from './doc.js';
import { Panel } from './panel.js';
import { runInpaint } from './inpaintClient.js';
import { makeSampleImage } from './sample.js';
import { FontRegistry, fontSpec } from '../core/fonts.js';
import { analyzeText } from '../core/analysis.js';
import { matchFont, placeText, fitLayer, graphemeCount } from '../core/matcher.js';
import { renderLayer, layerQuad, pointInQuad, detectDirection } from '../core/render.js';
import { createCanvas, ctx2d, rgbToHex, clamp, dilate, median, connectedComponents } from '../core/image.js';
import { recognize, setOcrProgressHandler, PSM } from '../core/ocr.js';

const STAGE_LABEL = { fonts: T.stageFonts, compare: T.stageCompare, refine: T.stageRefine, done: T.stageFit };

export class App {
  constructor(root) {
    this.root = root;
    this.registry = new FontRegistry();
    this.doc = null;
    this.tool = 'select';
    this.granularity = 'line';
    this.selectedId = null;
    this.hoverItem = null;
    this.hoverLayerId = null;
    this.busy = null;
    this.renderCache = new Map();
    this.fontLoading = new Set();
    this.analysisStore = new Map();
    this.brushSize = 24;
    this.jobSeq = 0;
    this.buildDom();
    this.viewer = new Viewer(this.canvas, this);
    this.panel = new Panel(this.panelEl, this);
    this.bindGlobal();
    this.panel.render();
    this.updateToolbar();
    setTimeout(() => {
      this.registry.detectSystemFonts();
      this.panel.render();
    }, 50);
  }

  // ------------------------------------------------------------------ DOM

  buildDom() {
    const btn = (name, title, onClick, extra = {}) => h('button', { class: 'tb', title, 'aria-label': title, onClick, ...extra }, icon(name));
    this.fileInput = h('input', { type: 'file', accept: 'image/*', hidden: true, onChange: (e) => this.loadFile(e.target.files[0]) });
    this.fontInput = h('input', { type: 'file', accept: '.ttf,.otf,.woff,.woff2', multiple: true, hidden: true, onChange: (e) => this.uploadFonts(e.target.files) });
    this.toolBtns = {
      select: btn('select', T.toolSelect, () => this.setTool('select')),
      area: btn('area', T.toolArea, () => this.setTool('area')),
      heal: btn('heal', T.toolHeal, () => this.setTool('heal')),
      hand: btn('hand', T.toolHand, () => this.setTool('hand')),
    };
    this.undoBtn = btn('undo', T.undo, () => this.undo());
    this.redoBtn = btn('redo', T.redo, () => this.redo());
    const compareBtn = btn('compare', T.compare, null);
    const setCompare = (v) => {
      this.viewer.compare = v && !!this.doc;
      compareBtn.classList.toggle('on', this.viewer.compare);
      this.viewer.requestDraw();
    };
    compareBtn.addEventListener('pointerdown', () => setCompare(true));
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => compareBtn.addEventListener(ev, () => setCompare(false)));
    this.setCompare = setCompare;
    this.zoomLabel = h('button', { class: 'zoom-label', title: '100%', onClick: () => this.viewer.setZoom(1) }, '100%');
    this.exportMenu = h('div', { class: 'menu', hidden: true },
      h('button', { onClick: () => this.exportImage('image/png') }, icon('download'), T.exportPng),
      h('button', { onClick: () => this.exportImage('image/jpeg') }, icon('download'), T.exportJpg),
      h('button', { onClick: () => this.copyImage() }, icon('copy'), T.copyImage),
    );
    this.exportBtn = h('button', { class: 'primary export-btn', onClick: (e) => { e.stopPropagation(); this.exportMenu.hidden = !this.exportMenu.hidden; } }, icon('download'), h('span', {}, T.export));
    document.addEventListener('click', () => { this.exportMenu.hidden = true; });

    const topbar = h('header', { class: 'topbar' },
      h('div', { class: 'brand' },
        h('div', { class: 'logo', 'aria-hidden': 'true' }, 'Aa'),
        h('div', { class: 'brand-text' }, h('b', {}, T.appName), h('small', {}, T.tagline)),
      ),
      h('div', { class: 'toolbar', role: 'toolbar' },
        h('div', { class: 'tb-group' }, btn('open', T.open, () => this.fileInput.click())),
        h('div', { class: 'tb-group' }, this.undoBtn, this.redoBtn),
        h('div', { class: 'tb-group tools' }, Object.values(this.toolBtns)),
        h('div', { class: 'tb-group' }, compareBtn),
        h('div', { class: 'tb-group zoom' },
          btn('zoomOut', T.zoomOut, () => this.viewer.zoomAt(1 / 1.25)),
          this.zoomLabel,
          btn('zoomIn', T.zoomIn, () => this.viewer.zoomAt(1.25)),
          btn('fit', T.fit, () => this.viewer.fit())),
      ),
      h('div', { class: 'actions' }, h('div', { class: 'menu-wrap' }, this.exportBtn, this.exportMenu)),
    );

    this.canvas = h('canvas', { class: 'view', 'aria-label': 'canvas' });
    this.dropzone = h('div', { class: 'dropzone', onClick: () => this.fileInput.click() },
      h('div', { class: 'drop-card' },
        h('div', { class: 'drop-icon' }, icon('image', 40)),
        h('h2', {}, T.dropTitle),
        h('p', {}, T.dropSub),
        h('div', { class: 'drop-actions' },
          h('button', { class: 'primary', onClick: (e) => { e.stopPropagation(); this.fileInput.click(); } }, icon('upload'), T.open),
          h('button', { class: 'ghost', onClick: (e) => { e.stopPropagation(); this.loadSample(); } }, icon('sparkles'), T.sample)),
        h('p', { class: 'privacy' }, T.privacy),
      ));
    this.hintEl = h('div', { class: 'stage-hint', hidden: true });
    this.toastRoot = h('div', { class: 'toasts' });
    this.stage = h('section', { class: 'stage' }, this.canvas, this.dropzone, this.hintEl, this.toastRoot);
    this.panelEl = h('aside', { class: 'panel', 'aria-label': 'panel' });
    this.root.append(h('div', { class: 'app' }, topbar, h('div', { class: 'main' }, this.panelEl, this.stage), this.fileInput, this.fontInput));
    this.toasts = new Toasts(this.toastRoot);

    // drag & drop
    this.stage.addEventListener('dragover', (e) => { e.preventDefault(); this.stage.classList.add('drag'); });
    this.stage.addEventListener('dragleave', () => this.stage.classList.remove('drag'));
    this.stage.addEventListener('drop', (e) => {
      e.preventDefault();
      this.stage.classList.remove('drag');
      const f = [...(e.dataTransfer?.files || [])].find((x) => x.type.startsWith('image/'));
      const fonts = [...(e.dataTransfer?.files || [])].filter((x) => /\.(ttf|otf|woff2?)$/i.test(x.name));
      if (f) this.loadFile(f);
      else if (fonts.length) this.uploadFonts(fonts);
    });
  }

  bindGlobal() {
    window.addEventListener('paste', (e) => {
      const item = [...(e.clipboardData?.items || [])].find((i) => i.type.startsWith('image/'));
      if (item) {
        e.preventDefault();
        this.loadFile(item.getAsFile());
      }
    });
    window.addEventListener('keydown', (e) => this.onKey(e, true));
    window.addEventListener('keyup', (e) => this.onKey(e, false));
    window.addEventListener('beforeunload', (e) => {
      if (this.doc && this.doc.layers.length) {
        e.preventDefault();
        e.returnValue = '';
      }
    });
  }

  onKey(e, down) {
    const tag = (e.target?.tagName || '').toLowerCase();
    const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || e.target?.isContentEditable;
    const mod = e.ctrlKey || e.metaKey;
    if (!down) {
      if (e.code === 'Space') { this.viewer.spaceDown = false; this.canvas.style.cursor = ''; }
      if (e.code === 'KeyC' && !typing) this.setCompare(false);
      return;
    }
    if (typing) {
      if (e.key === 'Escape') e.target.blur();
      return;
    }
    if (mod && e.code === 'KeyZ') { e.preventDefault(); if (e.shiftKey) this.redo(); else this.undo(); return; }
    if (mod && e.code === 'KeyY') { e.preventDefault(); this.redo(); return; }
    if (mod && (e.code === 'Digit0' || e.code === 'Numpad0')) { e.preventDefault(); this.viewer.fit(); return; }
    if (mod && (e.code === 'Digit1' || e.code === 'Numpad1')) { e.preventDefault(); this.viewer.setZoom(1); return; }
    if (mod && e.code === 'KeyS') { e.preventDefault(); this.exportImage('image/png'); return; }
    if (mod && e.code === 'KeyO') { e.preventDefault(); this.fileInput.click(); return; }
    if (mod && (e.key === '=' || e.key === '+')) { e.preventDefault(); this.viewer.zoomAt(1.25); return; }
    if (mod && e.key === '-') { e.preventDefault(); this.viewer.zoomAt(0.8); return; }
    if (mod) return;
    switch (e.code) {
      case 'Space': this.viewer.spaceDown = true; this.canvas.style.cursor = 'grab'; e.preventDefault(); break;
      case 'KeyV': this.setTool('select'); break;
      case 'KeyR': this.setTool('area'); break;
      case 'KeyB': this.setTool('heal'); break;
      case 'KeyH': this.setTool('hand'); break;
      case 'KeyC': if (!e.repeat) this.setCompare(true); break;
      case 'Escape': this.cancelGesture(); this.select(null); break;
      case 'Delete': case 'Backspace': if (this.selectedId) { e.preventDefault(); this.deleteLayer(this.selectedId); } break;
      case 'BracketLeft': this.setBrush(this.brushSize / 1.2); break;
      case 'BracketRight': this.setBrush(this.brushSize * 1.2); break;
      case 'ArrowLeft': case 'ArrowRight': case 'ArrowUp': case 'ArrowDown': {
        const L = this.selectedLayer();
        if (!L) return;
        e.preventDefault();
        const d = e.shiftKey ? 10 : 1;
        const dx = e.code === 'ArrowLeft' ? -d : e.code === 'ArrowRight' ? d : 0;
        const dy = e.code === 'ArrowUp' ? -d : e.code === 'ArrowDown' ? d : 0;
        this.updateLayer(L.id, { x: L.x + dx, y: L.y + dy }, { commit: 'debounce' });
        break;
      }
      default:
    }
  }

  // ------------------------------------------------------------------ loading

  async loadFile(file) {
    if (!file) return;
    try {
      let bmp;
      try {
        bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
      } catch {
        bmp = await new Promise((res, rej) => {
          const img = new Image();
          img.onload = () => res(img);
          img.onerror = rej;
          img.src = URL.createObjectURL(file);
        });
      }
      const c = createCanvas(bmp.width, bmp.height);
      ctx2d(c).drawImage(bmp, 0, 0);
      this.setDocument(c, (file.name || 'image').replace(/\.[^.]+$/, ''));
    } catch (e) {
      console.error(e);
      this.toasts.show(T.loadFailed, { kind: 'error' });
    } finally {
      this.fileInput.value = '';
    }
  }

  async loadSample() {
    const c = await makeSampleImage(this.registry);
    this.setDocument(c, 'sample');
  }

  setDocument(canvas, name) {
    this.doc = new Doc(canvas, name);
    this.selectedId = null;
    this.renderCache.clear();
    this.analysisStore.clear();
    this.dropzone.hidden = true;
    this.root.querySelector('.app').classList.add('has-doc');
    this.viewer.setDoc(this.doc);
    this.panel.render();
    this.updateToolbar();
    if (canvas.width * canvas.height > 16e6) this.toasts.show(T.bigImage);
    this.runOcr();
  }

  // ------------------------------------------------------------------ OCR

  async runOcr() {
    const doc = this.doc;
    if (!doc) return;
    const maxSide = Math.max(doc.width, doc.height);
    let s = 1;
    if (maxSide > 2600) s = 2600 / maxSide;
    else if (maxSide < 1100) s = Math.min(2.5, 1500 / maxSide);
    const c = createCanvas(Math.round(doc.width * s), Math.round(doc.height * s));
    const cx = ctx2d(c);
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(doc.original, 0, 0, c.width, c.height);
    doc.ocrStatus = 'running';
    this.panel.render();
    const prog = this.toasts.progress(T.ocrLoading);
    let run = 0;
    let runs = 1;
    setOcrProgressHandler((m) => {
      if (m.status === 'recognizing text') prog.set((run + m.progress) / runs, T.ocrRunning);
      else prog.set(null, T.ocrLoading);
    });
    try {
      const res = await recognize(c, { langs: ['heb', 'eng'], psm: PSM.AUTO, scale: s, onRun: (i, n) => { run = i; runs = n; } });
      if (this.doc !== doc) return;
      doc.ocr = res;
      doc.ocrStatus = 'done';
      doc.charset = [...new Set([...res.lines.map((l) => l.text).join('')])].join('');
      this.toasts.show(T.ocrDone(res.lines.length));
      this.preloadFonts();
    } catch (e) {
      console.error(e);
      doc.ocrStatus = 'failed';
      this.toasts.show(T.ocrFailed, { kind: 'error' });
    } finally {
      prog.done();
      setOcrProgressHandler(null);
      this.panel.render();
      this.viewer.requestDraw();
    }
  }

  /** Loads font subsets for all text in the image in the background (first click is fast). */
  preloadFonts() {
    const doc = this.doc;
    if (!doc?.charset) return;
    const all = this.registry.list();
    const heb = /[\u0590-\u05FF]/.test(doc.charset);
    const lat = /[A-Za-z]/.test(doc.charset);
    const set = all.filter((f) => f.source === 'google' && ((heb && f.scripts.includes('hebrew')) || (lat && (f.popularity ?? 999) <= 110)));
    const run = () => this.registry.loadForMatching(set, doc.charset, { charset: doc.charset }).catch(() => {});
    if ('requestIdleCallback' in window) requestIdleCallback(run, { timeout: 1500 });
    else setTimeout(run, 300);
  }

  /** OCR items for the current selection granularity (minus already edited ones). */
  items(kind = this.granularity) {
    const ocr = this.doc?.ocr;
    if (!ocr) return [];
    let out = [];
    if (kind === 'word') {
      for (const line of ocr.lines) {
        line.words.forEach((w, i) => out.push({ kind: 'word', id: `${line.id}:${i}`, box: w.bbox, text: w.text, line, angle: line.angle }));
      }
    } else if (kind === 'para') {
      for (const p of ocr.paragraphs) {
        const lines = p.lines;
        const box = lines.reduce((b, l) => ({ x0: Math.min(b.x0, l.bbox.x0), y0: Math.min(b.y0, l.bbox.y0), x1: Math.max(b.x1, l.bbox.x1), y1: Math.max(b.y1, l.bbox.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
        out.push({ kind: lines.length > 1 ? 'para' : 'line', id: p.id, box, text: lines.map((l) => l.text).join('\n'), lines, line: lines[0], angle: median(lines.map((l) => l.angle)) });
      }
    } else {
      for (const line of ocr.lines) out.push({ kind: 'line', id: line.id, box: line.bbox, text: line.text, line, angle: line.angle });
    }
    // hide items already covered by an edited layer
    const covered = this.doc.layers.map((l) => l.sourceBox).filter(Boolean);
    out = out.filter((it) => !covered.some((b) => overlapFrac(it.box, b) > 0.5));
    return out;
  }

  // ------------------------------------------------------------------ tools & pointer

  setTool(t) {
    this.tool = t;
    this.cancelGesture();
    this.updateToolbar();
    this.updateHint();
    this.panel.render();
    this.viewer.requestDraw();
  }

  setBrush(v) {
    this.brushSize = clamp(Math.round(v), 2, 400);
    this.panel.syncBrush?.();
    this.viewer.requestDraw();
  }

  updateHint() {
    const msg = !this.doc ? '' : this.tool === 'area' ? T.areaHint : this.tool === 'heal' ? T.healHint : '';
    this.hintEl.hidden = !msg;
    this.hintEl.textContent = msg;
  }

  updateToolbar() {
    for (const [k, b] of Object.entries(this.toolBtns)) {
      b.classList.toggle('on', this.tool === k);
      b.disabled = !this.doc;
    }
    for (const b of this.root.querySelectorAll('.tb-group.zoom .tb, .zoom-label, .tb[aria-label="' + T.compare + '"]')) b.disabled = !this.doc;
    this.undoBtn.disabled = !this.doc?.history.canUndo;
    this.redoBtn.disabled = !this.doc?.history.canRedo;
    this.exportBtn.disabled = !this.doc;
    this.zoomLabel.textContent = `${Math.round((this.viewer?.scale || 1) * 100)}%`;
    this.canvas.dataset.tool = this.tool;
  }

  onViewChange() {
    this.zoomLabel.textContent = `${Math.round(this.viewer.scale * 100)}%`;
  }

  hitLayer(p) {
    if (!this.doc) return null;
    for (let i = this.doc.layers.length - 1; i >= 0; i--) {
      const L = this.doc.layers[i];
      if (!L.visible || !L.text) continue;
      const q = layerQuad(L, this.fontInfo(L).css);
      if (pointInQuad(q, p.x, p.y)) return L;
    }
    return null;
  }

  hitItem(p) {
    const its = this.items();
    let best = null;
    for (const it of its) {
      const b = it.box;
      const pad = Math.max(2, (b.y1 - b.y0) * 0.08);
      if (p.x >= b.x0 - pad && p.x <= b.x1 + pad && p.y >= b.y0 - pad && p.y <= b.y1 + pad) {
        const area = (b.x1 - b.x0) * (b.y1 - b.y0);
        if (!best || area < best.area) best = { it, area };
      }
    }
    return best?.it || null;
  }

  onHover(p) {
    if (!p || !this.doc) {
      this.hoverItem = null;
      this.hoverLayerId = null;
      return;
    }
    let cursor = '';
    this.hoverItem = null;
    this.hoverLayerId = null;
    if (this.tool === 'select') {
      const L = this.hitLayer(p);
      if (L) {
        this.hoverLayerId = L.id;
        cursor = L.id === this.selectedId ? 'move' : 'pointer';
      } else if (!this.busy) {
        this.hoverItem = this.hitItem(p);
        if (this.hoverItem) cursor = 'pointer';
      }
    } else if (this.tool === 'area') cursor = 'crosshair';
    else if (this.tool === 'heal') cursor = 'none';
    else if (this.tool === 'hand') cursor = 'grab';
    this.canvas.style.cursor = this.viewer.spaceDown ? 'grab' : cursor;
  }

  onPointerDown(p, e) {
    if (!this.doc) return;
    if (this.tool === 'select') {
      const L = this.hitLayer(p);
      if (L) {
        if (L.id !== this.selectedId) this.select(L.id);
        this.drag = { id: L.id, sx: p.x, sy: p.y, x: L.x, y: L.y, moved: false };
        return;
      }
      const it = this.hitItem(p);
      if (it && !this.busy) {
        this.editItem(it);
        return;
      }
      this.select(null);
    } else if (this.tool === 'area') {
      this.areaDrag = { x0: p.x, y0: p.y, x1: p.x, y1: p.y };
    } else if (this.tool === 'heal') {
      this.stroke = { pts: [p], r: this.brushSize / 2 };
    }
    void e;
  }

  onPointerDrag(p) {
    if (this.drag) {
      const L = this.doc.getLayer(this.drag.id);
      if (!L) return;
      const dx = p.x - this.drag.sx;
      const dy = p.y - this.drag.sy;
      if (Math.hypot(dx, dy) * this.viewer.scale > 2) this.drag.moved = true;
      if (this.drag.moved) {
        L.x = this.drag.x + dx;
        L.y = this.drag.y + dy;
        this.panel.sync();
      }
    } else if (this.areaDrag) {
      this.areaDrag.x1 = p.x;
      this.areaDrag.y1 = p.y;
    } else if (this.stroke) {
      const last = this.stroke.pts[this.stroke.pts.length - 1];
      if (Math.hypot(p.x - last.x, p.y - last.y) > this.stroke.r * 0.25) this.stroke.pts.push(p);
    }
    this.onHover(p);
  }

  onPointerUp(p) {
    if (this.drag) {
      if (this.drag.moved) this.commit();
      this.drag = null;
    } else if (this.areaDrag) {
      const a = this.areaDrag;
      this.areaDrag = null;
      const r = { x0: Math.max(0, Math.min(a.x0, a.x1)), y0: Math.max(0, Math.min(a.y0, a.y1)), x1: Math.min(this.doc.width, Math.max(a.x0, a.x1)), y1: Math.min(this.doc.height, Math.max(a.y0, a.y1)) };
      if ((r.x1 - r.x0) * this.viewer.scale > 6 && (r.y1 - r.y0) * this.viewer.scale > 6) {
        this.setTool('select');
        this.editArea(r);
      }
    } else if (this.stroke) {
      const s = this.stroke;
      this.stroke = null;
      this.heal(s);
    }
    this.onHover(p);
  }

  onDoubleClick(p) {
    const L = this.tool === 'select' && this.hitLayer(p);
    if (L) {
      this.select(L.id);
      this.panel.focusText();
    }
  }

  cancelGesture() {
    this.drag = null;
    this.areaDrag = null;
    this.stroke = null;
    this.viewer?.requestDraw();
  }

  onCancelGesture() {
    this.cancelGesture();
  }

  // ------------------------------------------------------------------ drawing

  drawLayers(ctx) {
    for (const L of this.doc.layers) {
      if (!L.visible || !L.text) continue;
      const r = this.layerRender(L);
      if (!r) continue;
      ctx.globalAlpha = clamp(L.opacity ?? 1, 0, 1);
      ctx.drawImage(r.canvas, r.x, r.y);
      ctx.globalAlpha = 1;
    }
  }

  drawOverlay(ctx, v) {
    const doc = this.doc;
    const S = (x, y) => v.toScreen(x, y);
    const rect = (b) => {
      const a = S(b.x0, b.y0);
      const c = S(b.x1, b.y1);
      return [a.x, a.y, c.x - a.x, c.y - a.y];
    };
    // OCR boxes
    if (this.tool === 'select' && !this.drag) {
      ctx.save();
      for (const it of this.items()) {
        const [x, y, w, hh] = rect(it.box);
        const pad = 3;
        const hover = this.hoverItem && this.hoverItem.id === it.id;
        ctx.beginPath();
        roundRect(ctx, x - pad, y - pad, w + pad * 2, hh + pad * 2, 4);
        if (hover) {
          ctx.fillStyle = 'rgba(56, 214, 255, 0.16)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(56, 214, 255, 1)';
          ctx.lineWidth = 1.5;
          ctx.setLineDash([]);
        } else {
          ctx.strokeStyle = 'rgba(56, 214, 255, 0.55)';
          ctx.lineWidth = 1;
          ctx.setLineDash([4, 3]);
        }
        ctx.stroke();
      }
      ctx.restore();
    }
    // busy item: marching ants
    if (this.busy?.box) {
      const [x, y, w, hh] = rect(this.busy.box);
      ctx.save();
      ctx.strokeStyle = '#a78bfa';
      ctx.lineWidth = 2;
      ctx.setLineDash([6, 4]);
      ctx.lineDashOffset = -(performance.now() / 40) % 10;
      ctx.beginPath();
      roundRect(ctx, x - 4, y - 4, w + 8, hh + 8, 5);
      ctx.stroke();
      ctx.restore();
      v.requestDraw();
    }
    // layers: hover + selection
    for (const L of doc.layers) {
      if (!L.visible || !L.text) continue;
      const sel = L.id === this.selectedId;
      if (!sel && L.id !== this.hoverLayerId) continue;
      const q = layerQuad(L, this.fontInfo(L).css).map((p) => S(p.x, p.y));
      ctx.save();
      ctx.beginPath();
      q.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
      ctx.closePath();
      ctx.strokeStyle = sel ? '#8b5cf6' : 'rgba(139, 92, 246, 0.6)';
      ctx.lineWidth = sel ? 1.5 : 1;
      ctx.stroke();
      if (sel) {
        ctx.fillStyle = '#fff';
        ctx.strokeStyle = '#8b5cf6';
        for (const p of q) {
          ctx.beginPath();
          ctx.rect(p.x - 3.5, p.y - 3.5, 7, 7);
          ctx.fill();
          ctx.stroke();
        }
      }
      ctx.restore();
    }
    // area drag
    if (this.areaDrag) {
      const a = this.areaDrag;
      const [x, y, w, hh] = rect({ x0: Math.min(a.x0, a.x1), y0: Math.min(a.y0, a.y1), x1: Math.max(a.x0, a.x1), y1: Math.max(a.y0, a.y1) });
      ctx.save();
      ctx.fillStyle = 'rgba(139, 92, 246, 0.12)';
      ctx.fillRect(x, y, w, hh);
      ctx.strokeStyle = '#a78bfa';
      ctx.setLineDash([5, 4]);
      ctx.strokeRect(x, y, w, hh);
      ctx.restore();
    }
    // heal stroke & brush cursor
    if (this.stroke) {
      ctx.save();
      ctx.strokeStyle = 'rgba(255, 80, 120, 0.45)';
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.lineWidth = this.stroke.r * 2 * v.scale;
      ctx.beginPath();
      this.stroke.pts.forEach((p, i) => {
        const s = S(p.x, p.y);
        if (i) ctx.lineTo(s.x, s.y);
        else ctx.moveTo(s.x, s.y);
      });
      if (this.stroke.pts.length === 1) {
        const s = S(this.stroke.pts[0].x, this.stroke.pts[0].y);
        ctx.lineTo(s.x + 0.01, s.y);
      }
      ctx.stroke();
      ctx.restore();
    }
    if (this.tool === 'heal' && v.pointer) {
      ctx.save();
      ctx.strokeStyle = '#fff';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.arc(v.pointer.x, v.pointer.y, Math.max(2, (this.brushSize / 2) * v.scale), 0, Math.PI * 2);
      ctx.stroke();
      ctx.strokeStyle = 'rgba(0,0,0,0.6)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.arc(v.pointer.x, v.pointer.y, Math.max(2, (this.brushSize / 2) * v.scale) + 1.5, 0, Math.PI * 2);
      ctx.stroke();
      ctx.restore();
    }
  }

  // ------------------------------------------------------------------ layers

  fontInfo(L) {
    return this.registry.get(L.fontKey) || this.registry.get('google:Heebo');
  }

  fontReady(info, L) {
    if (!this.registry.isFull(info)) return false;
    return document.fonts.check(fontSpec(info.css, L.weight, L.italic, 40), L.text || 'a');
  }

  ensureFont(info, L) {
    const k = `${info.key}|${L.weight}|${L.italic}|${L.text}`;
    if (this.fontLoading.has(k)) return;
    this.fontLoading.add(k);
    this.registry.ensureText(info, L.weight, L.italic, L.text)
      .catch(() => {})
      .finally(() => {
        this.fontLoading.delete(k);
        this.viewer.requestDraw();
      });
  }

  layerRender(L) {
    const info = this.fontInfo(L);
    const cached = this.renderCache.get(L.id);
    if (!this.fontReady(info, L)) {
      this.ensureFont(info, L);
      return cached?.result || null;
    }
    const key = JSON.stringify([info.css, L.text, L.weight, L.italic, L.slant, L.size, L.letterSpacing, L.lineHeight, L.scaleX, L.color, L.align, L.direction, L.x, L.y, L.rotation, L.blur, L.stroke, L.shadow]);
    if (cached && cached.key === key) return cached.result;
    const result = renderLayer(L, info.css);
    this.renderCache.set(L.id, { key, result });
    return result;
  }

  selectedLayer() {
    return this.selectedId ? this.doc?.getLayer(this.selectedId) : null;
  }

  select(id) {
    if (this.selectedId === id) return;
    this.selectedId = id;
    this.panel.render();
    this.viewer.requestDraw();
  }

  commit() {
    if (!this.doc) return;
    clearTimeout(this.commitTimer);
    this.doc.history.commit();
    this.updateToolbar();
  }

  /** @param {'debounce'|boolean} commit */
  updateLayer(id, changes, { commit = true } = {}) {
    const L = this.doc?.getLayer(id);
    if (!L) return;
    Object.assign(L, changes);
    if (changes.text !== undefined && changes.direction === undefined && L.direction !== 'rtl' && L.direction !== 'ltr') L.direction = 'auto';
    this.viewer.requestDraw();
    if (commit === 'debounce') {
      clearTimeout(this.commitTimer);
      this.commitTimer = setTimeout(() => this.commit(), 600);
    } else if (commit) this.commit();
    this.panel.sync();
  }

  deleteLayer(id) {
    const L = this.doc?.getLayer(id);
    if (!L) return;
    if (L.patchId) this.doc.removePatch(L.patchId);
    this.doc.layers = this.doc.layers.filter((l) => l.id !== id);
    if (this.selectedId === id) this.selectedId = null;
    this.commit();
    this.panel.render();
    this.viewer.requestDraw();
  }

  duplicateLayer(id) {
    const L = this.doc?.getLayer(id);
    if (!L) return;
    const c = cloneLayer(L);
    c.id = newId('L');
    c.patchId = null;
    c.sourceBox = null;
    const off = Math.max(8, L.size * 0.6);
    c.x += off * 0.3;
    c.y += off;
    this.doc.layers.push(c);
    this.commit();
    this.selectedId = c.id;
    this.panel.render();
    this.viewer.requestDraw();
  }

  undo() {
    if (!this.doc?.history.undo()) return;
    this.afterHistory();
  }

  redo() {
    if (!this.doc?.history.redo()) return;
    this.afterHistory();
  }

  afterHistory() {
    if (this.selectedId && !this.doc.getLayer(this.selectedId)) this.selectedId = null;
    this.updateToolbar();
    this.panel.render();
    this.viewer.requestDraw();
  }

  // ------------------------------------------------------------------ pipeline

  /** Text boxes (OCR words) not belonging to `own` boxes: excluded from analysis & copy sources. */
  otherBoxes(own) {
    const ocr = this.doc.ocr;
    if (!ocr) return [];
    const out = [];
    for (const l of ocr.lines) {
      for (const w of l.words) {
        if (own.some((b) => overlapFrac(w.bbox, b) > 0.3)) continue;
        out.push(w.bbox);
      }
    }
    return out;
  }

  analyzeBox(box, opts = {}) {
    const doc = this.doc;
    const bh = box.y1 - box.y0;
    const pad = Math.round(clamp(bh * 0.4, 6, 80));
    const padX = Math.max(pad, Math.round(opts.padX || 0));
    const x = Math.max(0, Math.floor(box.x0 - padX));
    const y = Math.max(0, Math.floor(box.y0 - pad));
    const w = Math.min(doc.width, Math.ceil(box.x1 + padX)) - x;
    const hh = Math.min(doc.height, Math.ceil(box.y1 + pad)) - y;
    const id = doc.baseData(x, y, w, hh);
    return analyzeText({ data: id.data, width: w, height: hh, offsetX: x, offsetY: y }, box, opts);
  }

  /**
   * OCR often clips the first/last word of a line (low local contrast). Grow the
   * box along the baseline while same-coloured glyphs continue within a word gap.
   */
  extendLineBox(box, exclude) {
    const bh = box.y1 - box.y0;
    if (bh < 6) return box;
    const reach = Math.round(bh * 3);
    const an = this.analyzeBox(box, { exclude, padX: reach, growX: reach, masksOnly: true });
    const { x: rx, y: ry, w, h } = an.region;
    const { comps } = connectedComponents(an.fillMask, w, h);
    const lx0 = box.x0 - rx, lx1 = box.x1 - rx, ly0 = box.y0 - ry, ly1 = box.y1 - ry;
    const band0 = ly0 + bh * 0.1, band1 = ly1 - bh * 0.1;
    const cand = comps.filter((c) => {
      const ch = c.y1 - c.y0 + 1;
      return c.area > 2 && ch < bh * 1.4 && c.y1 >= band0 && c.y0 <= band1 && c.x1 - c.x0 < bh * 3;
    });
    let x0 = lx0, x1 = lx1;
    const gap = bh * 0.85;
    let grown = true;
    while (grown) {
      grown = false;
      for (const c of cand) {
        if (c.x1 < x0 && c.x1 >= x0 - gap) { x0 = c.x0; grown = true; }
        else if (c.x0 > x1 && c.x0 <= x1 + gap) { x1 = c.x1 + 1; grown = true; }
      }
    }
    // never run into other detected text
    for (const e of exclude) {
      const ex0 = e.x0 - rx, ex1 = e.x1 - rx;
      if (e.y1 - ry < ly0 || e.y0 - ry > ly1) continue;
      if (ex1 <= lx0 && ex1 > x0) x0 = ex1 + 1;
      if (ex0 >= lx1 && ex0 < x1) x1 = ex0 - 1;
    }
    const out = { ...box, x0: Math.min(box.x0, rx + x0 - 1), x1: Math.max(box.x1, rx + x1 + 1) };
    return out;
  }

  /** Re-reads a (grown) line with OCR on a tight crop. */
  async ocrBox(box) {
    const doc = this.doc;
    const w = box.x1 - box.x0;
    const hh = box.y1 - box.y0;
    const s = clamp(72 / Math.min(hh, 140), 1, 4);
    const pad = Math.round(Math.min(hh, 60) * 0.25);
    const c = createCanvas(Math.round((w + pad * 2) * s), Math.round((hh + pad * 2) * s));
    const cx = ctx2d(c);
    cx.imageSmoothingQuality = 'high';
    cx.drawImage(doc.original, box.x0 - pad, box.y0 - pad, w + pad * 2, hh + pad * 2, 0, 0, c.width, c.height);
    const res = await recognize(c, { psm: PSM.SINGLE_LINE, scale: s, offsetX: box.x0 - pad, offsetY: box.y0 - pad });
    return res.lines.sort((a, b) => b.quality - a.quality)[0] || null;
  }

  detectAlign(item, units, dir) {
    if (item.kind === 'word') return 'center';
    const start = dir === 'rtl' ? 'right' : 'left';
    const lineBoxes = item.kind === 'para' ? units.map((u) => u.box) : null;
    const fromBoxes = (boxes) => {
      const sd = (a) => {
        const m = a.reduce((s, v) => s + v, 0) / a.length;
        return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length);
      };
      const hgt = median(boxes.map((b) => b.y1 - b.y0));
      const opts = [
        ['right', sd(boxes.map((b) => b.x1))],
        ['left', sd(boxes.map((b) => b.x0))],
        ['center', sd(boxes.map((b) => (b.x0 + b.x1) / 2))],
      ].sort((a, b) => a[1] - b[1]);
      // prefer the natural start edge on ties
      if (opts[0][0] !== start && Math.abs(opts[0][1] - (opts.find((o) => o[0] === start)[1])) < hgt * 0.15) return start;
      return opts[0][0];
    };
    if (lineBoxes && lineBoxes.length > 1) return fromBoxes(lineBoxes);
    // a line inside a multi-line paragraph follows the paragraph's alignment
    const para = item.line && this.doc.ocr?.paragraphs.find((p) => p.id === item.line.paragraphId);
    if (para && para.lines.length > 1) return fromBoxes(para.lines.map((l) => l.bbox));
    const cx = (item.box.x0 + item.box.x1) / 2;
    if (Math.abs(cx - this.doc.width / 2) < this.doc.width * 0.035) return 'center';
    return start;
  }

  async editArea(r) {
    const doc = this.doc;
    const prog = this.toasts.progress(T.stageOcr);
    this.busy = { box: r };
    this.viewer.requestDraw();
    let item;
    try {
      const w = r.x1 - r.x0;
      const hh = r.y1 - r.y0;
      const s = clamp(72 / Math.min(hh, 140), 1, 4);
      const pad = Math.round(Math.min(hh, 60) * 0.15);
      const c = createCanvas(Math.round((w + pad * 2) * s), Math.round((hh + pad * 2) * s));
      const cx = ctx2d(c);
      cx.fillStyle = '#fff';
      cx.fillRect(0, 0, c.width, c.height);
      cx.imageSmoothingQuality = 'high';
      cx.drawImage(doc.original, r.x0 - pad, r.y0 - pad, w + pad * 2, hh + pad * 2, 0, 0, c.width, c.height);
      const res = await recognize(c, { psm: hh < 90 && w / hh > 2.5 ? PSM.SINGLE_LINE : PSM.SINGLE_BLOCK, scale: s, offsetX: r.x0 - pad, offsetY: r.y0 - pad });
      const lines = res.lines.map((l) => ({ ...l, bbox: clipBox(l.bbox, r) })).filter((l) => l.bbox.x1 - l.bbox.x0 > 2 && l.bbox.y1 - l.bbox.y0 > 2);
      if (lines.length > 1) {
        const box = lines.reduce((b, l) => ({ x0: Math.min(b.x0, l.bbox.x0), y0: Math.min(b.y0, l.bbox.y0), x1: Math.max(b.x1, l.bbox.x1), y1: Math.max(b.y1, l.bbox.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
        item = { kind: 'para', id: newId('a'), box, text: lines.map((l) => l.text).join('\n'), lines, line: lines[0], angle: median(lines.map((l) => l.angle)) };
      } else if (lines.length === 1) {
        item = { kind: 'line', id: newId('a'), box: lines[0].bbox, text: lines[0].text, line: null, angle: lines[0].angle };
      }
    } catch (e) {
      console.warn('area OCR failed', e);
    } finally {
      prog.done();
      this.busy = null;
    }
    if (!item) item = { kind: 'line', id: newId('a'), box: r, text: '', line: null, angle: 0 };
    item.fromArea = r;
    await this.editItem(item);
  }

  async editItem(item) {
    if (this.busy || !this.doc) return;
    const doc = this.doc;
    // A word is edited inside its line (with the word pre-selected) so the line can reflow.
    let wordSel = null;
    if (item.kind === 'word' && item.line) {
      const line = item.line;
      const wi = Number(String(item.id).split(':')[1]);
      const offset = line.words.slice(0, wi).reduce((s, w) => s + w.text.length + 1, 0);
      wordSel = { word: item.text, offset };
      item = { kind: 'line', id: line.id, box: line.bbox, text: line.text, line, angle: line.angle };
    }
    const job = ++this.jobSeq;
    this.busy = item;
    this.hoverItem = null;
    this.viewer.requestDraw();
    const prog = this.toasts.progress(T.analyzing);
    try {
      const units = item.kind === 'para'
        ? item.lines.map((l) => ({ box: l.bbox, text: l.text, angle: l.angle }))
        : [{ box: item.box, text: item.text, angle: item.angle }];
      const exclude = this.otherBoxes(units.map((u) => u.box));
      await tick();
      if (item.kind !== 'word' && !item.fromArea) {
        // recover words the OCR clipped at the line ends
        for (const u of units) {
          const grown = this.extendLineBox(u.box, exclude);
          const bh = u.box.y1 - u.box.y0;
          if (grown.x1 - grown.x0 > u.box.x1 - u.box.x0 + bh * 0.3) {
            prog.set(0.02, T.stageOcr);
            const re = await this.ocrBox(grown).catch(() => null);
            if (re && graphemeCount(re.text) > graphemeCount(u.text)) u.text = re.text;
            u.box = grown;
          }
        }
        item.box = units.reduce((b, u) => ({ x0: Math.min(b.x0, u.box.x0), y0: Math.min(b.y0, u.box.y0), x1: Math.max(b.x1, u.box.x1), y1: Math.max(b.y1, u.box.y1) }), { x0: Infinity, y0: Infinity, x1: -Infinity, y1: -Infinity });
      }
      const analyses = units.map((u) => this.analyzeBox(u.box, { angleHint: u.angle, exclude }));
      // evidence used for font identification
      let ei = 0;
      units.forEach((u, i) => { if (graphemeCount(u.text) > graphemeCount(units[ei].text)) ei = i; });
      let evidence = { an: analyses[ei], text: units[ei].text };
      if (item.kind === 'word' && item.line && graphemeCount(item.text) <= 4 && graphemeCount(item.line.text) > graphemeCount(item.text) + 2) {
        evidence = { an: this.analyzeBox(item.line.bbox, { angleHint: item.angle, exclude: this.otherBoxes([item.line.bbox]) }), text: item.line.text };
      }
      let match = null;
      if (evidence.text.trim() && evidence.an.fillCount > 20) {
        try {
          match = await matchFont(evidence.an.upright, evidence.text, {
            registry: this.registry,
            slant: evidence.an.slant,
            charset: doc.charset,
            onProgress: (p, st) => prog.set(p * 0.8, STAGE_LABEL[st] || T.analyzing),
            isCancelled: () => job !== this.jobSeq || this.doc !== doc,
          });
        } catch (e) {
          console.warn('match failed', e);
        }
      }
      if (this.doc !== doc) return;
      prog.set(0.82, T.stageFit);
      await tick();
      const best = match?.results?.[0] || null;
      const layer = await this.buildLayer(item, units, analyses, ei, best);
      layer.matches = match?.results?.slice(0, 12) || [];
      layer.originalText = units.map((u) => u.text).join('\n');
      layer.sourceBox = item.box;
      prog.set(0.88, T.stageErase);
      const patch = await this.erase(analyses, { exclude }, (p) => prog.set(0.88 + p * 0.12));
      if (this.doc !== doc) return;
      if (patch) {
        patch.layerId = layer.id;
        layer.patchId = patch.id;
        doc.addPatch(patch);
      }
      doc.layers.push(layer);
      this.analysisStore.set(layer.id, { analyses, units, item, ei, evidence, exclude });
      this.commit();
      this.selectedId = layer.id;
      this.panel.render();
      if (wordSel) {
        // locate the word in the (possibly re-read) line text, nearest to its original offset
        const t = layer.text;
        let best = -1;
        for (let k = t.indexOf(wordSel.word); k >= 0; k = t.indexOf(wordSel.word, k + 1)) {
          if (best < 0 || Math.abs(k - wordSel.offset) < Math.abs(best - wordSel.offset)) best = k;
        }
        this.panel.focusText(best >= 0 ? [best, best + wordSel.word.length] : true);
      } else this.panel.focusText(true);
      if (!item.text.trim()) this.toasts.show(T.noTextFound, { timeout: 6000 });
      else if (!best) this.toasts.show(T.matchFailed, { kind: 'error' });
    } catch (e) {
      console.error(e);
      this.toasts.show(T.matchFailed, { kind: 'error' });
    } finally {
      prog.done();
      if (this.busy === item) this.busy = null;
      this.viewer.requestDraw();
    }
  }

  /** Creates the text layer from a font match: placement, exact fit, multi-line layout. */
  async buildLayer(item, units, analyses, ei, best) {
    const a0 = analyses[ei];
    const text0 = units[ei].text;
    const fullText = units.map((u) => u.text).join('\n');
    const dir = detectDirection(fullText || text0);
    const align = this.detectAlign(item, units, dir);
    const color = rgbToHex(a0.fg);
    const stroke = a0.outline
      ? { on: true, color: rgbToHex(a0.outline.color), width: Math.round(a0.outline.width * 10) / 10 }
      : { on: false, color: '#000000', width: Math.max(1, Math.round(a0.strokeWidth * 0.5)) };
    if (!best) {
      const up = a0.upright;
      const inkH = Math.max(6, up.ink.y1 - up.ink.y0);
      const size = inkH * 1.3;
      const mid = up.toImage((up.ink.x0 + up.ink.x1) / 2, up.ink.y1);
      const L = defaultLayer({
        text: fullText, size, color, align: 'center', direction: dir, x: mid.x, y: mid.y, rotation: a0.angle, stroke,
        fontKey: /[\u0590-\u05FF]/.test(fullText) || !fullText ? 'google:Heebo' : 'google:Roboto',
      });
      return L;
    }
    const info = best.font;
    await this.registry.ensureText(info, best.weight, best.italic, fullText + text0);
    const pl = placeText(a0, best, text0, align);
    let L = defaultLayer({
      text: text0, fontKey: info.key, weight: best.weight, italic: best.italic, slant: best.slant,
      size: pl.size, letterSpacing: pl.letterSpacing, x: pl.x, y: pl.y, rotation: pl.rotation,
      align, direction: dir, color, stroke,
    });
    const fit = fitLayer(a0, L, info.css, { weightRange: info.variable ? info.weights : null, weights: info.variable ? null : info.weights });
    L = { ...fit.layer, fitError: fit.error, matchScore: best.score };
    if (units.length > 1) {
      // other lines: same font & size, anchor from each line's own ink
      const anchors = units.map((u, i) => (i === ei ? { x: L.x, y: L.y } : placeText(analyses[i], { ...best, weight: L.weight }, u.text, align, { size: L.size, letterSpacing: L.letterSpacing })));
      const t = (L.rotation * Math.PI) / 180;
      const nx = -Math.sin(t), ny = Math.cos(t);
      const vs = anchors.map((a) => a.x * nx + a.y * ny);
      const gaps = [];
      for (let i = 1; i < vs.length; i++) gaps.push(vs[i] - vs[i - 1]);
      const lh = median(gaps);
      const first = anchors[0];
      // keep the alignment edge of the fitted line, take the baseline of line 0
      const ux = Math.cos(t), uy = Math.sin(t);
      const fitted = anchors[ei];
      const du = (fitted.x - first.x) * ux + (fitted.y - first.y) * uy;
      L = {
        ...L,
        text: fullText,
        lineHeight: lh > 0 ? lh / L.size : 1.25,
        x: first.x + du * ux,
        y: first.y + du * uy,
      };
    }
    return L;
  }

  /**
   * Removes text: inpaints the union of the analyses' erase masks.
   * @returns {Promise<object|null>} patch
   */
  async erase(analyses, { method = 'auto', grow = 0, exclude = [] } = {}, onProgress) {
    const doc = this.doc;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity, th = 0;
    const masks = analyses.map((an) => (grow > 0 ? dilate(an.eraseMask, an.region.w, an.region.h, grow) : an.eraseMask));
    analyses.forEach((an, k) => {
      const { x, y, w } = an.region;
      const m = masks[k];
      for (let i = 0; i < m.length; i++) {
        if (!m[i]) continue;
        const px = x + (i % w), py = y + Math.floor(i / w);
        if (px < x0) x0 = px;
        if (px > x1) x1 = px;
        if (py < y0) y0 = py;
        if (py > y1) y1 = py;
      }
      th = Math.max(th, an.upright.ink.y1 - an.upright.ink.y0);
    });
    if (!Number.isFinite(x0)) return null;
    const margin = Math.round(clamp(th * 1.2, 24, 220));
    const cx = Math.max(0, x0 - margin);
    const cy = Math.max(0, y0 - margin);
    const cw = Math.min(doc.width, x1 + margin + 1) - cx;
    const ch = Math.min(doc.height, y1 + margin + 1) - cy;
    const mask = new Uint8Array(cw * ch);
    analyses.forEach((an, k) => {
      const { x, y, w, h } = an.region;
      const m = masks[k];
      for (let yy = 0; yy < h; yy++) {
        const Y = y + yy - cy;
        if (Y < 0 || Y >= ch) continue;
        for (let xx = 0; xx < w; xx++) {
          if (!m[yy * w + xx]) continue;
          const X = x + xx - cx;
          if (X >= 0 && X < cw) mask[Y * cw + X] = 1;
        }
      }
    });
    // never copy texture from other text
    const avoid = new Uint8Array(cw * ch);
    for (const b of exclude) {
      const bx0 = Math.max(0, Math.floor(b.x0 - cx - 2)), by0 = Math.max(0, Math.floor(b.y0 - cy - 2));
      const bx1 = Math.min(cw, Math.ceil(b.x1 - cx + 2)), by1 = Math.min(ch, Math.ceil(b.y1 - cy + 2));
      for (let yy = by0; yy < by1; yy++) for (let xx = bx0; xx < bx1; xx++) avoid[yy * cw + xx] = 1;
    }
    const data = doc.baseData(cx, cy, cw, ch);
    const res = await runInpaint({ data: data.data, width: cw, height: ch, mask, avoid, method }, onProgress);
    if (this.doc !== doc) return null;
    const patch = makePatch(cx, cy, cw, ch, res.data, mask);
    patch.method = res.method;
    return patch;
  }

  async reErase(id, opts) {
    const L = this.doc?.getLayer(id);
    const st = this.analysisStore.get(id);
    if (!L || !st || this.busy) return;
    const prog = this.toasts.progress(T.stageErase);
    this.busy = { box: st.item.box };
    try {
      if (L.patchId) this.doc.removePatch(L.patchId);
      const patch = await this.erase(st.analyses, { ...opts, exclude: st.exclude }, (p) => prog.set(p));
      if (patch) {
        patch.layerId = L.id;
        L.patchId = patch.id;
        this.doc.addPatch(patch);
      } else L.patchId = null;
      L.eraseMethod = opts.method;
      L.eraseGrow = opts.grow;
      this.commit();
    } finally {
      prog.done();
      this.busy = null;
      this.panel.render();
      this.viewer.requestDraw();
    }
  }

  /** Re-identify the font using a corrected original text. */
  async rematch(id, originalText) {
    const L = this.doc?.getLayer(id);
    const st = this.analysisStore.get(id);
    if (!L || !st || this.busy || !originalText.trim()) return;
    const doc = this.doc;
    const job = ++this.jobSeq;
    const prog = this.toasts.progress(T.analyzing);
    this.busy = { box: st.item.box };
    try {
      const lines = originalText.split('\n');
      const units = st.units.map((u, i) => ({ ...u, text: (lines[i] ?? '').trim() || u.text }));
      let ei = 0;
      units.forEach((u, i) => { if (graphemeCount(u.text) > graphemeCount(units[ei].text)) ei = i; });
      const an = st.analyses[ei];
      const match = await matchFont(an.upright, units[ei].text, {
        registry: this.registry, slant: an.slant, charset: doc.charset + originalText,
        onProgress: (p, s) => prog.set(p * 0.9, STAGE_LABEL[s] || T.analyzing),
        isCancelled: () => job !== this.jobSeq || this.doc !== doc,
      });
      const best = match?.results?.[0];
      if (!best) throw new Error('no match');
      const fresh = await this.buildLayer(st.item, units, st.analyses, ei, best);
      st.units = units;
      st.ei = ei;
      Object.assign(L, pickStyle(fresh), { text: L.text === L.originalText ? fresh.text : L.text, matches: match.results.slice(0, 12), originalText });
      this.commit();
      this.panel.render();
    } catch (e) {
      console.error(e);
      this.toasts.show(T.matchFailed, { kind: 'error' });
    } finally {
      prog.done();
      this.busy = null;
      this.viewer.requestDraw();
    }
  }

  /** Apply one of the alternative font matches (re-fitted onto the original text). */
  async applyCandidate(id, cand) {
    const L = this.doc?.getLayer(id);
    const st = this.analysisStore.get(id);
    if (!L) return;
    if (!st) {
      this.updateLayer(id, { fontKey: cand.font.key, weight: cand.weight, italic: cand.italic });
      return;
    }
    const fresh = await this.buildLayer(st.item, st.units, st.analyses, st.ei, cand);
    const keepText = L.text;
    Object.assign(L, pickStyle(fresh), { text: keepText });
    this.commit();
    this.panel.render();
    this.viewer.requestDraw();
  }

  /** Healing brush: erase whatever was painted. */
  async heal(stroke) {
    const doc = this.doc;
    if (!doc || this.busy) return;
    const r = stroke.r;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (const p of stroke.pts) {
      x0 = Math.min(x0, p.x - r); y0 = Math.min(y0, p.y - r);
      x1 = Math.max(x1, p.x + r); y1 = Math.max(y1, p.y + r);
    }
    const margin = Math.round(clamp(r * 4, 24, 240));
    const cx = Math.max(0, Math.floor(x0 - margin));
    const cy = Math.max(0, Math.floor(y0 - margin));
    const cw = Math.min(doc.width, Math.ceil(x1 + margin)) - cx;
    const ch = Math.min(doc.height, Math.ceil(y1 + margin)) - cy;
    if (cw < 2 || ch < 2) return;
    const mc = createCanvas(cw, ch);
    const m = ctx2d(mc);
    m.strokeStyle = '#000';
    m.fillStyle = '#000';
    m.lineCap = 'round';
    m.lineJoin = 'round';
    m.lineWidth = r * 2;
    m.beginPath();
    stroke.pts.forEach((p, i) => (i ? m.lineTo(p.x - cx, p.y - cy) : m.moveTo(p.x - cx, p.y - cy)));
    if (stroke.pts.length === 1) m.lineTo(stroke.pts[0].x - cx + 0.01, stroke.pts[0].y - cy);
    m.stroke();
    const md = m.getImageData(0, 0, cw, ch).data;
    const mask = new Uint8Array(cw * ch);
    for (let i = 0; i < mask.length; i++) mask[i] = md[i * 4 + 3] > 20 ? 1 : 0;
    const prog = this.toasts.progress(T.stageErase);
    this.busy = { box: { x0, y0, x1, y1 } };
    try {
      const data = doc.baseData(cx, cy, cw, ch);
      const res = await runInpaint({ data: data.data, width: cw, height: ch, mask, method: 'auto' }, (p) => prog.set(p));
      if (this.doc !== doc) return;
      doc.addPatch(makePatch(cx, cy, cw, ch, res.data, mask));
      this.commit();
    } catch (e) {
      console.error(e);
    } finally {
      prog.done();
      this.busy = null;
      this.viewer.requestDraw();
    }
  }

  // ------------------------------------------------------------------ fonts

  async uploadFonts(files) {
    for (const f of files || []) {
      try {
        const info = await this.registry.addCustomFont(f);
        this.toasts.show(T.fontAdded(info.family));
      } catch (e) {
        console.error(e);
        this.toasts.show(`${T.fontFailed}: ${f.name}`, { kind: 'error' });
      }
    }
    this.fontInput.value = '';
    this.panel.render();
  }

  async addLocalFonts() {
    try {
      const n = await this.registry.addLocalFonts();
      this.toasts.show(T.localFontsAdded(n));
      this.panel.render();
    } catch (e) {
      this.toasts.show(e?.message === 'unsupported' ? T.localFontsUnsupported : String(e?.message || e), { kind: 'error' });
    }
  }

  // ------------------------------------------------------------------ export

  async composite() {
    const doc = this.doc;
    await Promise.all(doc.layers.filter((l) => l.visible && l.text).map((L) => this.registry.ensureText(this.fontInfo(L), L.weight, L.italic, L.text).catch(() => {})));
    const c = createCanvas(doc.width, doc.height);
    const ctx = ctx2d(c, false);
    ctx.drawImage(doc.base, 0, 0);
    this.drawLayers(ctx);
    return c;
  }

  async exportImage(type) {
    if (!this.doc) return;
    this.exportMenu.hidden = true;
    const c = await this.composite();
    let out = c;
    if (type === 'image/jpeg') {
      out = createCanvas(c.width, c.height);
      const x = ctx2d(out, false);
      x.fillStyle = '#fff';
      x.fillRect(0, 0, c.width, c.height);
      x.drawImage(c, 0, 0);
    }
    const blob = await new Promise((r) => out.toBlob(r, type, 0.95));
    download(blob, `${this.doc.name}-edited.${type === 'image/jpeg' ? 'jpg' : 'png'}`);
  }

  async copyImage() {
    this.exportMenu.hidden = true;
    try {
      const c = await this.composite();
      const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
      this.toasts.show(T.copied);
    } catch (e) {
      this.toasts.show(String(e?.message || e), { kind: 'error' });
    }
  }
}

// ------------------------------------------------------------------ helpers

const STYLE_KEYS = ['fontKey', 'weight', 'italic', 'slant', 'size', 'letterSpacing', 'lineHeight', 'x', 'y', 'rotation', 'blur', 'align', 'fitError', 'matchScore'];
function pickStyle(L) {
  const o = {};
  for (const k of STYLE_KEYS) o[k] = L[k];
  return o;
}

function overlapFrac(a, b) {
  const ix = Math.max(0, Math.min(a.x1, b.x1) - Math.max(a.x0, b.x0));
  const iy = Math.max(0, Math.min(a.y1, b.y1) - Math.max(a.y0, b.y0));
  const area = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  return (ix * iy) / area;
}

function clipBox(b, r) {
  return { x0: Math.max(b.x0, r.x0), y0: Math.max(b.y0, r.y0), x1: Math.min(b.x1, r.x1), y1: Math.min(b.y1, r.y1) };
}

function roundRect(ctx, x, y, w, h, r) {
  if (ctx.roundRect) ctx.roundRect(x, y, w, h, r);
  else ctx.rect(x, y, w, h);
}

const tick = () => new Promise((r) => setTimeout(r, 16));
