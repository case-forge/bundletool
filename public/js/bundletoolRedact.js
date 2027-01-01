/**
 * BundleTool
 * Copyright (c) 2026 CaseForge
 *
 * bundletoolRedact.js
 * Blacking out words for good. The browser (frontend/redact.js) and the command line (scripts/cliRedact.mjs) both run
 * this file; each only brings its own canvas and its own way of opening a PDF (the `env` of redactDocument).
 *
 * HOW A PAGE IS REDACTED. The page is drawn as a picture, the bars are painted on the picture, and the picture takes the
 * page's place. Nothing of the old page is kept, so there is no text, form value, comment or image left under a bar. The
 * words that are not covered go back over the picture as an invisible text layer, the one a scan gets from OCR, so the
 * page can still be searched. Pages with no bar on them are copied as they are.
 *
 * WHERE THE BARS GO. pdf.js gives text in runs, not words. A run is cut into words with the widths of the font's own
 * glyphs, and each end of a bar is then moved out to the nearest clear paper in the picture, so a bar covers whole
 * letters and stops at the word's edge (fitBar).
 *
 * WHAT ELSE COULD BRING THE OLD PAGE BACK. The result is a new file, so bookmarks, document properties, attachments and
 * the tag tree are not carried. A page that is kept can still point at one that was redacted (a link, a form field, a
 * list of images shared by every page), so those ties are cut before it is copied (cutTies). The result is then read
 * back, and an error is raised if a covered word can still be read.
 */

import { PDFDocument, PDFName, PDFDict, PDFArray, PDFRef, PDFStream, PDFRawStream, PDFString, PDFHexString, PDFNumber, StandardFonts, decodePDFRawStream, pushGraphicsState, popGraphicsState, concatTransformationMatrix, drawObject } from './bundletoolPdfLib.js';
import { loadPdf } from './bundletoolPdfLoad.js';
import { flattenForms, prepareSourceForMerge } from './bundletoolPdfSafety.js';
import { addLinkAnnotation } from './bundletoolLinks.js';
import { embedOcrLayer, wordShape, OCR_MAX_IMAGE_PIXELS } from './bundletoolOcr.js';
import { findOversizedImagePages } from './bundletoolPdfInspect.js';

const N = (name) => PDFName.of(name);

/** The picture of a redacted page: print quality, held to what an iPhone's canvas can draw (16,777,216 pixels). */
export const REDACT_DPI = 300;
const MAX_PIXELS = 16_000_000;

/** A line of text reaches this far above and below its baseline, in font sizes. */
const ASCENT = 0.8;
const DESCENT = 0.24;
/** From this share of the page up, a picture can hold writing the page's text does not have. A logo is well under it. */
const PICTURE_SHARE = 0.1;

/** Something a person has to know about, in words fit to show them. */
export class RedactError extends Error {
  constructor(message) { super(message); this.name = 'RedactError'; }
}

/** @typedef {[number, number, number, number]} Box  x0, y0, x1, y1 in points from the top left of the page as it is shown */
/** @typedef {{text: string, box: Box, em: number, base: number, dir: 'h'|'v'|'other'}} Word */

// ─── Before anything is read ────────────────────────────────────────────────────

/**
 * What a person sees on a page but its text does not hold: the values typed into a form, and comments, stamps and text
 * typed over the page. They are made part of the page here, so that a search finds them and a mark covers them. Every
 * other function is given the bytes this returns.
 *
 * @param {Uint8Array} bytes
 * @returns {Promise<Uint8Array>} the same bytes when there was nothing to press in
 */
export async function pressIn(bytes) {
  const { doc } = await loadPdf(bytes);
  let changed = flattenForms(doc);
  for (const page of doc.getPages()) changed = pressAnnotations(doc, page) || changed;
  return changed ? doc.save() : bytes;
}

/** Never drawn onto the page: links have no look of their own, popups are closed notes, and markers are read as marks. */
const NOT_PRESSED = new Set(['Link', 'Popup', 'Redact']);
const HIDDEN_FLAGS = 2 | 32;   // Hidden, NoView

