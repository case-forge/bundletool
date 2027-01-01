/**
 * Does a finished bundle agree with itself? Bundles are built with every combination of the settings that move page
 * numbers (cover, print mode, numbering per section, front matter numbering), and each PDF is then read back. Nothing is
 * compared with a number worked out by the code under test: what the index says is held against what is printed on the
 * pages themselves.
 *
 *   1. every document starts where it should, and on a right-hand (odd) page in print mode;
 *   2. the page number the index gives a document is the one printed on its first page;
 *   3. the range the index gives a section runs from the number on its first page to the number on its last.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { buildRealBundle } from './realBundle.mjs';
import { PDFDocument, PDFName } from '../public/js/bundletoolPdfLib.js';
import { readOutline } from '../public/js/bundletoolOutline.js';

const HAVE_PDFTOTEXT = (() => {
  try { execFileSync('pdftotext', ['-v'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

/** The text of every page, in order. */
function pagesOf(bytes) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundletool-agrees-'));
  try {
    const file = path.join(dir, 'b.pdf');
    fs.writeFileSync(file, bytes);
    return execFileSync('pdftotext', ['-layout', file, '-'], { encoding: 'utf8' }).split('\f').slice(0, -1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const footerOn = (text) => text?.match(/\bPage (\S+)/)?.[1] ?? null;

// Odd and even lengths, and a section of one page.
const SECTIONS = [
  { name: 'Applications', docs: [{ title: 'Case Summary', pages: 3 }, { title: 'Chronology', pages: 2 }] },
  { name: 'Statements', docs: [{ title: 'Applicant statement', pages: 1 }] },
  { name: 'Reports', docs: [{ title: 'Section seven report', pages: 4 }, { title: 'Hair strand test', pages: 3 }] },
];

/** The three checks above, on one finished bundle. */
function agrees(built, { cover, printable = false }) {
  const pages = pagesOf(built.bytes);
  assert.equal(pages.length, built.pageCount);
  const first = cover ? 1 : 0;
  const index = pages.slice(first, first + built.indexPages).join('\n').split('\n');
  const lastColumn = (title) => index.find((l) => l.includes(title))?.trim().split(/\s{2,}/).at(-1);

  let d = 0;
  for (const section of SECTIONS) {
    const own = section.docs.map(() => built.docs[d++]);
    for (const doc of own) {
      assert.match(pages[doc.start - 1], new RegExp(`DOC${doc.d} page 1\\b`), `${doc.title} starts on page ${doc.start}`);
      if (printable) assert.equal(doc.start % 2, 1, `${doc.title} starts on page ${doc.start}, the back of a sheet`);
      assert.equal(lastColumn(doc.title), footerOn(pages[doc.start - 1]), `${doc.title}: the index and its first page disagree`);
    }
    const last = own.at(-1);
    const end = last.start - 1 + last.pages + (printable && last.pages % 2 ? 1 : 0);
    // pdftotext sometimes drops the spaces round the dash.
    assert.equal(lastColumn(`: ${section.name}`).replace(/\s/g, ''), `${footerOn(pages[own[0].start - 1])}-${footerOn(pages[end - 1])}`, `${section.name}: the index range and the pages disagree`);
  }
}

for (const cover of [true, false]) for (const printable of [true, false]) for (const perSection of [true, false]) for (const front of ['continuous', 'roman', 'skip']) {
  const name = [cover ? 'cover' : 'no cover', printable && 'print mode', perSection && 'numbered per section', `front matter ${front}`].filter(Boolean).join(', ');
  test(name, { skip: !HAVE_PDFTOTEXT && 'pdftotext is needed to read the built pages' }, async () => {
    const built = await buildRealBundle({
      sections: SECTIONS, cover,
      options: {
        pageOptions: { coversheet: cover, coverSource: cover ? 'uploaded' : 'none', printableBundle: printable },
        pageNumbering: { pageNumberPerSection: perSection, frontMatterNumbering: front },
      },
    });
    agrees(built, { cover, printable });
  });
}

// Every setting that changes the footers or the index, one at a time, against the same checks. `shows` then looks for the
// setting's own effect, so a setting that is read and then ignored fails too.
let plainBundle;
const plain = () => (plainBundle ??= buildRealBundle({ sections: SECTIONS, cover: true }));
const text = (built) => pagesOf(built.bytes);
/** What a poppler tool prints about a bundle. */
function ask(tool, bytes, args = []) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'bundletool-agrees-'));
  try {
    const file = path.join(dir, 'b.pdf');
    fs.writeFileSync(file, bytes);
    return execFileSync(tool, tool === 'pdftotext' ? [...args, file, '-'] : [...args, file], { maxBuffer: 1 << 28 });
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}
/** Where a word is on a page, in points from the top left. */
function wordAt({ bytes }, page, word) {
  const html = ask('pdftotext', bytes, ['-bbox', '-f', String(page), '-l', String(page)]).toString();
  const m = [...html.matchAll(/<word xMin="([\d.]+)" yMin="([\d.]+)" xMax="([\d.]+)" yMax="([\d.]+)">([^<]*)</g)].filter((w) => w[5] === word).at(-1);
  assert.ok(m, `${word} is on page ${page}`);
  const [left, top, right, bottom] = m.slice(1, 5).map(Number);
  return { left, top, right, bottom, height: bottom - top };
}
const footer = (built) => wordAt(built, 3, 'Page');
const inIndex = (built, word) => wordAt(built, 2, word).height;
const fontsOf = ({ bytes }) => ask('pdffonts', bytes).toString();
const picture = ({ bytes }, page) => ask('pdftoppm', bytes, ['-r', '40', '-f', String(page), '-l', String(page)]).toString('base64');
const differs = (page) => async (built) => assert.notEqual(picture(built, page), picture(await plain(), page), `page ${page} looks the same as without the setting`);
async function bookmarks({ bytes }) {
  const flat = (items) => items.flatMap((i) => [i.title, ...flat(i.children ?? [])]);
  return flat(readOutline(await PDFDocument.load(bytes)));
}
/** The pages (from 1) the links on the first document's first page go to. */
async function footerTargets({ bytes }) {
  const doc = await PDFDocument.load(bytes);
  const refs = doc.getPages().map((p) => p.ref);
  const annots = doc.getPage(2).node.Annots();
  return (annots ? annots.asArray() : []).map((a) => {
    const link = doc.context.lookup(a);
    const dest = link.lookup(PDFName.of('Dest')) ?? link.lookup(PDFName.of('A'))?.lookup(PDFName.of('D'));
    return refs.indexOf(dest.get(0)) + 1;
  });
}
const SETTINGS = [
  ['footer on the left', { pageNumbering: { alignment: 'left' } }, (b) => assert.ok(footer(b).left < 100, `at ${footer(b).left}`)],
  ['footer on the right', { pageNumbering: { alignment: 'right' } }, (b) => assert.ok(footer(b).left > 450, `at ${footer(b).left}`)],
  ['footer raised', { pageNumbering: { footerOffset: 40 } }, async (b) => assert.ok(footer(b).top < footer(await plain()).top - 30)],
  ['large footer', { pageNumbering: { footerFontSize: 'large' } }, async (b) => assert.ok(footer(b).height > footer(await plain()).height)],
  ['footer box colour', { pageNumbering: { plateColour: '#ff8800', plateOpacity: 60 } }, differs(3)],
  ['no footer box', { pageNumbering: { plateOpacity: 0 } }, differs(3)],
  ['footer font', { pageNumbering: { footerFont: 'courier' } }, async (b) => assert.notEqual(fontsOf(b), fontsOf(await plain()))],
  ['footer links to the first page', { pageNumbering: { footerLink: 'top' } }, async (b) => assert.deepEqual(await footerTargets(b), [1])],
  ['footer has no link', { pageNumbering: { footerLink: 'none' } }, async (b) => assert.deepEqual(await footerTargets(b), [])],
  ['footer links to the index', {}, async (b) => assert.deepEqual(await footerTargets(b), [2])],
  ['index font', { index: { fontFace: 'courier' } }, async (b) => assert.notEqual(fontsOf(b), fontsOf(await plain()))],
  ['small index text', { index: { fontSize: 'small' } }, async (b) => assert.ok(inIndex(b, 'Chronology') < inIndex(await plain(), 'Chronology'))],
  ['large index text', { index: { fontSize: 'large' } }, async (b) => assert.ok(inIndex(b, 'Chronology') > inIndex(await plain(), 'Chronology'))],
  ['large heading', { heading: { bundleTitle: 'Test bundle', projectName: 'Re: T', claimNumber: 'ZC00P00456', author: '', fontSize: 'large' } }, async (b) => assert.ok(inIndex(b, 'Re:') > inIndex(await plain(), 'Re:'))],
  ['no table borders', { index: { showTableBorders: false } }, differs(2)],
  ['the word Section', { index: { sectionPrefix: 'Section' } }, (b) => assert.match(text(b)[1], /Section A: Applications/)],
  ['the word Part', { index: { sectionPrefix: 'Part' } }, (b) => assert.match(text(b)[1], /Part A: Applications/)],
  ['index bookmark label', { index: { indexBookmarkLabel: 'Contents' } }, async (b) => assert.ok((await bookmarks(b)).some((t) => /Contents$/.test(t)))],
  ['index heading', { index: { headingText: 'Table of papers' } }, (b) => assert.match(text(b)[1], /Table of papers/)],
  ['US Letter', { pageOptions: { coversheet: true, coverSource: 'uploaded', pageSize: 'letter' } }, async (b) => assert.deepEqual(Object.values((await PDFDocument.load(b.bytes)).getPage(1).getSize()).map(Math.round), [612, 792])],
  ['watermark', { pageOptions: { coversheet: true, coverSource: 'uploaded', watermark: true, watermarkText: 'DRAFT COPY', watermarkColour: '#ff0000', watermarkOpacity: 60 } }, differs(3)],
];
for (const [name, options, shows] of SETTINGS) {
  test(`setting: ${name}`, { skip: !HAVE_PDFTOTEXT && 'pdftotext is needed to read the built pages' }, async () => {
    const built = await buildRealBundle({ sections: SECTIONS, cover: true, options });
    // A watermark's slanted letters break the lines pdftotext reads, so only its own effect is checked.
    if (name !== 'watermark') agrees(built, { cover: true });
    await shows(built);
  });
}
