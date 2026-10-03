// Side panel (RTL): intro, detected texts, layers, font library and the layer editor.

import { T, weightName } from './strings.js';
import { h, icon } from './ui.js';
import { fontSpec, CATEGORY_LABELS } from '../core/fonts.js';
import { createCanvas, ctx2d, clamp } from '../core/image.js';

export class Panel {
  constructor(root, app) {
    this.root = root;
    this.app = app;
    this.syncers = [];
    this.open = { typography: true, color: true, layout: false, effects: false, erase: false, shortcuts: false };
  }

  render() {
    const scroll = this.root.scrollTop;
    const keepLayer = this.renderedLayerId;
    this.root.innerHTML = '';
    this.syncers = [];
    this.renderedLayerId = null;
    const app = this.app;
    if (!app.doc) this.renderIntro();
    else if (app.selectedLayer()) this.renderEdit(app.selectedLayer());
    else if (app.tool === 'heal') this.renderHeal();
    else this.renderOverview();
    if (keepLayer && keepLayer === this.renderedLayerId) this.root.scrollTop = scroll;
  }

  sync() {
    for (const s of this.syncers) s();
  }

  /** @param {boolean|[number, number]} select  true = all, [start, end] = range */
  focusText(select = false) {
    const ta = this.root.querySelector('textarea.main-text');
    if (!ta) return;
    ta.focus();
    if (Array.isArray(select)) ta.setSelectionRange(select[0], select[1]);
    else if (select) ta.select();
  }

  // ---------------------------------------------------------------- views

  renderIntro() {
    this.root.append(
      h('div', { class: 'p-section intro' },
        h('h3', {}, T.introTitle),
        h('ol', { class: 'steps' }, T.intro.map(([t, d], i) => h('li', {}, h('span', { class: 'num' }, i + 1), h('div', {}, h('b', {}, t), h('p', {}, d))))),
        h('p', { class: 'muted small' }, icon('check', 14), ' ', T.privacy),
      ),
      this.fontLibrary(),
      this.shortcuts(),
    );
  }

  renderHeal() {
    const app = this.app;
    const val = h('span', { class: 'val' }, `${Math.round(app.brushSize)}px`);
    const range = h('input', { type: 'range', min: 2, max: 300, step: 1, value: app.brushSize, onInput: (e) => app.setBrush(+e.target.value) });
    this.syncBrush = () => { range.value = app.brushSize; val.textContent = `${Math.round(app.brushSize)}px`; };
    this.root.append(h('div', { class: 'p-section' },
      h('h3', {}, icon('heal'), ' ', T.toolHeal.replace(/\s*\(.*\)/, '')),
      h('p', { class: 'muted' }, T.healHint),
      h('label', { class: 'row' }, h('span', { class: 'lbl' }, T.brushSize), range, val),
      h('p', { class: 'muted small' }, '[ / ] — ', T.brushSize),
    ));
    this.root.append(this.layersList());
  }

