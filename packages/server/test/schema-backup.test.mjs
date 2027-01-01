import assert from 'node:assert/strict';
import { lstat, mkdtemp, readdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  backupBeforeSchemaUpgrade,
  compareSchemaVersions,
  parseSchemaVersion,
  patch,
  read,
  SCHEMA_VERSION,
  StoreError,
  write,
} from '../src/domains/storage/schema-backup.mjs';

test('[业务] parseSchemaVersion 与 compareSchemaVersions 正确解析并比较 miyoo/N、semver 与整数版本', () => {
  assert.deepEqual(parseSchemaVersion('miyoo/0'), { family: 'miyoo', parts: [0], tag: 'miyoo-0' });
  assert.deepEqual(parseSchemaVersion('0.2.0'), { family: 'semver', parts: [0, 2, 0], tag: '0.2.0' });
  assert.deepEqual(parseSchemaVersion(2), { family: 'numeric', parts: [2], tag: '2' });
  assert.equal(compareSchemaVersions('miyoo/0', 'miyoo/1'), -1);
  assert.equal(compareSchemaVersions('miyoo/1', 'miyoo/1'), 0);
  assert.equal(compareSchemaVersions('miyoo/2', 'miyoo/1'), 1);
  assert.equal(compareSchemaVersions('0.1.0', '0.2.0'), -1);
  assert.equal(compareSchemaVersions(1, 2), -1);
  assert.equal(compareSchemaVersions('miyoo/0', '0.1.0'), null);
});

test('[业务] 跨 schemaVersion 写盘前同目录原子生成 <file>.bak.v<oldVersion>，且 EEXIST 并发不覆写已有同版本备份', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-bak-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'canvas.json');
  const v0Raw = JSON.stringify({ schema: 'miyoo/0', title: 'Old V0' }, null, 2) + '\n';
  await writeFile(file, v0Raw, 'utf8');

  // 同版本不触发备份
  const sameRes = await backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/0' });
  assert.equal(sameRes.backedUp, false);
  assert.equal(sameRes.reason, 'not-upgrade');

  // 并发触发升版备份：仅一个创建成功，其余命中 EEXIST 不覆写且无临时文件残留
  const [c1, c2, c3] = await Promise.all([
    backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/1' }),
    backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/1' }),
    backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/1' }),
  ]);
  const winners = [c1, c2, c3].filter(r => r.backedUp);
  const losers = [c1, c2, c3].filter(r => !r.backedUp);
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 2);
  assert.ok(losers.every(r => r.reason === 'exists'));
  assert.equal(await readFile(`${file}.bak.vmiyoo-0`, 'utf8'), v0Raw);

  // 二次串行调用保留首次备份不覆写
  await writeFile(file, JSON.stringify({ schema: 'miyoo/0', title: 'Mutated V0' }) + '\n', 'utf8');
  const secondRes = await backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/1' });
  assert.equal(secondRes.backedUp, false);
  assert.equal(secondRes.reason, 'exists');
  assert.equal(await readFile(`${file}.bak.vmiyoo-0`, 'utf8'), v0Raw);

  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ['canvas.json', 'canvas.json.bak.vmiyoo-0']);
});

test('[业务] 保留最近 2 个历史备份版本并自动清理更早版本，无临时文件残留', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-bak-keep2-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'state.json');

  // v1 -> v2
  await writeFile(file, JSON.stringify({ schemaVersion: 1, step: 1 }), 'utf8');
  const r1 = await backupBeforeSchemaUpgrade(file, { targetVersion: 2 });
  assert.equal(r1.backedUp, true);
  assert.equal(path.basename(r1.backupPath), 'state.json.bak.v1');

  // v2 -> v3
  await writeFile(file, JSON.stringify({ schemaVersion: 2, step: 2 }), 'utf8');
  const r2 = await backupBeforeSchemaUpgrade(file, { targetVersion: 3 });
  assert.equal(r2.backedUp, true);
  assert.equal(path.basename(r2.backupPath), 'state.json.bak.v2');

  // v3 -> v4：应保留 v2、v3，清理最老的 v1
  await writeFile(file, JSON.stringify({ schemaVersion: 3, step: 3 }), 'utf8');
  const r3 = await backupBeforeSchemaUpgrade(file, { targetVersion: 4 });
  assert.equal(r3.backedUp, true);
  assert.equal(path.basename(r3.backupPath), 'state.json.bak.v3');
  assert.equal(r3.pruned.length, 1);
  assert.equal(path.basename(r3.pruned[0]), 'state.json.bak.v1');

  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ['state.json', 'state.json.bak.v2', 'state.json.bak.v3']);
});