function pressAnnotations(doc, page) {
  const { context } = doc;
  const annots = context.lookup(page.node.get(N('Annots')));
  if (!(annots instanceof PDFArray)) return false;
  const numbers = (value, fallback) => {
    const list = context.lookup(value);
    const out = list instanceof PDFArray ? list.asArray().map((v) => context.lookup(v)).map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN)) : [];
    return out.length === fallback.length && out.every(Number.isFinite) ? out : fallback;
  };
  const kept = PDFArray.withContext(context);
  let pressed = false;
  for (const entry of annots.asArray()) {
    const annot = context.lookup(entry);
    if (!(annot instanceof PDFDict)) continue;
    const subtype = annot.get(N('Subtype'));
    const flags = context.lookup(annot.get(N('F')));
    if (NOT_PRESSED.has(subtype instanceof PDFName ? subtype.decodeText() : '') || (flags instanceof PDFNumber && flags.asNumber() & HIDDEN_FLAGS)) { kept.push(entry); continue; }
    const looks = context.lookup(annot.get(N('AP')));
    let ref = looks instanceof PDFDict ? looks.get(N('N')) : undefined;
    const states = context.lookup(ref);
    if (states instanceof PDFDict) ref = annot.get(N('AS')) instanceof PDFName ? states.get(annot.get(N('AS'))) : undefined;
    const look = context.lookup(ref);
    if (!(ref instanceof PDFRef) || !(look instanceof PDFStream)) { kept.push(entry); continue; }
    // PDF 32000-1, 12.5.5: the look's box, turned by its own matrix, is fitted to the annotation's rectangle.
    const [bx0, by0, bx1, by1] = numbers(look.dict.get(N('BBox')), [0, 0, 1, 1]);
    const m = numbers(look.dict.get(N('Matrix')), [1, 0, 0, 1, 0, 0]);
    const rect = numbers(annot.get(N('Rect')), [0, 0, 0, 0]);
    const corners = [[bx0, by0], [bx1, by0], [bx1, by1], [bx0, by1]].map(([x, y]) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]]);
    const [tx0, tx1] = [Math.min(...corners.map((c) => c[0])), Math.max(...corners.map((c) => c[0]))];
    const [ty0, ty1] = [Math.min(...corners.map((c) => c[1])), Math.max(...corners.map((c) => c[1]))];
    const [rx0, ry0] = [Math.min(rect[0], rect[2]), Math.min(rect[1], rect[3])];
    const sx = tx1 > tx0 ? Math.abs(rect[2] - rect[0]) / (tx1 - tx0) : 1;
    const sy = ty1 > ty0 ? Math.abs(rect[3] - rect[1]) / (ty1 - ty0) : 1;
    look.dict.set(N('Type'), N('XObject'));
    look.dict.set(N('Subtype'), N('Form'));
    const name = page.node.newXObject('Pressed', ref);
    page.pushOperators(pushGraphicsState(), concatTransformationMatrix(sx, 0, 0, sy, rx0 - tx0 * sx, ry0 - ty0 * sy), drawObject(name), popGraphicsState());
    pressed = true;
  }
  if (pressed) page.node.set(N('Annots'), kept);
  return pressed;
}

// ─── Reading a page ─────────────────────────────────────────────────────────────

const multiply = (m, n) => [
  m[0] * n[0] + m[2] * n[1], m[1] * n[0] + m[3] * n[1],
  m[0] * n[2] + m[2] * n[3], m[1] * n[2] + m[3] * n[3],
  m[0] * n[4] + m[2] * n[5] + m[4], m[1] * n[4] + m[3] * n[5] + m[5],
];

/** From what a page draws: each font's glyph widths, the area its pictures cover, and whether it has an OCR layer. */
function readOperators({ fnArray, argsArray }, OPS) {
  const widths = new Map();
  const stack = [];
  let ctm = [1, 0, 0, 1, 0, 0];
  let font = null;
  let pictures = 0, invisible = false, paints = false;
  const PAINTS = new Set([OPS.fill, OPS.eoFill, OPS.stroke, OPS.fillStroke, OPS.eoFillStroke, OPS.constructPath, OPS.shadingFill]);
  const IMAGES = new Set([OPS.paintImageXObject, OPS.paintInlineImageXObject, OPS.paintImageMaskXObject, OPS.paintImageXObjectRepeat, OPS.paintInlineImageXObjectGroup, OPS.paintImageMaskXObjectGroup]);
  for (let i = 0; i < fnArray.length; i++) {
    const fn = fnArray[i];
    const args = argsArray[i];
    if (fn === OPS.save) stack.push([ctm, font]);
    else if (fn === OPS.restore || fn === OPS.paintFormXObjectEnd) [ctm, font] = stack.pop() ?? [ctm, font];
    else if (fn === OPS.paintFormXObjectBegin) { stack.push([ctm, font]); if (args?.[0]) ctm = multiply(ctm, args[0]); }
    else if (fn === OPS.transform) ctm = multiply(ctm, args);
    else if (fn === OPS.setFont) { font = args[0]; if (!widths.has(font)) widths.set(font, new Map()); }
    else if (fn === OPS.setTextRenderingMode) { if (args[0] === 3) invisible = true; }
    else if (IMAGES.has(fn)) { pictures += Math.abs(ctm[0] * ctm[3] - ctm[1] * ctm[2]); paints = true; }
    else if (PAINTS.has(fn)) paints = true;
    else if ((fn === OPS.showText || fn === OPS.showSpacedText) && font != null) {
      const known = widths.get(font);
      for (const g of args[0] ?? []) {
        if (!g || typeof g !== 'object' || !g.unicode || !(g.width > 0)) continue;
        const letters = [...g.unicode];
        for (const ch of letters) if (!known.has(ch)) known.set(ch, g.width / letters.length / 1000);
      }
    }
  }
  return { widths, pictures, invisible, paints };
}