  renderOverview() {
    const app = this.app;
    const doc = app.doc;
    const seg = segmented([['word', T.gWord], ['line', T.gLine], ['para', T.gPara]], app.granularity, (v) => {
      app.granularity = v;
      this.render();
      app.viewer.requestDraw();
    });
    const items = app.items();
    let list;
    if (doc.ocrStatus === 'running' || !doc.ocrStatus) list = h('div', { class: 'empty' }, h('div', { class: 'spinner' }), T.ocrRunning);
    else if (!items.length) list = h('div', { class: 'empty' }, doc.ocrStatus === 'failed' ? T.ocrFailed : T.noTexts);
    else {
      list = h('div', { class: 'items' }, items.map((it) => h('button', {
        class: 'item',
        dir: 'auto',
        onClick: () => app.editItem(it),
        onMouseenter: () => { app.hoverItem = it; app.viewer.requestDraw(); },
        onMouseleave: () => { app.hoverItem = null; app.viewer.requestDraw(); },
      }, h('span', { class: 'item-text', dir: 'auto' }, it.text.replace(/\n/g, ' ⏎ ')), icon('text', 14))));
    }
    this.root.append(
      h('div', { class: 'p-section' },
        h('div', { class: 'sec-head' }, h('h3', {}, T.detectedTexts), h('button', { class: 'link', onClick: () => app.runOcr(), disabled: doc.ocrStatus === 'running' }, icon('refresh', 14), T.rerunOcr)),
        h('p', { class: 'muted small' }, T.clickHint),
        h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.granularity), seg),
        list,
      ),
      this.layersList(),
      this.fontLibrary(),
      this.shortcuts(),
    );
  }

  layersList() {
    const app = this.app;
    const layers = app.doc?.layers || [];
    return h('div', { class: 'p-section' },
      h('h3', {}, icon('layers', 16), ' ', T.layers),
      layers.length
        ? h('div', { class: 'layers' }, layers.slice().reverse().map((L) => {
          const info = app.fontInfo(L);
          return h('div', { class: `layer${L.id === app.selectedId ? ' sel' : ''}` },
            h('button', { class: 'layer-main', onClick: () => app.select(L.id) },
              h('span', { class: 'layer-text', dir: 'auto' }, L.text ? L.text.replace(/\n/g, ' ') : T.erasedOnly),
              h('small', {}, `${info.family} · ${Math.round(L.weight)}`)),
            h('button', { class: 'icon-btn', title: 'הצג/הסתר', onClick: () => { app.updateLayer(L.id, { visible: !L.visible }); this.render(); } }, icon(L.visible ? 'eye' : 'eyeOff', 16)),
            h('button', { class: 'icon-btn danger', title: T.deleteLayer, onClick: () => app.deleteLayer(L.id) }, icon('trash', 16)));
        }))
        : h('p', { class: 'muted small' }, T.noLayers));
  }

  fontLibrary() {
    const app = this.app;
    const n = app.registry.list().length;
    const canLocal = 'queryLocalFonts' in window;
    return h('div', { class: 'p-section' },
      h('h3', {}, T.fontsSection),
      h('p', { class: 'muted small' }, T.fontsCount(n)),
      h('div', { class: 'btn-row' },
        h('button', { class: 'ghost', onClick: () => app.fontInput.click() }, icon('upload', 16), T.uploadFont),
        canLocal ? h('button', { class: 'ghost', onClick: () => app.addLocalFonts() }, icon('monitor', 16), T.localFonts) : null),
    );
  }

  shortcuts() {
    return collapsible(T.shortcuts, this.open.shortcuts, (v) => { this.open.shortcuts = v; },
      h('dl', { class: 'keys' }, T.shortcutList.map(([k, d]) => [h('dt', {}, h('kbd', {}, k)), h('dd', {}, d)])));
  }

  // ---------------------------------------------------------------- editor

  renderEdit(L) {
    const app = this.app;
    this.renderedLayerId = L.id;
    const id = L.id;
    const cur = () => app.doc.getLayer(id);
    const set = (changes, commit = 'debounce') => app.updateLayer(id, changes, { commit });
    const info = app.fontInfo(L);

    // header
    this.root.append(h('div', { class: 'p-head' },
      h('h3', {}, T.editTitle),
      h('div', { class: 'head-actions' },
        h('button', { class: 'icon-btn', title: T.duplicate, onClick: () => app.duplicateLayer(id) }, icon('duplicate', 17)),
        h('button', { class: 'icon-btn danger', title: T.deleteLayer, onClick: () => app.deleteLayer(id) }, icon('trash', 17)),
        h('button', { class: 'primary small', onClick: () => app.select(null) }, icon('check', 16), T.done)),
    ));

    // text
    const ta = h('textarea', {
      class: 'main-text', dir: 'auto', rows: Math.min(6, Math.max(2, String(L.text).split('\n').length + 1)), placeholder: T.newTextPh, value: L.text,
      onInput: (e) => set({ text: e.target.value }),
    });
    this.syncers.push(() => { if (document.activeElement !== ta && cur()) ta.value = cur().text; });
    this.root.append(h('div', { class: 'p-section' }, h('label', { class: 'lbl-top' }, T.newText), ta));

    // font identification
    this.root.append(this.matchCard(L));

    // typography
    const fontBtn = this.fontPicker(L);
    const wRange = info.variable ? info.weights : [Math.min(...info.weights), Math.max(...info.weights)];
    const weightRow = slider(T.weight, {
      min: wRange[0], max: wRange[1], step: info.variable ? 1 : 100,
      get: () => cur()?.weight, fmt: (v) => `${weightName(v)} ${Math.round(v)}`,
      set: (v, fin) => {
        let w = v;
        if (!info.variable && info.weights.length) w = info.weights.reduce((a, b) => (Math.abs(b - v) < Math.abs(a - v) ? b : a));
        set({ weight: w }, fin ? true : false);
      },
      disabled: wRange[0] === wRange[1],
    }, this.syncers);
    const lines = String(L.text).split('\n').length;
    const typo = [
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.font), fontBtn),
      weightRow,
      slider(T.size, { min: 4, max: Math.max(200, Math.ceil(L.size * 3)), step: 0.1, get: () => cur()?.size, fmt: (v) => `${(+v).toFixed(1)}px`, set: (v, fin) => set({ size: v }, fin ? true : false) }, this.syncers),
      slider(T.tracking, { min: -Math.ceil(L.size * 0.2), max: Math.ceil(L.size * 0.8), step: 0.05, get: () => cur()?.letterSpacing || 0, fmt: (v) => `${(+v).toFixed(2)}px`, set: (v, fin) => set({ letterSpacing: v }, fin ? true : false) }, this.syncers),
      lines > 1 || L.lineHeight !== 1.2 ? slider(T.lineHeight, { min: 0.6, max: 3, step: 0.01, get: () => cur()?.lineHeight, fmt: (v) => (+v).toFixed(2), set: (v, fin) => set({ lineHeight: v }, fin ? true : false) }, this.syncers) : null,
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.italic),
        toggle(!!L.italic, (v) => set({ italic: v }, true), !info.italic)),
      slider(T.slant, { min: -20, max: 30, step: 0.25, get: () => cur()?.slant || 0, fmt: (v) => `${(+v).toFixed(1)}°`, set: (v, fin) => set({ slant: v }, fin ? true : false) }, this.syncers),
      slider(T.widthScale, { min: 0.5, max: 1.6, step: 0.005, get: () => cur()?.scaleX ?? 1, fmt: (v) => `${Math.round(v * 100)}%`, set: (v, fin) => set({ scaleX: v }, fin ? true : false) }, this.syncers),
    ];
    this.root.append(collapsible(T.typography, this.open.typography, (v) => { this.open.typography = v; }, typo));

    // color
    this.root.append(collapsible(T.color, this.open.color, (v) => { this.open.color = v; }, [
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.color), colorField(() => cur()?.color, (v, fin) => set({ color: v }, fin ? true : 'debounce'), this.syncers)),
      slider(T.opacity, { min: 0, max: 1, step: 0.01, get: () => cur()?.opacity ?? 1, fmt: (v) => `${Math.round(v * 100)}%`, set: (v, fin) => set({ opacity: v }, fin ? true : false) }, this.syncers),
    ]));

    // layout
    const alignSeg = segmented([['right', icon('alignRight', 16), '\u05D9\u05DE\u05D9\u05DF'], ['center', icon('alignCenter', 16), '\u05DE\u05E8\u05DB\u05D6'], ['left', icon('alignLeft', 16), '\u05E9\u05DE\u05D0\u05DC']], L.align, (v) => app.updateLayer(id, realign(cur(), v, app)));
    this.root.append(collapsible(T.layout, this.open.layout, (v) => { this.open.layout = v; }, [
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.align), alignSeg),
      slider(T.rotation, { min: -180, max: 180, step: 0.1, get: () => cur()?.rotation || 0, fmt: (v) => `${(+v).toFixed(1)}°`, set: (v, fin) => set({ rotation: v }, fin ? true : false) }, this.syncers),
      slider('X', { min: -L.size * 4, max: app.doc.width + L.size * 4, step: 0.25, get: () => cur()?.x, fmt: (v) => (+v).toFixed(1), set: (v, fin) => set({ x: v }, fin ? true : false) }, this.syncers),
      slider('Y', { min: -L.size * 4, max: app.doc.height + L.size * 4, step: 0.25, get: () => cur()?.y, fmt: (v) => (+v).toFixed(1), set: (v, fin) => set({ y: v }, fin ? true : false) }, this.syncers),
    ]));

    // effects
    const sw = Math.max(1, L.size * 0.2);
    this.root.append(collapsible(T.effects, this.open.effects || L.stroke?.on || L.shadow?.on || L.blur > 0, (v) => { this.open.effects = v; }, [
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.outline), toggle(!!L.stroke?.on, (v) => set({ stroke: { ...cur().stroke, on: v } }, true)),
        colorField(() => cur()?.stroke?.color, (v, fin) => set({ stroke: { ...cur().stroke, color: v } }, fin ? true : 'debounce'), this.syncers)),
      slider('עובי קו', { min: 0, max: Math.ceil(sw * 2), step: 0.1, get: () => cur()?.stroke?.width || 0, fmt: (v) => `${(+v).toFixed(1)}px`, set: (v, fin) => set({ stroke: { ...cur().stroke, width: v } }, fin ? true : false) }, this.syncers),
      h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.shadow), toggle(!!L.shadow?.on, (v) => set({ shadow: { ...cur().shadow, on: v } }, true)),
        colorField(() => cur()?.shadow?.color, (v, fin) => set({ shadow: { ...cur().shadow, color: v } }, fin ? true : 'debounce'), this.syncers)),
      slider('היסט X', { min: -40, max: 40, step: 0.5, get: () => cur()?.shadow?.dx || 0, fmt: (v) => `${v}px`, set: (v, fin) => set({ shadow: { ...cur().shadow, dx: v } }, fin ? true : false) }, this.syncers),
      slider('היסט Y', { min: -40, max: 40, step: 0.5, get: () => cur()?.shadow?.dy || 0, fmt: (v) => `${v}px`, set: (v, fin) => set({ shadow: { ...cur().shadow, dy: v } }, fin ? true : false) }, this.syncers),
      slider('טשטוש צל', { min: 0, max: 30, step: 0.5, get: () => cur()?.shadow?.blur || 0, fmt: (v) => `${v}px`, set: (v, fin) => set({ shadow: { ...cur().shadow, blur: v } }, fin ? true : false) }, this.syncers),
      slider(T.softness, { min: 0, max: 6, step: 0.05, get: () => cur()?.blur || 0, fmt: (v) => `${(+v).toFixed(2)}px`, set: (v, fin) => set({ blur: v }, fin ? true : false) }, this.syncers),
    ]));

    // background removal
    const st = app.analysisStore.get(id);
    if (st) {
      let method = L.eraseMethod || 'auto';
      let grow = L.eraseGrow || 0;
      const growVal = h('span', { class: 'val' }, `${grow}px`);
      this.root.append(collapsible(T.background, this.open.erase, (v) => { this.open.erase = v; }, [
        h('div', { class: 'row' }, h('span', { class: 'lbl' }, T.eraseMethod), segmented([['auto', T.mAuto], ['smooth', T.mSmooth], ['texture', T.mTexture]], method, (v) => { method = v; })),
        h('label', { class: 'row' }, h('span', { class: 'lbl' }, T.eraseGrow),
          h('input', { type: 'range', min: 0, max: 12, step: 1, value: grow, onInput: (e) => { grow = +e.target.value; growVal.textContent = `${grow}px`; } }), growVal),
        h('button', { class: 'ghost wide', onClick: () => app.reErase(id, { method, grow }) }, icon('wand', 16), T.redoErase),
      ]));
    }
  }

  matchCard(L) {
    const app = this.app;
    const st = app.analysisStore.get(L.id);
    const info = app.fontInfo(L);
    const matches = L.matches || [];
    const body = [];
    const score = L.matchScore != null ? Math.round(clamp(L.matchScore, 0, 1) * 100) : null;
    body.push(h('div', { class: 'match-best' },
      h('div', {},
        h('div', { class: 'match-name' }, info.family),
        h('div', { class: 'muted small' }, `${weightName(L.weight)} ${Math.round(L.weight)}${L.italic ? ' · Italic' : ''}${Math.abs(L.slant) > 0.1 ? ` · ${L.slant.toFixed(1)}°` : ''} · ${(+L.size).toFixed(1)}px · ${T.sources[info.source]}`)),
      score != null ? h('span', { class: `badge ${score >= 85 ? 'good' : score >= 70 ? 'ok' : 'low'}` }, T.matchScore(score)) : null));
    if (score != null && score < 72) body.push(h('p', { class: 'warn small' }, T.confidenceLow));

    // original crop + alternatives previews
    if (st && matches.length) {
      const crop = cropOriginal(app, st);
      if (crop) body.push(h('div', { class: 'orig-crop' }, crop));
      const alts = h('div', { class: 'alts' });
      const top = matches.slice(0, 6);
      for (const m of top) {
        const active = m.font.key === L.fontKey && (Math.abs(m.weight - L.weight) < 60 || !m.font.variable);
        const cv = createCanvas(10, 10);
        cv.className = 'alt-preview';
        const row = h('button', { class: `alt${active ? ' on' : ''}`, onClick: () => app.applyCandidate(L.id, m) },
          h('div', { class: 'alt-head' }, h('span', { class: 'alt-name' }, m.font.family), h('span', { class: 'alt-score' }, `${Math.round(m.score * 100)}%`)),
          cv,
          h('small', { class: 'muted' }, `${weightName(m.weight)} ${m.weight}${m.italic ? ' Italic' : ''}`));
        alts.append(row);
        drawPreview(app, cv, m, st);
      }
      body.push(h('div', { class: 'lbl-top' }, T.alternatives), alts);
    }
    // original text (for re-identification)
    if (st) {
      const orig = h('textarea', { class: 'orig-text', dir: 'auto', rows: Math.min(4, String(L.originalText || '').split('\n').length || 1), value: L.originalText || '' });
      body.push(h('label', { class: 'lbl-top' }, T.originalText), orig,
        h('p', { class: 'muted small' }, T.originalTextHint),
        h('button', { class: 'ghost wide', onClick: () => app.rematch(L.id, orig.value) }, icon('refresh', 16), T.rematch));
    }
    return h('div', { class: 'p-section match' }, h('h3', {}, icon('sparkles', 16), ' ', T.match), body);
  }

  fontPicker(L) {
    const app = this.app;
    const info = app.fontInfo(L);
    const btn = h('button', { class: 'font-btn' }, h('span', {}, info.family), icon('chevron', 14));
    const wrap = h('div', { class: 'font-picker' }, btn);
    let pop = null;
    const close = () => {
      pop?.remove();
      pop = null;
      document.removeEventListener('pointerdown', outside, true);
    };
    const outside = (e) => { if (!wrap.contains(e.target)) close(); };
    const choose = (f, w) => {
      close();
      const cur = app.doc.getLayer(L.id);
      let weight = w ?? cur.weight;
      if (f.variable) weight = clamp(weight, f.weights[0], f.weights[1]);
      else if (f.weights.length) weight = f.weights.reduce((a, b) => (Math.abs(b - weight) < Math.abs(a - weight) ? b : a));
      app.updateLayer(L.id, { fontKey: f.key, weight, italic: cur.italic && !!f.italic });
      this.render();
    };
    btn.addEventListener('click', () => {
      if (pop) return close();
      const search = h('input', { type: 'search', placeholder: T.searchFont, dir: 'auto' });
      const list = h('div', { class: 'font-list' });
      const text = app.doc.getLayer(L.id)?.text || '';
      const fill = () => {
        list.innerHTML = '';
        const q = search.value.trim().toLowerCase();
        const matches = (L.matches || []).filter((m) => !q || m.font.family.toLowerCase().includes(q));
        if (matches.length) {
          list.append(h('div', { class: 'fl-head' }, T.matchedFonts));
          for (const m of matches.slice(0, 12)) {
            list.append(h('button', { class: `fl-item${m.font.key === L.fontKey ? ' on' : ''}`, onClick: () => choose(m.font, m.weight) },
              h('span', {}, m.font.family), h('small', {}, `${Math.round(m.score * 100)}%`)));
          }
        }
        const all = app.registry.candidatesFor(text || 'a')
          .filter((f) => !q || f.family.toLowerCase().includes(q))
          .sort((a, b) => (a.source === b.source ? a.family.localeCompare(b.family) : order(a.source) - order(b.source)));
        list.append(h('div', { class: 'fl-head' }, `${T.allFonts} (${all.length})`));
        for (const f of all.slice(0, 400)) {
          list.append(h('button', { class: `fl-item${f.key === L.fontKey ? ' on' : ''}`, onClick: () => choose(f) },
            h('span', {}, f.family), h('small', {}, f.source === 'google' ? CATEGORY_LABELS[f.category] || '' : T.sources[f.source])));
        }
      };
      search.addEventListener('input', fill);
      pop = h('div', { class: 'popover' }, search, list);
      wrap.append(pop);
      fill();
      search.focus();
      document.addEventListener('pointerdown', outside, true);
    });
    return wrap;
  }
}

