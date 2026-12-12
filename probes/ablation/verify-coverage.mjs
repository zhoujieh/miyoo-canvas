import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const inventoryPath = fileURLToPath(new URL('./inventory.json', import.meta.url));
const statementsPath = fileURLToPath(new URL('./statements.json', import.meta.url));

const VALID_CATEGORIES = new Set(['重复代码或类型', '机制可强制', '不可再简化的判断']);

const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
const doc = JSON.parse(readFileSync(statementsPath, 'utf8'));
const targetFiles = inventory.files.filter(f => f.category === '智能体指令').map(f => f.path).sort();

const errors = [];
const seenIds = new Set();
const byFile = new Map();
const categoryCounts = {
  重复代码或类型: 0,
  机制可强制: 0,
  不可再简化的判断: 0,
};

if (!Array.isArray(doc.statements)) {
  throw new Error('statements.json 缺少 statements 数组');
}

for (const item of doc.statements) {
  if (!item.id || seenIds.has(item.id)) {
    errors.push(`重复或缺失 id: ${item.id}`);
  }
  seenIds.add(item.id);
  if (!VALID_CATEGORIES.has(item.category)) {
    errors.push(`${item.id} (${item.file}) 类别非法: ${item.category}`);
  } else {
    categoryCounts[item.category]++;
  }
  if (!item.excerpt || !item.basis || !item.disposition) {
    errors.push(`${item.id} 缺少 excerpt / basis / disposition`);
  }
  if (!Array.isArray(item.lines) || item.lines.length !== 2 || item.lines[0] > item.lines[1]) {
    errors.push(`${item.id} lines 范围非法: ${JSON.stringify(item.lines)}`);
    continue;
  }
  const list = byFile.get(item.file) ?? [];
  list.push(item);
  byFile.set(item.file, list);
}

const statementFiles = [...byFile.keys()].sort();
for (const file of targetFiles) {
  if (!byFile.has(file)) errors.push(`漏掉目标文件: ${file}`);
}
for (const file of statementFiles) {
  if (!targetFiles.includes(file)) errors.push(`包含非智能体指令文件: ${file}`);
}

let totalNonEmptyLines = 0;
let coveredNonEmptyLines = 0;
let overlapCount = 0;

for (const file of targetFiles) {
  const entries = (byFile.get(file) ?? []).slice().sort((a, b) => a.lines[0] - b.lines[0]);
  const rawLines = readFileSync(path.join(repoRoot, file), 'utf8').split(/\r?\n/);
  const covered = new Set();
  let prevEnd = 0;

  for (const item of entries) {
    const [start, end] = item.lines;
    if (start < 1 || end > rawLines.length) {
      errors.push(`${item.id} (${file}) 行号越界: [${start}, ${end}] / ${rawLines.length}`);
    }
    if (start <= prevEnd) {
      overlapCount++;
      errors.push(`${item.id} (${file}) 行范围重叠: start=${start} <= prevEnd=${prevEnd}`);
    }
    prevEnd = Math.max(prevEnd, end);
    for (let ln = start; ln <= end; ln++) covered.add(ln);
  }

  for (let idx = 0; idx < rawLines.length; idx++) {
    const ln = idx + 1;
    if (rawLines[idx].trim().length === 0) continue;
    totalNonEmptyLines++;
    if (covered.has(ln)) {
      coveredNonEmptyLines++;
    } else {
      errors.push(`未覆盖非空行 ${file}:${ln}: ${rawLines[idx].slice(0, 60)}`);
    }
  }
}

const report = {
  targetFilesCount: targetFiles.length,
  statementFilesCount: statementFiles.length,
  totalStatements: doc.statements.length,
  totalNonEmptyLines,
  coveredNonEmptyLines,
  uncoveredNonEmptyLines: totalNonEmptyLines - coveredNonEmptyLines,
  overlapCount,
  categoryCounts,
  errorsCount: errors.length,
  errors: errors.slice(0, 30),
};

console.log(JSON.stringify(report, null, 2));
if (errors.length > 0) process.exit(1);
