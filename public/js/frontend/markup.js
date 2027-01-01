/**
 * BundleTool
 * Copyright (c) 2026 CaseForge
 *
 * markup.js
 * The highlighter and the pen in the document window (rotate.js). Mark swaps the window's buttons for this
 * panel. A mark is kept apart from the page until the window writes it (bundletoolMarkup.js), so Undo only drops the last
 * one. Marks are drawn on the window's own canvas, over a copy of the page as it was drawn, so they follow the zoom.
 *
 * Loaded when it is first chosen.
 */
import { TOOLS, levelled, drawMarks } from '../bundletoolMarkup.js';
import { describePages } from '../bundletoolPdfSafety.js';

const $ = (id) => document.getElementById(id);
const CANVAS = 'rotate-preview';
const css = ([r, g, b]) => `rgb(${[r, g, b].map((v) => Math.round(v * 255)).join(' ')})`;

export class Marker {
  /** @param {{view: object, bytes: Uint8Array}} host - the window's page view and the stored file's bytes */
  constructor({ view, bytes }) {
    this.view = view;
    this.bytes = bytes;
    this.marks = [];        // in the order drawn: { page, tool, points (fractions of the page as shown), pdf: { points, width } }
    this.clean = null;      // the page as it was drawn, with no marks: { pageNum, image }
    this.line = null;
    this.choose('highlighter');
  }

  choose(tool) {
    this.tool = tool;
    $('markup-tool-label').textContent = tool === 'pen' ? 'Pen' : 'Highlighter';
  }

  count() {
    return { total: this.marks.length, pages: [...new Set(this.marks.map((m) => m.page))].sort((a, b) => a - b) };
  }

  /** After any change to the marks: the line that counts them, the buttons and the picture. */
  changed() {
    const { total, pages } = this.count();
    $('markup-count').textContent = total ? `${total} ${total === 1 ? 'mark' : 'marks'}, on ${describePages(pages)}.` : 'Draw on the page.';
    this.showButtons(false);
    this.paint();
  }

  showButtons(busy) {
    this.busy = busy;
    $('markup-save').textContent = this.marks.length ? `Save ${this.marks.length}` : 'Save';
    for (const id of ['markup-tool', 'markup-cancel']) $(id).disabled = busy;
    for (const id of ['markup-undo', 'markup-save']) $(id).disabled = busy || !this.marks.length;
  }

  undo() {
    const last = this.marks.pop();
    if (!last) return;
    this.changed();
    if (last.page !== this.view.pageNum) this.view.goTo(last.page);   // so that what went is seen to go
  }

  // ─── Drawing ──────────────────────────────────────────────────────────────────

  /** The window has just drawn a page: keep a clean copy, then draw its marks. */
  drawn(canvas) {
    this.clean = { pageNum: this.view.pageNum, image: canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height) };
    this.paint();
  }

  paint() {
    const canvas = $(CANVAS);
    if (this.clean?.pageNum !== this.view.pageNum || this.clean.image.width !== canvas.width) return;
    const ctx = canvas.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.putImageData(this.clean.image, 0, 0);
    const here = this.marks.filter((m) => m.page === this.view.pageNum);
    for (const { tool, points } of this.line ? [...here, this.line] : here) {
      ctx.save();
      if (tool === 'highlighter') ctx.globalCompositeOperation = 'multiply';
      ctx.strokeStyle = css(TOOLS[tool].colour);
      ctx.lineWidth = canvas.width * TOOLS[tool].width;
      ctx.lineCap = 'round';
      ctx.lineJoin = 'round';
      ctx.beginPath();
      ctx.moveTo(points[0][0] * canvas.width, points[0][1] * canvas.height);
      for (const [x, y] of points.length > 1 ? points.slice(1) : points) ctx.lineTo(x * canvas.width, y * canvas.height);
      ctx.stroke();
      ctx.restore();
    }
    canvas.dataset.marks = String(here.length);   // what is on show, for the interface checks
  }

  /** A pointer's place as fractions of the page, kept inside its edges. */
  point(e) {
    const r = $(CANVAS).getBoundingClientRect();
    const part = (v, size) => (size > 0 ? Math.min(1, Math.max(0, v / size)) : 0);
    return [part(e.clientX - r.left, r.width), part(e.clientY - r.top, r.height)];
  }

  press(e) {
    if (this.line) { this.line = null; this.paint(); return; }   // a second finger: a pinch, not a mark
    if (this.busy || e.button > 0 || this.clean?.pageNum !== this.view.pageNum) return;
    this.line = { id: e.pointerId, tool: this.tool, points: [this.point(e)] };
    $(CANVAS).setPointerCapture?.(e.pointerId);
    e.preventDefault();
    this.paint();
  }

  move(e) {
    if (this.line?.id !== e.pointerId) return;
    this.line.points.push(this.point(e));
    this.paint();
  }

  lift(e) {
    if (this.line?.id !== e.pointerId) return;
    const { tool, points: drawn } = this.line;
    this.line = null;
    const { page, pageNum } = this.view;
    if (!page) return;
    const shown = page.getViewport({ scale: 1, rotation: this.view.rotation() });
    const width = shown.width * TOOLS[tool].width;
    let onPage = drawn.map(([x, y]) => [x * shown.width, y * shown.height]);
    if (tool === 'highlighter') onPage = levelled(onPage, width);
    this.marks.push({
      page: pageNum, tool,
      points: onPage.map(([x, y]) => [x / shown.width, y / shown.height]),
      // The page's own units and direction, whatever way up it is shown.
      pdf: { points: onPage.map(([x, y]) => shown.convertToPdfPoint(x, y)), width: width / (page.userUnit || 1) },
    });
    this.changed();
  }

  cancelLine() { this.line = null; this.paint(); }

  // ─── Finishing ────────────────────────────────────────────────────────────────

  /** The file with the marks on its pages. */
  run() {
    const byPage = new Map();
    for (const { page, tool, pdf } of this.marks) byPage.set(page, [...(byPage.get(page) ?? []), { tool, ...pdf }]);
    return drawMarks(this.bytes, byPage);
  }

  close() {
    delete $(CANVAS).dataset.marks;
    this.clean = null;
    this.line = null;
    this.bytes = null;
  }
}

/** Wires the panel once; `current()` is the open Marker, or nothing. */
export function wireMarkupPanel(current, { onCancel, onSave }) {
  const canvas = $(CANVAS);
  $('markup-tool').addEventListener('click', () => { const m = current(); m?.choose(m.tool === 'pen' ? 'highlighter' : 'pen'); });
  $('markup-undo').addEventListener('click', () => current()?.undo());
  $('markup-cancel').addEventListener('click', onCancel);
  $('markup-save').addEventListener('click', onSave);
  canvas.addEventListener('pointerdown', (e) => current()?.press(e));
  canvas.addEventListener('pointermove', (e) => current()?.move(e));
  canvas.addEventListener('pointerup', (e) => current()?.lift(e));
  canvas.addEventListener('pointercancel', () => current()?.cancelLine());
}