const order = (s) => ({ custom: 0, local: 1, system: 2, google: 3 }[s] ?? 4);

// ---------------------------------------------------------------- widgets

function slider(label, o, syncers) {
  const num = h('input', { type: 'number', class: 'num', min: o.min, max: o.max, step: o.step, disabled: o.disabled });
  const range = h('input', { type: 'range', min: o.min, max: o.max, step: o.step, disabled: o.disabled, 'aria-label': label });
  const val = h('span', { class: 'val' });
  const show = () => {
    const v = o.get();
    if (v == null) return;
    if (document.activeElement !== range) range.value = v;
    if (document.activeElement !== num) num.value = Math.round(v * 100) / 100;
    val.textContent = o.fmt ? o.fmt(v) : v;
  };
  range.addEventListener('input', () => { o.set(+range.value, false); show(); });
  range.addEventListener('change', () => o.set(+range.value, true));
  num.addEventListener('change', () => {
    const v = clamp(+num.value, -1e6, 1e6);
    if (Number.isFinite(v)) o.set(v, true);
    show();
  });
  syncers.push(show);
  show();
  return h('div', { class: 'row slider' }, h('span', { class: 'lbl' }, label), range, num, val);
}

function toggle(value, onChange, disabled = false) {
  const input = h('input', { type: 'checkbox', checked: value, disabled, onChange: (e) => onChange(e.target.checked) });
  return h('label', { class: `switch${disabled ? ' disabled' : ''}` }, input, h('span', { class: 'track' }, h('span', { class: 'thumb' })));
}

