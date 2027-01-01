/**
 * A button that only backs out (Cancel, Go back, Keep it, Skip) looks the same in every dialog: flush, with no box at rest
 * and the soft tint under the pointer. A grey box or a plain link for one of them made the same word behave two ways.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const html = fs.readFileSync(new URL('../layouts/partials/bundletool.html', import.meta.url), 'utf8');
const buttons = [...html.matchAll(/<button\b([^>]*)>([\s\S]*?)<\/button>/g)].map(([, attrs, inner]) => ({
  id: /\bid="([^"]*)"/.exec(attrs)?.[1], classes: (/\bclass="([^"]*)"/.exec(attrs)?.[1] ?? '').split(/\s+/),
  text: inner.replace(/\{\{[\s\S]*?\}\}|<[^>]*>/g, '').trim(),
}));
const backsOut = ({ text }) => /^(cancel|go back|back|keep it|skip)\b/i.test(text);

test('every button that only backs out is flush', () => {
  const all = buttons.filter(backsOut);
  assert.ok(all.length >= 12, `the buttons are found (${all.length})`);
  assert.deepEqual(all.filter(({ classes }) => !classes.includes('bt-btn-flush')).map(({ id, text }) => `${id}: ${text}`), []);
});
