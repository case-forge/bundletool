/**
 * BundleTool
 * Copyright (c) 2026 CaseForge
 *
 * cliRedact.mjs
 * `--redact`: blacks out words in one PDF from the command line, with the same engine as the page
 * (public/js/bundletoolRedact.js). This file brings what the engine needs from the machine: a canvas (@napi-rs/canvas),
 * pdf.js, and OCR for pages that are scans.
 *
 * Words are found in the page's text. Pages a search could miss words on (a scan with no text, a page with a large
 * picture) are read with OCR first, and after the pages are made the pictures themselves are read with OCR and searched
 * again: a term still legible in one fails the run. A term found nowhere fails it too, because it may be there in a form
 * the search cannot see.
 */
import { loadOcrRuntime, STANDARD_FONTS } from './cliOcrEngine.mjs';
import { ocrDocument } from './cliOcrDocument.mjs';
import { CliError, EXIT } from './cli-contract.mjs';

/** What redactDocument() needs of this machine, or a CliError when the canvas cannot load. */
export async function nodeEnv(runtime) {
  const loaded = runtime ?? await loadOcrRuntime();
  if (!loaded.available) throw new CliError('redact_unavailable', `Blacking out needs @napi-rs/canvas and tesseract-wasm: ${loaded.reason}.`);
  const pdfjs = await import('/vendor/pdfjs.mjs');
  pdfjs.GlobalWorkerOptions.workerSrc = '/vendor/pdfjs.worker.mjs';
  const { OCR_MAX_IMAGE_PIXELS } = await import('../public/js/bundletoolOcr.js');
  const canvasFactory = {
    create(width, height) { const canvas = loaded.createCanvas(width, height); return { canvas, context: canvas.getContext('2d') }; },
    reset(pair, width, height) { pair.canvas.width = width; pair.canvas.height = height; },
    destroy(pair) { pair.canvas.width = 0; pair.canvas.height = 0; },
  };
  return {
    OPS: pdfjs.OPS,
    async open(bytes) {
      const task = pdfjs.getDocument({ data: bytes.slice(), isEvalSupported: false, enableXfa: false, canvasFactory, standardFontDataUrl: STANDARD_FONTS, maxImageSize: OCR_MAX_IMAGE_PIXELS, verbosity: 0 });
      return { pdf: await task.promise, close: () => task.destroy() };
    },
    canvas(width, height) {
      const pair = canvasFactory.create(width, height);
      return {
        ...pair,
        async encode() {
          const [png, jpeg] = [await pair.canvas.encode('png'), await pair.canvas.encode('jpeg', 88)];
          const [kind, bytes] = png.length <= jpeg.length ? ['png', png] : ['jpeg', jpeg];
          return { kind, bytes: new Uint8Array(bytes) };
        },
        free: () => canvasFactory.destroy(pair),
      };
    },
  };
}

/** "1-3,5" as a set of page numbers; every page when nothing is given. */
function pageSet(spec, count) {
  if (!spec) return new Set(Array.from({ length: count }, (_, i) => i + 1));
  const out = new Set();
  for (const part of spec.split(',')) {
    const m = /^\s*(\d+)(?:-(\d+))?\s*$/.exec(part);
    const from = Number(m?.[1]), to = Number(m?.[2] ?? m?.[1]);
    if (!m || from < 1 || to < from || to > count) throw new CliError('usage_bad_option', `--pages ${JSON.stringify(part.trim())} is not a page or a range of pages in this document (1 to ${count}).`, { exit: EXIT.USAGE });
    for (let n = from; n <= to; n++) out.add(n);
  }
  return out;
}

/** "2:100,120,300,140" as a page and a box, in points from the top left of the page as it is shown. */
function parseRegion(spec, count) {
  const m = /^(\d+|\*):([\d.]+),([\d.]+),([\d.]+),([\d.]+)$/.exec(spec.replace(/\s/g, ''));
  const box = m?.slice(2).map(Number);
  if (!m || !box.every(Number.isFinite) || box[2] <= box[0] || box[3] <= box[1] || (m[1] !== '*' && (Number(m[1]) < 1 || Number(m[1]) > count))) {
    throw new CliError('usage_bad_option', `--region ${JSON.stringify(spec.slice(0, 60))} is not PAGE:x0,y0,x1,y1 (points from the top left; PAGE is 1 to ${count}, or *).`, { exit: EXIT.USAGE });
  }
  return { page: m[1], box };
}

