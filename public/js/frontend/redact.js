/**
 * BundleTool
 * Copyright (c) 2026 CaseForge
 *
 * redact.js
 * Blacking out words in the document window (rotate.js). The Redact button swaps the window's buttons for this panel:
 * type something to find it on every page, drag over words to mark them, or draw a box over a signature or a photo. A
 * mark is only a mark: it is drawn see-through, a click takes it off, and nothing in the file changes until Black out is
 * pressed and confirmed. bundletoolRedact.js then rebuilds the marked pages and the new file takes the stored one's place.
 *
 * Marks are drawn on the window's own canvas, over a copy of the page as it was drawn, so they follow the zoom.
 *
 * Loaded when Redact is first pressed.
 */
import * as pdfjsLib from '/vendor/pdfjs.mjs';
import { pressIn, readPages, findTerm, isSearchable, barsFor, redactDocument, unappliedMarkers } from '../bundletoolRedact.js';
import { OCR_MAX_IMAGE_PIXELS } from '../bundletoolOcr.js';
import { describePages } from '../bundletoolPdfSafety.js';

pdfjsLib.GlobalWorkerOptions.workerSrc = '/bundletool/js/pdfjs.worker.mjs';

const $ = (id) => document.getElementById(id);
const CANVAS = 'rotate-preview';

/** What redactDocument() needs of a browser. */
const env = {
  OPS: pdfjsLib.OPS,
  async open(bytes) {
    const task = pdfjsLib.getDocument({ data: bytes.slice(), isEvalSupported: false, enableXfa: false, maxImageSize: OCR_MAX_IMAGE_PIXELS });
    return { pdf: await task.promise, close: () => task.destroy() };
  },
  canvas(width, height) {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    const context = canvas.getContext('2d', { willReadFrequently: true });
    const as = (type, quality) => new Promise((resolve, reject) => {
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error('the page could not be saved as a picture'))), type, quality);
    });
    return {
      canvas, context,
      async encode() {
        const [png, jpeg] = [await as('image/png'), await as('image/jpeg', 0.88)];
        const [kind, blob] = png.size <= jpeg.size ? ['png', png] : ['jpeg', jpeg];
        return { kind, bytes: new Uint8Array(await blob.arrayBuffer()) };
      },
      free() { canvas.width = 0; canvas.height = 0; },
    };
  },
};

const places = (n) => `${n} ${n === 1 ? 'place' : 'places'}`;
const inside = ([x0, y0, x1, y1], { x, y }) => x >= x0 && x <= x1 && y >= y0 && y <= y1;

/** The word nearest a point, or -1 when none is within about a line of it. Lines count for more than words. */
function wordNear(words, { x, y }) {
  let best = -1, bestDistance = Infinity;
  words.forEach(({ box: [x0, y0, x1, y1], em }, i) => {
    const d = (Math.max(x0 - x, 0, x - x1) + 3 * Math.max(y0 - y, 0, y - y1)) / em;
    if (d < bestDistance) { best = i; bestDistance = d; }
  });
  return bestDistance <= 2 ? best : -1;
}

/** The words from one to another, in reading order, leaving out any the page draws in between but elsewhere on it. */
function wordsBetween(words, a, b) {
  const [from, to] = [Math.min(a, b), Math.max(a, b)];
  const top = Math.min(words[from].box[1], words[to].box[1]), bottom = Math.max(words[from].box[3], words[to].box[3]);
  const out = [];
  for (let i = from; i <= to; i++) {
    const middle = (words[i].box[1] + words[i].box[3]) / 2;
    if (middle >= top && middle <= bottom) out.push(i);
  }
  return out;
}

export class Redactor {
  /**
   * @param {{view: object, bytes: Uint8Array, say: (text: string) => void}} host - the window's page view, the stored
   *   file's bytes, and the window's message line
   */
  constructor({ view, bytes, say }) {
    this.view = view;
    this.bytes = bytes;
    this.say = say;
    this.pages = [];
    this.marks = new Map();
    this.terms = [];
    this.clean = null;      // the page as it was drawn, with no marks: { pageNum, image }
    this.drag = null;
    this.closed = false;
    this.dragging(false);
  }

  /** Reads the document's words, and marks what another program marked for redaction and never applied. */
  async read() {
    this.bytes = await pressIn(this.bytes);
    const { pdf, close } = await env.open(this.bytes);
    try {
      this.pages = await readPages(pdf, env.OPS);
      for (const [n, boxes] of await unappliedMarkers(this.bytes, pdf)) this.on(n).boxes.push(...boxes);
    } finally { await close(); }
    this.changed();
  }

  on(n) {
    if (!this.marks.has(n)) this.marks.set(n, { words: new Set(), boxes: [] });
    return this.marks.get(n);
  }

