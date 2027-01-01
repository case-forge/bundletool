import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { BUNDLETOOL_VERSION } from '../public/js/bundletoolVersion.js';

test('the version put in every PDF is the released one', () => {
  const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  assert.equal(BUNDLETOOL_VERSION, pkg.version);
});