/** Where each character of a text run starts, 0 to 1 along it, with one more entry for its end. */
function characterStarts(item, size, widths) {
  const chars = [...item.str];
  const known = widths.get(item.fontName);
  const own = chars.map((ch) => (known?.get(ch) ?? (/\s/.test(ch) ? 0.25 : 0.5)) * size);
  const total = own.reduce((a, b) => a + b, 0);
  // Justified text stretches its spaces, so what is left over goes to them. With no spaces, every letter takes a share.
  const spaces = chars.filter((ch) => /\s/.test(ch)).length;
  const spare = item.width - total;
  const each = spaces ? spare / spaces : 0;
  const toSpaces = spaces > 0 && each > -0.2 * size;
  const starts = [0];
  let at = 0;
  chars.forEach((ch, i) => {
    at += toSpaces ? own[i] + (/\s/.test(ch) ? each : 0) : own[i] * (total ? item.width / total : 1);
    starts.push(item.width ? at / item.width : 0);
  });
  return { chars, starts };
}

const union = (a, b) => [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[2], b[2]), Math.max(a[3], b[3])];

/** Two words on one line, `gap` the space between them in points (negative when they overlap). Null on different lines. */
function gapOnLine(a, b) {
  if (a.dir !== b.dir || a.dir === 'other' || Math.abs(a.base - b.base) > 0.3 * Math.max(a.em, b.em)) return null;
  const [lo, hi] = a.dir === 'h' ? [0, 2] : [1, 3];
  return Math.max(b.box[lo] - a.box[hi], a.box[lo] - b.box[hi]);
}

/**
 * The words of one page, in the order the page draws them.
 *
 * @param {object} page - a pdf.js page
 * @param {object} OPS - pdf.js's OPS
 * @returns {Promise<{width: number, height: number, words: Word[], unread: boolean}>} `unread` is true for a page with
 *   something on it that its text does not cover (a scan with no OCR layer, a large picture), so a search can miss words.
 */
export async function readPage(page, OPS) {
  const viewport = page.getViewport({ scale: 1 });
  const content = await page.getTextContent({ disableNormalization: true });
  const drawn = readOperators(await page.getOperatorList(), OPS);
  const words = [];
  let joinable = false;   // the last word reached the end of its run, with no space after it
  for (const item of content.items) {
    if (typeof item.str !== 'string' || !item.str) continue;
    if (!item.str.trim()) { joinable = false; continue; }
    const [a, b, c, d, e, f] = item.transform;
    const along = Math.hypot(a, b) || Math.hypot(c, d) || 1;
    const em = item.height || Math.hypot(c, d) || along;
    const ux = a / along, uy = b / along;
    const { chars, starts } = characterStarts(item, along, drawn.widths);
    const whole = content.styles?.[item.fontName]?.vertical || item.dir === 'rtl';
    const at = (s, t) => viewport.convertToViewportPoint(e + s * ux - t * uy, f + s * uy + t * ux);
    let i = 0;
    let first = true;
    while (i < chars.length) {
      if (/\s/.test(chars[i])) { i++; first = false; continue; }
      let j = i;
      while (j < chars.length && (whole || !/\s/.test(chars[j]))) j++;
      const s0 = starts[i] * item.width, s1 = starts[j] * item.width;
      const corners = [at(s0, -DESCENT * em), at(s1, -DESCENT * em), at(s1, ASCENT * em), at(s0, ASCENT * em)];
      const xs = corners.map((p) => p[0]), ys = corners.map((p) => p[1]);
      const [p0, p1] = [at(s0, 0), at(s1, 0)];
      const dx = Math.abs(p1[0] - p0[0]), dy = Math.abs(p1[1] - p0[1]);
      const dir = whole ? 'other' : dy <= 0.09 * dx ? 'h' : dx <= 0.09 * dy ? 'v' : 'other';
      const upright = dir === 'h' && p1[0] >= p0[0] && corners[3][1] < p0[1];
      const word = {
        text: chars.slice(i, j).join(''), box: [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)],
        em, base: dir === 'v' ? p0[0] : (p0[1] + p1[1]) / 2, dir, upright,
      };
      // A word drawn in two runs (a change of font, letters placed one by one) is still one word.
      const before = words[words.length - 1];
      const gap = first && joinable && before ? gapOnLine(before, word) : null;
      if (gap !== null && gap < 0.12 * em && gap > -0.5 * em) {
        before.text += word.text;
        before.box = union(before.box, word.box);
        before.em = Math.max(before.em, em);
      } else if (word.box[2] > word.box[0] && word.box[3] > word.box[1]) words.push(word);
      first = false;
      i = j;
    }
    joinable = !/\s$/.test(item.str) && !item.hasEOL;
  }
  const share = drawn.pictures / ((viewport.width * viewport.height) / (page.userUnit || 1) ** 2);
  const unread = words.length === 0 ? drawn.paints : share >= PICTURE_SHARE && !drawn.invisible;
  return { width: viewport.width, height: viewport.height, words, unread };
}