/**
 * `terms` must each be found; `listed` ones are blacked out wherever they are, and only counted when they are not.
 *
 * @param {{bytes: Uint8Array, terms: string[], listed?: string[], regions: string[], pages?: string, markers: boolean, log: Function}} job
 * @returns {Promise<{bytes: Uint8Array, pages: number[], bars: number, found: number[], listedNotFound: number, ocrPages: number}>}
 */
export async function redactFile({ bytes, terms: required, listed = [], regions, pages: pagesSpec, markers, log = () => {} }) {
  const engine = await import('../public/js/bundletoolRedact.js');
  const terms = [...required, ...listed];
  const env = await nodeEnv();
  const read = async (data) => {
    const { pdf, close } = await env.open(data);
    try { return { pages: await engine.readPages(pdf, env.OPS), marked: markers ? await engine.unappliedMarkers(data, pdf) : new Map() }; } finally { await close(); }
  };
  if (terms.some((t) => !engine.isSearchable(t))) throw new CliError('usage_bad_option', 'Every term needs at least one letter or digit.', { exit: EXIT.USAGE });

  bytes = await engine.pressIn(bytes);
  let state = await read(bytes);
  const only = pageSet(pagesSpec, state.pages.length);
  let ocrPages = 0;
  if (terms.length && [...only].some((n) => state.pages[n - 1].unread)) {
    log('reading scanned pages');
    const result = await ocrDocument(bytes, { force: true });
    if (!result.ok || result.failures.some((f) => only.has(f.page))) {
      throw new CliError('redact_unread', `Some pages are scans and could not be read (${result.ok ? `page ${result.failures.map((f) => f.page).join(', ')}` : result.detail}), so a term could be missed. Nothing was written.`);
    }
    if (result.bytes) { bytes = result.bytes; ocrPages = result.ocredPages; state = await read(bytes); }
  }

  const marks = new Map();
  const on = (n) => { if (!marks.has(n)) marks.set(n, { words: new Set(), boxes: [] }); return marks.get(n); };
  const found = terms.map((term) => {
    let places = 0;
    for (const n of only) for (const hit of engine.findTerm(state.pages[n - 1].words, term)) { places++; for (const w of hit) on(n).words.add(w); }
    return places;
  });
  const missing = found.slice(0, required.length).flatMap((places, i) => (places ? [] : [i + 1]));
  if (missing.length) {
    // The term itself is private, so it is named by its place on the command line.
    throw new CliError('redact_term_not_found', `--term number ${missing.join(', ')} was found on no page searched. It may be spelt differently or be in handwriting; check the pages and give a --region. Nothing was written.`, { details: { terms: missing } });
  }
  for (const spec of regions) {
    const { page, box } = parseRegion(spec, state.pages.length);
    for (const n of only) if (page === '*' || Number(page) === n) on(n).boxes.push(box);
  }
  for (const [n, boxes] of state.marked) if (only.has(n)) on(n).boxes.push(...boxes);
  if (![...marks.values()].some((m) => m.words.size || m.boxes.length)) throw new CliError('redact_nothing_marked', 'There is nothing to black out on the pages chosen. Nothing was written.');

  let out;
  try {
    out = await engine.redactDocument(bytes, marks, env, { terms, pages: state.pages, onPage: (done, total) => log(`page ${done} of ${total}`) });
  } catch (err) {
    if (err instanceof engine.RedactError) throw new CliError('redact_failed', err.message, { exit: EXIT.BUILD });
    throw err;
  }

  if (terms.length) {
    log('reading the result back');
    const again = await ocrDocument(out.bytes, { force: true });
    if (!again.ok) throw new CliError('redact_failed', `The result could not be read back to check it (${again.detail}). Nothing was written.`, { exit: EXIT.BUILD });
    const { pages } = again.bytes ? await read(again.bytes) : { pages: [] };
    const legible = out.pages.filter((n) => pages[n - 1] && terms.some((t) => engine.findTerm(pages[n - 1].words, t).length));
    if (legible.length) throw new CliError('redact_failed', `A term can still be read on page ${legible.join(', ')} of the result. Nothing was written.`, { exit: EXIT.BUILD });
  }
  return { ...out, found: found.slice(0, required.length), listedNotFound: found.slice(required.length).filter((n) => !n).length, ocrPages };
}
