/**
 * rotate.js
 * The document window for one Review Table row, opened by the row's eye.
 *
 * It shows the document one page at a time with pdf.js (the same engine and worker the coversheet preview uses):
 * previous and next, a page number to type, and the Left and Right arrow keys while the window has focus. Only the
 * page shown is drawn, and a page's render is freed when another page takes its place. The drawing and paging are
 * documentPager.js, shared with the preview's pictures on a browser with no PDF viewer. From here the document can be
 * turned left or right, and its text read again with Redo OCR. A turn is only drawn while the window is open and is written
 * once, when the window closes (the close cross or Escape) or before Redo OCR, Remove page, Split or
 * Merge start. A turn undone before then writes nothing. The turn buttons start on the page shown each time the window
 * opens, never on the whole document.
 *
 * A line under the picture says what is worth knowing about the page shown, such as "This page looks blank" or "This
 * page looks sideways". It is information only: nothing is removed or changed because of a note (PAGE_NOTE_CHECKS).
 * On a page Straighten tilted scanned pages turned level, the note says by how much and "Put back as scanned" undoes it
 * for that page alone, exactly (putBackAsScanned in bundletoolOcrReorient.js), and later readings leave it as scanned.
 *
 * A turn applies to the page shown, or to the whole document while the button there says "Turn all pages". A confirmed turn is
 * baked into the stored file (rotatePdfBytes in bundletoolPages.js adds it to each turned page's own
 * rotation), so the build, the page numbers, the Download button and the autosave all see one ordinary file. Redo OCR
 * is ocrForce.js, reporting its progress here. A turn still waiting to be confirmed is written first, so the text is
 * read from the pages as they will stand, in the same order as the command line, which turns a file before reading it.
 *
 * "Remove page" takes the page shown out of the document once the person confirms it, never the last page a
 * document has (removePdfPages in bundletoolPages.js, which leaves nothing of the page in the file). The row's page
 * count, the bundle total and the autosave follow the stored bytes; Cancel, Escape and the close cross before the
 * confirmation leave the file untouched.
 *
 * "Split" cuts the document after the page shown and puts the rest into a new document straight under it, and "Merge"
 * adds the document straight below onto the end of this one (splitMerge.js). Each is a plain page-range cut or join over
 * whole documents, never page editing. Split is done at once (Merge puts it back); Merge asks first, as Remove page does,
 * because the document below leaves the bundle with its title and date.
 *
 * "Redact" blacks out words for good (redact.js, bundletoolRedact.js): its panel takes the place of the buttons, and closing
 * the window with places marked and not yet blacked out asks first, once.
 *
 * "Mark" marks the page with a highlighter or a pen (markup.js, bundletoolMarkup.js). Their marks are written by Save, or when the
 * window closes, as a turn is.
 *
 * "Turn" puts the turn buttons in the row; Done takes them away again, and the turn waits as before.
 *
 * All of these are in one list, opened by Tools. While Redo OCR reads, Tools becomes Stop: pressing it stops the reading and leaves the document as it was.
 *
 * Loaded on first use (fileRows.js imports it lazily), so the page carries neither this nor pdf.js until somebody
 * opens a document.
 */
import { state } from './state.js';
import { markDirty } from '../bundletoolAutosave.js';
import { showErrorModal } from './modals.js';
import { showProcessingOverlay, hideProcessingOverlay } from './bundleUI.js';
import { PageView, wirePager } from './documentPager.js';
import { pageInk } from '../bundletoolDeskew.js';
import { refreshBundleTotals } from './bundleTotals.js';
import {
  sidewaysPageNote, turnedPageNote, straightenedPageNote, straightenedEntries, recordPutBack, forgetRemovedPage,
} from './ocrReorient.js';
import { lazyImport } from '/js/shared/lazy-load.js';
import { documentBelow, splitDocument, mergeWithBelow } from './splitMerge.js';
import { stopReading } from './ocrReading.js';

/**
 * The open window: { filename, opener, forceOcr, view, busy, turn, pageTurns, scope }. `view` is the documentPager.js view
 * that draws and pages the document (the page shown is view.pageNum of view.pageCount). `turn` is the turn waiting to
 * be confirmed for every page, in degrees clockwise; `pageTurns` holds a turn for single pages on top of it (page
 * number to degrees), and `scope` is what the turn buttons turn: 'page' (the page shown) or 'document'.
 */
let session = null;

const $ = (id) => document.getElementById(id);

const pagesModule = () => lazyImport(new URL('../bundletoolPages.js', import.meta.url));

/** The Redo OCR run, loaded on first use like this window itself. */
async function runOcrForceModule(...args) {
  const { forceOcr } = await lazyImport(new URL('./ocrForce.js', import.meta.url));
  return forceOcr(...args);
}

const norm = (degrees) => (((degrees % 360) + 360) % 360);

// ─── The turn waiting to be confirmed ───────────────────────────────────────────