/** Every page of a document opened with pdf.js, read with readPage. */
export async function readPages(pdf, OPS) {
  const pages = [];
  for (let n = 1; n <= pdf.numPages; n++) {
    const page = await pdf.getPage(n);
    pages.push(await readPage(page, OPS));
    page.cleanup();
  }
  return pages;
}

// ─── Finding words ──────────────────────────────────────────────────────────────

/**
 * The letters and digits of a text, folded so the same word matches however it was typed or read: capitals and accents
 * are dropped, and 0/O and 1/l/I, which OCR confuses, count as the same. `starts` and `ends` mark a character with no
 * letter or digit straight before or after it.
 */
function foldedLetters(text) {
  const out = [];
  let open = false;
  for (const ch of text.normalize('NFKD').toLowerCase()) {
    if (/\p{M}/u.test(ch)) continue;
    if (!/[\p{L}\p{N}]/u.test(ch)) { if (open) out[out.length - 1].ends = true; open = false; continue; }
    out.push({ ch: ch === '0' ? 'o' : ch === '1' || ch === 'i' ? 'l' : ch, starts: !open, ends: false });
    open = true;
  }
  if (open) out[out.length - 1].ends = true;
  return out;
}

/** True when a term has something in it to search for. */
export const isSearchable = (term) => foldedLetters(term).length > 0;

/**
 * Every place a term is found in a page's words, each as the numbers of the words it touches. Spaces, punctuation and
 * line breaks between words are ignored, so "SW1A 1AA" finds "sw1a1aa" and a name hyphenated over two lines is found. A
 * match starts and ends with a whole word ("Ann" does not find "Annual"), a plural or possessive s aside.
 */
export function findTerm(words, term) {
  const needle = foldedLetters(term).map((l) => l.ch).join('');
  if (!needle) return [];
  const letters = words.flatMap((w, word) => foldedLetters(w.text).map((l) => ({ ...l, word })));
  const text = letters.map((l) => l.ch).join('');
  // Characters outside the basic plane take two places in a string and one in `letters`; they are searched by letter.
  const plain = text.length === letters.length;
  const hits = [];
  for (let i = 0; i + 1 <= letters.length; i++) {
    if (plain) { i = text.indexOf(needle, i); if (i === -1) break; }
    let k = i, taken = '';
    while (k < letters.length && taken.length < needle.length) taken += letters[k++].ch;
    if (taken !== needle) continue;
    const last = letters[k - 1];
    const ended = last.ends || (letters[k]?.ch === 's' && letters[k].ends && letters[k].word === last.word);
    if (letters[i].starts && ended) hits.push([...new Set(letters.slice(i, k).map((l) => l.word))]);
  }
  return hits;
}

// ─── Bars ───────────────────────────────────────────────────────────────────────

/** Marked words as bars: words next to each other on a line share one, so the bar does not show where each one ends. */
export function barsFor(words, marked) {
  const bars = [];
  let last = -2;
  for (const i of [...marked].sort((a, b) => a - b)) {
    const word = words[i];
    if (!word) continue;
    const bar = bars[bars.length - 1];
    const gap = bar && last === i - 1 ? gapOnLine(words[last], word) : null;
    if (gap !== null && gap < 1.2 * word.em) {
      bar.box = union(bar.box, word.box);
      bar.em = Math.max(bar.em, word.em);
      bar.words.push(i);
    } else bars.push({ box: [...word.box], em: word.em, dir: word.dir, words: [i] });
    last = i;
  }
  return bars;
}

/**
 * Moves a bar's edges to clear paper in the picture of the page. Along the line each end goes outwards until it meets a
 * gap as wide as the space between words, so an estimate a little short of the word never leaves part of a letter
 * showing. Above and below, an edge goes outwards until a row with no ink. An edge that finds no clear paper close by
 * (text on a pattern, a line touching the next) moves out a little and stays there.
 *
 * @param {{box: Box, em: number, dir: string}} bar
 * @param {{data: Uint8ClampedArray, width: number, height: number}} image - the page's picture
 * @param {number} scale - pixels in a point
 * @returns {Box}
 */
