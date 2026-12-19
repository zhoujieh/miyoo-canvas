import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatShotFilename, parseScreenArgs } from '../audit/design-screens.mjs';
import { states, themeScreens } from '../audit/design-states.mjs';

const auditDir = fileURLToPath(new URL('../audit/', import.meta.url));

test('design-screens 参数化解析支持默认、状态、主题、尺寸、输出目录与开关', () => {
  const defaults = parseScreenArgs([]);
  assert.deepEqual(defaults.states, states);
  assert.deepEqual(defaults.themes, ['light']);
  assert.deepEqual(defaults.sizes, [[1440, 900]]);
  assert.equal(defaults.outDir, null);
  assert.equal(defaults.borders, false);

  const custom = parseScreenArgs([
    '--states', 'S1,S4a',
    '--states', 'S13',
    '--theme', 'all',
    '--sizes', '1440x900,1024x720',
    '--out', '.artifacts/shots/custom',
    '--panel-variants',
    '--verify-links',
    '--verify-boards',
    '--borders',
  ]);
  assert.deepEqual(custom.states, ['S1', 'S4a', 'S13']);
  assert.deepEqual(custom.themes, ['light', 'dark']);
  assert.deepEqual(custom.sizes, [[1440, 900], [1024, 720]]);
  assert.equal(custom.outDir, path.resolve('.artifacts/shots/custom'));
  assert.equal(custom.panelVariants, true);
  assert.equal(custom.verifyLinks, true);
  assert.equal(custom.verifyBoards, true);
  assert.equal(custom.borders, true);

  const themed = parseScreenArgs(['--theme-screens', '--theme', 'dark']);
  assert.deepEqual(themed.states, themeScreens);
  assert.deepEqual(themed.themes, ['dark']);
});

test('design-screens 拒绝未知参数、非法主题、非法尺寸与未知状态', () => {
  assert.throws(() => parseScreenArgs(['--p20']), /未知参数/);
  assert.throws(() => parseScreenArgs(['--theme', 'sepia']), /--theme/);
  assert.throws(() => parseScreenArgs(['--sizes', '1440']), /无效视口尺寸/);
  assert.throws(() => parseScreenArgs(['--states', 'S999']), /未知状态/);
});

test('formatShotFilename 生成规范截图文件名', () => {
  assert.equal(
    formatShotFilename({ state: 'S4a', variant: 'fixed', theme: 'dark', width: 1440, height: 900 }),
    'S4a-fixed-dark-1440x900.png',
  );
  assert.equal(
    formatShotFilename({ state: 'S1', theme: 'light', width: 1024, height: 720 }),
    'S1-light-1024x720.png',
  );
});

test('历史一次性阶段截图脚本已归并清理，不再保留 p20/p21b 独立脚本与阶段开关', () => {
  assert.equal(existsSync(path.join(auditDir, 'p20-screens.mjs')), false);
  assert.equal(existsSync(path.join(auditDir, 'p21b-screens.mjs')), false);
  const source = readFileSync(path.join(auditDir, 'design-screens.mjs'), 'utf8');
  for (const legacyFlag of ['--p6b', '--p6d', '--p6e', '--p6-integrate', '--p8', '--p13', '--p17', '--p18', '--p19']) {
    assert.equal(source.includes(legacyFlag), false, `不应保留历史阶段开关 ${legacyFlag}`);
  }
});