/** The turn the preview shows for one page, on top of the page's own rotation. */
function pendingTurn(s, pageNum) {
  return norm(s.turn + (s.pageTurns.get(pageNum) || 0));
}

function hasPendingTurn(s) {
  return s.turn !== 0 || [...s.pageTurns.values()].some(Boolean);
}

function clearPendingTurn(s) {
  s.turn = 0;
  s.pageTurns.clear();
}

/**
 * The turn as steps for bakeTurn: the whole document's turn, then one step for each turn single pages take (with
 * those pages, counted from 0).
 */
function turnPlan(s) {
  const byTurn = new Map();
  for (const [pageNum, turn] of s.pageTurns) {
    if (turn) byTurn.set(turn, [...(byTurn.get(turn) || []), pageNum - 1]);
  }
  return [{ turn: s.turn }, ...[...byTurn].map(([turn, pages]) => ({ turn, pages }))];
}

/** Writes a turn plan into a copy of the document's bytes. */
async function bakeTurn(bytes, plan) {
  const { rotatePdfBytes } = await pagesModule();
  let out = bytes;
  for (const step of plan) {
    if (step.turn) out = await rotatePdfBytes(out, step.turn, step.pages);
  }
  return out;
}

/** What a screen reader hears after a turn: the preview itself is a picture. */
function turnStatus(s) {
  const t = pendingTurn(s, s.view.pageNum);
  const what = s.scope === 'page' ? 'This page turned' : 'Turned';
  return t === 0 ? 'Not turned' : `${what} ${t === 90 ? 'right' : t === 270 ? 'left' : 'upside down'}, ${t} degrees`;
}

function turnBy(delta) {
  const s = session;
  if (!s || s.busy) return;
  const pageNum = s.view.pageNum;
  if (s.scope === 'page') s.pageTurns.set(pageNum, norm((s.pageTurns.get(pageNum) || 0) + delta));
  else s.turn = norm(s.turn + delta);
  showTurn(s);
  s.view.draw();
}

/**
 * "Turn one page" or "Turn all pages": the turn the page in view shows goes to that page alone, or to every page, and
 * the turn buttons turn the same from then on.
 */
function setScope(scope) {
  const s = session;
  if (!s || s.scope === scope) return;
  const shown = pendingTurn(s, s.view.pageNum);
  s.scope = scope;
  showScope(s);
  s.pageTurns.clear();
  s.turn = scope === 'document' ? shown : 0;
  if (scope === 'page' && shown) s.pageTurns.set(s.view.pageNum, shown);
  showTurn(s);
  s.view.draw();
}

/** Turn, from the Tools list: its buttons take the place of Tools until Done. What was turned still waits to be written. */
function showTurning(on) {
  $('rotate-modal').classList.toggle('bt-rotate-turning', on);
  for (const id of ['turn-panel', 'turn-actions']) $(id).classList.toggle('hidden', !on);
}

/** The button that says what the turn buttons turn. */
function showScope(s) {
  $('rotate-scope-label').textContent = s.scope === 'page' ? 'Turn one page' : 'Turn all pages';
}

/** The note beside Redo OCR and the spoken status follow the turn waiting to be written. */
function showTurn(s) {
  $('rotate-ocr-note').classList.toggle('hidden', !hasPendingTurn(s));
  const status = $('rotate-status');
  if (status) status.textContent = turnStatus(s);
}

// ─── The page shown ─────────────────────────────────────────────────────────────

const VIEW_IDS = {
  canvas: 'rotate-preview', stage: 'rotate-stage', noPreview: 'rotate-no-preview',
  prev: 'rotate-prev', next: 'rotate-next', input: 'rotate-page-input', count: 'rotate-page-count',
  zoomIn: 'rotate-zoom-in', zoomOut: 'rotate-zoom-out',
};

/**
 * The view for one open of the window: documentPager.js draws and pages the document; this window turns the page shown by
 * the turn waiting to be confirmed, and adds its notes and its own buttons.
 */
function makeView(s, bytes, pageCount) {
  return new PageView(VIEW_IDS, {
    bytes, pageCount, label: 'rotate',
    // A file that unpacks to gigabytes (see findExpandingStreams) would crash the tab when drawn.
    switchedOff: Boolean(state.frontendInputData[s.filename]?.expanding),
    turn: (pageNum) => pendingTurn(s, pageNum),
    onPager: () => { if (session === s) afterPager(s); },
    onClear: () => { if (session === s) setPageNote(''); },
    onDrawn: ({ token, canvas, rotation }) => {
      if (s.redact || s.marker) (s.redact ?? s.marker).drawn(canvas);
      else showPageNotes(s, token, canvas, rotation);
    },
    onZoom: (percent) => { if (session === s) $('rotate-status').textContent = percent === 100 ? 'Zoom: fit to window' : `Zoom ${percent} percent`; },
  });
}

