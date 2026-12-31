import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkDesignTruth } from './check-design-truth.mjs';

const scriptPath = fileURLToPath(new URL('./check-design-truth.mjs', import.meta.url));

const sha256 = text => crypto.createHash('sha256').update(text).digest('hex');

async function withFixture(files, truth, run) {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-design-truth-'));
  try {
    const truthPath = path.join(dir, 'design-truth.json');
    if (truth) await writeFile(truthPath, JSON.stringify(truth, null, 2), 'utf8');
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(dir, rel);
      await mkdir(path.dirname(full), { recursive: true });
      await writeFile(full, content, 'utf8');
    }
    return await run({ root: dir, truthPath });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test('check-design-truth：哈希一致且无禁用资产时通过', async () => {
  const svg = '<svg><circle r="10"/></svg>';
  const truth = {
    brandAssets: { 'miyoo-mark.svg': { sha256: sha256(svg) } },
    bannedAssetPatterns: ['*.v0.svg'],
  };
  const result = await withFixture({ 'apps/site/public/miyoo-mark.svg': svg }, truth, checkDesignTruth);
  assert.equal(result.ok, true);
  assert.deepEqual(result.errors, []);
  assert.deepEqual(result.checked, ['apps/site/public/miyoo-mark.svg']);
});

test('check-design-truth：拦截哈希漂移与 *.v0.svg 禁用资产，跳过 node_modules 与 dist', async () => {
  const truthSvg = '<svg><rect width="10" height="10"/></svg>';
  const truth = {
    brandAssets: { 'miyoo-lockup-en.svg': { sha256: sha256(truthSvg) } },
    bannedAssetPatterns: ['*.v0.svg', '*.v0.png'],
  };
  const result = await withFixture({
    'apps/site/public/miyoo-lockup-en.svg': '<svg><rect width="9" height="9"/></svg>',
    'assets/old.v0.svg': '<svg/>',
    'node_modules/ignored/bad.v0.png': 'x',
    'dist/ignored/miyoo-lockup-en.svg': 'stale',
  }, truth, checkDesignTruth);
  assert.equal(result.ok, false);
  assert.equal(result.errors.length, 2);
  assert.ok(result.errors.some(e => e.startsWith('BANNED_ASSET: assets/old.v0.svg')));
  assert.ok(result.errors.some(e => e.startsWith('HASH_DRIFT: apps/site/public/miyoo-lockup-en.svg')));
});

test('check-design-truth：缺少 design-truth.json 时明确报错', async () => {
  const result = await withFixture({}, null, ({ root, truthPath }) => checkDesignTruth({ root, truthPath }));
  assert.equal(result.ok, false);
  assert.match(result.errors[0], /^MISSING_TRUTH:/);
});

test('check-design-truth CLI：找不到跨仓品牌校验器时直接红灯（禁静默跳过）', async () => {
  const svg = '<svg><circle r="10"/></svg>';
  const truth = { brandAssets: { 'miyoo-mark.svg': { sha256: sha256(svg) } }, bannedAssetPatterns: [] };
  await withFixture({ 'apps/site/public/miyoo-mark.svg': svg }, truth, ({ root, truthPath }) => {
    assert.throws(
      () => execFileSync(process.execPath, [
        scriptPath,
        '--target', root,
        '--truth', truthPath,
        '--brand-checker', path.join(root, 'missing-checker.mjs'),
      ], { encoding: 'utf8', stdio: 'pipe' }),
      error => error.status !== 0 && /MISSING_BRAND_CHECKER/.test(String(error.stderr) + String(error.stdout)),
    );
  });
});
