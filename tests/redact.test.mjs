/**
 * Blacking out words (public/js/bundletoolRedact.js, scripts/cliRedact.mjs): what is found, that nothing of a redacted
 * page is left anywhere in the new file, that what was not marked is still there, and that the tool stops when it cannot
 * be sure.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import '../scripts/node-compat.mjs';

let canvasKit = null;
try { canvasKit = await import('@napi-rs/canvas'); } catch { /* optional: the tests that draw are skipped */ }
const skip = !canvasKit && '@napi-rs/canvas is not installed';

const { PDFDocument, PDFName, PDFString, PDFArray, PDFDict, PDFStream, PDFRawStream, PDFHexString, StandardFonts, degrees, decodePDFRawStream } = (await import('../public/js/bundletoolPdfLib.js')).pdflib;
const { findTerm, redactDocument, readPages, unappliedMarkers, RedactError } = await import('../public/js/bundletoolRedact.js');
const { nodeEnv, redactFile } = await import('../scripts/cliRedact.mjs');

const SURNAME = 'Zanzibarville';
const N = (s) => PDFName.of(s);
const asWords = (text) => text.split(' ').map((t) => ({ text: t }));

test('what a term finds', () => {
  const finds = (text, term) => findTerm(asWords(text), term).length;
  assert.equal(finds('Miss Zanzibarville, and ZANZIBARVILLE\'s son', SURNAME), 2, 'capitals, punctuation, possessive');
  assert.equal(finds('the Zanzibarvilles', SURNAME), 1, 'a family name in the plural');
  assert.equal(finds('at sw1a1aa and SW1A 1AA', 'SW1A 1AA'), 2, 'with and without the space');
  assert.equal(finds('at SWlA 1AA', 'SW1A 1AA'), 1, 'a 1 that OCR read as an l');
  assert.equal(finds('call O77OO 900123', '07700 900 123'), 1, 'a 0 that OCR read as an O');
  assert.equal(finds('Zanzi- barville', SURNAME), 1, 'hyphenated over a line end');
  assert.equal(finds('Zoë Müller', 'Zoe Muller'), 1, 'accents');
  assert.equal(finds('the Annual review for Ann', 'Ann'), 1, 'not inside a longer word');
  assert.equal(finds('Hannah', 'Ann'), 0);
  assert.equal(finds('anything', ' - '), 0, 'a term with no letters finds nothing');
  assert.deepEqual(findTerm(asWords('to 14 Sample Street today'), '14 sample street'), [[1, 2, 3]]);
});

/** Everything a PDF holds that could be read: every string, every decoded stream, and every stream as stored. */
function everything(doc) {
  const texts = [];
  const raw = [];
  const take = (v) => {
    if (v instanceof PDFString || v instanceof PDFHexString) texts.push(v.decodeText());
    else if (v instanceof PDFStream) {
      take(v.dict);
      if (v instanceof PDFRawStream) {
        raw.push(Buffer.from(v.contents).toString('latin1'));
        try { texts.push(Buffer.from(decodePDFRawStream(v).decode()).toString('latin1')); } catch { /* a picture */ }
      }
    } else if (v instanceof PDFDict) for (const [k, x] of v.entries()) { texts.push(k.decodeText()); take(x); }
    else if (v instanceof PDFArray) v.asArray().forEach(take);
  };
  for (const [, object] of doc.context.enumerateIndirectObjects()) take(object);
  take(doc.context.trailerInfo.Info ? doc.context.lookup(doc.context.trailerInfo.Info) : undefined);
  return { texts: texts.join('\n'), raw };
}
/** A string as pdf-lib writes a standard font's text: hex. */
const hex = (s) => Buffer.from(s, 'latin1').toString('hex').toUpperCase();