/** What follows "Page n of N" in this window: the remove question closes, and Remove and Put back follow the page. */
function afterPager(s) {
  hideRemoveQuestion();
  if (!s.busy && s.saidOn !== s.view.pageNum) say(s, '');
  showRemove(s);
  showPutBack(s);
}

// ─── Notes on the page shown ────────────────────────────────────────────────────

/**
 * The checks run on each page once it is drawn, each giving a short note for the line under the picture, or nothing.
 * A check is given { filename, pageNum, page, rotation, canvas, pixels }: page is pdf.js's, rotation the clockwise
 * turn the page is drawn at (its own /Rotate and any turn waiting to be confirmed), and pixels() reads the drawn
 * picture once however many checks ask for it. The notes show in this order on the one line. Notes are information
 * only: nothing about the document changes because of one, and a check that fails says nothing. The sideways,
 * turned and straightened notes (ocrReorient.js) come from what OCR found and changed when it read the document.
 */
const PAGE_NOTE_CHECKS = [blankPageNote, sidewaysPageNote, turnedPageNote, straightenedPageNote];

/** Adds a check to the line under the picture. */
export function addPageNoteCheck(check) {
  PAGE_NOTE_CHECKS.push(check);
}

/** "This page looks blank", from the share of ink in the picture just drawn (pageInk in bundletoolDeskew.js). */
function blankPageNote({ pixels }) {
  const { data, width, height } = pixels();
  return pageInk(data, width, height).blank ? 'This page looks blank.' : null;
}

function setPageNote(text) {
  const line = $('rotate-page-note');
  line.textContent = text;
  line.classList.toggle('hidden', !text);
}

async function showPageNotes(s, token, canvas, rotation) {
  let image = null;
  const drawn = {
    filename: s.filename,
    pageNum: s.view.pageNum,
    page: s.view.page,
    rotation,
    canvas,
    pixels: () => (image ??= canvas.getContext('2d').getImageData(0, 0, canvas.width, canvas.height)),
  };
  const notes = [];
  for (const check of PAGE_NOTE_CHECKS) {
    try {
      const note = await check(drawn);
      if (note) notes.push(note);
    } catch { /* information only: a check that cannot run gives no note */ }
  }
  if (session === s && s.view.current(token)) {
    setPageNote(notes.join(' '));
    showPutBack(s);
  }
}

// ─── Writing to the stored file ─────────────────────────────────────────────────

/** While Redo OCR or another write runs, the buttons that would start another are off. */
function setBusy(s, busy) {
  s.busy = busy;
  for (const id of ['rotate-turn', 'rotate-left', 'rotate-right', 'rotate-scope', 'turn-done']) $(id).disabled = busy;
  $('rotate-ocr').disabled = busy;
  showRemove(s);
  showTurn(s);
  showPutBack(s);
  for (const id of ['rotate-redact', 'rotate-draw']) $(id).disabled = busy;
  $('rotate-tools').disabled = busy && !s.reading;
  s.redact?.showButtons(busy);
  s.marker?.showButtons(busy);
}

/**
 * Puts new bytes in the stored file's place and saves. The document is marked as one whose pages BundleTool changed,
 * so the Download button's "Only documents BundleTool changed" finds it.
 */
function storeChangedFile(filename, bytes) {
  state.filesMap.set(filename, new File([bytes], filename, { type: 'application/pdf' }));
  if (state.frontendInputData[filename]) state.frontendInputData[filename].pagesChanged = true;
  markDirty({ immediate: true });
}

/** Writes the turn waiting to be confirmed into the stored file, for an action that has to start from it. */
async function writePendingTurn(s) {
  if (!hasPendingTurn(s)) return;
  const file = state.filesMap.get(s.filename);
  if (!file) return;
  const out = await bakeTurn(new Uint8Array(await file.arrayBuffer()), turnPlan(s));
  if (!state.filesMap.has(s.filename)) return;
  storeChangedFile(s.filename, out);
  clearPendingTurn(s);
  showTurn(s);
}

/** Shows the stored file again after a write changed it, on the same page where there still is one. */
async function reloadFromStore(s) {
  const file = state.filesMap.get(s.filename);
  if (!file || session !== s) return;
  const bytes = new Uint8Array(await file.arrayBuffer());
  if (session !== s) return;
  s.view.replace(bytes, state.frontendInputData[s.filename]?.pageCount || s.view.pageCount);
}

/** What has happened, or is happening, on the status line. It goes when another page is shown (afterPager). */
function say(s, text) {
  if (session !== s) return;
  $('rotate-message').textContent = text;
  s.saidOn = s.view.pageNum;
}

/** While text is being read, Tools is Stop, with its own icon and name. */
function showOcrButton(reading) {
  const button = $('rotate-tools');
  button.querySelector('.bt-tools-icon')?.classList.toggle('hidden', reading);
  button.querySelector('.bt-stop-icon')?.classList.toggle('hidden', !reading);
  $('rotate-tools-label').textContent = reading ? 'Stop' : 'Tools';
  button.title = reading ? 'Stop reading this document. It is left as it was' : '';
}

