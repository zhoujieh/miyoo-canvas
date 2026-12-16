import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  checkFileSizes,
  countLines,
  DEFAULT_BASELINE_REL,
  fileSizeViolations,
} from './check-file-size.mjs';

const repoRoot = fileURLToPath(new URL('../', import.meta.url));

function makeLines(count) {
  if (count <= 0) return '';
  return Array.from({ length: count }, (_, i) => `export const line${i + 1} = ${i + 1};`).join('\n') + '\n';
}

async function withTempRepo(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-file-size-'));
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

test('实测 当前仓库通过大文件体量棘轮检查', () => {
  assert.deepEqual(fileSizeViolations(repoRoot), []);
});

test('countLines 正确统计含/不含末尾换行的文件行数', () => {
  assert.equal(countLines(''), 0);
  assert.equal(countLines('a\n'), 1);
  assert.equal(countLines('a'), 1);
  assert.equal(countLines('a\nb\n'), 2);
  assert.equal(countLines('a\r\nb\r\n'), 2);
  assert.equal(countLines('a\nb'), 2);
});

test('新文件不超过 800 行通过，超过 800 行直接报错', async () => {
  const okErrors = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 30, files: {} },
      'packages/server/src/at-limit.mjs': makeLines(800),
    },
    dir => fileSizeViolations(dir),
  );
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 30, files: {} },
      'packages/server/src/new-huge.mjs': makeLines(801),
    },
    dir => fileSizeViolations(dir),
  );
  assert.equal(badErrors.length, 1);
  assert.match(badErrors[0], /未登记源码文件超过 800 行上限：packages\/server\/src\/new-huge\.mjs（801 行）/);
});

test('基线内文件在 +30 行容差内通过，超过 +30 行报错', async () => {
  const baseline = {
    maxLines: 800,
    tolerance: 30,
    files: {
      'packages/canvas/src/big.jsx': 900,
    },
  };

  const atBase = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: baseline,
      'packages/canvas/src/big.jsx': makeLines(900),
    },
    dir => fileSizeViolations(dir),
  );
  assert.deepEqual(atBase, []);

  const withinTolerance = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: baseline,
      'packages/canvas/src/big.jsx': makeLines(930),
    },
    dir => fileSizeViolations(dir),
  );
  assert.deepEqual(withinTolerance, []);

  const overTolerance = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: baseline,
      'packages/canvas/src/big.jsx': makeLines(931),
    },
    dir => fileSizeViolations(dir),
  );
  assert.equal(overTolerance.length, 1);
  assert.match(overTolerance[0], /基线文件超出 \+30 行容差上限：packages\/canvas\/src\/big\.jsx（当前 931 行，基线 900 行，上限 930 行）/);
});

test('基线内文件变小后要求下调，update 模式自动下调并移出降至 800 行以内或已删除的文件', async () => {
  await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: {
        maxLines: 800,
        tolerance: 30,
        files: {
          'packages/server/src/shrunk-still-big.mjs': 900,
          'packages/server/src/shrunk-under-limit.mjs': 850,
          'packages/server/src/deleted-file.mjs': 820,
          'packages/server/src/grown-within-tolerance.mjs': 900,
        },
      },
      'packages/server/src/shrunk-still-big.mjs': makeLines(840),
      'packages/server/src/shrunk-under-limit.mjs': makeLines(780),
      'packages/server/src/grown-within-tolerance.mjs': makeLines(915),
    },
    async dir => {
      const checkBefore = checkFileSizes(dir);
      assert.equal(checkBefore.errors.length, 3);
      assert.ok(checkBefore.errors.some(e => e.includes('下调基线：packages/server/src/shrunk-still-big.mjs')));
      assert.ok(checkBefore.errors.some(e => e.includes('移出基线：packages/server/src/shrunk-under-limit.mjs')));
      assert.ok(checkBefore.errors.some(e => e.includes('同步移出基线：packages/server/src/deleted-file.mjs')));

      const updated = checkFileSizes(dir, { update: true });
      assert.equal(updated.changed, true);
      assert.deepEqual(updated.errors, []);

      const saved = JSON.parse(await readFile(path.join(dir, DEFAULT_BASELINE_REL), 'utf8'));
      assert.deepEqual(saved.files, {
        'packages/server/src/grown-within-tolerance.mjs': 900,
        'packages/server/src/shrunk-still-big.mjs': 840,
      });

      assert.deepEqual(fileSizeViolations(dir), []);
    },
  );
});

test('排除目录（packages/canvas/audit/、dist/、test/、e2e/、examples/、node_modules/）与 *.test.* 不触发报错', async () => {
  const errors = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 30, files: {} },
      'packages/canvas/audit/huge-audit.mjs': makeLines(1500),
      'packages/canvas/dist/bundle.js': makeLines(2000),
      'packages/server/test/huge.mjs': makeLines(1200),
      'packages/canvas/e2e/huge-e2e.mjs': makeLines(1100),
      'examples/huge-demo/app.jsx': makeLines(1000),
      'node_modules/some-pkg/index.js': makeLines(3000),
      'scripts/huge.test.mjs': makeLines(1200),
      'packages/plugin/src/small.mjs': makeLines(50),
    },
    dir => fileSizeViolations(dir),
  );
  assert.deepEqual(errors, []);
});
