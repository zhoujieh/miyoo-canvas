import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkCssTokenClosure, runDistSmoke, SMOKE_BUDGET_MS } from './check-dist-smoke.mjs';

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

test('实测 当前仓库 dist 产物契约冒烟通过且耗时 < 3s', async () => {
  const res = await runDistSmoke(repoRoot);
  assert.deepEqual(res.errors, []);
  assert.ok(res.elapsedMs < SMOKE_BUDGET_MS, `冒烟耗时 ${res.elapsedMs}ms 超过 ${SMOKE_BUDGET_MS}ms 预算`);
  assert.ok(res.serverInfo?.origin?.startsWith('http://127.0.0.1:'));
  assert.equal(res.mcpInfo?.serverName, 'miyoo-canvas');
  assert.ok(res.mcpInfo?.toolCount > 0);
});
