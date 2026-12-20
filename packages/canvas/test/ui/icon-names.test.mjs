import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { defaultTabIcon, iconNames, iconNameSet, resolveTabIcon } from '../../src/ui/icon-names.mjs';

test('iconNames 与 icons.jsx 导出表 1:1 一致且未知键回退 LayoutGrid', async () => {
  const source = await readFile(new URL('../../src/ui/icons.jsx', import.meta.url), 'utf8');
  const start = source.indexOf('export const icons = Object.freeze({');
  const end = source.indexOf('});', start);
  assert.ok(start >= 0 && end > start);
  const jsxKeys = source
    .slice(start + 'export const icons = Object.freeze({'.length, end)
    .split(',')
    .map(part => part.trim())
    .filter(Boolean)
    .map(part => part.split(':')[0].trim());

  assert.deepEqual([...iconNames].sort(), [...new Set(jsxKeys)].sort());
  assert.equal(defaultTabIcon, 'LayoutGrid');
  assert.equal(iconNameSet.has('ShoppingBag'), true);
  assert.equal(resolveTabIcon('ShoppingBag'), 'ShoppingBag');
  assert.equal(resolveTabIcon('NonExistentIcon'), 'LayoutGrid');
});