async function runForceOcr() {
  const s = session;
  if (!s) return;
  if (s.reading) {
    // Stop: the same stop as Skip on the row. Nothing is written until a reading finishes, so the document is as it was.
    s.stopped = true;
    stopReading(s.filename);
    return;
  }
  if (s.busy) return;
  setBusy(s, true);
  try {
    if (hasPendingTurn(s)) {
      say(s, 'Turning the document first…');
      try {
        await writePendingTurn(s);
      } catch (error) {
        say(s, '');
        showErrorModal({ code: 'BT-VIEW-02', title: 'Could not rotate this document', message: `"${s.filename}" could not be turned, so its text was not read and it was left as it was.`, error });
        return;
      }
    }
    s.reading = true;
    s.stopped = false;
    showOcrButton(true);
    setBusy(s, true);
    const written = await s.forceOcr(s.filename, $('rotate-tools'), { onProgress: (text) => say(s, text) });
    say(s, written ? 'Text read: it can now be selected and searched.' : s.stopped ? 'Stopped. The document was left as it was.' : '');
    if (written) await reloadFromStore(s);
  } finally {
    s.reading = false;
    if (session === s) {
      showOcrButton(false);
      setBusy(s, false);
    }
  }
}

// ─── Putting a straightened page back as scanned ────────────────────────────────

/** "Put back as scanned" shows on a page the setting straightened, and is off while something is written. */
function showPutBack(s) {
  const button = $('rotate-putback');
  if (!button) return;
  $('rotate-putback-row').classList.toggle('hidden', straightenedEntries(s.filename, s.view.pageNum).length === 0);
  button.disabled = s.busy;
}

/** Undoes the straightening of the page shown, and only that page: see putBackAsScanned in bundletoolOcrReorient.js. */
async function putBackShownPage() {
  const s = session;
  if (!s || s.busy) return;
  const pageNum = s.view.pageNum;
  const entries = straightenedEntries(s.filename, pageNum);
  if (!entries.length) return;
  setBusy(s, true);
  try {
    await writePendingTurn(s);
    const file = state.filesMap.get(s.filename);
    if (!file) return;
    const [{ putBackAsScanned }, { loadPdf }] = await Promise.all([
      lazyImport(new URL('../bundletoolOcrReorient.js', import.meta.url)),
      lazyImport(new URL('../bundletoolPdfLoad.js', import.meta.url)),
    ]);
    const { doc } = await loadPdf(new Uint8Array(await file.arrayBuffer()));
    if (!putBackAsScanned(doc.getPage(pageNum - 1))) throw new Error('no straightening found on the page');
    const out = await doc.save();
    if (!state.filesMap.has(s.filename)) return;
    storeChangedFile(s.filename, out);
    recordPutBack(s.filename, pageNum);
    if (session !== s) return;
    say(s, `Page ${pageNum} put back as scanned.`);
    await reloadFromStore(s);
  } catch (error) {
    showErrorModal({ code: 'BT-VIEW-05', title: 'Could not put the page back', message: `Page ${pageNum} of "${s.filename}" was left as it was.`, error });
  } finally {
    if (session === s) setBusy(s, false);
  }
}

// ─── Removing the page shown ────────────────────────────────────────────────────

/**
 * Remove page is off while something is written, and when the document has only one page. Split is off there too, and
 * on the last page (the cut goes after the page shown, so nothing would be left for the new document). Merge is off
 * when no document is directly below this one.
 */
function showRemove(s) {
  $('rotate-remove').disabled = s.busy || s.view.pageCount <= 1;
  $('rotate-split').disabled = s.busy || s.view.pageNum >= s.view.pageCount;
  $('rotate-merge').disabled = s.busy || !documentBelow(s.filename);
}

/** Closes the question and gives the window its own buttons and paging back. */
function hideRemoveQuestion() {
  $('rotate-remove-confirm').classList.add('hidden');
  $('rotate-remove-question').textContent = '';
  $('rotate-modal').classList.remove('bt-rotate-asking');
  $('rotate-page-input').disabled = false;
  const view = session?.view;
  if (view) {
    $('rotate-prev').disabled = view.pageNum <= 1;
    $('rotate-next').disabled = view.pageNum >= view.pageCount;
  }
}

/**
 * Asks first: nothing is removed, cut or joined until the person says so. While the question is up it is the only thing
 * on offer: the turn, OCR, remove, split and merge buttons and the window's own Cancel and Turn document are hidden,
 * and paging is off, so the question cannot drift to another page. `s.asked` is what the yes button does.
 */
