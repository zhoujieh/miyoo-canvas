import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeFileComplexity, checkComplexity, COMPLEXITY_LIMITS } from './check-complexity.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function withSandbox(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-complexity-'));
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

test('实测 当前仓库通过四维复杂度单向棘轮门禁', () => {
  const result = checkComplexity({ rootDir: repoRoot });
  assert.equal(result.ok, true, result.errors.join('\n'));
  assert.ok(result.fileCount > 0);
});

test('反向拦截 1：新建超 500 行 JSX 文件被维度 1 精准阻断', async () => {
  const lines = [
    "import React from 'react';",
    'export function GiantPanel() {',
    ...Array.from({ length: 505 }, (_, i) => `  const v${i} = ${i};`),
    '  return <div>{v0}</div>;',
    '}',
  ].join('\n');

  const result = await withSandbox({
    'scripts/complexity-baseline.json': { version: 1, files: {} },
    'packages/canvas/src/ui/giant-panel.jsx': lines,
  }, dir => checkComplexity({ rootDir: dir }));

  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(e => e.includes('giant-panel.jsx') && e.includes('文件行数') && e.includes(String(COMPLEXITY_LIMITS.jsxLines))),
    JSON.stringify(result.errors),
  );
});

test('反向拦截 2：新建含 7 个 useState 的 JSX 文件被维度 2 精准阻断', async () => {
  const code = [
    "import React, { useState } from 'react';",
    'export function TooManyStates() {',
    '  const [s1] = useState(1);',
    '  const [s2] = useState(2);',
    '  const [s3] = useState(3);',
    '  const [s4] = useState(4);',
    '  const [s5] = useState(5);',
    '  const [s6] = useState(6);',
    '  const [s7] = useState(7);',
    '  return <div>{s1 + s2 + s3 + s4 + s5 + s6 + s7}</div>;',
    '}',
  ].join('\n');

  const result = await withSandbox({
    'scripts/complexity-baseline.json': { version: 1, files: {} },
    'packages/canvas/src/ui/too-many-states.jsx': code,
  }, dir => checkComplexity({ rootDir: dir }));

  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(e => e.includes('too-many-states.jsx') && e.includes('useState+useReducer') && e.includes('7')),
    JSON.stringify(result.errors),
  );
});

test('反向拦截 3：新建含 21 个静态 import 的模块被维度 3 精准阻断', async () => {
  const code = [
    ...Array.from({ length: 21 }, (_, i) => `import { m${i} } from './dep-${i}.mjs';`),
    `export const all = [${Array.from({ length: 21 }, (_, i) => `m${i}`).join(', ')}];`,
  ].join('\n');

  const result = await withSandbox({
    'scripts/complexity-baseline.json': { version: 1, files: {} },
    'packages/server/src/high-fanout.mjs': code,
  }, dir => checkComplexity({ rootDir: dir }));

  assert.equal(result.ok, false);
  assert.ok(
    result.errors.some(e => e.includes('high-fanout.mjs') && e.includes('静态 import 扇出数') && e.includes('21')),
    JSON.stringify(result.errors),
  );
});

test('反向拦截 4：位置入参 > 4 或单函数 > 140 行被维度 4 精准阻断，单对象解构入参放行', async () => {
  const okMetrics = analyzeFileComplexity(
    'packages/server/src/ok.mjs',
    'export function ok({ a, b, c, d, e, f }) { return a + b + c + d + e + f; }\n',
  );
  assert.equal(okMetrics.maxParams, 1);

  const badCode = [
    'export function tooManyArgs(a, b, c, d, e) {',
    ...Array.from({ length: 145 }, (_, i) => `  const x${i} = a + b + c + d + e + ${i};`),
    '  return x0;',
    '}',
  ].join('\n');

  const result = await withSandbox({
    'scripts/complexity-baseline.json': { version: 1, files: {} },
    'packages/server/src/bad-fn.mjs': badCode,
  }, dir => checkComplexity({ rootDir: dir }));

  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.includes('bad-fn.mjs') && e.includes('函数位置入参数')), JSON.stringify(result.errors));
  assert.ok(result.errors.some(e => e.includes('bad-fn.mjs') && e.includes('单函数行数')), JSON.stringify(result.errors));
});