/** Page 1 holds the secret; page 2 is tied to it in every way we know of. `both`: page 2 also shows the form field. */
async function tangledPdf({ both = false } = {}) {
  const pdf = await PDFDocument.create();
  const font = await pdf.embedFont(StandardFonts.Helvetica);
  const [one, two] = [pdf.addPage([595, 842]), pdf.addPage([595, 842])];
  one.drawText(`The applicant ${SURNAME} attended.`, { x: 60, y: 700, size: 14, font });
  two.drawText('Nothing private on this page at all.', { x: 60, y: 700, size: 14, font });
  pdf.setTitle(`Statement of ${SURNAME}`);
  pdf.setKeywords([SURNAME]);
  // A picture only page 1 draws, in one resource list both pages share.
  const canvas = canvasKit.createCanvas(40, 40);
  const ctx = canvas.getContext('2d');
  for (let i = 0; i < 40; i++) { ctx.fillStyle = `rgb(${(i * 37) % 255},${(i * 91) % 255},9)`; ctx.fillRect(i, 0, 1, 40); }
  const photo = await pdf.embedJpg(new Uint8Array(await canvas.encode('jpeg', 90)));
  one.drawImage(photo, { x: 60, y: 300, width: 40, height: 40 });
  await pdf.flush();
  const fontsOf = (page) => page.node.Resources().lookup(N('Font'));
  for (const [name, ref] of fontsOf(two).entries()) fontsOf(one).set(name, ref);
  two.node.set(N('Resources'), one.node.Resources());
  // Text typed over page 1, which is a comment and not part of the page's own text.
  const look = pdf.context.flateStream(`BT /F1 12 Tf 2 4 Td (Mrs ${SURNAME}) Tj ET`, { Type: 'XObject', Subtype: 'Form', BBox: [0, 0, 200, 20], Resources: { Font: { F1: font.ref } } });
  one.node.addAnnot(pdf.context.register(pdf.context.obj({ Type: 'Annot', Subtype: 'FreeText', Rect: [60, 400, 260, 420], Contents: PDFString.of(SURNAME), AP: { N: pdf.context.register(look) } })));
  // A form field, a link to page 1, a comment, a web link, a thumbnail and a bookmark.
  const field = pdf.getForm().createTextField('name');
  field.setText(SURNAME);
  field.addToPage(one, { x: 60, y: 500, width: 200, height: 20, font });
  if (both) field.addToPage(two, { x: 60, y: 400, width: 200, height: 20, font });
  const { context } = pdf;
  const annots = [
    { Type: 'Annot', Subtype: 'Link', Rect: [60, 600, 200, 620], Border: [0, 0, 0], Dest: [one.ref, 'Fit'] },
    { Type: 'Annot', Subtype: 'Text', Rect: [300, 600, 320, 620], Contents: PDFString.of(`Ask ${SURNAME}`), P: one.ref },
    { Type: 'Annot', Subtype: 'Link', Rect: [60, 560, 200, 580], Border: [0, 0, 0], A: { S: 'URI', URI: PDFString.of(`https://example.com/${SURNAME}`) } },
  ].map((a) => context.register(context.obj(a)));
  for (const a of annots) two.node.addAnnot(a);
  two.node.set(N('Thumb'), photo.ref);
  two.node.set(N('B'), context.obj([context.register(context.obj({ P: one.ref }))]));
  const outlines = context.nextRef();
  const item = context.register(context.obj({ Title: PDFString.of(SURNAME), Parent: outlines, Dest: [one.ref, 'Fit'] }));
  context.assign(outlines, context.obj({ Type: 'Outlines', First: item, Last: item, Count: 1 }));
  pdf.catalog.set(N('Outlines'), outlines);
  return { bytes: await pdf.save(), photo: Buffer.from(context.lookup(photo.ref).contents).toString('latin1') };
}

for (const both of [false, true]) test(`nothing of a redacted page is left anywhere in the new file, ${both ? 'with one form field on two pages' : 'whatever a kept page points at'}`, { skip }, async () => {
  const { bytes, photo } = await tangledPdf({ both });
  const before = everything(await PDFDocument.load(bytes));
  assert.ok(before.texts.includes(SURNAME) && before.texts.includes(hex(SURNAME)), 'the test can see the secret in the original');
  assert.ok(before.raw.includes(photo), 'and the picture');

  const out = await redactFile({ bytes, terms: [SURNAME], regions: [], markers: false });
  assert.deepEqual(out.pages, both ? [1, 2] : [1]);
  assert.deepEqual(out.found, [both ? 4 : 3], 'the text, the typed comment and the form field');
  const doc = await PDFDocument.load(out.bytes, { updateMetadata: false });
  const after = everything(doc);
  assert.ok(!after.texts.includes(SURNAME), 'not in a string, a name or a stream');
  assert.ok(!after.texts.includes(hex(SURNAME)), 'not in text drawn on a page');
  assert.ok(!after.raw.includes(photo), 'nor a picture only the redacted page showed');
  assert.equal(doc.getPageCount(), 2);
  const pageObjects = doc.context.enumerateIndirectObjects().filter(([, o]) => o instanceof PDFDict && o.get(N('Type')) === N('Page'));
  assert.equal(pageObjects.length, 2, 'and the old page is not there as a loose object');

  const env = await nodeEnv();
  const { pdf, close } = await env.open(out.bytes);
  const [one, two] = await readPages(pdf, env.OPS);
  await close();
  assert.equal(one.words.map((w) => w.text).join(' '), 'The applicant attended. Mrs', 'the other words can still be searched');
  assert.match(two.words.map((w) => w.text).join(' '), /Nothing private on this page at all\./);
});