function ask(s, { question, yes, danger, run, keep = 'Keep it' }) {
  const turnFirst = hasPendingTurn(s) ? ' The turn is written into the document first.' : '';
  $('rotate-remove-question').textContent = question + turnFirst;
  const button = $('rotate-remove-yes');
  button.textContent = yes;
  button.classList.toggle('bt-btn--danger', danger);
  button.classList.toggle('bt-btn--primary', !danger);
  $('rotate-remove-keep').textContent = keep;
  s.asked = run;
  $('rotate-remove-confirm').classList.remove('hidden');
  $('rotate-modal').classList.add('bt-rotate-asking');
  for (const id of ['rotate-prev', 'rotate-next', 'rotate-page-input']) $(id).disabled = true;
  $('rotate-remove-keep').focus({ preventScroll: true });
}

function askRemove() {
  const s = session;
  if (!s || s.busy || s.view.pageCount <= 1) return;
  ask(s, { question: `Remove page ${s.view.pageNum} of ${s.view.pageCount} from this document?`, yes: 'Remove page', danger: true, run: removeShownPage });
}

function askMerge() {
  const s = session;
  const below = s && documentBelow(s.filename);
  if (!s || s.busy || !below) return;
  const pages = state.frontendInputData[below]?.pageCount;
  const joined = pages ? ` (${pages} ${pages === 1 ? 'page' : 'pages'})` : '';
  ask(s, { question: `Add "${below}"${joined} onto the end of this document? They'll become one document, in this row.`, yes: 'Merge', danger: false, run: mergeBelow });
}

/** The row's page count and its redaction badge, from what the stored file now holds. */
function showRowPages(filename, facts) {
  const row = document.querySelector(`tr.file-row[data-filename="${CSS.escape(filename)}"]`);
  const cell = row?.querySelector('.pages-cell');
  if (cell) cell.textContent = String(facts.pageCount);
  if (!facts.redactedPages.length) row?.querySelector('.bt-badge-redaction')?.remove();
}

async function removeShownPage() {
  const s = session;
  if (!s || s.busy || s.view.pageCount <= 1) return;
  hideRemoveQuestion();
  const pageNum = s.view.pageNum;
  setBusy(s, true);
  try {
    await writePendingTurn(s);
    const file = state.filesMap.get(s.filename);
    if (!file) return;
    const { removePdfPages, inspectPdf } = await pagesModule();
    const out = await removePdfPages(new Uint8Array(await file.arrayBuffer()), [pageNum - 1]);
    if (!state.filesMap.has(s.filename)) return;
    storeChangedFile(s.filename, out);
    // What OCR recorded about the pages follows them: the removed page's entries go, the pages after it move up.
    forgetRemovedPage(s.filename, pageNum);
    // The page count is read back from the stored bytes, not worked out from the one before.
    const facts = await inspectPdf(state.filesMap.get(s.filename));
    const info = state.frontendInputData[s.filename];
    if (info) {
      info.pageCount = facts.pageCount;
      if (facts.redactedPages.length) info.redactedPages = facts.redactedPages;
      else delete info.redactedPages;
    }
    showRowPages(s.filename, facts);
    refreshBundleTotals();
    markDirty({ immediate: true });
    if (session !== s) return;
    // The page that took its place, or the new last page.
    s.view.pageNum = Math.min(pageNum, facts.pageCount);
    say(s, `Page ${pageNum} removed.`);
    await reloadFromStore(s);
  } catch (error) {
    showErrorModal({ code: 'BT-VIEW-03', title: 'Could not remove the page', message: `Page ${pageNum} of "${s.filename}" could not be removed.`, error });
  } finally {
    if (session === s) setBusy(s, false);
  }
}

async function splitShownDocument() {
  const s = session;
  if (!s || s.busy || s.view.pageNum >= s.view.pageCount) return;
  const pageNum = s.view.pageNum;
  setBusy(s, true);
  try {
    await writePendingTurn(s);
    const done = await splitDocument(s.filename, pageNum);
    if (!done || session !== s) return;
    s.view.pageNum = Math.min(pageNum, done.kept);
    say(s, `Split after page ${pageNum}. The rest is now "${done.newFilename}", just below.`);
    await reloadFromStore(s);
  } catch (error) {
    showErrorModal({ code: 'BT-VIEW-07', title: 'Could not split the document', message: `"${s.filename}" could not be split after page ${pageNum} and was left as it was.`, error });
  } finally {
    if (session === s) setBusy(s, false);
  }
}

async function mergeBelow() {
  const s = session;
  if (!s || s.busy || !documentBelow(s.filename)) return;
  hideRemoveQuestion();
  setBusy(s, true);
  try {
    await writePendingTurn(s);
    const done = await mergeWithBelow(s.filename);
    if (!done || session !== s) return;
    say(s, `"${done.below}" is now part of this document, which has ${done.pageCount} pages.`);
    await reloadFromStore(s);
  } catch (error) {
    showErrorModal({ code: 'BT-VIEW-08', title: 'Could not merge the documents', message: `"${s.filename}" could not have the document below it added and was left as it was.`, error });
  } finally {
    if (session === s) setBusy(s, false);
  }
}

