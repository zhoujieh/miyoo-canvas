import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkTestDiscovery, matchesTestPattern, parseNodeTestPattern } from './check-test-discovery.mjs';

async function withTempPackages(files, fn) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-test-discovery-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, typeof content === 'string' ? content : JSON.stringify(content, null, 2));
    }
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('check-test-discovery：当前真实仓全部测试文件均被扫描且归类合规', () => {
  assert.deepEqual(checkTestDiscovery(), []);
});

test('check-test-discovery：拦截漏跑文件、helpers/fixtures 错放与非对应领域目录', async () => {
  const errors = await withTempPackages({
    'packages/flat/package.json': { scripts: { test: 'node --test test/*.test.mjs' } },
    'packages/flat/test/ok.test.mjs': '',
    'packages/flat/test/nested/missed.test.mjs': '',
    'packages/flat/test/helpers/bad.test.mjs': '',
    'packages/grouped/package.json': { scripts: { test: "node --test 'test/**/*.test.mjs'" } },
    'packages/grouped/src/board/a.mjs': '',
    'packages/grouped/test/board/a.test.mjs': '',
    'packages/grouped/test/loose.test.mjs': '',
    'packages/grouped/test/misc/b.test.mjs': '',
    'packages/grouped/test/fixtures/bad.test.mjs': '',
  }, dir => checkTestDiscovery(dir));

  assert.ok(errors.some(e => e.includes('packages/flat/test/nested/missed.test.mjs') && e.includes('漏跑')));
  assert.ok(errors.some(e => e.includes('packages/flat/test/nested/missed.test.mjs') && e.includes('领域目录')));
  assert.ok(errors.some(e => e.includes('packages/flat/test/ok.test.mjs') && e.includes('散落')));
  assert.ok(errors.some(e => e.includes('packages/flat/test/helpers/bad.test.mjs') && e.includes('helpers/')));
  assert.ok(errors.some(e => e.includes('packages/grouped/test/loose.test.mjs') && e.includes('散落')));
  assert.ok(errors.some(e => e.includes('packages/grouped/test/misc/b.test.mjs') && e.includes('领域目录')));
  assert.ok(errors.some(e => e.includes('packages/grouped/test/fixtures/bad.test.mjs') && e.includes('fixtures/')));
  assert.equal(errors.length, 7);
});

test('parseNodeTestPattern 与 matchesTestPattern 支持常见命令格式', () => {
  assert.equal(matchesTestPattern('board/a.test.mjs', parseNodeTestPattern("node --test 'test/**/*.test.mjs'")), true);
  assert.equal(matchesTestPattern('a.test.mjs', parseNodeTestPattern('node --test test/*.test.mjs')), true);
  assert.equal(matchesTestPattern('sub/a.test.mjs', parseNodeTestPattern('node --test test/*.test.mjs')), false);
  assert.equal(matchesTestPattern('sub/a.test.mjs', parseNodeTestPattern('node build.mjs && node --test')), true);
});