/** The dark share of a box in a page of a PDF, boxes in points from the top left. */
async function inkIn(bytes, pageNumber, [x0, y0, x1, y1]) {
  const env = await nodeEnv();
  const { pdf, close } = await env.open(bytes);
  const page = await pdf.getPage(pageNumber);
  const viewport = page.getViewport({ scale: 2 });
  const { canvas, context, free } = env.canvas(Math.round(viewport.width), Math.round(viewport.height));
  await page.render({ canvasContext: context, canvas, viewport, background: 'white' }).promise;
  const { data } = context.getImageData(Math.round(x0 * 2), Math.round(y0 * 2), Math.round((x1 - x0) * 2), Math.round((y1 - y0) * 2));
  free();
  await close();
  let dark = 0;
  for (let i = 0; i < data.length; i += 4) if (data[i] < 90) dark++;
  return dark / (data.length / 4);
}

for (const turn of [0, 90, 270]) {
  test(`the bar covers the word and only the word, on a page turned ${turn} degrees with a cropped edge`, { skip }, async () => {
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.TimesRoman);
    const page = pdf.addPage([595, 842]);
    page.setCropBox(20, 30, 540, 780);
    page.setRotation(degrees(turn));
    page.drawText(`before ${SURNAME} after`, { x: 100, y: 500, size: 14, font });
    const bytes = await pdf.save();
    const env = await nodeEnv();
    const { pdf: open, close } = await env.open(bytes);
    const [{ words, width, height }] = await readPages(open, env.OPS);
    await close();
    const out = await redactDocument(bytes, new Map([[1, { words: new Set([1]), boxes: [] }]]), env, { terms: [SURNAME] });
    assert.ok(await inkIn(out.bytes, 1, words[1].box) > 0.97, 'the word is solid black');
    for (const i of [0, 2]) {
      const [was, is] = [await inkIn(bytes, 1, words[i].box), await inkIn(out.bytes, 1, words[i].box)];
      assert.ok(was > 0.02 && Math.abs(was - is) < 0.05, `"${words[i].text}" is as it was (${was.toFixed(3)}, now ${is.toFixed(3)})`);
    }
    const size = (await PDFDocument.load(out.bytes)).getPage(0).getSize();
    assert.deepEqual([Math.round(size.width), Math.round(size.height)], [Math.round(width), Math.round(height)], 'the page keeps the size it was shown at');
  });
}

test('a word drawn in pieces is one word', { skip }, async () => {
  const pdf = await PDFDocument.create();
  const [font, bold] = [await pdf.embedFont(StandardFonts.Helvetica), await pdf.embedFont(StandardFonts.HelveticaBold)];
  const page = pdf.addPage([595, 842]);
  page.drawText('Zanzi', { x: 100, y: 500, size: 12, font });
  page.drawText('barville', { x: 100 + font.widthOfTextAtSize('Zanzi', 12), y: 500, size: 12, font: bold });
  page.drawText('went', { x: 200, y: 500, size: 12, font });
  const env = await nodeEnv();
  const { pdf: open, close } = await env.open(await pdf.save());
  const [{ words }] = await readPages(open, env.OPS);
  await close();
  assert.deepEqual(words.map((w) => w.text), [SURNAME, 'went']);
});

test('a page whose letters cannot be drawn is refused, not saved without them', { skip }, async () => {
  const pdf = await PDFDocument.create();
  pdf.addPage([595, 842]).drawText(`Miss ${SURNAME} came to court with her sister on Monday`, { x: 60, y: 700, size: 12, font: await pdf.embedFont(StandardFonts.TimesRoman) });
  const bytes = await pdf.save();
  const env = await nodeEnv();
  // Text that is there and draws nothing, which is what a missing font gives.
  const blind = { ...env, canvas: (w, h) => { const s = env.canvas(w, h); const real = s.context.getImageData.bind(s.context); s.context.getImageData = (...a) => { s.context.setTransform(1, 0, 0, 1, 0, 0); s.context.fillStyle = '#fff'; s.context.fillRect(0, 0, w, h); return real(...a); }; return s; } };
  await assert.rejects(redactDocument(bytes, new Map([[1, { words: new Set([1]), boxes: [] }]]), blind, { terms: [SURNAME] }), (e) => e instanceof RedactError && /could not be drawn/.test(e.message));
});