// ─── Blacking out ───────────────────────────────────────────────────────────────

/** What shows while blacking out is on: its controls either side of the page number, and its count on the status line. */
const REDACT_PARTS = ['redact-panel', 'redact-actions', 'redact-search', 'redact-count'];
let redactWired = false;

/** Redact: the panel takes the place of the buttons, and the page is drawn again so marks can go over it. */
async function startRedact() {
  const s = session;
  if (!s || s.busy || s.redact) return;
  setBusy(s, true);
  say(s, 'Reading the words…');
  try {
    await writePendingTurn(s);
    const file = state.filesMap.get(s.filename);
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { Redactor, wireRedactPanel } = await lazyImport(new URL('./redact.js', import.meta.url));
    if (!redactWired) {
      wireRedactPanel(() => session?.redact, { onCancel: () => { if (session?.redact && !session.busy) stopRedact(session); }, onApply: askRedact });
      redactWired = true;
    }
    const redact = new Redactor({ view: s.view, bytes, say: (text) => say(s, text) });
    await redact.read();
    if (session !== s) { redact.close(); return; }
    s.redact = redact;
    say(s, redact.count().total ? 'Another program marked these places but never blacked them out. Check them, then press Black out.' : '');
    setPageNote('');
    $('redact-term').value = '';
    $('rotate-modal').classList.add('bt-rotate-marking');
    for (const id of REDACT_PARTS) $(id).classList.remove('hidden');
    s.view.replace(redact.bytes, s.view.pageCount);
    $('redact-term').focus({ preventScroll: true });
  } catch (error) {
    say(s, '');
    showErrorModal({ code: 'BT-VIEW-09', title: 'Could not read this document', message: `The words in "${s.filename}" could not be read, so nothing can be marked in it.`, error });
  } finally {
    if (session === s) setBusy(s, false);
  }
}

/** Puts the window's own buttons back. The marks are dropped; the page is drawn again without them. */
function stopRedact(s, { redraw = true } = {}) {
  s.redact?.close();
  s.redact = null;
  $('rotate-modal').classList.remove('bt-rotate-marking');
  for (const id of REDACT_PARTS) $(id).classList.add('hidden');
  if (!redraw) return;
  say(s, '');
  s.view.draw();
  $('rotate-tools').focus({ preventScroll: true });
}

function askRedact() {
  const s = session;
  if (!s?.redact || s.busy) return;
  const { total, pages } = s.redact.count();
  if (!total) return;
  ask(s, {
    question: `Black out ${total} ${total === 1 ? 'place' : 'places'} on ${pages.length} ${pages.length === 1 ? 'page' : 'pages'}? This cannot be undone here. The file you added from is not changed.`,
    yes: 'Black out', keep: 'Go back', danger: true, run: blackOut,
  });
}

async function blackOut() {
  const s = session;
  if (!s?.redact || s.busy) return;
  hideRemoveQuestion();
  setBusy(s, true);
  try {
    const { bytes, bars } = await s.redact.run();
    if (!state.filesMap.has(s.filename)) return;
    storeChangedFile(s.filename, bytes);
    const { inspectPdf } = await pagesModule();
    const facts = await inspectPdf(state.filesMap.get(s.filename));
    const info = state.frontendInputData[s.filename];
    if (info) {
      if (facts.redactedPages.length) info.redactedPages = facts.redactedPages;
      else delete info.redactedPages;
    }
    // A page that is now a picture of itself cannot be put back as it was scanned.
    for (const n of s.redact.count().pages) if (straightenedEntries(s.filename, n).length) recordPutBack(s.filename, n);
    showRowPages(s.filename, facts);
    markDirty({ immediate: true });
    if (session !== s) return;
    const inTitle = s.redact.termsIn(`${info?.title ?? ''} ${s.filename.replace(/[._-]+/g, ' ')}`).length > 0;
    stopRedact(s, { redraw: false });
    say(s, `Blacked out ${bars} ${bars === 1 ? 'place' : 'places'}.${inTitle ? ' The title or file name still has one of the words.' : ''}`);
    await reloadFromStore(s);
  } catch (error) {
    say(s, '');
    const why = error?.name === 'RedactError' ? error.message : 'Nothing was changed.';
    showErrorModal({ code: 'BT-VIEW-10', title: 'Could not black out this document', message: `"${s.filename}": ${why}`, error });
  } finally {
    if (session === s) setBusy(s, false);
  }
}

// ─── Pen and highlighter ────────────────────────────────────────────────────────

const MARKUP_PARTS = ['markup-panel', 'markup-actions', 'markup-count'];
let markupWired = false;

