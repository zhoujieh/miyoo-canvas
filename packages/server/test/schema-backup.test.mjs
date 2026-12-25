import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  backupBeforeSchemaUpgrade,
  compareSchemaVersions,
  parseSchemaVersion,
} from '../src/schema-backup.mjs';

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

test('[业务] 跨 schemaVersion 写盘前同目录原子生成 <file>.bak.v<oldVersion>，且不覆写已有同版本备份', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-schema-bak-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const file = path.join(dir, 'canvas.json');
  const v0Raw = JSON.stringify({ schema: 'miyoo/0', title: 'Old V0' }, null, 2) + '\n';
  await writeFile(file, v0Raw, 'utf8');

  // 同版本不触发备份
  const sameRes = await backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/0' });
  assert.equal(sameRes.backedUp, false);
  assert.equal(sameRes.reason, 'not-upgrade');

  // 升版前原子生成备份
  const upRes = await backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/1' });
  assert.equal(upRes.backedUp, true);
  assert.equal(upRes.backupPath, `${file}.bak.vmiyoo-0`);
  assert.equal(await readFile(upRes.backupPath, 'utf8'), v0Raw);

  // 二次调用保留首次备份不覆写
  await writeFile(file, JSON.stringify({ schema: 'miyoo/0', title: 'Mutated V0' }) + '\n', 'utf8');
  const secondRes = await backupBeforeSchemaUpgrade(file, { targetVersion: 'miyoo/1' });
  assert.equal(secondRes.backedUp, false);
  assert.equal(secondRes.reason, 'exists');
  assert.equal(await readFile(upRes.backupPath, 'utf8'), v0Raw);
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