export function fitBar({ box, em, dir }, image, scale) {
  const pad = 0.05 * em;
  if (dir === 'other') return [box[0] - pad, box[1] - pad, box[2] + pad, box[3] + pad];
  const { data, width, height } = image;
  const e = em * scale;
  const sideways = dir === 'v';
  // Worked out along the line (u) and across it (v), whichever way the line runs.
  const [u0, v0, u1, v1] = (sideways ? [box[1], box[0], box[3], box[2]] : box).map((x) => x * scale);
  const [uMax, vMax] = sideways ? [height, width] : [width, height];
  const light = (u, v) => {
    const o = (sideways ? u * width + v : v * width + u) * 4;
    return (data[o] * 299 + data[o + 1] * 587 + data[o + 2] * 114) / 1000;
  };
  const clamp = (x, max) => Math.min(Math.max(Math.round(x), 0), max - 1);

  // The paper is the most common shade inside the bar: less than half of a line of text is ink.
  const shades = [];
  const step = Math.max(1, Math.floor(e / 20));
  for (let v = clamp(v0, vMax); v <= clamp(v1, vMax); v += step) for (let u = clamp(u0, uMax); u <= clamp(u1, uMax); u += step) shades.push(light(u, v));
  shades.sort((a, b) => a - b);
  const paper = shades[shades.length >> 1] ?? 255;
  const ink = (u, v) => Math.abs(light(u, v) - paper) > 55;
  // One dark pixel on its own is dust; two together are ink.
  const clearLine = (isInk, from, to) => {
    let run = 0;
    for (let x = from; x <= to; x++) { run = isInk(x) ? run + 1 : 0; if (run > 1) return false; }
    return true;
  };

  const across = (edge, sign, limit) => {
    const from = clamp(u0, uMax), to = clamp(u1, uMax);
    const start = Math.round(edge);
    for (let k = 0; k <= limit * e; k++) {
      const v = start + sign * k;
      if (v < 0 || v >= vMax || clearLine((u) => ink(u, v), from, to)) return v + sign;
    }
    return start + sign * 0.06 * e;
  };
  const top = across(v0, -1, 0.45);
  const bottom = across(v1, 1, 0.3);

  const along = (edge, sign) => {
    const from = clamp(top, vMax), to = clamp(bottom, vMax);
    const clear = (u) => u < 0 || u >= uMax || clearLine((v) => ink(u, v), from, to);
    const need = Math.max(2, 0.12 * e);
    const start = Math.round(edge);
    // A little of the gap may lie inside the estimate: it counts, and the edge goes back to where the ink ends.
    let inner = start;
    while (Math.abs(inner - start) < 0.1 * e && clear(inner - sign)) inner -= sign;
    let run = 0, began = inner;
    for (let u = inner; Math.abs(u - start) <= 0.6 * e + need; u += sign) {
      if (!clear(u)) { run = 0; continue; }
      if (run++ === 0) began = u;
      if (run >= need) return began + sign * 0.03 * e;
    }
    return start + sign * 0.08 * e;
  };
  const left = along(u0, -1);
  const right = along(u1, 1);
  const out = sideways ? [top, left, bottom, right] : [left, top, right, bottom];
  return out.map((x) => x / scale);
}

/**
 * True when the picture shows the page's words. A font that cannot be drawn leaves its letters out without an error, and
 * the picture is all that is kept of the page, so a page with words that left no mark is refused, not saved half empty.
 */
function showsItsWords(words, { data, width, height }, scale) {
  const real = words.filter((w) => /[\p{L}\p{N}]/u.test(w.text));
  const blank = real.filter(({ box }) => {
    const x0 = Math.max(0, Math.floor(box[0] * scale)), x1 = Math.min(width, Math.ceil(box[2] * scale));
    const y0 = Math.max(0, Math.floor(box[1] * scale)), y1 = Math.min(height, Math.ceil(box[3] * scale));
    let low = 255, high = 0;
    for (let y = y0; y < y1; y += 2) for (let x = x0; x < x1; x += 2) {
      const g = data[(y * width + x) * 4 + 1];
      if (g < low) low = g;
      if (g > high) high = g;
    }
    // Off the edge of the page there is nothing to show.
    return x1 > x0 && y1 > y0 && high - low < 24;
  });
  return blank.length <= Math.max(2, 0.1 * real.length) && !(real.length && blank.length === real.length);
}

/** The dots per inch a page's picture is made at. */
export function dpiFor(width, height) {
  return Math.min(REDACT_DPI, 72 * Math.sqrt(MAX_PIXELS / (width * height)));
}

/** The words still in view once the bars are down, as recognised words in the pixels of the picture. */
function wordsLeft(words, marked, bars, boxes, scale) {
  const meets = (a, b) => a[0] < b[2] && b[0] < a[2] && a[1] < b[3] && b[1] < a[3];
  const out = [];
  words.forEach((w, i) => {
    if (marked.has(i) || !w.upright) return;
    const [x0, y0, x1, y1] = w.box;
    const dx = 0.15 * (x1 - x0), dy = 0.2 * (y1 - y0);
    // A drawn box that reaches a word at all takes the whole word; a bar only brushes the words beside it.
    if (boxes.some((b) => meets([x0, y0 + dy, x1, y1 - dy], b)) || bars.some((b) => meets([x0 + dx, y0 + dy, x1 - dx, y1 - dy], b))) return;
    // The text layer is placed by a word's ink, as OCR finds it, so the ink's height is worked out from its letters.
    const shape = wordShape(w.text, 1);
    const up = shape ? (1 - shape.descent) / shape.size : 0.6;
    const down = shape ? shape.descent / shape.size : 0;
    out.push({ text: w.text, x0: x0 * scale, x1: x1 * scale, y0: (w.base - up * w.em) * scale, y1: (w.base + down * w.em) * scale });
  });
  return out;
}