/** The panel takes the place of the buttons, and the page is drawn again so marks can go over it. */
async function startMarkup() {
  const s = session;
  if (!s || s.busy || s.marker) return;
  setBusy(s, true);
  try {
    await writePendingTurn(s);
    const file = state.filesMap.get(s.filename);
    if (!file) return;
    const bytes = new Uint8Array(await file.arrayBuffer());
    const { Marker, wireMarkupPanel } = await lazyImport(new URL('./markup.js', import.meta.url));
    if (session !== s) return;
    if (!markupWired) {
      wireMarkupPanel(() => session?.marker, { onCancel: () => { if (session?.marker && !session.busy) stopMarkup(session); }, onSave: saveMarks });
      markupWired = true;
    }
    s.marker = new Marker({ view: s.view, bytes });
    say(s, '');
    setPageNote('');
    $('rotate-modal').classList.add('bt-rotate-marking');
    for (const id of MARKUP_PARTS) $(id).classList.remove('hidden');
    s.marker.changed();
    s.view.replace(bytes, s.view.pageCount);
    $('markup-tool').focus({ preventScroll: true });
  } catch (error) {
    showErrorModal({ code: 'BT-VIEW-11', title: 'Could not mark up this document', message: `"${s.filename}" could not be opened for drawing on.`, error });
  } finally {
    if (session === s) setBusy(s, false);
  }
}

/** Puts the window's own buttons back. Marks not saved are dropped. */
function stopMarkup(s, { redraw = true } = {}) {
  if (!s.marker) return;
  s.marker.close();
  s.marker = null;
  $('rotate-modal').classList.remove('bt-rotate-marking');
  for (const id of MARKUP_PARTS) $(id).classList.add('hidden');
  if (!redraw) return;
  s.view.draw();
  $('rotate-tools').focus({ preventScroll: true });
}

/** Writes the marks into the stored file. True when they were written, or there were none. */
async function saveMarks() {
  const s = session;
  if (!s?.marker || s.busy) return false;
  const { total, pages } = s.marker.count();
  if (!total) return true;
  setBusy(s, true);
  try {
    const bytes = await s.marker.run();
    if (!state.filesMap.has(s.filename)) return true;
    storeChangedFile(s.filename, bytes);
    // A page drawn on cannot be put back as it was scanned: the marks would be left out of place.
    for (const n of pages) if (straightenedEntries(s.filename, n).length) recordPutBack(s.filename, n);
    if (session !== s) return true;
    stopMarkup(s, { redraw: false });
    say(s, `${total} ${total === 1 ? 'mark' : 'marks'} saved on the page.`);
    await reloadFromStore(s);
    $('rotate-tools').focus({ preventScroll: true });
    return true;
  } catch (error) {
    showErrorModal({ code: 'BT-VIEW-12', title: 'Could not save the marks', message: `"${s.filename}" was left as it was.`, error });
    return false;
  } finally {
    if (session === s) setBusy(s, false);
  }
}

// ─── The Tools list ─────────────────────────────────────────────────────────────

function showTools(open) {
  $('rotate-tools-list').classList.toggle('hidden', !open);
  $('rotate-tools').setAttribute('aria-expanded', String(open));
}
const toolsOpen = () => !$('rotate-tools-list').classList.contains('hidden');

function wireTools() {
  const [button, list] = [$('rotate-tools'), $('rotate-tools-list')];
  button.addEventListener('click', () => { if (session?.reading) runForceOcr(); else showTools(!toolsOpen()); });
  // A choice closes the list before the tool starts.
  list.addEventListener('click', (e) => { if (e.target.closest('button')) showTools(false); }, true);
  $('rotate-modal').addEventListener('pointerdown', (e) => { if (toolsOpen() && !e.target.closest('.bt-tools')) showTools(false); });
  $('rotate-modal').addEventListener('focusin', (e) => { if (toolsOpen() && !e.target.closest('.bt-tools')) showTools(false); });
  $('rotate-modal').addEventListener('keydown', (e) => {
    if (!toolsOpen()) return;
    const items = [...list.querySelectorAll('button')].filter((b) => !b.disabled);
    const step = { ArrowDown: 1, ArrowUp: -1 }[e.key];
    if (step) {
      const at = items.indexOf(document.activeElement);
      items[at === -1 ? (step > 0 ? 0 : items.length - 1) : (at + step + items.length) % items.length]?.focus();
    } else if (e.key === 'Escape') { showTools(false); button.focus({ preventScroll: true }); } else return;
    e.preventDefault();
    e.stopPropagation();   // Escape closes the list, not the window
  });
}

function close() {
  const s = session;
  if (s) { stopRedact(s, { redraw: false }); stopMarkup(s, { redraw: false }); }
  showTools(false);
  showTurning(false);
  session = null;
  // Frees what pdf.js holds and drops the drawn bitmap.
  s?.view.release();
  $('rotate-modal').classList.add('hidden');
  hideRemoveQuestion();
  // Focus goes back to the row's own button, not to the top of the page.
  s?.opener?.focus?.({ preventScroll: true });
}

/**
 * Every way of closing the window (the close cross, Escape): a turn still waiting is written, then the
 * window closes. A turn undone before then has nothing to write, and a window that is busy has already written it.
 */
