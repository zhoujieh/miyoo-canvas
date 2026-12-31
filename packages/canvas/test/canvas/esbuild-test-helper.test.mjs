import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { canvasRoot } from '../helpers/esbuild-test-helper.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');

test('[工程] esbuild-test-helper 产物落进程级临时文件并保留 inline sourcemap，可被 Node 覆盖率映射回 packages/canvas/src', () => {
  const cleanEnv = { ...process.env };
  delete cleanEnv.NODE_TEST_CONTEXT;
  delete cleanEnv.NODE_V8_COVERAGE;
  const lcov = execFileSync(process.execPath, [
    '--test',
    '--enable-source-maps',
    '--experimental-test-coverage',
    '--test-reporter=lcov',
    '--import',
    path.join(repoRoot, 'scripts/test-guard-miyoo-home.mjs'),
    'test/canvas/canvas-bags.test.mjs',
  ], {
    cwd: canvasRoot,
    env: cleanEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  const sfLines = lcov
    .split(/\r?\n/)
    .filter(line => line.startsWith('SF:'))
    .map(line => line.slice(3).trim().replaceAll('\\', '/'));
  assert.ok(
    sfLines.some(sf => sf.endsWith('src/canvas/canvas-bags.mjs')),
    `预期 LCOV 包含 src/canvas/canvas-bags.mjs，实际 SF 列表：${JSON.stringify(sfLines)}`,
  );
});
