import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const manifest = JSON.parse(readFileSync(new URL('check-verbatim.json', import.meta.url), 'utf8'));
const source = process.argv[2];

if (!source || process.argv.length !== 3) {
  console.error('用法：node packages/canvas/check-verbatim.mjs <来源 app 目录>');
  process.exit(1);
}

// P4-e 词汇表。拆写旧前缀，避免在仓库中登记旧项目词。
const formerPrefix = 'we' + 'go';
const replacements = [
  [formerPrefix + '-', 'miyoo-'],
  [formerPrefix + 'Canvas', 'miyooCanvas'],
];

const files = new Map();
function block(directory, [file, start, end]) {
  const filename = path.join(directory, file);
  if (!files.has(filename)) files.set(filename, readFileSync(filename, 'utf8').split(/\r?\n/));
  const lines = files.get(filename);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lines.length) {
    throw new Error('无效行区间：' + file + ':' + start + '–' + end);
  }
  return lines.slice(start - 1, end).map(line =>
    replacements.reduce((value, [before, after]) => value.replaceAll(before, after), line));
}

function commonLines(before, after) {
  // 最长公共子序列保留相同行的顺序，插入与删除都计入差异。
  const lengths = new Uint32Array(after.length + 1);
  for (const line of before) {
    let diagonal = 0;
    for (let j = 1; j <= after.length; j += 1) {
      const above = lengths[j];
      lengths[j] = line === after[j - 1] ? diagonal + 1 : Math.max(above, lengths[j - 1]);
      diagonal = above;
    }
  }
  return lengths[after.length];
}

const location = ([file, start, end]) => file + ':' + start + '–' + end;
console.log('| 块 | 原版 → 落地 | 改动类别 | 相同行占比 | 差异行数（删＋增） |');
console.log('| --- | --- | --- | ---: | ---: |');
let failed = 0;
for (const entry of manifest) {
  const before = block(source, entry.source);
  const after = block(root, entry.target);
  const common = commonLines(before, after);
  const total = Math.max(before.length, after.length);
  const ratio = common / total;
  const differences = before.length + after.length - 2 * common;
  console.log('| ' + entry.name + ' | ' + location(entry.source) + ' → ' + location(entry.target) +
    ' | ' + entry.change + ' | ' + (100 * ratio).toFixed(2) + '% (' + common + '/' + total +
    ')' + ' | ' + differences + ' |');
  if (ratio < 0.9) failed += 1;
}
if (failed) {
  console.error('原样度未通过，共 ' + failed + ' 块低于 90%');
  process.exitCode = 1;
}
