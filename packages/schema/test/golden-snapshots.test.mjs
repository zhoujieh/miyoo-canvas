import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  patch,
  read,
  SCHEMA_VERSION,
  StoreError,
  validate,
  validateDocument,
  write,
} from '../src/index.mjs';

const fixturesDir = fileURLToPath(new URL('./fixtures/', import.meta.url));
const SUPPORTED_SNAPSHOTS = ['v0-minimal', 'v0-full'];
const READONLY_FUTURE_SNAPSHOTS = ['v1-future-readonly'];

test('[回归] 黄金夹具 manifest.json 与 fixtures/ 实际子目录双向一致且全覆盖', async () => {
  const manifest = JSON.parse(await readFile(path.join(fixturesDir, 'manifest.json'), 'utf8'));
  assert.ok(Array.isArray(manifest.snapshots) && manifest.snapshots.length > 0);
  const manifestList = [...manifest.snapshots].sort();
  assert.equal(new Set(manifestList).size, manifestList.length, 'manifest.json snapshots 存在重复项');

  const entries = await readdir(fixturesDir, { withFileTypes: true });
  const actualDirs = entries
    .filter(entry => entry.isDirectory())
    .map(entry => entry.name)
    .sort();
  assert.deepEqual(actualDirs, manifestList, 'fixtures/ 子目录与 manifest.json 不一致');

  const covered = [...SUPPORTED_SNAPSHOTS, ...READONLY_FUTURE_SNAPSHOTS].sort();
  assert.deepEqual(covered, manifestList, '测试覆盖列表与 manifest.json 不一致');
});

for (const name of SUPPORTED_SNAPSHOTS) {
  test(`[回归] 黄金快照 ${name}：canvas / changes / profile 反序列化、单文档与跨文档校验全通过`, async () => {
    const dir = path.join(fixturesDir, name);
    const [canvasRes, changesRes, profileRes] = await Promise.all([
      read(path.join(dir, 'canvas.json')),
      read(path.join(dir, 'changes.json')),
      read(path.join(dir, 'profile.json')),
    ]);

    assert.equal(canvasRes.data.schema, SCHEMA_VERSION);
    assert.equal(changesRes.data.schema, SCHEMA_VERSION);
    assert.equal(profileRes.data.schema, SCHEMA_VERSION);
    assert.match(canvasRes.etag, /^[a-f0-9]{64}$/);

    assert.deepEqual(validateDocument('canvas', canvasRes.data), []);
    assert.deepEqual(validateDocument('changes', changesRes.data), []);
    assert.deepEqual(validateDocument('profile', profileRes.data), []);

    const crossIssues = await validate(
      {
        profile: profileRes.data,
        canvas: canvasRes.data,
        changes: changesRes.data,
      },
      { origin: 'local' },
    );
    assert.deepEqual(
      crossIssues.filter(issue => issue.level === 'error'),
      [],
    );
  });

  test(`[回归] 黄金快照 ${name}：无损 patch 写回保持向后兼容与结构完整`, async t => {
    const workDir = await mkdtemp(path.join(tmpdir(), 'miyoo-golden-'));
    t.after(() => rm(workDir, { recursive: true, force: true }));

    const srcFile = path.join(fixturesDir, name, 'canvas.json');
    const copyPath = path.join(workDir, 'canvas.json');
    await copyFile(srcFile, copyPath);

    const before = await read(copyPath);
    const patched = await patch(
      copyPath,
      draft => {
        draft.title = `${draft.title ?? 'Canvas'} (migrated)`;
      },
      { expectedEtag: before.etag },
    );
    assert.equal(patched.data.schema, SCHEMA_VERSION);
    assert.deepEqual(validateDocument('canvas', patched.data), []);
    assert.equal(patched.data.scenes.length, before.data.scenes.length);
  });
}

test('[回归] 黄金快照 v1-future-readonly：高主版本只读兼容且写盘硬拦 SCHEMA_MAJOR_UNSUPPORTED', async t => {
  const workDir = await mkdtemp(path.join(tmpdir(), 'miyoo-golden-v1-'));
  t.after(() => rm(workDir, { recursive: true, force: true }));

  const srcFile = path.join(fixturesDir, 'v1-future-readonly', 'canvas.json');
  const copyPath = path.join(workDir, 'canvas.json');
  await copyFile(srcFile, copyPath);

  const loaded = await read(copyPath);
  assert.equal(loaded.data.schema, 'miyoo/1');

  const issues = await validate({ canvas: loaded.data }, { origin: 'local' });
  assert.ok(issues.some(issue => issue.code === 'SCHEMA_MAJOR_UNSUPPORTED' && issue.level === 'error'));

  await assert.rejects(
    () => write(copyPath, { ...loaded.data, title: 'overwrite' }, { expectedEtag: loaded.etag }),
    err => err instanceof StoreError && err.code === 'SCHEMA_MAJOR_UNSUPPORTED',
  );
});