  bars(n) {
    const marked = this.marks.get(n);
    return marked && this.pages[n - 1] ? barsFor(this.pages[n - 1].words, marked.words) : [];
  }

  /** How many places are marked, and on which pages. */
  count() {
    let total = 0;
    const pages = [];
    for (const n of [...this.marks.keys()].sort((a, b) => a - b)) {
      const here = this.bars(n).length + this.marks.get(n).boxes.length;
      if (here) { total += here; pages.push(n); }
    }
    return { total, pages };
  }

  /** After any change to the marks: the line that counts them, the buttons and the picture. */
  changed() {
    this.warned = false;
    const { total, pages } = this.count();
    $('redact-count').textContent = total ? `${places(total)} marked, on ${describePages(pages)}. Click one to take it off.` : 'Nothing marked yet.';
    this.showButtons(false);
    this.paint();
  }

  showButtons(busy) {
    const none = this.count().total === 0;
    for (const id of ['redact-term', 'redact-find', 'redact-mode', 'redact-cancel']) $(id).disabled = busy;
    $('redact-apply').textContent = none ? 'Black out' : `Black out ${this.count().total}`;
    $('redact-clear').disabled = busy || none;
    $('redact-apply').disabled = busy || none;
    this.busy = busy;
  }

  // ─── Finding ──────────────────────────────────────────────────────────────────

  find(term) {
    if (!isSearchable(term)) { this.say('Type a name, number or address to find.'); return; }
    let found = 0, first = 0;
    this.pages.forEach(({ words }, i) => {
      for (const hit of findTerm(words, term)) {
        found++;
        first ||= i + 1;
        for (const w of hit) this.on(i + 1).words.add(w);
      }
    });
    if (found && !this.terms.includes(term)) this.terms.push(term);
    const unread = this.pages.flatMap(({ unread: u }, i) => (u ? [i + 1] : []));
    const warning = unread.length
      ? ` ${describePages(unread).replace(/^p/, 'P')} ${unread.length === 1 ? 'has' : 'have'} writing Find cannot see. Press Cancel, choose Redo OCR in Tools, then Redact again, or mark it by hand.`
      : '';
    this.changed();
    if (first && !this.marks.get(this.view.pageNum)?.words.size) this.view.goTo(first);
    this.say((found ? `Found in ${places(found)}. Check each page.` : 'Not found. Check the spelling, or mark it by hand.') + warning);
  }

  clear() {
    this.marks.clear();
    this.terms = [];
    this.say('');
    this.changed();
  }

  // ─── Drawing the marks ────────────────────────────────────────────────────────