// ─── Writing the new file ───────────────────────────────────────────────────────

/** A page's content as text, or null when a part of it cannot be decoded. */
function contentText(context, contents) {
  let c = contents instanceof PDFRef ? context.lookup(contents) : contents;
  if (c === undefined) return '';
  const parts = c instanceof PDFArray ? c.asArray().map((r) => context.lookup(r)) : [c];
  let text = '';
  for (const part of parts) {
    try {
      const bytes = part instanceof PDFRawStream ? decodePDFRawStream(part).decode() : part.getUnencodedContents();
      for (let i = 0; i < bytes.length; i += 32768) text += String.fromCharCode(...bytes.subarray(i, i + 32768));
      text += '\n';
    } catch { return null; }
  }
  return text;
}

/** The reference tags of the pictures and forms a resource dictionary lists. */
function xObjectTags(context, resources) {
  const list = resources instanceof PDFDict ? context.lookup(resources.get(N('XObject'))) : null;
  return list instanceof PDFDict ? list.values().filter((v) => v instanceof PDFRef).map((r) => r.tag) : [];
}

/**
 * Leaves out of a resource dictionary the pictures and forms its content never draws. Many programs give every page one
 * shared list, so a page that is kept can list, and so carry along, a picture only the redacted page shows.
 *
 * @returns {PDFDict} the dictionary to use in its place
 */
function drawnResources(context, resources, text, hidden, depth = 0) {
  if (!(resources instanceof PDFDict)) return resources;
  const list = context.lookup(resources.get(N('XObject')));
  if (!(list instanceof PDFDict)) return resources;
  if (text === null) {
    if (xObjectTags(context, resources).some((t) => hidden.has(t))) throw new RedactError('A page of this document shares its pictures with a page to be blacked out and cannot be read closely enough to tell them apart. Nothing was changed.');
    return resources;
  }
  const drawn = new Set([...text.matchAll(/\/([^\s/()<>[\]{}%]+)/g)].map((m) => N(m[1]).toString()));
  const kept = PDFDict.withContext(context);
  for (const [key, value] of list.entries()) {
    if (!drawn.has(key.toString())) continue;
    kept.set(key, value);
    const form = context.lookup(value);
    if (depth < 8 && form instanceof PDFStream && form.dict.get(N('Subtype')) === N('Form')) {
      const own = context.lookup(form.dict.get(N('Resources')));
      if (own instanceof PDFDict) form.dict.set(N('Resources'), drawnResources(context, own, contentText(context, form), hidden, depth + 1));
    }
  }
  const out = PDFDict.withContext(context);
  for (const [key, value] of resources.entries()) out.set(key, value);
  out.set(N('XObject'), kept);
  return out;
}

/** Cuts what ties the kept pages to the redacted ones, so that copying a kept page cannot bring the other back. */
function cutTies(doc, redacted) {
  const { context } = doc;
  const pages = doc.getPages();
  const hidden = new Set();
  for (const i of redacted) for (const tag of xObjectTags(context, pages[i].node.Resources())) hidden.add(tag);
  pages.forEach((page, i) => {
    if (redacted.has(i)) return;
    const resources = page.node.Resources();
    if (resources) page.node.set(N('Resources'), drawnResources(context, resources, contentText(context, page.node.get(N('Contents'))), hidden));
    // A thumbnail is only a picture of the page. A form field that could not be flattened keeps its look, but not its
    // link to the other places the same field appears.
    page.node.delete(N('Thumb'));
    const annots = context.lookup(page.node.get(N('Annots')));
    if (!(annots instanceof PDFArray)) return;
    for (let k = 0; k < annots.size(); k++) {
      const annot = context.lookup(annots.get(k));
      if (!(annot instanceof PDFDict)) continue;
      for (const key of ['P', 'Popup', 'IRT', ...(annot.get(N('Subtype')) === N('Widget') ? ['Parent'] : [])]) annot.delete(N(key));
    }
  });
  // Last, the content of the redacted pages themselves: a tie nobody thought of then leads to an empty page.
  for (const i of redacted) for (const key of ['Contents', 'Resources', 'Annots', 'Thumb', 'Metadata']) pages[i].node.delete(N(key));
}

