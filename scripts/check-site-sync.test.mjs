import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkSiteSync, normalizeChangelogHeadings } from './check-site-sync.mjs';

async function withFixture(files, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-site-sync-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    return await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('check-site-sync：归一化 ## vX.Y.Z (YYYY-MM-DD) 标题', () => {
  const out = normalizeChangelogHeadings('## v0.16.1 (2026-12-28)\n### 优化与修复\n- **修复**：文案无句号');
  assert.match(out, /^## \[0\.16\.1\] - 2026-12-28$/m);
});

test('check-site-sync：版本一致且动态读取 CHANGELOG.md 时通过', async () => {
  const result = await withFixture({
    'package.json': JSON.stringify({ version: '0.16.1' }),
    'CHANGELOG.md': '# 版本更新记录\n\n## v0.16.1 (2026-12-28)\n\n### 优化与修复\n\n- **修复**：一切正常\n',
    'apps/site/package.json': JSON.stringify({ version: '0.16.1' }),
    'apps/site/src/data/siteData.ts': "import rootPkg from '../../../../package.json';\nexport const CURRENT_VERSION = `v${rootPkg.version}`;\n",
    'apps/site/src/data/changelogData.ts': "import rawChangelog from '../../../../CHANGELOG.md?raw';\nexport const x = rawChangelog;\n",
  }, root => checkSiteSync({ root }));

  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.equal(result.latestChangelogVersion, '0.16.1');
});

test('check-site-sync：反向拦截官网版本落后、日志落后、硬编码版本及句末「。」', async () => {
  const result = await withFixture({
    'package.json': JSON.stringify({ version: '0.16.2' }),
    'CHANGELOG.md': '# 版本更新记录\n\n## v0.16.1 (2026-12-28)\n\n### 优化与修复\n\n- **修复**：这里误加句号。\n',
    'apps/site/package.json': JSON.stringify({ version: '0.15.0' }),
    'apps/site/src/data/siteData.ts': "export const CURRENT_VERSION = 'v0.15.0';\n",
    'apps/site/src/data/changelogData.ts': "export const CHANGELOG_RELEASES = [{ version: 'v0.15.0' }];\n",
  }, root => checkSiteSync({ root }));

  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.includes('CHANGELOG.md 最新版本 (0.16.1) 与 package.json (0.16.2) 不一致')));
  assert.ok(result.errors.some(e => e.includes('站点展示版本 (0.15.0) 与 package.json (0.16.2) 不一致')));
  assert.ok(result.errors.some(e => e.startsWith('SITE_CURRENT_VERSION_DRIFT:')));
  assert.ok(result.errors.some(e => e.startsWith('SITE_CHANGELOG_DRIFT:')));
  assert.ok(result.errors.some(e => e.startsWith('CHANGELOG_TRAILING_PERIOD:')));
});

test('check-site-sync：找不到校验器时直接红灯，严禁静默降级通过', async () => {
  const result = await withFixture({
    'package.json': JSON.stringify({ version: '0.16.1' }),
    'CHANGELOG.md': '# 版本更新记录\n\n## v0.16.1 (2026-12-28)\n\n### 优化与修复\n\n- **修复**：正常\n',
  }, root => checkSiteSync({ root, checkerEntry: path.join(root, 'missing-changelog.js') }));

  assert.equal(result.ok, false);
  assert.ok(result.errors.some(e => e.startsWith('MISSING_SITE_SYNC_CHECKER:')));
});
