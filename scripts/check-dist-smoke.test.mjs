import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkCanvasDistArtifacts,
  checkCssTokenClosure,
  runDistSmoke,
  SMOKE_BUDGET_MS,
} from './check-dist-smoke.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

test('checkCssTokenClosure：拦截未定义悬空 CSS 变量，放行已定义与带 fallback 的变量', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-css-closure-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(path.join(dir, 'packages/canvas/dist'), { recursive: true });
  await mkdir(path.join(dir, 'packages/canvas/src'), { recursive: true });
  await writeFile(
    path.join(dir, 'packages/canvas/src/tokens.css'),
    ':root { --ok-color: #111; }\n',
    'utf8',
  );
  await writeFile(
    path.join(dir, 'packages/canvas/dist/workspace.css'),
    '.a { color: var(--ok-color); background: var(--with-fallback, transparent); border-color: var(--missing-token); }\n',
    'utf8',
  );

  const errors = checkCssTokenClosure(dir);
  assert.equal(errors.length, 1);
  assert.match(errors[0], /--missing-token/);
});

test('checkCssTokenClosure：识别拆入 chunk-*.js 的动态 CSS 变量绑定', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-css-chunk-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  await mkdir(path.join(dir, 'packages/canvas/dist'), { recursive: true });
  await writeFile(
    path.join(dir, 'packages/canvas/dist/workspace.css'),
    '.a { width: var(--chunk-bound-width); }\n',
    'utf8',
  );
  await writeFile(
    path.join(dir, 'packages/canvas/dist/workspace.js'),
    'export {};\n',
    'utf8',
  );
  await writeFile(
    path.join(dir, 'packages/canvas/dist/chunk-ABCD1234.js'),
    'el.style.setProperty("--chunk-bound-width", "12px");\n',
    'utf8',
  );

  assert.deepEqual(checkCssTokenClosure(dir), []);
});

test('checkCanvasDistArtifacts：拦截子目录、非法文件名、孤立 CSS 与超预算 workspace.js', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-dist-layout-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const distDir = path.join(dir, 'packages/canvas/dist');
  await mkdir(path.join(distDir, 'chunks'), { recursive: true });
  await writeFile(path.join(distDir, 'workspace.css'), 'body{}\n', 'utf8');
  await writeFile(path.join(distDir, 'chunk-1234.css'), '.x{}\n', 'utf8');
  await writeFile(path.join(distDir, 'bad name.txt'), 'x\n', 'utf8');
  await writeFile(path.join(distDir, 'workspace.js'), 'x'.repeat(2048), 'utf8');

  const errors = checkCanvasDistArtifacts(dir, { maxEntryBytes: 1024 });
  assert.ok(errors.some(e => e.includes('禁止出现子目录')), errors.join('\n'));
  assert.ok(errors.some(e => e.includes('孤立 CSS 分块')), errors.join('\n'));
  assert.ok(errors.some(e => e.includes('扁平安全正则')), errors.join('\n'));
  assert.ok(errors.some(e => e.includes('首屏体积预算')), errors.join('\n'));
});

test('实测 当前仓库 dist 产物契约冒烟通过且耗时 < 3s', async () => {
  const res = await runDistSmoke(repoRoot);
  assert.deepEqual(res.errors, []);
  assert.ok(res.elapsedMs < SMOKE_BUDGET_MS, `冒烟耗时 ${res.elapsedMs}ms 超过 ${SMOKE_BUDGET_MS}ms 预算`);
  assert.ok(res.serverInfo?.origin?.startsWith('http://127.0.0.1:'));
  assert.equal(res.mcpInfo?.serverName, 'miyoo-canvas');
  assert.ok(res.mcpInfo?.toolCount > 0);
});