function finish() {
  const s = session;
  if (s?.redact && !s.busy && !s.redact.warned && s.redact.count().total) {
    // Marks look like redactions, so closing on them asks once. Closing again leaves the document as it was.
    askRedact();
    s.redact.warned = true;
    $('rotate-remove-question').textContent = 'The places you marked have not been blacked out yet. Black them out now? Close again to leave the document as it was.';
    return;
  }
  if (s?.marker && !s.busy && s.marker.count().total) { saveMarks().then((done) => { if (done && session === s) close(); }); return; }
  if (s && !s.busy && hasPendingTurn(s)) apply();
  else close();
}

/** Writes the turn waiting into the stored file and closes the window, with the page saying what it is doing. */
async function apply() {
  const s = session;
  if (!s || s.busy || !hasPendingTurn(s)) return;
  const { filename } = s;
  const plan = turnPlan(s);
  close();
  showProcessingOverlay('Turning the document…');
  try {
    const file = state.filesMap.get(filename);
    if (!file) return;
    const out = await bakeTurn(new Uint8Array(await file.arrayBuffer()), plan);
    // The row may have been removed while the file was being turned.
    if (state.filesMap.has(filename)) storeChangedFile(filename, out);
  } catch (error) {
    showErrorModal({
      code: 'BT-VIEW-04',
      title: 'Could not rotate this document',
      message: `"${filename}" could not be turned, so it was left as it was.`,
      error,
    });
  } finally {
    hideProcessingOverlay();
  }
}

let wired = false;
function wire() {
  if (wired) return;
  wired = true;
  // Paging (buttons, the page box, the arrow keys) and a redraw on resize; the arrows rest while the remove question is up.
  wirePager(VIEW_IDS, () => session?.view, {
    modalId: 'rotate-modal',
    paused: () => $('rotate-modal').classList.contains('bt-rotate-asking'),
  });
  $('rotate-turn').addEventListener('click', () => {
    if (!session || session.busy) return;
    showTurning(true);
    $('rotate-right').focus({ preventScroll: true });
  });
  $('turn-done').addEventListener('click', () => { showTurning(false); $('rotate-tools').focus({ preventScroll: true }); });
  $('rotate-left').addEventListener('click', () => turnBy(-90));
  $('rotate-right').addEventListener('click', () => turnBy(90));
  $('rotate-scope').addEventListener('click', () => { if (session && !session.busy) setScope(session.scope === 'page' ? 'document' : 'page'); });

  $('rotate-close').addEventListener('click', finish);
  $('rotate-ocr').addEventListener('click', runForceOcr);
  $('rotate-remove').addEventListener('click', askRemove);
  $('rotate-remove-keep').addEventListener('click', () => { hideRemoveQuestion(); $('rotate-tools').focus({ preventScroll: true }); });
  $('rotate-split').addEventListener('click', splitShownDocument);
  $('rotate-merge').addEventListener('click', askMerge);
  $('rotate-remove-yes').addEventListener('click', () => { const run = session?.asked; if (run) run(); });
  $('rotate-redact').addEventListener('click', startRedact);
  $('rotate-draw').addEventListener('click', startMarkup);
  wireTools();
  $('rotate-putback')?.addEventListener('click', putBackShownPage);
}

/**
 * Opens the window for one document, on its first page.
 * @param {string} filename  the key in state.filesMap
 * @param {HTMLElement} opener  the row's eye, refocused on close
 * @param {{forceOcr?: Function}} [opts]  forceOcr: the Redo OCR run, ocrForce.js's unless a test passes its own
 */
export async function openDocumentWindow(filename, opener, { forceOcr = runOcrForceModule } = {}) {
  const file = state.filesMap.get(filename);
  if (!file) return;
  wire();
  let bytes;
  try {
    bytes = new Uint8Array(await file.arrayBuffer());
  } catch (error) {
    showErrorModal({ code: 'BT-VIEW-01', title: 'Could not open this document', message: `"${filename}" could not be read.`, error });
    return;
  }
  if (session) finish();
  const pageCount = Math.max(1, state.frontendInputData[filename]?.pageCount || 1);
  const s = {
    filename, opener, forceOcr, view: null, busy: false,
    turn: 0,
    pageTurns: new Map(), scope: 'page',
  };
  s.view = makeView(s, bytes, pageCount);
  session = s;
  $('rotate-file').textContent = filename;
  $('rotate-modal-title').title = filename;   // cut short when it is long
  showScope(s);
  $('rotate-message').textContent = '';
  showOcrButton(false);   // a window closed while reading left it saying Stop
  setBusy(s, false);
  s.view.showPager();
  s.view.showZoom();
  $('rotate-preview').classList.add('hidden');
  $('rotate-no-preview').classList.add('hidden');
  $('rotate-modal').classList.remove('hidden');
  $('rotate-tools').focus({ preventScroll: true });
  s.view.draw();
}
