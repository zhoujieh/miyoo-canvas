import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IGNORED_SYSTEM_FILES, walkFiles } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_BASELINE_REL = 'scripts/any-ratchet-baseline.json';
const TARGET_PACKAGES = ['schema', 'server', 'mcp', 'plugin', 'canvas'];
const EXTRA_TARGET_DIRS = ['packages/mcp/stage-kit', 'packages/plugin/panels'];
const SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|mts|tsx)$/;
const TS_EXT_RE = /\.(?:ts|mts|tsx)$/;
const JSDOC_TAG_RE = /@(?:param|arg|argument|type|returns?|typedef|property|prop|satisfies|cast|callback|template)\b/g;

function countBalancedBraceAny(text, startIdx) {
  let i = startIdx;
  while (i < text.length && /\s/.test(text[i])) i += 1;
  if (text[i] !== '{') return 0;
  let depth = 0;
  const start = i + 1;
  for (; i < text.length; i += 1) {
    if (text[i] === '{') depth += 1;
    else if (text[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        const inner = text.slice(start, i);
        const hits = inner.match(/\bany\b/g);
        return hits ? hits.length : 0;
      }
    }
  }
  return 0;
}

function stripCommentsAndStringsForTs(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1')
    .replace(/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g, '""');
}

/**
 * 统计单个源码文件中的 `any` 使用数：
 * - 所有 JS/JSX/MJS/TS/TSX 文件：统计 JSDoc 类型表达式 `{...}` 内的 `\bany\b`
 * - TS/TSX/MTS 文件：额外统计 `as any`、`: any`、`<any>` 等类型位置 `any`
 */
export function countAnyUsages(source, rel = '') {
  let count = 0;
  for (const block of source.matchAll(/\/\*\*[\s\S]*?\*\//g)) {
    const body = block[0];
    JSDOC_TAG_RE.lastIndex = 0;
    for (const tag of body.matchAll(JSDOC_TAG_RE)) {
      count += countBalancedBraceAny(body, tag.index + tag[0].length);
    }
  }
  if (TS_EXT_RE.test(rel)) {
    const code = stripCommentsAndStringsForTs(source);
    const matches = code.match(/\bas\s+any\b|:\s*any\b|[<,]\s*any\s*[>,]/g);
    if (matches) count += matches.length;
  }
  return count;
}

export function scanAnyCounts(rootDir = defaultRoot) {
  const counts = {};
  const scanRoots = [
    ...TARGET_PACKAGES.map(pkg => `packages/${pkg}/src`),
    ...EXTRA_TARGET_DIRS,
  ];
  for (const prefix of scanRoots) {
    const absDir = path.join(rootDir, prefix);
    if (!existsSync(absDir)) continue;
    const files = walkFiles(absDir, {
      prefix,
      skipNames: IGNORED_SYSTEM_FILES,
      skipDirs: new Set(['dist', 'node_modules', '.git']),
    });
    for (const rel of files) {
      if (!SOURCE_EXT_RE.test(rel) || rel.endsWith('.d.ts') || rel.endsWith('.d.mts')) continue;
      const source = readFileSync(path.join(rootDir, rel), 'utf8');
      const count = countAnyUsages(source, rel);
      if (count > 0) counts[rel] = count;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

export function checkAnyRatchet(rootDir = defaultRoot, baselinePath = path.join(rootDir, DEFAULT_BASELINE_REL)) {
  const current = scanAnyCounts(rootDir);
  if (!existsSync(baselinePath)) {
    return {
      ok: false,
      errors: [`缺少 any 增量棘轮基线文件：${path.relative(rootDir, baselinePath) || baselinePath}`],
      current,
      total: Object.values(current).reduce((sum, n) => sum + n, 0),
      improvedCount: 0,
    };
  }

  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const baseFiles = baseline.files && typeof baseline.files === 'object' ? baseline.files : {};
  const errors = [];
  let improvedCount = 0;

  for (const [rel, count] of Object.entries(current)) {
    const cap = Number.isInteger(baseFiles[rel]) ? baseFiles[rel] : 0;
    if (count > cap) {
      if (cap === 0) {
        errors.push(`[any 棘轮拦截] 新文件或已清零文件禁止引入 any：${rel}（当前 ${count} 处，上限 0；请改用精确类型或 unknown + 收窄）`);
      } else {
        errors.push(`[any 棘轮拦截] ${rel} 的 any 数量上升：当前 ${count} > 基线上限 ${cap}（只降不升）`);
      }
    }
  }

  for (const [rel, cap] of Object.entries(baseFiles)) {
    const count = current[rel] ?? 0;
    if (count < cap) improvedCount += cap - count;
  }

  return {
    ok: errors.length === 0,
    errors: errors.sort(),
    current,
    total: Object.values(current).reduce((sum, n) => sum + n, 0),
    improvedCount,
  };
}

export function updateAnyRatchetBaseline(rootDir = defaultRoot, baselinePath = path.join(rootDir, DEFAULT_BASELINE_REL)) {
  const current = scanAnyCounts(rootDir);
  const errors = [];
  if (existsSync(baselinePath)) {
    const prev = JSON.parse(readFileSync(baselinePath, 'utf8')).files ?? {};
    for (const [rel, count] of Object.entries(current)) {
      const cap = Number.isInteger(prev[rel]) ? prev[rel] : 0;
      if (count > cap) {
        errors.push(`[any 棘轮拒绝上调] ${rel}：当前 ${count} > 基线上限 ${cap}`);
      }
    }
    if (errors.length > 0) return { ok: false, errors, total: 0, fileCount: 0 };
  }
  const total = Object.values(current).reduce((sum, n) => sum + n, 0);
  const doc = {
    version: 1,
    description: '类型 any 数量单向棘轮基线：存量文件只降不升，新文件上限为 0',
    total,
    fileCount: Object.keys(current).length,
    files: current,
  };
  writeFileSync(baselinePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
  return { ok: true, errors: [], total, fileCount: Object.keys(current).length };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const update = args.includes('--update') || args.includes('--write');
  const rootArg = args.find(a => !a.startsWith('--'));
  const rootDir = rootArg ? path.resolve(rootArg) : defaultRoot;
  const baselinePath = path.join(rootDir, DEFAULT_BASELINE_REL);

  if (update) {
    const res = updateAnyRatchetBaseline(rootDir, baselinePath);
    if (!res.ok) {
      console.error(res.errors.join('\n'));
      process.exit(1);
    }
    console.log(`已更新 any 增量棘轮基线（${res.fileCount} 个文件，共 ${res.total} 处）`);
    process.exit(0);
  }

  const res = checkAnyRatchet(rootDir, baselinePath);
  if (!res.ok) {
    console.error(res.errors.join('\n'));
    process.exit(1);
  }
  const hint = res.improvedCount > 0
    ? `（检测到 ${res.improvedCount} 处 any 已收敛，可运行 node scripts/check-any-ratchet.mjs --update 锁定新低）`
    : '';
  console.log(`实测 any 增量棘轮检查通过（存量 ${Object.keys(res.current).length} 个文件，共 ${res.total} 处，新文件上限 0）${hint}`);
}