/** Empties every comment, link address or label that holds one of the terms. The page's own text is not touched. */
function emptyStrings(doc, terms) {
  if (!terms.length) return;
  const holds = (value) => {
    let text;
    try { text = value.decodeText(); } catch { return false; }
    const words = text.split(/\s+/).filter(Boolean).map((t) => ({ text: t }));
    return terms.some((term) => findTerm(words, term).length > 0);
  };
  const isText = (v) => v instanceof PDFString || v instanceof PDFHexString;
  const clean = (object) => {
    if (object instanceof PDFStream) clean(object.dict);
    else if (object instanceof PDFDict) {
      for (const [key, value] of object.entries()) { if (isText(value)) { if (holds(value)) object.set(key, PDFString.of('')); } else clean(value); }
    } else if (object instanceof PDFArray) {
      for (let i = 0; i < object.size(); i++) { const v = object.get(i); if (isText(v)) { if (holds(v)) object.set(i, PDFString.of('')); } else clean(v); }
    }
  };
  for (const [ref, object] of doc.context.enumerateIndirectObjects()) {
    if (isText(object)) { if (holds(object)) doc.context.assign(ref, PDFString.of('')); } else clean(object);
  }
}

/**
 * The new file: kept pages copied, redacted ones replaced by their pictures.
 *
 * @param {Uint8Array} bytes
 * @param {Map<number, {width: number, height: number, dpi: number, image: {bytes: Uint8Array, kind: 'png'|'jpeg'}, words: object[]}>} pictures - by page number, from 1
 * @param {string[]} terms - terms that must be gone from comments and links too
 */
async function assemble(bytes, pictures, terms) {
  const { doc: src } = await loadPdf(bytes);
  const { links } = prepareSourceForMerge(src);
  const redacted = new Set([...pictures.keys()].map((n) => n - 1));
  cutTies(src, redacted);

  const dst = await PDFDocument.create();
  const kept = src.getPageIndices().filter((i) => !redacted.has(i));
  const copies = new Map((await dst.copyPages(src, kept)).map((page, k) => [kept[k], page]));
  const font = await dst.embedFont(StandardFonts.Helvetica);
  for (const i of src.getPageIndices()) {
    if (copies.has(i)) { dst.addPage(copies.get(i)); continue; }
    const { width, height, dpi, image, words } = pictures.get(i + 1);
    const page = dst.addPage([width, height]);
    const picture = image.kind === 'png' ? await dst.embedPng(image.bytes) : await dst.embedJpg(image.bytes);
    page.drawImage(picture, { x: 0, y: 0, width, height });
    embedOcrLayer(page, font, words, dpi);
  }
  for (const { pageIndex, rect, targetPageIndex } of links) {
    if (redacted.has(pageIndex)) continue;
    try { addLinkAnnotation(dst, dst.getPage(pageIndex), rect, targetPageIndex); } catch { /* a link that cannot be made again is not carried */ }
  }
  emptyStrings(dst, terms);
  return dst.save();
}

/**
 * Blacks out the marked places and returns the new file.
 *
 * @param {Uint8Array} bytes - as pressIn gives them
 * @param {Map<number, {words: Set<number>, boxes: Box[]}>} marks - by page number, from 1: the numbers of the marked
 *   words (as readPages gives them for these same bytes) and any boxes drawn by hand
 * @param {{open: (bytes: Uint8Array) => Promise<{pdf: object, close: () => Promise<void>}>, OPS: object,
 *   canvas: (width: number, height: number) => {canvas: object, context: object, encode: () => Promise<{bytes: Uint8Array, kind: 'png'|'jpeg'}>, free: () => void}}} env
 * @param {{terms?: string[], pages?: object[], onPage?: (done: number, total: number) => void}} [opts] - terms: what was
 *   searched for; one whose every place is marked must be nowhere in the result. pages: readPages' answer, to save
 *   reading the document again.
 * @returns {Promise<{bytes: Uint8Array, pages: number[], bars: number}>}
 */