function colorField(get, set, syncers) {
  const toHex = (c) => normalizeColor(c);
  const pick = h('input', { type: 'color', value: toHex(get()) });
  const txt = h('input', { type: 'text', class: 'hex', value: toHex(get()), maxlength: 7, dir: 'ltr' });
  pick.addEventListener('input', () => { txt.value = pick.value; set(pick.value, false); });
  pick.addEventListener('change', () => set(pick.value, true));
  txt.addEventListener('change', () => {
    const v = normalizeColor(txt.value);
    pick.value = v;
    txt.value = v;
    set(v, true);
  });
  syncers.push(() => {
    const v = toHex(get());
    if (document.activeElement !== txt) txt.value = v;
    if (document.activeElement !== pick) pick.value = v;
  });
  return h('div', { class: 'color-field' }, pick, txt);
}

function normalizeColor(c) {
  if (!c) return '#000000';
  if (/^#[0-9a-f]{6}$/i.test(c)) return c.toLowerCase();
  if (/^#[0-9a-f]{3}$/i.test(c)) return `#${c.slice(1).split('').map((x) => x + x).join('')}`.toLowerCase();
  const m = /rgba?\(([^)]+)\)/.exec(c);
  if (m) {
    const [r, g, b] = m[1].split(',').map((v) => clamp(Math.round(parseFloat(v)), 0, 255));
    return `#${[r, g, b].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
  }
  return '#000000';
}

function segmented(options, value, onChange) {
  const el = h('div', { class: 'seg', role: 'radiogroup' });
  for (const [v, ...label] of options) {
    const b = h('button', { class: v === value ? 'on' : '', role: 'radio', 'aria-checked': String(v === value), title: typeof label[label.length - 1] === 'string' ? label[label.length - 1] : '' },
      label.length > 1 && typeof label[0] !== 'string' ? label[0] : label);
    b.addEventListener('click', () => {
      el.querySelectorAll('button').forEach((x) => { x.classList.remove('on'); x.setAttribute('aria-checked', 'false'); });
      b.classList.add('on');
      b.setAttribute('aria-checked', 'true');
      onChange(v);
    });
    el.append(b);
  }
  return el;
}

function collapsible(title, open, onToggle, content) {
  const d = h('details', { class: 'p-section coll', open }, h('summary', {}, h('span', {}, title), icon('chevron', 16)), h('div', { class: 'coll-body' }, content));
  d.addEventListener('toggle', () => onToggle(d.open));
  return d;
}

/** Keeps the text visually in place when switching alignment. */
function realign(L, align, app) {
  if (!L || L.align === align) return { align };
  const css = app.fontInfo(L).css;
  const ctx = ctx2d(createCanvas(4, 4));
  ctx.font = fontSpec(css, L.weight, L.italic, L.size);
  if ('letterSpacing' in ctx) ctx.letterSpacing = `${(+L.letterSpacing || 0).toFixed(3)}px`;
  const w = ctx.measureText(String(L.text).split('\n')[0] || ' ').width * (L.scaleX || 1);
  const off = (a) => (a === 'left' ? 0 : a === 'right' ? -w : -w / 2);
  const d = off(L.align) - off(align);
  const t = ((L.rotation || 0) * Math.PI) / 180;
  return { align, x: L.x + d * Math.cos(t), y: L.y + d * Math.sin(t) };
}

/** Shows the original text pixels for visual comparison with the candidates. */
function cropOriginal(app, st) {
  const box = st.item.box;
  const pad = (box.y1 - box.y0) * 0.15;
  const x = Math.max(0, Math.floor(box.x0 - pad));
  const y = Math.max(0, Math.floor(box.y0 - pad));
  const w = Math.min(app.doc.width, Math.ceil(box.x1 + pad)) - x;
  const hgt = Math.min(app.doc.height, Math.ceil(box.y1 + pad)) - y;
  if (w < 2 || hgt < 2) return null;
  const maxW = 296;
  const s = Math.min(1, maxW / w, 80 / hgt);
  const c = createCanvas(Math.round(w * s), Math.round(hgt * s));
  const cx = ctx2d(c, false);
  cx.imageSmoothingQuality = 'high';
  cx.drawImage(app.doc.original, x, y, w, hgt, 0, 0, c.width, c.height);
  return c;
}

/** Renders the original text in a candidate font (async when the font must load). */
async function drawPreview(app, canvas, m, st) {
  const text = (st.evidence?.text || st.units[0].text || '').replace(/\n/g, ' ');
  try {
    await app.registry.ensureText(m.font, m.weight, m.italic, text);
  } catch { /* ignore */ }
  const size = 28;
  const ctx = ctx2d(canvas, false);
  ctx.font = fontSpec(m.font.css, m.weight, m.italic, size);
  ctx.direction = /[\u0590-\u05FF]/.test(text) ? 'rtl' : 'ltr';
  const met = ctx.measureText(text);
  const w = Math.ceil(met.width + 12);
  const hh = Math.ceil(size * 1.5);
  const maxW = 280;
  const s = Math.min(1, maxW / w);
  canvas.width = Math.max(1, Math.round(w * s));
  canvas.height = Math.max(1, Math.round(hh * s));
  ctx.setTransform(s, 0, 0, s, 0, 0);
  ctx.translate(w / 2, size * 1.1);
  if (m.slant) ctx.transform(1, 0, -Math.tan((m.slant * Math.PI) / 180), 1, 0, 0);
  ctx.font = fontSpec(m.font.css, m.weight, m.italic, size);
  ctx.direction = /[\u0590-\u05FF]/.test(text) ? 'rtl' : 'ltr';
  ctx.textAlign = 'center';
  ctx.fillStyle = '#e8e6f0';
  ctx.fillText(text, 0, 0);
}