  /** The window has just drawn a page: keep a clean copy, then draw its marks. */
  drawn(canvas) {
    this.clean = { pageNum: this.view.pageNum, image: canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height) };
    this.paint();
  }

  paint() {
    const canvas = $(CANVAS);
    const page = this.pages[this.view.pageNum - 1];
    if (this.closed || !page || this.clean?.pageNum !== this.view.pageNum || this.clean.image.width !== canvas.width) return;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.putImageData(this.clean.image, 0, 0);
    const [sx, sy] = [canvas.width / page.width, canvas.height / page.height];
    const boxes = [...this.bars(this.view.pageNum).map((b) => b.box), ...(this.marks.get(this.view.pageNum)?.boxes ?? [])];
    if (this.drag?.moved) {
      if (this.drag.box) boxes.push(this.dragBox());
      else boxes.push(...barsFor(page.words, new Set(this.dragWords(page))).map((b) => b.box));
    }
    const colour = getComputedStyle(canvas).getPropertyValue('--redact-mark').trim();
    ctx.save();
    ctx.fillStyle = colour;
    ctx.strokeStyle = colour;
    ctx.lineWidth = Math.max(1, canvas.width / 600);
    for (const [x0, y0, x1, y1] of boxes) {
      ctx.globalAlpha = 0.3;
      ctx.fillRect(x0 * sx, y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy);
      ctx.globalAlpha = 1;
      ctx.strokeRect(x0 * sx, y0 * sy, (x1 - x0) * sx, (y1 - y0) * sy);
    }
    ctx.restore();
    canvas.dataset.marks = String(boxes.length);   // what is on show, for the interface checks
  }

  // ─── Marking by hand ──────────────────────────────────────────────────────────

  dragBox() {
    const { from, to } = this.drag;
    return [Math.min(from.x, to.x), Math.min(from.y, to.y), Math.max(from.x, to.x), Math.max(from.y, to.y)];
  }

  dragWords(page) {
    const { start, to } = this.drag;
    const end = wordNear(page.words, to);
    return end === -1 ? [start] : wordsBetween(page.words, start, end);
  }

  /** A pointer's place on the page, in points from its top left. */
  point(e, page) {
    const r = $(CANVAS).getBoundingClientRect();
    return { x: ((e.clientX - r.left) / r.width) * page.width, y: ((e.clientY - r.top) / r.height) * page.height };
  }

  press(e) {
    const page = this.pages[this.view.pageNum - 1];
    if (this.drag) { this.drag = null; this.paint(); return; }   // a second finger: a pinch, not a mark
    if (this.busy || !page || e.button > 0 || this.clean?.pageNum !== this.view.pageNum) return;
    const from = this.point(e, page);
    this.drag = { id: e.pointerId, from, to: from, x: e.clientX, y: e.clientY, moved: false, box: this.box, start: wordNear(page.words, from) };
    $(CANVAS).setPointerCapture?.(e.pointerId);
    e.preventDefault();
  }

  move(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    d.to = this.point(e, this.pages[this.view.pageNum - 1]);
    if (!d.moved && Math.hypot(e.clientX - d.x, e.clientY - d.y) > 4 && (d.box || d.start !== -1)) d.moved = true;
    if (d.moved) this.paint();
  }

  lift(e) {
    const d = this.drag;
    if (!d || d.id !== e.pointerId) return;
    const n = this.view.pageNum;
    const page = this.pages[n - 1];
    const words = d.moved && !d.box ? this.dragWords(page) : null;
    const box = d.moved && d.box ? this.dragBox() : null;
    this.drag = null;
    if (box) {
      if (box[2] - box[0] > 2 && box[3] - box[1] > 2) this.on(n).boxes.push([Math.max(0, box[0]), Math.max(0, box[1]), Math.min(page.width, box[2]), Math.min(page.height, box[3])]);
    } else if (words) for (const w of words) this.on(n).words.add(w);
    else if (!this.unmark(n, d.from)) {
      if (d.box) return;
      if (d.start === -1) { this.say(page.words.length ? 'Start on a word, or press Mark words to draw a box instead.' : 'This page has no text to mark. Press Mark words to draw a box instead, or Cancel, then Redo OCR in Tools.'); return; }
      this.on(n).words.add(d.start);
    }
    this.say('');   // the count shows again
    this.changed();
  }

  /** What dragging does: draw a box, or mark words. The button says which, and swaps the two. */
  dragging(box) {
    this.box = box;
    $('redact-mode-label').textContent = box ? 'Draw a box' : 'Mark words';
  }

  cancelDrag() { this.drag = null; this.paint(); }

  /** Takes off the mark at a point. True when there was one. */
  unmark(n, at) {
    const marked = this.marks.get(n);
    if (!marked) return false;
    const k = marked.boxes.findIndex((b) => inside(b, at));
    if (k !== -1) { marked.boxes.splice(k, 1); return true; }
    const bar = this.bars(n).find((b) => inside(b.box, at));
    if (!bar) return false;
    for (const w of bar.words) marked.words.delete(w);
    return true;
  }

  // ─── Finishing ────────────────────────────────────────────────────────────────

  /** The new file with everything marked blacked out. */
  run() {
    return redactDocument(this.bytes, this.marks, env, {
      terms: this.terms, pages: this.pages,
      onPage: (done, total) => this.say(`Blacking out: page ${done} of ${total}…`),
    });
  }

  /** The terms still in a text, such as the title the index will show. */
  termsIn(text) {
    const words = text.split(/\s+/).filter(Boolean).map((t) => ({ text: t }));
    return this.terms.filter((term) => findTerm(words, term).length > 0);
  }

  close() {
    this.closed = true;
    delete $(CANVAS).dataset.marks;
    this.clean = null;
    this.bytes = null;
    this.pages = [];
  }
}

/** Wires the panel once; `current()` is the open Redactor, or nothing. */
export function wireRedactPanel(current, { onCancel, onApply }) {
  const canvas = $(CANVAS);
  const find = () => current()?.find($('redact-term').value.trim());
  $('redact-find').addEventListener('click', find);
  $('redact-term').addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); find(); } });
  $('redact-mode').addEventListener('click', () => { const r = current(); r?.dragging(!r.box); });
  $('redact-clear').addEventListener('click', () => current()?.clear());
  $('redact-cancel').addEventListener('click', onCancel);
  $('redact-apply').addEventListener('click', onApply);
  canvas.addEventListener('pointerdown', (e) => current()?.press(e));
  canvas.addEventListener('pointermove', (e) => current()?.move(e));
  canvas.addEventListener('pointerup', (e) => current()?.lift(e));
  canvas.addEventListener('pointercancel', () => current()?.cancelDrag());
}
