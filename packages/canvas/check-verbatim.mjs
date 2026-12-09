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
function block(directory, [file, start, end], excluded = []) {
  const filename = path.join(directory, file);
  if (!files.has(filename)) files.set(filename, readFileSync(filename, 'utf8').split(/\r?\n/));
  const lines = files.get(filename);
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start || end > lines.length) {
    throw new Error('无效行区间：' + file + ':' + start + '–' + end);
  }
  return lines.slice(start - 1, end).flatMap((line, index) => {
    const number = start + index;
    if (excluded.some(([first, last]) => number >= first && number <= last)) return [];
    return [replacements.reduce((value, [before, after]) => value.replaceAll(before, after), line)];
  });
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
function validate(entry) {
  const { name, kind, reason, excludeSource = [], source: [, start, end] } = entry;
  if (!['behavior', 'adapter'].includes(kind)) throw new Error('块类别无效：' + name);
  if (typeof reason !== 'string' || kind === 'adapter' && !reason.trim()) {
    throw new Error('缺少分类理由：' + name);
  }
  if (!Array.isArray(excludeSource) || excludeSource.length && kind !== 'behavior') {
    throw new Error('仅行为块可声明剔除区间：' + name);
  }
  let previous = start - 1;
  for (const interval of excludeSource) {
    if (!Array.isArray(interval) || interval.length !== 2) throw new Error('剔除区间无效：' + name);
    const [first, last] = interval;
    const explanation = reason.split(first + '–' + last + '：')[1]?.split(/[；。]/)[0]?.trim();
    if (!Number.isInteger(first) || !Number.isInteger(last) || first <= previous || last < first || last > end ||
        !explanation) {
      throw new Error('剔除区间无效或未在理由中注明：' + name);
    }
    previous = last;
  }
}

for (const entry of manifest) validate(entry);
let failed = 0;
const counts = {};
for (const [kind, heading] of [['behavior', '行为块'], ['adapter', '适配块']]) {
  const entries = manifest.filter(entry => entry.kind === kind);
  counts[kind] = entries.length;
  console.log('### ' + heading);
  console.log('');
  console.log('| 块 | 原版 → 落地 | 改动类别 | kind | reason | 相同行占比 | 差异行数（删＋增） |');
  console.log('| --- | --- | --- | --- | --- | ---: | ---: |');
  for (const entry of entries) {
    const before = block(source, entry.source, entry.excludeSource);
    const after = block(root, entry.target);
    if (!before.length) throw new Error('来源块剔除后为空：' + entry.name);
    const common = commonLines(before, after);
    const total = Math.max(before.length, after.length);
    const ratio = common / total;
    const differences = before.length + after.length - 2 * common;
    console.log('| ' + entry.name + ' | ' + location(entry.source) + ' → ' + location(entry.target) +
      ' | ' + entry.change + ' | ' + kind + ' | ' + (entry.reason || '—') + ' | ' +
      (100 * ratio).toFixed(2) + '% (' + common + '/' + total + ')' + ' | ' + differences + ' |');
    if (kind === 'behavior' && ratio < 0.9) failed += 1;
  }
  console.log('');
}
console.log('行为块 ' + counts.behavior + ' 个，适配块 ' + counts.adapter + ' 个');
if (failed) {
  console.error('原样度未通过，共 ' + failed + ' 个行为块低于 90%');
  process.exitCode = 1;
}
if (counts.adapter > counts.behavior) {
  console.error('原样度未通过，适配块超过总块数的一半');
  process.exitCode = 1;
}
