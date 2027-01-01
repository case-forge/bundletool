/**
 * Splitting a bundle that has a password: the box says why and what to do, not "Something went wrong". And the notice
 * about settings from a link never shows Delete all, which is only for saved work that came back.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { splitFailureText } from '../public/js/frontend/emailSplit.js';
import { EncryptedPdfError } from '../public/js/bundletoolPdfLoad.js';

test('a bundle with a password: the reason and the way round it, in plain words', () => {
  const said = splitFailureText(new EncryptedPdfError());
  assert.match(said, /has a password/);
  assert.match(said, /without the password/);
});

test('any other failure keeps the general message', () => {
  assert.match(splitFailureText(new Error('x')), /Something went wrong/);
});

test('the notice about a settings link hides Delete all', () => {
  const page = readFileSync(new URL('../public/js/bundletoolPage.js', import.meta.url), 'utf8');
  const notice = page.slice(page.indexOf('function showSettingsNotice'), page.indexOf('async function applyIncomingSettingsLink'));
  assert.match(notice, /'restore-notice-delete-all'\)\?\.classList\.add\('hidden'\)/);
});
