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

test('实测 当前仓库通过大文件体量棘轮检查（容差 +0）', () => {
  const res = checkFileSizes(repoRoot);
  assert.equal(res.tolerance, 0);
  assert.deepEqual(res.errors, []);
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
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 0, files: {} },
      'packages/server/src/at-limit.mjs': makeLines(800),
    },
    dir => fileSizeViolations(dir),
  );
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 0, files: {} },
      'packages/server/src/new-huge.mjs': makeLines(801),
    },
    dir => fileSizeViolations(dir),
  );
  assert.equal(badErrors.length, 1);
  assert.match(badErrors[0], /未登记源码文件超过 800 行上限：packages\/server\/src\/new-huge\.mjs（801 行）/);
});

test('基线内文件 +0 容差：等于基线通过，净增 +1 行即报错，且 --update 严禁上调基线', async () => {
  const baseline = {
    maxLines: 800,
    tolerance: 0,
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

  await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: baseline,
      'packages/canvas/src/big.jsx': makeLines(901),
    },
    async dir => {
      const over = checkFileSizes(dir, { update: true });
      assert.equal(over.errors.length, 1);
      assert.match(over.errors[0], /基线文件超出 \+0 行容差上限（只降不增）：packages\/canvas\/src\/big\.jsx（当前 901 行，基线 900 行，上限 900 行）/);
      const saved = JSON.parse(await readFile(path.join(dir, DEFAULT_BASELINE_REL), 'utf8'));
      assert.equal(saved.files['packages/canvas/src/big.jsx'], 900);
    },
  );
});

test('单向棘轮：--update 只允许下调或移出，严禁新增 key；显式 --allow-new-exemption 且符合 exemptReason/1200 行上限才可写入', async () => {
  await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: {
        maxLines: 800,
        tolerance: 0,
        files: {
          'packages/server/src/shrunk-still-big.mjs': 900,
          'packages/server/src/shrunk-under-limit.mjs': 850,
          'packages/server/src/deleted-file.mjs': 820,
        },
      },
      'packages/server/src/shrunk-still-big.mjs': makeLines(840),
      'packages/server/src/shrunk-under-limit.mjs': makeLines(780),
      'packages/server/src/new-fsm.mjs': makeLines(950),
    },
    async dir => {
      // 普通 --update：下调/移出旧项，但拒绝新增 new-fsm.mjs
      const normalUpdate = checkFileSizes(dir, { update: true });
      assert.equal(normalUpdate.changed, true);
      assert.ok(normalUpdate.errors.some(e => e.includes('未登记源码文件超过 800 行上限：packages/server/src/new-fsm.mjs')));
      const afterNormal = JSON.parse(await readFile(path.join(dir, DEFAULT_BASELINE_REL), 'utf8'));
      assert.deepEqual(afterNormal.files, { 'packages/server/src/shrunk-still-big.mjs': 840 });

      // 无效 exemptReason 仍被拦截
      const badReason = checkFileSizes(dir, { update: true, allowNewExemption: true, exemptReason: '懒得拆分' });
      assert.ok(badReason.errors.some(e => e.includes('exemptReason')));

      // 合法 exemptReason + --allow-new-exemption 写入豁免
      const allowed = checkFileSizes(dir, { update: true, allowNewExemption: true, exemptReason: '协议表' });
      assert.deepEqual(allowed.errors, []);
      const afterAllow = JSON.parse(await readFile(path.join(dir, DEFAULT_BASELINE_REL), 'utf8'));
      assert.deepEqual(afterAllow.files['packages/server/src/new-fsm.mjs'], {
        lines: 950,
        exemptReason: '协议表',
      });
      assert.deepEqual(fileSizeViolations(dir), []);
    },
  );

  // 超过 1200 行硬上限即使传 --allow-new-exemption 也拦截
  const tooBig = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 0, files: {} },
      'packages/server/src/huge-table.mjs': makeLines(1201),
    },
    dir => checkFileSizes(dir, { update: true, allowNewExemption: true, exemptReason: '纯数据映射' }),
  );
  assert.ok(tooBig.errors.some(e => e.includes('1200 行硬上限')));
});

test('audit/ 与新 .css 文件已纳管（超 800 行阻断），排除 dist/、test/、node_modules/ 与 *.test.*', async () => {
  const okErrors = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 0, files: {} },
      'packages/canvas/dist/bundle.js': makeLines(2000),
      'packages/server/test/huge.mjs': makeLines(1200),
      'node_modules/some-pkg/index.js': makeLines(3000),
      'scripts/huge.test.mjs': makeLines(1200),
      'packages/plugin/src/small.mjs': makeLines(50),
      'packages/canvas/src/small.css': makeLines(800),
    },
    dir => fileSizeViolations(dir),
  );
  assert.deepEqual(okErrors, []);

  const badErrors = await withTempRepo(
    {
      [DEFAULT_BASELINE_REL]: { maxLines: 800, tolerance: 0, files: {} },
      'packages/canvas/audit/huge-audit.mjs': makeLines(801),
      'packages/canvas/src/new-huge.css': makeLines(801),
    },
    dir => fileSizeViolations(dir),
  );
  assert.equal(badErrors.length, 2);
  assert.ok(badErrors.some(e => e.includes('packages/canvas/audit/huge-audit.mjs（801 行）')));
  assert.ok(badErrors.some(e => e.includes('packages/canvas/src/new-huge.css（801 行）')));
});