export async function redactDocument(bytes, marks, env, { terms = [], pages, onPage } = {}) {
  const wanted = [...marks].filter(([, m]) => m.words.size || m.boxes.length).map(([n]) => n).sort((a, b) => a - b);
  if (!wanted.length) throw new RedactError('Nothing is marked to black out.');
  const { doc } = await loadPdf(bytes);
  const tooLarge = findOversizedImagePages(doc, OCR_MAX_IMAGE_PIXELS).filter((n) => wanted.includes(n));
  if (tooLarge.length) throw new RedactError(`Page ${tooLarge[0]} holds a picture too large to draw safely, so nothing was blacked out.`);

  const pictures = new Map();
  const covered = new Map();
  let bars = 0;
  const source = await env.open(bytes);
  try {
    pages ??= await readPages(source.pdf, env.OPS);
    for (const n of wanted) {
      const { words, width, height } = pages[n - 1];
      const { words: marked, boxes } = marks.get(n);
      const dpi = dpiFor(width, height);
      const scale = dpi / 72;
      const page = await source.pdf.getPage(n);
      const surface = env.canvas(Math.round(width * scale), Math.round(height * scale));
      try {
        const { canvas, context } = surface;
        await page.render({ canvasContext: context, canvas, viewport: page.getViewport({ scale }), background: 'white' }).promise;
        const image = context.getImageData(0, 0, canvas.width, canvas.height);
        if (!showsItsWords(words, image, scale)) throw new RedactError(`Some of the words on page ${n} could not be drawn, so the page would have lost them. Nothing was changed.`);
        const fitted = barsFor(words, marked).map((bar) => fitBar(bar, image, scale));
        context.setTransform(1, 0, 0, 1, 0, 0);
        context.globalAlpha = 1;
        context.globalCompositeOperation = 'source-over';
        context.fillStyle = '#000';
        for (const [x0, y0, x1, y1] of [...fitted, ...boxes]) {
          const x = Math.floor(x0 * scale), y = Math.floor(y0 * scale);
          context.fillRect(x, y, Math.ceil(x1 * scale) - x, Math.ceil(y1 * scale) - y);
        }
        bars += fitted.length + boxes.length;
        covered.set(n, [...fitted, ...boxes]);
        pictures.set(n, { width, height, dpi, image: await surface.encode(), words: wordsLeft(words, marked, fitted, boxes, scale) });
      } finally {
        surface.free();
        page.cleanup();
      }
      onPage?.(pictures.size, wanted.length);
    }
  } finally {
    await source.close();
  }

  const gone = terms.filter((term) => isSearchable(term) && pages.every(({ words }, i) => findTerm(words, term).every((hit) => hit.every((w) => marks.get(i + 1)?.words.has(w)))));
  const out = await assemble(bytes, pictures, gone);
  await readBack(out, { covered, gone, count: pages.length }, env);
  return { bytes: out, pages: wanted, bars };
}

/** Reads the finished file and raises an error if anything that was blacked out can still be read. */
async function readBack(bytes, { covered, gone, count }, env) {
  const failed = (why) => { throw new RedactError(`The result was checked and ${why}, so it was not kept. Nothing was changed.`); };
  const result = await env.open(bytes);
  try {
    const pages = await readPages(result.pdf, env.OPS);
    if (pages.length !== count) failed('its page count was wrong');
    for (const [n, boxes] of covered) {
      for (const { box } of pages[n - 1].words) {
        const x = (box[0] + box[2]) / 2, y = (box[1] + box[3]) / 2;
        if (boxes.some((b) => x > b[0] && x < b[2] && y > b[1] && y < b[3])) failed(`text could still be read under a bar on page ${n}`);
      }
    }
    pages.forEach(({ words }, i) => { if (gone.some((term) => findTerm(words, term).length)) failed(`a word that was searched for could still be read on page ${i + 1}`); });
  } finally {
    await result.close();
  }
}

// ─── Markers left by another program ────────────────────────────────────────────

/**
 * The places a PDF editor marked for redaction and never applied (/Redact annotations), as boxes to black out.
 *
 * @param {Uint8Array} bytes
 * @param {object} pdf - the same document, open in pdf.js
 * @returns {Promise<Map<number, Box[]>>} by page number, from 1
 */
export async function unappliedMarkers(bytes, pdf) {
  const { doc } = await loadPdf(bytes);
  const { context } = doc;
  const found = new Map();
  const numbers = (value) => {
    const list = context.lookup(value);
    return list instanceof PDFArray ? list.asArray().map((v) => context.lookup(v)).map((v) => (v instanceof PDFNumber ? v.asNumber() : NaN)) : [];
  };
  for (const [i, page] of doc.getPages().entries()) {
    const annots = context.lookup(page.node.get(N('Annots')));
    if (!(annots instanceof PDFArray)) continue;
    const areas = [];
    for (const entry of annots.asArray()) {
      const annot = context.lookup(entry);
      if (!(annot instanceof PDFDict) || annot.get(N('Subtype')) !== N('Redact')) continue;
      const quads = numbers(annot.get(N('QuadPoints')));
      if (quads.length >= 8 && quads.length % 8 === 0) for (let k = 0; k < quads.length; k += 8) areas.push(quads.slice(k, k + 8));
      else { const [a, b, c, d] = numbers(annot.get(N('Rect'))); areas.push([a, b, c, d]); }
    }
    const good = areas.filter((a) => a.length >= 4 && a.every(Number.isFinite));
    if (!good.length) continue;
    const viewport = (await pdf.getPage(i + 1)).getViewport({ scale: 1 });
    found.set(i + 1, good.map((a) => {
      const points = [];
      for (let k = 0; k < a.length; k += 2) points.push(viewport.convertToViewportPoint(a[k], a[k + 1]));
      const xs = points.map((p) => p[0]), ys = points.map((p) => p[1]);
      return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
    }));
  }
  return found;
}
