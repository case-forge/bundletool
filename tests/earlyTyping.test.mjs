// What a person types before the last session is put back stays (issue #194).
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { BASIC_INFO_FIELD_IDS, watchEarlyTyping } from '../public/js/frontend/earlyTyping.js';

function page() {
  const fields = Object.fromEntries(BASIC_INFO_FIELD_IDS.map((id) => [id, Object.assign(new EventTarget(), { id, value: '', defaultValue: '' })]));
  const type = (id, value) => { fields[id].value = value; fields[id].dispatchEvent(new Event('input')); };
  return { fields, type, getElementById: (id) => fields[id] ?? null };
}
const [REF, TITLE, PARTIES] = BASIC_INFO_FIELD_IDS;
const restore = (doc, values) => { for (const id of BASIC_INFO_FIELD_IDS) doc.fields[id].value = values[id] ?? ''; };

test('a field typed in before the restore keeps the typing; the others are restored', () => {
  const doc = page();
  const early = watchEarlyTyping(doc);
  doc.type(TITLE, 'Typed now');
  restore(doc, { [REF]: 'saved ref', [TITLE]: 'saved title' });
  early.keep();
  assert.equal(doc.fields[TITLE].value, 'Typed now');
  assert.equal(doc.fields[REF].value, 'saved ref');
});

test('typing from before the script loaded counts, and so does typing during the restore', () => {
  const doc = page();
  doc.fields[TITLE].value = 'Typed first';
  const early = watchEarlyTyping(doc);
  restore(doc, {});
  doc.type(PARTIES, 'A v B');
  early.keep();
  assert.equal(doc.fields[TITLE].value, 'Typed first');
  assert.equal(doc.fields[PARTIES].value, 'A v B');
});

test('a field nobody typed in is left as restored, and nothing is kept after that', () => {
  const doc = page();
  const early = watchEarlyTyping(doc);
  restore(doc, { [TITLE]: 'saved title' });
  early.keep();
  assert.equal(doc.fields[TITLE].value, 'saved title');
});

test('the page watches from the start and keeps the typing after the draft', () => {
  const js = readFileSync(new URL('../public/js/frontend.js', import.meta.url), 'utf8');
  assert.match(js, /const earlyTyping = watchEarlyTyping\(\);/);
  assert.match(js, /\.then\(restoreFormDraft, restoreFormDraft\)\s*\.then\(\(\) => earlyTyping\.keep\(\)\)/);
});