test('[持久化] write/patch 锁内端到端低主版本升版备份（含 3 份保留清理）与高主版本拒绝写盘', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-e2e-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'canvas.json');
  const v0 = await write(file, { schema: 'miyoo/0', title: 'V0' }, { expectedEtag: null });

  // write() 端到端低主版本升版：miyoo/0 -> miyoo/1
  const v1 = await write(
    file,
    { schema: 'miyoo/1', title: 'V1' },
    { expectedEtag: v0.etag, targetVersion: 'miyoo/1' },
  );
  assert.equal(v1.data.schema, 'miyoo/1');
  assert.equal(await readFile(`${file}.bak.vmiyoo-0`, 'utf8'), v0.raw);

  // patch() 端到端低主版本升版：miyoo/1 -> miyoo/2
  const v2 = await patch(
    file,
    draft => {
      draft.schema = 'miyoo/2';
      draft.title = 'V2';
    },
    { expectedEtag: v1.etag, targetVersion: 'miyoo/2' },
  );
  assert.equal(v2.data.schema, 'miyoo/2');
  assert.equal(await readFile(`${file}.bak.vmiyoo-1`, 'utf8'), v1.raw);

  // 第 3 次升版：miyoo/2 -> miyoo/3，应保留 miyoo-1、miyoo-2 并清理 miyoo-0
  const v3 = await patch(
    file,
    draft => {
      draft.schema = 'miyoo/3';
      draft.title = 'V3';
    },
    { expectedEtag: v2.etag, targetVersion: 'miyoo/3' },
  );
  assert.equal(v3.data.schema, 'miyoo/3');
  assert.deepEqual(
    (await readdir(dir)).sort(),
    ['canvas.json', 'canvas.json.bak.vmiyoo-1', 'canvas.json.bak.vmiyoo-2'],
  );

  // 高主版本拒绝写盘（当前 SCHEMA_VERSION = miyoo/0，文件为 miyoo/3）
  await assert.rejects(
    () => write(file, { schema: SCHEMA_VERSION, title: 'Downgrade' }, { expectedEtag: v3.etag }),
    err => err instanceof StoreError && err.code === 'SCHEMA_MAJOR_UNSUPPORTED',
  );
  await assert.rejects(
    () => patch(file, draft => { draft.title = 'Blocked'; }, { expectedEtag: v3.etag }),
    err => err instanceof StoreError && err.code === 'SCHEMA_MAJOR_UNSUPPORTED',
  );
  assert.equal((await read(file)).data.schema, 'miyoo/3');
});

