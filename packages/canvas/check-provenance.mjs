import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const sourceArg = process.argv[2];
if (process.argv.length > 3) {
  console.error('用法：node packages/canvas/check-provenance.mjs [来源 app 目录]');
  process.exit(1);
}
const source = sourceArg && path.resolve(sourceArg);
const hash = async file => createHash('sha256').update(await readFile(file)).digest('hex');
const ignoredSystemFiles = new Set(['.DS_Store', 'Thumbs.db']);

async function files(dir, prefix = '') {
  const result = [];
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (ignoredSystemFiles.has(entry.name)) continue;
    if (!prefix && ['dist', 'node_modules', '.git'].includes(entry.name)) continue;
    const relative = prefix + entry.name;
    if (entry.isDirectory()) result.push(...await files(path.join(dir, entry.name), relative + '/'));
    else if (entry.isFile()) result.push(relative);
  }
  return result;
}

const declared = await readFile(path.join(root, 'PROVENANCE.md'), 'utf8');
const rows = declared.split('\n').flatMap(line => {
  const fields = line.split('|').slice(1, -1).map(field => field.trim().replace(/^`|`$/g, ''));
  return fields[1]?.match(/^[0-9a-f]{64}$/) ? [fields] : [];
});
if (source) {
  assert.deepEqual(rows.map(([name]) => name).sort(), (await files(source)).sort(), '来源文件清单不符');
}

const targets = new Set();
let transferred = 0;
for (const [name, sha256, treatment, target] of rows) {
  if (source) assert.equal(await hash(path.join(source, name)), sha256, '来源哈希不符：' + name);
  if (treatment === '未拷' || treatment === '已移除') {
    assert.equal(target, '—');
    continue;
  }
  assert.match(treatment, /^(原样|改造|重写)$/);
  assert.ok(target.startsWith('packages/canvas/') || target.startsWith('packages/server/src/bridge/'));
  const current = await hash(path.join(root, target));
  if (treatment === '原样') assert.equal(current, sha256, '原样文件哈希不符：' + target);
  targets.add(target);
  transferred++;
}

const app = path.join(root, 'packages/canvas');
const actual = [
  ...await files(path.join(root, 'packages/server/src/bridge'), 'packages/server/src/bridge/'),
  'packages/canvas/build.mjs', 'packages/canvas/index.html',
  ...await files(path.join(app, 'src'), 'packages/canvas/src/'),
  ...await files(path.join(app, 'assets'), 'packages/canvas/assets/'),
];
const independent = declared.split('\n').flatMap(line => {
  const match = /^- `((?:packages\/canvas|packages\/server\/src\/bridge)\/[^`]+)`$/.exec(line);
  return match ? [match[1]] : [];
});
assert.deepEqual([...targets, ...independent].sort(), actual.sort(), '前端落地文件清单不符');
const verification = source ? '来源哈希 ' + rows.length + ' 项一致' : '本地来源登记覆盖全部落地文件（来源目录未提供）';
console.log(verification + '，沿用来源 ' + transferred + ' 项对应 ' + targets.size + ' 个落地文件，自建 ' + independent.length + ' 个前端文件');