test('a scan is read first, and its words are blacked out in the picture', { skip }, async () => {
  const canvas = canvasKit.createCanvas(1240, 1754);
  const ctx = canvas.getContext('2d');
  canvasKit.GlobalFonts.registerFromPath(fileURLToPath(new URL('../scripts/standard_fonts/LiberationSans-Regular.ttf', import.meta.url)), 'ScanFont');
  ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, 1240, 1754);
  ctx.fillStyle = '#111'; ctx.font = '30px ScanFont';
  ctx.fillText(`The applicant, Miss ${SURNAME}, lives in the town.`, 120, 300);
  ctx.fillText('The respondent must not go to the property.', 120, 360);
  const pdf = await PDFDocument.create();
  pdf.addPage([595.28, 841.89]).drawImage(await pdf.embedPng(new Uint8Array(await canvas.encode('png'))), { x: 0, y: 0, width: 595.28, height: 841.89 });
  const out = await redactFile({ bytes: await pdf.save(), terms: [SURNAME], regions: [], markers: false });
  assert.equal(out.ocrPages, 1);
  assert.equal(out.bars, 1);
  const env = await nodeEnv();
  const { pdf: open, close } = await env.open(out.bytes);
  const [{ words }] = await readPages(open, env.OPS);
  await close();
  const text = words.map((w) => w.text).join(' ');
  assert.match(text, /respondent must not go to the property/);
  assert.equal(findTerm(words, SURNAME).length, 0);
});

test('places another program marked and never applied are found', { skip }, async () => {
  const bytes = new Uint8Array(fs.readFileSync(new URL('./fixtures/pdf/redact.pdf', import.meta.url)));
  const env = await nodeEnv();
  const { pdf, close } = await env.open(bytes);
  const found = await unappliedMarkers(bytes, pdf);
  await close();
  assert.ok(found.size > 0);
  const out = await redactFile({ bytes, terms: [], regions: [], markers: true });
  assert.deepEqual(out.pages, [...found.keys()]);
  const { findUnappliedRedactions } = await import('../public/js/bundletoolPdfSafety.js');
  assert.deepEqual(findUnappliedRedactions(await PDFDocument.load(out.bytes)), [], 'no marker is left waiting');
});

/** Every word pdf.js reads in a file. */
async function wordsOf(file) {
  const env = await nodeEnv();
  const { pdf, close } = await env.open(new Uint8Array(fs.readFileSync(file)));
  const words = (await readPages(pdf, env.OPS)).flatMap((p) => p.words.map((w) => w.text)).join(' ');
  await close();
  return words;
}

test('the command line: writes a file, never repeats a term it could not find, and writes nothing then', { skip }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundletool-redact-'));
  const cli = (args) => {
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/build-cli.mjs', import.meta.url)), '--json', ...args], { encoding: 'utf8' });
    return { ...r, json: JSON.parse(r.stdout) };
  };
  try {
    const [input, output] = [path.join(dir, 'in.pdf'), path.join(dir, 'out.pdf')];
    fs.writeFileSync(input, (await tangledPdf()).bytes);
    const missing = cli(['--redact', input, output, '--term', SURNAME, '--term', 'Quillfeather']);
    assert.equal(missing.status, 3);
    assert.equal(missing.json.error.code, 'redact_term_not_found');
    assert.ok(!(missing.stdout + missing.stderr).includes('Quillfeather'), 'the term is private, so it is not printed');
    assert.equal(fs.existsSync(output), false);
    assert.equal(cli(['--redact', input, input, '--force', '--term', SURNAME]).json.error.code, 'output_overwrites_input');
    const good = cli(['--redact', input, output, `--term=${SURNAME}`, '--region', '2:50,100,120,130']);
    assert.equal(good.status, 0, good.stdout + good.stderr);
    assert.deepEqual(good.json.pagesRedacted, [1, 2]);
    assert.ok(!(good.stdout + good.stderr).includes(SURNAME));
    // --json hides pdf.js's own messages, so this run goes without it.
    const plain = spawnSync(process.execPath, [fileURLToPath(new URL('../scripts/build-cli.mjs', import.meta.url)), '--redact', input, path.join(dir, 'plain.pdf'), '--term', SURNAME], { encoding: 'utf8' });
    assert.equal(plain.status, 0, plain.stderr);
    assert.doesNotMatch(plain.stdout + plain.stderr, /Warning:/, 'every page is drawn with its letters when the result is read back');
    assert.ok(fs.existsSync(output));

    // A file of words: the ones that are there are blacked out, the others are counted and never printed.
    const [list, listed] = [path.join(dir, 'words.txt'), path.join(dir, 'listed.pdf')];
    fs.writeFileSync(list, `${SURNAME}\r\n\nQuillfeather\n`);
    const some = cli(['--redact', input, listed, '--terms-file', list]);
    assert.equal(some.status, 0, some.stdout + some.stderr);
    assert.equal(some.json.listedNotFound, 1);
    assert.ok(!(some.stdout + some.stderr).includes('Quillfeather'));
    assert.ok(!(await wordsOf(listed)).includes(SURNAME));
    fs.writeFileSync(list, 'Quillfeather\n');
    assert.equal(cli(['--redact', input, path.join(dir, 'none.pdf'), '--terms-file', list]).json.error.code, 'redact_nothing_marked');
    fs.writeFileSync(list, '\n');
    assert.equal(cli(['--redact', input, path.join(dir, 'none.pdf'), '--terms-file', list]).status, 2);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
