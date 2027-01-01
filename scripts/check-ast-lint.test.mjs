import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkAstLint, countSilentPromiseCatches } from './check-ast-lint.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function withSandbox(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-ast-lint-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2), 'utf8');
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('实测 当前仓库通过 Oxlint AST 门禁与单向棘轮检查', () => {
  const result = checkAstLint({ rootDir: repoRoot });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.deepEqual(result.hardErrors, []);
});

test('反向拦截 3：新增 .catch(() => {}) 静默吞错或空 catch {} 超出基线即阻断', async () => {
  assert.equal(countSilentPromiseCatches('Promise.resolve(1).catch(() => {});\n'), 1);
  assert.equal(countSilentPromiseCatches('Promise.resolve(1).catch(() => null);\n'), 1);
  assert.equal(countSilentPromiseCatches('Promise.resolve(1).catch(err => console.error(err));\n'), 0);

  const result = await withSandbox({
    'scripts/ast-lint-baseline.json': { version: 1, files: {} },
    'packages/server/src/bad-catch.mjs': [
      'export async function run(task) {',
      '  try { await task(); } catch {}',
      '  await Promise.resolve().catch(() => {});',
      '}',
    ].join('\n'),
  }, dir => checkAstLint({ rootDir: dir }));

  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.includes('bad-catch.mjs') && e.includes('no-empty')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('bad-catch.mjs') && e.includes('silent-promise-catch')), JSON.stringify(result.errors));
});

test('反向拦截 4：新建 .jsx 漏写 useEffect 依赖被 react/exhaustive-deps 精准拦截', async () => {
  const result = await withSandbox({
    'scripts/ast-lint-baseline.json': { version: 1, files: {} },
    'packages/canvas/src/bad-hook.jsx': [
      "import React, { useEffect } from 'react';",
      'export function Demo({ count, onChange }) {',
      '  useEffect(() => {',
      '    onChange(count);',
      '  }, []);',
      '  return <div>{count}</div>;',
      '}',
    ].join('\n'),
  }, dir => checkAstLint({ rootDir: dir }));

  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.includes('bad-hook.jsx') && e.includes('react/exhaustive-deps')), JSON.stringify(result.errors));
});

test('反向拦截 5：stage-kit 与 panels 纳入 AST 与静默吞错扫描', async () => {
  const result = await withSandbox({
    'scripts/ast-lint-baseline.json': { version: 1, files: {} },
    'packages/mcp/stage-kit/bad-stage.js': 'export const run = () => Promise.resolve().catch(() => {});\n',
    'packages/plugin/panels/bad-panel.mjs': 'export function run(x) { try { return x(); } catch {} }\n',
  }, dir => checkAstLint({ rootDir: dir }));

  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.includes('packages/mcp/stage-kit/bad-stage.js') && e.includes('silent-promise-catch')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('packages/plugin/panels/bad-panel.mjs') && e.includes('no-empty')), JSON.stringify(result.errors));
});
