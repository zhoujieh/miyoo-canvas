import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { parseJson, updateJson } from '../src/json.mjs';
import { mergePatchLayout, patch, read, write } from '../src/index.mjs';

const run = promisify(execFile);
const moduleUrl = new URL('../src/index.mjs', import.meta.url).href;
const schema = 'miyoo/0';
const sourceRaw = '{\r\n "x-root": {"2": "二", "1": "一", "x-inner":["\\u0061",1e2,1e999,-0]},\r\n "schema": "miyoo/0",\r\n "title" :  "示例",\r\n "future": {"x-list":[{"name":"rev","keep":"\\u0062"}]}\r\n}\r\n';
const digest = value => createHash('sha256').update(value).digest('hex');

async function fileIn(t, name = 'canvas.json') {
  const dir = await mkdtemp(path.join(tmpdir(), 'miyoo-store-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return path.join(dir, name);
}

test('[持久化] read 返回按文件字节计算的 etag，无改动往返字节完全相同', async t => {
  const file = await fileIn(t);
  await writeFile(file, sourceRaw);
  const current = await read(file);
  assert.equal(current.etag, digest(Buffer.from(sourceRaw)));
  assert.equal(current.raw, sourceRaw);
  const result = await write(file, current.data, { expectedEtag: current.etag });
  assert.equal(result.etag, current.etag);
  assert.deepEqual(await readFile(file), Buffer.from(sourceRaw));
});

test('[持久化] 小补丁只改目标值，保留未知字段、扩展字段、数字键序与转义', async t => {
  const file = await fileIn(t);
  await writeFile(file, sourceRaw);
  const baseline = await read(file);
  const updated = await patch(file, draft => { draft.title = '已更新'; }, { expectedEtag: baseline.etag });
  const expected = sourceRaw.replace('"示例"', '"已更新"');
  assert.equal(updated.raw, expected);
  assert.equal(updated.etag, digest(expected));
  assert.deepEqual(await readFile(file), Buffer.from(expected));
  const nested = await patch(file, draft => { draft.future['x-list'][0].name = 'field'; }, { expectedEtag: updated.etag });
  assert.deepEqual(await readFile(file), Buffer.from(expected.replace('"rev"', '"field"')));
  assert.equal(nested.data.future['x-list'][0].keep, 'b');
});

test('[持久化] 创建新文件使用规范格式，增删属性保留原有成员字节和顺序', async t => {
  const file = await fileIn(t);
  const created = await write(file, { schema, title: '示例', 'x-data': { one: true } }, { expectedEtag: null });
  assert.equal(created.raw, '{\n  "schema": "miyoo/0",\n  "title": "示例",\n  "x-data": {\n    "one": true\n  }\n}\n');
  const modified = await patch(file, draft => {
    delete draft.title;
    draft['x-data'].two = 2;
  }, { expectedEtag: created.etag });
  assert.equal(modified.raw, '{\n  "schema": "miyoo/0",\n  "x-data": {\n    "one": true,\n    "two": 2\n  }\n}\n');
});

for (const [name, key] of [['annotations.json', 'items'], ['canvas.json', 'scenes']]) {
  test(name + ' 对象数组按 ID 保留移动条目的字节', async t => {
    const file = await fileIn(t, name);
    const first = '{ "id": "first", "x-raw": [ 1e2 ] }';
    const second = '{\r\n    "id" : "second",\r\n    "x-raw": { "literal" : "\\u0061" }\r\n  }';
    const raw = '{"schema":"miyoo/0","' + key + '":[\r\n  ' + first + ',\r\n  ' + second + '\r\n]}\r\n';
    await writeFile(file, raw);
    const initial = await read(file);
    const reordered = await patch(file, draft => { draft[key].reverse(); }, { expectedEtag: initial.etag });
    assert.equal(reordered.raw, raw.replace(first, '\u0000').replace(second, first).replace('\u0000', second));
    const deleted = await patch(file, draft => { draft[key].shift(); }, { expectedEtag: reordered.etag });
    assert.equal(deleted.raw, raw.replace(first + ',\r\n  ' + second, first));
    const inserted = await patch(file, draft => { draft[key].unshift({ id: 'inserted' }); }, { expectedEtag: deleted.etag });
    assert.deepEqual(inserted.data[key].map(item => item.id), ['inserted', 'first']);
    assert.ok(inserted.raw.endsWith(',\r\n  ' + first + '\r\n]}\r\n'));
  });
}

test('[持久化] 对象数组存在重复 ID、无 ID 或非字符串 ID 时按下标匹配', async t => {
  const file = await fileIn(t);
  for (const [left, right] of [
    ['"id":"same",', '"id":"same",'],
    ['', ''],
    ['"id":"valid",', '"id":42,'],
  ]) {
    const raw = '{"schema":"miyoo/0","x-items":[{' + left + '"value": 1},{' + right + '"value" : 2}]}';
    await writeFile(file, raw);
    const { etag } = await read(file);
    const updated = await patch(file, draft => { draft['x-items'].reverse(); }, { expectedEtag: etag });
    assert.equal(updated.raw, '{"schema":"miyoo/0","x-items":[{' + right + '"value": 2},{' + left + '"value" : 1}]}');
  }
});

test('[持久化] 两个独立写进程持有同一基线时只有一个能更新', async t => {
  const file = await fileIn(t);
  const original = await write(file, { schema, title: '基线' }, { expectedEtag: null });
  const code = [
    'const [entry,file,expectedEtag,title] = process.argv.slice(1);',
    'const {write} = await import(entry);',
    'try { const result = await write(file, {schema:"miyoo/0",title}, {expectedEtag});',
    'console.log(JSON.stringify({etag:result.etag})); }',
    'catch (error) { console.log(JSON.stringify({code:error.code,etag:error.currentEtag,diff:error.diff})); }',
  ].join('\n');
  const reports = await Promise.all(['写者甲', '写者乙'].map(title =>
    run(process.execPath, ['--input-type=module', '-e', code, moduleUrl, file, original.etag, title])
      .then(({ stdout }) => JSON.parse(stdout))));
  const winner = reports.find(result => !result.code);
  const loser = reports.find(result => result.code === 'ETAG_CONFLICT');
  assert.ok(winner && loser);
  assert.equal(loser.etag, winner.etag);
  assert.deepEqual(loser.diff, { changedKeys: ['title'] });
  assert.equal((await read(file)).etag, winner.etag);
  assert.deepEqual(await readdir(path.dirname(file)), ['canvas.json']);
});

test('[持久化] 外部只改空白也会触发 etag 冲突且保留外部字节', async t => {
  const file = await fileIn(t);
  const original = await write(file, { schema }, { expectedEtag: null });
  const changed = '\n' + original.raw;
  await writeFile(file, changed);
  await assert.rejects(write(file, original.data, { expectedEtag: original.etag }), error => {
    assert.equal(error.code, 'ETAG_CONFLICT');
    assert.equal(error.currentEtag, digest(changed));
    assert.deepEqual(error.diff, { changedKeys: [] });
    return true;
  });
  let invoked = false;
  await assert.rejects(patch(file, () => { invoked = true; }, { expectedEtag: original.etag }), { code: 'ETAG_CONFLICT' });
  assert.equal(invoked, false);
  assert.equal(await readFile(file, 'utf8'), changed);
});

test('[持久化] 较高主版本可读取，write、patch 和布局合并均拒绝改写', async t => {
  const file = await fileIn(t, 'layout.json');
  const raw = '{"schema":"miyoo/1","x-new":1}\n';
  await writeFile(file, raw);
  const { etag } = await read(file);
  await assert.rejects(write(file, { schema }, { expectedEtag: etag }), { code: 'SCHEMA_MAJOR_UNSUPPORTED' });
  await assert.rejects(patch(file, draft => { draft.schema = schema; }, { expectedEtag: etag }), { code: 'SCHEMA_MAJOR_UNSUPPORTED' });
  await assert.rejects(mergePatchLayout(file, { 'node-one': { x: 0, y: 0 } }), { code: 'SCHEMA_MAJOR_UNSUPPORTED' });
  assert.equal(await readFile(file, 'utf8'), raw);
  const fresh = path.join(path.dirname(file), 'new.json');
  await assert.rejects(write(fresh, { schema: 'miyoo/1' }, { expectedEtag: null }), { code: 'SCHEMA_MAJOR_UNSUPPORTED' });
  assert.deepEqual(await readdir(path.dirname(file)), ['layout.json']);
});

test('[持久化] 存储拒绝重复键和错误 JSON，patch 不隐式创建文件', async t => {
  const file = await fileIn(t);
  await assert.rejects(patch(file, () => {}, { expectedEtag: null }), { code: 'FILE_MISSING' });
  await writeFile(file, '{"schema":"miyoo/0","x-a":{"y":1,"y":2}}');
  await assert.rejects(read(file), { code: 'DUPLICATE_KEY', paths: ['/x-a/y'] });
  await writeFile(file, Buffer.from([0xff]));
  await assert.rejects(read(file), { code: 'STRUCTURE_INVALID' });
});

test('[持久化] 并发节点补丁合并最新快照，RFC 7396 保留兄弟属性并支持删除', async t => {
  const file = await fileIn(t, 'layout.json');
  await write(file, { schema, nodes: { 'node-old': { x: 0, y: 0 }, 'node-one': { x: 1, y: 2, w: 4 } }, view: { zoom: 0.5 } },
    { expectedEtag: null });
  await Promise.all([
    mergePatchLayout(file, { 'node-one': { x: 3, w: null }, 'node-old': null }),
    mergePatchLayout(file, { 'node-one': { collapsed: true }, 'node-two': { x: 8, y: 9 } }),
  ]);
  assert.deepEqual((await read(file)).data, {
    schema, nodes: { 'node-one': { x: 3, y: 2, collapsed: true }, 'node-two': { x: 8, y: 9 } }, view: { zoom: 0.5 },
  });
});

test('[持久化] 写一半终止子进程时原文件完好，过期锁可被并发写者回收', { timeout: 15000 }, async t => {
  const file = await fileIn(t);
  const original = await write(file, { schema, title: '改动前' }, { expectedEtag: null });
  const script = [
    'import fs from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const open = fs.promises.open;',
    'fs.promises.open = async (filename, ...args) => {',
    '  const handle = await open(filename, ...args);',
    '  if (filename.includes(".miyoo-write-")) {',
    '    const write = handle.writeFile.bind(handle);',
    '    handle.writeFile = async raw => {',
    '      await write(raw.slice(0, Math.floor(raw.length / 2)));',
    '      process.send("half");',
    '      await new Promise(resolve => setTimeout(resolve, 60000));',
    '    };',
    '  }',
    '  return handle;',
    '};',
    'syncBuiltinESMExports();',
    'const [entry, file, expectedEtag] = process.argv.slice(1);',
    'const { write } = await import(entry);',
    'await write(file, {schema:"miyoo/0",title:"未写完"}, {expectedEtag});',
  ].join('\n');
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, moduleUrl, file, original.etag],
    { stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
  t.after(() => child.kill());
  const exit = once(child, 'exit');
  const signal = await Promise.race([once(child, 'message').then(([message]) => message), exit.then(() => 'exit')]);
  assert.equal(signal, 'half');
  child.kill('SIGKILL');
  assert.deepEqual(await exit, [null, 'SIGKILL']);
  assert.equal(await readFile(file, 'utf8'), original.raw);
  const older = new Date(Date.now() - 7000);
  await utimes(file + '.lock', older, older);
  const recovered = await Promise.allSettled(['恢复甲', '恢复乙', '恢复丙'].map(title =>
    write(file, { schema, title }, { expectedEtag: original.etag })));
  assert.equal(recovered.filter(item => item.status === 'fulfilled').length, 1);
  for (const item of recovered.filter(item => item.status === 'rejected')) assert.equal(item.reason.code, 'ETAG_CONFLICT');
  assert.deepEqual(await readdir(path.dirname(file)), ['canvas.json']);
});

test('[持久化] 过期时间不会授权回收仍活着的写者锁', { timeout: 12000 }, async t => {
  const file = await fileIn(t);
  const token = 'eaa080e5-9dd1-4d0a-90a5-143c66c1e7f4';
  const existing = JSON.stringify({ pid: process.pid, token });
  await writeFile(file + '.lock', existing);
  const older = new Date(Date.now() - 7000);
  await utimes(file + '.lock', older, older);
  await assert.rejects(write(file, { schema }, { expectedEtag: null }), { code: 'LOCK_TIMEOUT' });
  assert.equal(await readFile(file + '.lock', 'utf8'), existing);
});

for (const [label, indent, newline] of [['2 空格', '  ', '\n'], ['4 空格', '    ', '\n'], ['制表符', '\t', '\r\n']]) {
  test(label + '数组删除、头插与尾插保留缩进和未修改条目字节', async t => {
    const file = await fileIn(t, 'annotations.json');
    const kept = '{"id" : "kept", "x-raw": [1e999, -0, "\\u0061"]}';
    function document(entries) {
      return ['{', indent + '"schema": "miyoo/0",', indent + '"items": [',
        entries.map(entry => indent.repeat(2) + entry).join(',' + newline), indent + ']', '}', ''].join(newline);
    }
    const initial = document(['{"id":"discard-head"}', kept, '{"id":"discard-tail"}']);
    await writeFile(file, initial);
    const { etag } = await read(file);
    const head = { id: 'added-head', point: { x: 0, y: 1 } };
    const tail = { id: 'added-tail', text: '新增' };
    await patch(file, draft => { draft.items = [head, draft.items[1], tail]; }, { expectedEtag: etag });
    const format = entry => JSON.stringify(entry, null, indent).replaceAll('\n', newline + indent.repeat(2));
    assert.equal(await readFile(file, 'utf8'), document([format(head), kept, format(tail)]));
  });
}

test('[持久化] 可复现随机数组变更 384 例保留幸存条目的字节', () => {
  let seed = 42;
  const pick = count => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return Math.floor(seed / 2 ** 32 * count);
  };
  for (let sample = 0; sample < 384; sample++) {
    const indent = ['  ', '    ', '\t'][sample % 3];
    const before = Array.from({ length: pick(8) + 1 }, (_, i) => ({ id: 'old-' + i, n: 100 }));
    const raw = JSON.stringify({ schema, items: before }, null, indent).replaceAll('"n": 100', '"n" : 1e2');
    const items = [...before];
    for (let i = 0; i < 8; i++) {
      const index = pick(items.length);
      switch (pick(6)) {
        case 0: items.splice(index, 1); break;
        case 1: items.unshift({ id: 'head-' + i }); break;
        case 2: items.push({ id: 'tail-' + i }); break;
        case 3: if (items[index]) items[index] = { ...items[index], n: i }; break;
        case 4: items.reverse(); break;
        case 5: items.length = 0; break;
      }
    }
    const next = { schema, items };
    const updated = updateJson(raw, parseJson(raw), next, next);
    assert.deepEqual(JSON.parse(updated), next, '随机例 ' + sample);
    const retained = items.filter(item => before.includes(item));
    for (const item of retained) {
      const original = JSON.stringify(item, null, indent).replaceAll('\n', '\n' + indent.repeat(2))
        .replace('"n": 100', '"n" : 1e2');
      assert.ok(updated.includes(original), '随机例 ' + sample + ' 未保留 ' + item.id);
    }
  }
});
