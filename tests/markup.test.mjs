/**
 * Pen and highlighter marks written into a PDF (bundletoolMarkup.js): they land where they were drawn, whatever way up the
 * page is, the text under a highlighter stays black and searchable, and a level-ish highlighter line is made level.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { PDFDocument, StandardFonts, degrees } from '../public/js/bundletoolPdfLib.js';
import { drawMarks, levelled, TOOLS } from '../public/js/bundletoolMarkup.js';

const have = (tool) => { try { execFileSync(tool, ['-v'], { stdio: 'ignore' }); return true; } catch { return false; } };
const skip = !(have('pdftoppm') && have('pdftotext')) && 'poppler is needed to look at the page';

/** A page drawn by poppler at 72 dpi: colour at a point from the top left of the page as shown, and its text. */
function look(bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundletool-markup-'));
  try {
    const file = path.join(dir, 'a.pdf');
    fs.writeFileSync(file, bytes);
    const ppm = execFileSync('pdftoppm', ['-cropbox', '-r', '72', file], { maxBuffer: 1 << 26 });
    const head = /^P6\s+(\d+) (\d+)\s+255\s/.exec(ppm.subarray(0, 40).toString('latin1'));
    const [width, height] = [Number(head[1]), Number(head[2])];
    return { width, height, text: execFileSync('pdftotext', [file, '-']).toString(), at: (x, y) => [...ppm.subarray(head[0].length + 3 * (y * width + x), head[0].length + 3 * (y * width + x) + 3)] };
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
const yellow = ([r, g, b]) => r > 240 && g > 200 && b < 90;
const red = ([r, g, b]) => r > 200 && g < 60 && b < 60;

async function page({ turn = 0, crop = false } = {}) {
  const pdf = await PDFDocument.create();
  const p = pdf.addPage([400, 600]);
  p.drawRectangle({ x: 100, y: 490, width: 120, height: 20 });   // solid black, for the highlighter to cross
  p.drawText('Highlight this line', { x: 100, y: 400, size: 14, font: await pdf.embedFont(StandardFonts.Helvetica) });
  if (turn) p.setRotation(degrees(turn));
  if (crop) p.setCropBox(50, 50, 300, 500);
  return pdf.save();
}

for (const [name, options] of [['upright', {}], ['turned right', { turn: 90 }], ['upside down', { turn: 180 }], ['turned left', { turn: 270 }], ['cropped', { crop: true }]]) {
  test(`marks land where they were drawn: ${name}`, { skip }, async () => {
    const pdfjs = await import('/vendor/pdfjs.mjs');
    pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs.worker.mjs';
    const bytes = await page(options);
    const task = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false, verbosity: 0 });
    const shown = await (await task.promise).getPage(1);
    const view = shown.getViewport({ scale: 1 });
    await task.destroy();
    const line = (tool, points) => ({ tool, points: points.map(([x, y]) => view.convertToPdfPoint(x, y)), width: view.width * TOOLS[tool].width });
    const w = Math.round(view.width), h = Math.round(view.height);
    const seen = look(await drawMarks(bytes, new Map([[1, [line('highlighter', [[20, h - 40], [90, h - 40]]), line('pen', [[w - 60, 20], [w - 60, 60]]), line('pen', [[30, 30]])]]])));
    assert.deepEqual([seen.width, seen.height], [w, h]);
    assert.ok(yellow(seen.at(50, h - 40)), `highlighter: ${seen.at(50, h - 40)}`);
    assert.ok(red(seen.at(w - 60, 40)), `pen: ${seen.at(w - 60, 40)}`);
    assert.ok(seen.at(30, 30)[1] < 200, 'a single press leaves a dot');
    assert.deepEqual(seen.at(w - 90, 40), [255, 255, 255], 'and nothing beside it');
    assert.match(seen.text, /Highlight this line/);
  });
}

test('black under the highlighter stays black', { skip }, async () => {
  const seen = look(await drawMarks(await page(), new Map([[1, [{ tool: 'highlighter', points: [[60, 500], [300, 500]], width: 14 }]]])));
  assert.deepEqual(seen.at(150, 100), [0, 0, 0]);
  assert.ok(yellow(seen.at(80, 100)));
});

test('a highlighter line drawn nearly level is made level, and one that wanders is left alone', () => {
  assert.deepEqual(levelled([[10, 100], [50, 104], [120, 98]], 13), [[10, 101], [120, 101]]);
  const circle = [[10, 100], [50, 140], [90, 100], [50, 60], [10, 100]];
  assert.equal(levelled(circle, 13), circle);
  const dot = [[10, 100]];
  assert.deepEqual(levelled(dot, 13), [[10, 100], [10, 100]]);
});