test('[持久化] 409 ETAG_CONFLICT、mutator 抛错与同版本写入均零 .bak 副作用且不删已有旧备份', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-noside-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'canvas.json');
  const v0 = await write(file, { schema: 'miyoo/0', title: 'V0' }, { expectedEtag: null });
  // 预置 3 份旧备份用于验证失败或同版本写入绝不会触发清理删除
  await writeFile(`${file}.bak.vmiyoo-10`, 'old-10\n', 'utf8');
  await writeFile(`${file}.bak.vmiyoo-11`, 'old-11\n', 'utf8');
  await writeFile(`${file}.bak.vmiyoo-12`, 'old-12\n', 'utf8');

  const wrongEtag = '0'.repeat(64);
  // 1) write 409 ETAG_CONFLICT
  await assert.rejects(
    () => write(file, { schema: 'miyoo/1', title: 'Conflict' }, { expectedEtag: wrongEtag, targetVersion: 'miyoo/1' }),
    err => err instanceof StoreError && err.code === 'ETAG_CONFLICT',
  );
  // 2) patch 409 ETAG_CONFLICT
  await assert.rejects(
    () => patch(file, draft => { draft.schema = 'miyoo/1'; }, { expectedEtag: wrongEtag, targetVersion: 'miyoo/1' }),
    err => err instanceof StoreError && err.code === 'ETAG_CONFLICT',
  );
  // 3) patch mutator 抛错（模拟 422/403）
  await assert.rejects(
    () => patch(file, () => { throw new Error('422 validation failed'); }, { expectedEtag: v0.etag, targetVersion: 'miyoo/1' }),
    /422 validation failed/,
  );
  // 4) patch 未升版（返回旧 schema）校验失败
  await assert.rejects(
    () => patch(file, draft => { draft.title = 'Still V0'; }, { expectedEtag: v0.etag, targetVersion: 'miyoo/1' }),
    err => err instanceof StoreError && err.code === 'SCHEMA_MAJOR_UNSUPPORTED',
  );
  // 5) 同版本正常写入
  const same = await patch(file, draft => { draft.title = 'Same V0'; }, { expectedEtag: v0.etag });
  assert.equal(same.data.title, 'Same V0');

  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, [
    'canvas.json',
    'canvas.json.bak.vmiyoo-10',
    'canvas.json.bak.vmiyoo-11',
    'canvas.json.bak.vmiyoo-12',
  ]);
});

test('[鉴权] 软链源文件拒绝备份，软链备份文件不参与保留计数且不被跟随或误删', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-symlink-'));
  const outsideDir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-outside-'));
  t.after(async () => {
    await rm(dir, { recursive: true, force: true });
    await rm(outsideDir, { recursive: true, force: true });
  });

  // 1) 软链源文件拒绝备份
  const secretFile = path.join(outsideDir, 'secret.json');
  await writeFile(secretFile, JSON.stringify({ schema: 'miyoo/0', secret: 'top-secret' }), 'utf8');
  const linkedSource = path.join(dir, 'linked.json');
  await symlink(secretFile, linkedSource);

  const linkRes = await backupBeforeSchemaUpgrade(linkedSource, { targetVersion: 'miyoo/1' });
  assert.equal(linkRes.backedUp, false);
  assert.equal(linkRes.reason, 'not-regular-file');
  assert.deepEqual(await readdir(dir), ['linked.json']);

  // 2) 软链备份文件不参与保留计数且不被误删
  const realFile = path.join(dir, 'state.json');
  const decoyTarget = path.join(outsideDir, 'decoy.json');
  await writeFile(decoyTarget, 'decoy\n', 'utf8');
  await symlink(decoyTarget, `${realFile}.bak.v99`);

  await writeFile(realFile, JSON.stringify({ schemaVersion: 1 }), 'utf8');
  await backupBeforeSchemaUpgrade(realFile, { targetVersion: 2 });
  await writeFile(realFile, JSON.stringify({ schemaVersion: 2 }), 'utf8');
  const res2 = await backupBeforeSchemaUpgrade(realFile, { targetVersion: 3 });

  // 只有 2 个普通文件备份（v1, v2），软链 v99 不计入保留计数，因此 v1 不会被提前误删
  assert.deepEqual(res2.pruned, []);
  const files = (await readdir(dir)).sort();
  assert.deepEqual(files, ['linked.json', 'state.json', 'state.json.bak.v1', 'state.json.bak.v2', 'state.json.bak.v99']);
  assert.equal((await lstat(`${realFile}.bak.v99`)).isSymbolicLink(), true);
  assert.equal(await readFile(decoyTarget, 'utf8'), 'decoy\n');
});
