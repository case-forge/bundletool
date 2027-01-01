// A shared BundleTool link shows the CaseForge logo, like every other page's; the layers stay as the app icon.
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');

test('the link picture is the logo, and the file is there', () => {
  const head = read('../layouts/_default/baseof.html');
  for (const name of ['og:image', 'twitter:image']) assert.match(head, new RegExp(`${name}" content="\\{\\{ "bundletool/images/caseforge-og\\.png"`));
  assert.ok(existsSync(new URL('../public/images/caseforge-og.png', import.meta.url)));
  assert.match(read('../public/manifest.json'), /images\/pwa-512\.png/);
});
