/**
 * A save holds every setting on the page, and reopening it puts each one back. The page's own controls are the list, so a
 * setting added to the page and left out of the save fails here.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../layouts/partials/bundletool.html', import.meta.url), 'utf8');

/** Controls that are not part of a save, and why. */
const NOT_SAVED = {
  palette: 'the look of the page, kept for the browser',
  bundlePassword: 'never stored',
  splitBy: 'how a finished bundle is split, kept with the saved defaults',
  indexBookmarkLabel: 'a hidden field with one value: the page has no such setting',
  partyPair: 'a shortcut that fills the two party labels',
  caseNumberLabelPreset: 'a shortcut that fills caseNumberLabel',
  preparedByLabelPreset: 'a shortcut that fills preparedByLabel',
  partyJoinerPreset: 'a shortcut that fills partyJoiner',
};
/** Two accepted values for the settings that are neither text, a number, a colour nor a list on the page. */
const PICK = {
  coverLayout: ['grid', 'classic'], coverCaseLine: ['own', 'court'], coverLabelPlacement: ['below', 'inline'], coverPartyAlign: ['left', 'centre'],
  coverCaseAlign: ['left', 'right'], coverHeadingAlign: ['right', 'left'], coverTitleLines: null,
  partyLabel1: ['Claimant', 'Applicant'], partyLabel2: ['Defendant', 'Respondent'],
  caseNumberLabel: ['CLAIM NO:', 'CASE NO:'], preparedByLabel: ['Compiled by:', 'Prepared by:'], partyJoiner: ['-vs-', '-and-'],
  alignment: ['left', 'centre'], indexFontSize: ['large', 'medium'], footerFontSize: ['large', 'medium'],
};

const { RULE_IDS } = await import('../public/js/bundletoolRules.js');
PICK.coverTitleLines = RULE_IDS.slice(0, 2);

const controls = new Map();
for (const m of html.matchAll(/<(input|select|textarea)\b[^>]*\bid="config-([A-Za-z0-9]+)"[^>]*>/g)) controls.set(m[2], { tag: m[1], html: m[0] });

/** Two different values a control accepts. */
function valuesFor(id, { tag, html: own }) {
  if (PICK[id]) return PICK[id];
  if (/type="checkbox"/.test(own)) return [true, false];
  if (tag === 'select') {
    const block = new RegExp(`<select\\b[^>]*\\bid="config-${id}"[^>]*>([\\s\\S]*?)</select>`).exec(html)[1];
    return [...block.matchAll(/<option\b[^>]*value="([^"]*)"/g)].map((o) => o[1]).filter(Boolean).slice(0, 2).reverse();
  }
  if (/type="(range|number)"/.test(own)) return ['12', '34'];
  if (/type="color"/.test(own)) return ['#112233', '#445566'];
  return [`one ${id}`, `two ${id}`];
}

const fields = new Map();
const field = (id) => fields.get(id) ?? null;
globalThis.document = { getElementById: (id) => field(id), querySelector: () => null, querySelectorAll: () => [], addEventListener() {}, createElement: () => ({ style: {}, dataset: {}, classList: { add() {}, remove() {} } }) };
globalThis.window = { setBtnGroup: (group, value) => { field(`config-${group}`).value = value; }, addEventListener() {} };
for (const id of controls.keys()) fields.set(`config-${id}`, { id: `config-${id}`, value: '', checked: false, dataset: {}, style: {}, options: [], classList: { add() {}, remove() {}, toggle() {}, contains: () => false }, dispatchEvent() {}, setAttribute() {}, removeAttribute() {}, closest: () => null, querySelector: () => null, querySelectorAll: () => [] });

const { collectFormConfig, applyFormConfig } = await import('../public/js/frontend/autosave.js');

test('every setting on the page comes back from a save', () => {
  const wanted = [...controls].filter(([id]) => !(id in NOT_SAVED)).map(([id, control]) => [id, valuesFor(id, control)]);
  assert.ok(wanted.length > 40, `${wanted.length} settings found on the page`);
  const put = (which) => { for (const [id, values] of wanted) { const v = values[which]; if (typeof v === 'boolean') field(`config-${id}`).checked = v; else field(`config-${id}`).value = v; } };
  const read = ([id, values]) => (typeof values[0] === 'boolean' ? field(`config-${id}`).checked : field(`config-${id}`).value);
  put(0);
  for (const own of ['config-coverClaimNumber', 'config-coverBundleTitle', 'config-coverAuthor']) field(own).dataset.override = '1';   // coverOverrides.js
  const saved = JSON.parse(JSON.stringify(collectFormConfig()));
  put(1);
  applyFormConfig(saved);
  assert.deepEqual(wanted.filter((w) => String(read(w)) !== String(w[1][0])).map((w) => `${w[0]}: ${JSON.stringify(read(w))} came back, ${JSON.stringify(w[1][0])} was saved`), []);
});
