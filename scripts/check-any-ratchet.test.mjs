import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkAnyRatchet,
  countAnyUsages,
  DEFAULT_BASELINE_REL,
  updateAnyRatchetBaseline,
} from './check-any-ratchet.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

async function withTempRepo(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-any-ratchet-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, typeof content === 'string' ? content : `${JSON.stringify(content, null, 2)}\n`, 'utf8');
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('实测 当前仓库通过 any 增量棘轮检查', () => {
  const res = checkAnyRatchet(repoRoot);
  assert.equal(res.ok, true, res.errors.join('\n'));
});

test('countAnyUsages 精准统计 JSDoc 与 TS any 且忽略普通注释与单词子串', () => {
  const jsSample = [
    '// allow any company or many items',
    '/** @param {any} a @returns {Record<string, any>} */',
    'export function f(a) { return /** @type {any} */ (a); }',
  ].join('\n');
  assert.equal(countAnyUsages(jsSample, 'packages/server/src/a.mjs'), 3);

  const tsSample = 'export const x: any = (1 as any); // many any words\nexport type T = Array<any>;\n';
  assert.equal(countAnyUsages(tsSample, 'packages/canvas/src/b.ts'), 3);
});

test('反向拦截：新文件含 any 直接阻断，存量文件只降不升且 --update 拒绝上调', async () => {
  await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: {
        version: 1,
        files: { 'packages/server/src/legacy.mjs': 2 },
      },
      'packages/server/src/legacy.mjs': '/** @type {any} */ let a;\n/** @type {any} */ let b;\n/** @type {any} */ let c;\n',
      'packages/server/src/new-file.mjs': '/** @param {any} x */ export const f = x => x;\n',
    },
    async dir => {
      const bad = checkAnyRatchet(dir);
      assert.equal(bad.ok, false);
      assert.ok(bad.errors.some(e => e.includes('packages/server/src/new-file.mjs') && e.includes('上限 0')));
      assert.ok(bad.errors.some(e => e.includes('packages/server/src/legacy.mjs') && e.includes('当前 3 > 基线上限 2')));

      const refused = updateAnyRatchetBaseline(dir);
      assert.equal(refused.ok, false);
    },
  );

  await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: {
        version: 1,
        files: { 'packages/server/src/legacy.mjs': 2 },
      },
      'packages/server/src/legacy.mjs': '/** @type {any} */ let a;\n',
    },
    async dir => {
      const ok = checkAnyRatchet(dir);
      assert.equal(ok.ok, true);
      assert.equal(ok.improvedCount, 1);

      const updated = updateAnyRatchetBaseline(dir);
      assert.equal(updated.ok, true);
      const saved = JSON.parse(await readFile(path.join(dir, DEFAULT_BASELINE_REL), 'utf8'));
      assert.equal(saved.files['packages/server/src/legacy.mjs'], 1);
    },
  );
});
