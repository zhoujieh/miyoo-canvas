import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const inventoryPath = fileURLToPath(new URL('./inventory.json', import.meta.url));
const statementsPath = fileURLToPath(new URL('./statements.json', import.meta.url));

const VALID_CATEGORIES = new Set(['重复代码或类型', '机制可强制', '不可再简化的判断']);
const MAX_STATEMENT_SPAN = 16;
const MAX_EMBEDDED_SPAN = 16;
const CONTRADICTION_RE = /未强制|未检查|不检查|无法自动化|属[^\n。；]*判断|属[^\n。；]*提示|属人为|靠评审/;
const BUDGET_REF_RE = /24000|320|8000|charCount|bodyLines|篇幅上限/;
const BUDGET_TEXT_RE = /24000|320|8000|字符|行数|上限|篇幅|预算|wc -m/;

function expandBracePath(token) {
  const clean = token.replace(/[:：].*$/, '').replace(/[)）\]】。，,;；`'"、]+$/g, '');
  if (!clean.includes('{')) return [clean];
  const open = clean.indexOf('{');
  const close = clean.indexOf('}', open);
  if (close === -1) return [clean];
  const prefix = clean.slice(0, open);
  const inner = clean.slice(open + 1, close);
  const suffix = clean.slice(close + 1);
  return inner.split(',').map(part => `${prefix}${part.trim()}${suffix}`);
}

function validateEnforcedItem(item, errors) {
  if (!item.checkRef || !item.counterexampleRef) {
    errors.push(`${item.id} (${item.file}) 标为「机制可强制」但缺少 checkRef 或 counterexampleRef`);
    return;
  }
  if (CONTRADICTION_RE.test(item.basis ?? '')) {
    errors.push(`${item.id} (${item.file}) 标为「机制可强制」但 basis 含未检查/属判断自相矛盾表述，请拆分为独立命题`);
  }
  for (const field of ['checkRef', 'counterexampleRef']) {
    const val = String(item[field] ?? '');
    if (/(?:^|[\s+/(（【])(?:e2e|audit|test|src)\/[A-Za-z0-9_.\-\/]+\.(?:mjs|js|jsx|json|css)/.test(val)) {
      const bare = val.match(/(?:^|[\s+/(（【])((?:e2e|audit|test|src)\/[A-Za-z0-9_.\-\/]+\.(?:mjs|js|jsx|json|css))/);
      if (bare && !val.includes(`packages/canvas/${bare[1]}`) && !val.includes(`packages/server/${bare[1]}`) &&
          !val.includes(`packages/schema/${bare[1]}`) && !val.includes(`packages/mcp/${bare[1]}`)) {
        errors.push(`${item.id} ${field} 含未带仓库前缀的裸相对路径: ${bare[1]}`);
      }
    }
    const rawFileMentions = val.match(/[A-Za-z0-9_.-]+\.(?:mjs|jsx|css|schema\.json)\b/g) ?? [];
    const tokens = val.match(/(?:packages|scripts|probes)\/[A-Za-z0-9_.\-\/{},]+/g) ?? [];
    const expandedPaths = tokens.flatMap(expandBracePath);
    for (const mention of rawFileMentions) {
      if (!expandedPaths.some(p => p.endsWith(`/${mention}`) || p === mention)) {
        errors.push(`${item.id} ${field} 提及文件 ${mention} 但未给出完整仓库路径`);
      }
    }
    if (field === 'checkRef' && tokens.length === 0 && !/\b(?:package\.json|orca-plugin\.json|PROVENANCE\.md|\.gitignore)\b/.test(val)) {
      errors.push(`${item.id} checkRef 未给出具体仓库文件路径: ${val}`);
    }
    for (const expanded of expandedPaths) {
      if (!existsSync(path.join(repoRoot, expanded))) {
        errors.push(`${item.id} ${field} 引用了不存在的仓库路径: ${expanded}`);
      }
    }
  }
  if (BUDGET_REF_RE.test(item.checkRef) && !BUDGET_TEXT_RE.test(`${item.clause} ${item.excerpt}`)) {
    errors.push(`${item.id} (${item.file}) 禁止用文档字/行预算检查充当非预算条款的 checkRef`);
  }
}

const inventory = JSON.parse(readFileSync(inventoryPath, 'utf8'));
const doc = JSON.parse(readFileSync(statementsPath, 'utf8'));
const targetFiles = inventory.files.filter(f => f.category === '智能体指令').map(f => f.path).sort();

const errors = [];
const seenIds = new Set();
const seenAnchors = new Set();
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
  if (!item.clause || !item.excerpt || !item.basis || !item.disposition) {
    errors.push(`${item.id} 缺少 clause / excerpt / basis / disposition`);
  }
  if (item.category === '机制可强制') {
    validateEnforcedItem(item, errors);
  }
  if (!Array.isArray(item.lines) || item.lines.length !== 2 || item.lines[0] > item.lines[1]) {
    errors.push(`${item.id} lines 范围非法: ${JSON.stringify(item.lines)}`);
    continue;
  }
  const span = item.lines[1] - item.lines[0] + 1;
  if (span > MAX_STATEMENT_SPAN) {
    errors.push(`${item.id} (${item.file}:${item.lines[0]}-${item.lines[1]}) 跨度 ${span} 行超过单命题上限 ${MAX_STATEMENT_SPAN} 行`);
  }
  const anchorKey = `${item.file}:${item.lines[0]}-${item.lines[1]}::${item.clause}`;
  if (seenAnchors.has(anchorKey)) {
    errors.push(`${item.id} 存在重复的原文切片锚点: ${anchorKey}`);
  }
  seenAnchors.add(anchorKey);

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
let sharedSpanStatements = 0;

for (const file of targetFiles) {
  const entries = (byFile.get(file) ?? []).slice().sort((a, b) => a.lines[0] - b.lines[0] || a.lines[1] - b.lines[1]);
  const rawLines = readFileSync(path.join(repoRoot, file), 'utf8').split(/\r?\n/);
  const covered = new Set();
  let prevEnd = 0;

  for (const item of entries) {
    const [start, end] = item.lines;
    if (start < 1 || end > rawLines.length) {
      errors.push(`${item.id} (${file}) 行号越界: [${start}, ${end}] / ${rawLines.length}`);
      continue;
    }
    const sliceText = rawLines.slice(start - 1, end).join('\n');
    if (item.clause && !sliceText.includes(item.clause)) {
      errors.push(`${item.id} (${file}:${start}-${end}) clause 未原文命中该行区间: ${JSON.stringify(item.clause.slice(0, 60))}`);
    }
    if (start <= prevEnd) sharedSpanStatements++;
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

// Validate code-embedded prompt/instruction statements
const embeddedStatements = doc.codeEmbeddedStatements ?? [];
const embeddedCategoryCounts = {
  重复代码或类型: 0,
  机制可强制: 0,
  不可再简化的判断: 0,
};
const coveredEmbeddedSymbols = new Set();

if (!Array.isArray(doc.codeEmbeddedStatements) || embeddedStatements.length === 0) {
  errors.push('statements.json 缺少 codeEmbeddedStatements 非空数组');
} else {
  for (const item of embeddedStatements) {
    if (!item.id || seenIds.has(item.id)) {
      errors.push(`codeEmbedded 重复或缺失 id: ${item.id}`);
    }
    seenIds.add(item.id);
    if (!VALID_CATEGORIES.has(item.category)) {
      errors.push(`${item.id} (${item.file}) 类别非法: ${item.category}`);
    } else {
      embeddedCategoryCounts[item.category]++;
    }
    if (!item.symbol || !item.clause || !item.excerpt || !item.basis || !item.disposition) {
      errors.push(`${item.id} 缺少 symbol / clause / excerpt / basis / disposition`);
    }
    if (item.category === '机制可强制') {
      validateEnforcedItem(item, errors);
    }
    if (!Array.isArray(item.lines) || item.lines.length !== 2 || item.lines[0] > item.lines[1]) {
      errors.push(`${item.id} lines 范围非法`);
      continue;
    }
    const embedSpan = item.lines[1] - item.lines[0] + 1;
    if (embedSpan > MAX_EMBEDDED_SPAN) {
      errors.push(`${item.id} (${item.file}:${item.lines[0]}-${item.lines[1]}) 跨度 ${embedSpan} 行超过代码内嵌上限 ${MAX_EMBEDDED_SPAN} 行`);
    }
    const rawLines = readFileSync(path.join(repoRoot, item.file), 'utf8').split(/\r?\n/);
    const [start, end] = item.lines;
    if (start < 1 || end > rawLines.length) {
      errors.push(`${item.id} (${item.file}) 行号越界: [${start}, ${end}] / ${rawLines.length}`);
      continue;
    }
    const sliceText = rawLines.slice(start - 1, end).join('\n');
    if (item.clause && !sliceText.includes(item.clause)) {
      errors.push(`${item.id} (${item.file}:${start}-${end}) clause 未原文命中代码行区间: ${JSON.stringify(item.clause.slice(0, 60))}`);
    }
    coveredEmbeddedSymbols.add(`${item.file}::${item.symbol}`);
  }
}

for (const group of inventory.embeddedCodePrompts ?? []) {
  for (const sym of group.symbols ?? []) {
    if (!coveredEmbeddedSymbols.has(`${group.path}::${sym}`)) {
      errors.push(`inventory.embeddedCodePrompts 中存在未纳入审计的符号: ${group.path}::${sym}`);
    }
  }
}

const maxStatementSpan = doc.statements.reduce((max, s) => Array.isArray(s.lines) ? Math.max(max, s.lines[1] - s.lines[0] + 1) : max, 0);
const maxEmbeddedSpan = embeddedStatements.reduce((max, s) => Array.isArray(s.lines) ? Math.max(max, s.lines[1] - s.lines[0] + 1) : max, 0);

const report = {
  targetFilesCount: targetFiles.length,
  statementFilesCount: statementFiles.length,
  totalStatements: doc.statements.length,
  maxStatementSpan,
  sharedSpanStatements,
  totalNonEmptyLines,
  coveredNonEmptyLines,
  uncoveredNonEmptyLines: totalNonEmptyLines - coveredNonEmptyLines,
  categoryCounts,
  codeEmbeddedCount: embeddedStatements.length,
  maxEmbeddedSpan,
  embeddedCategoryCounts,
  errorsCount: errors.length,
  errors: errors.slice(0, 60),
};

console.log(JSON.stringify(report, null, 2));
if (errors.length > 0) process.exit(1);
