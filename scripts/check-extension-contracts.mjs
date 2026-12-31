import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IGNORED_SYSTEM_FILES, walkFiles } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_BASELINE_REL = 'scripts/extension-contracts-baseline.json';
const TARGET_PACKAGES = ['schema', 'server', 'mcp', 'plugin', 'canvas'];
const SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|mts|tsx)$/;
const SCATTERED_SOURCE_KIND_RE = /\bsource\??\.kind\s*[!=]==/g;
const IMPORT_SPEC_RE = /(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)/g;

const AUTHORITATIVE_SOURCE_KIND_PREFIXES = ['packages/schema/src/'];
const AUTHORITATIVE_SOURCE_KIND_FILES = new Set([
  'packages/canvas/src/board/surface-drivers.mjs',
]);

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

export function isAuthoritativeSourceKindFile(rel) {
  const norm = rel.replaceAll('\\', '/');
  if (AUTHORITATIVE_SOURCE_KIND_FILES.has(norm)) return true;
  return AUTHORITATIVE_SOURCE_KIND_PREFIXES.some(prefix => norm.startsWith(prefix));
}

export function countScatteredSourceKindChecks(source) {
  const clean = stripComments(source);
  const matches = clean.match(SCATTERED_SOURCE_KIND_RE);
  return matches ? matches.length : 0;
}

export function scanScatteredSourceKindCounts(rootDir = defaultRoot) {
  const counts = {};
  for (const pkg of TARGET_PACKAGES) {
    const prefix = `packages/${pkg}/src`;
    const absDir = path.join(rootDir, prefix);
    if (!existsSync(absDir)) continue;
    const files = walkFiles(absDir, {
      prefix,
      skipNames: IGNORED_SYSTEM_FILES,
      skipDirs: new Set(['dist', 'node_modules', '.git']),
    });
    for (const rel of files) {
      if (!SOURCE_EXT_RE.test(rel) || rel.endsWith('.d.ts') || rel.endsWith('.d.mts')) continue;
      if (isAuthoritativeSourceKindFile(rel)) continue;
      const source = readFileSync(path.join(rootDir, rel), 'utf8');
      const count = countScatteredSourceKindChecks(source);
      if (count > 0) counts[rel] = count;
    }
  }
  return Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
}

export function findFigmaFrameCrossImportViolations(rootDir = defaultRoot) {
  const errors = [];
  const pairs = [
    { dir: 'packages/canvas/src/figma', forbiddenPrefix: 'packages/canvas/src/frame/' },
    { dir: 'packages/canvas/src/frame', forbiddenPrefix: 'packages/canvas/src/figma/' },
  ];
  for (const { dir, forbiddenPrefix } of pairs) {
    const absDir = path.join(rootDir, dir);
    if (!existsSync(absDir)) continue;
    const files = walkFiles(absDir, {
      prefix: dir,
      skipNames: IGNORED_SYSTEM_FILES,
      skipDirs: new Set(['dist', 'node_modules', '.git']),
    });
    for (const rel of files) {
      if (!SOURCE_EXT_RE.test(rel)) continue;
      const clean = stripComments(readFileSync(path.join(rootDir, rel), 'utf8'));
      IMPORT_SPEC_RE.lastIndex = 0;
      for (const match of clean.matchAll(IMPORT_SPEC_RE)) {
        const spec = match[1] || match[2] || '';
        if (!spec.startsWith('.')) continue;
        const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
        if (resolved.startsWith(forbiddenPrefix)) {
          errors.push(`[分层隔离] 禁止 figma 与 frame 互引：${rel} -> ${spec}`);
        }
      }
    }
  }
  return errors;
}

export function readExtensionContractsBaseline(rootDir = defaultRoot, baselineRel = DEFAULT_BASELINE_REL) {
  const absPath = path.join(rootDir, baselineRel);
  if (!existsSync(absPath)) return null;
  const parsed = JSON.parse(readFileSync(absPath, 'utf8'));
  return parsed?.scatteredSourceKind && typeof parsed.scatteredSourceKind === 'object'
    ? parsed.scatteredSourceKind
    : {};
}

export function writeExtensionContractsBaseline(counts, rootDir = defaultRoot, baselineRel = DEFAULT_BASELINE_REL) {
  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  const total = Object.values(sorted).reduce((sum, n) => sum + Number(n), 0);
  const payload = {
    version: 1,
    total,
    scatteredSourceKind: sorted,
  };
  writeFileSync(path.join(rootDir, baselineRel), JSON.stringify(payload, null, 2) + '\n', 'utf8');
  return payload;
}

export function checkExtensionContracts(rootDir = defaultRoot, { baselineRel = DEFAULT_BASELINE_REL } = {}) {
  const errors = [];
  const counts = scanScatteredSourceKindCounts(rootDir);
  const baseline = readExtensionContractsBaseline(rootDir, baselineRel);
  if (!baseline) {
    errors.push(`[扩展契约门禁] 缺少基线文件：${baselineRel}（请运行 node scripts/check-extension-contracts.mjs --update）`);
    return { errors, counts, total: Object.values(counts).reduce((sum, n) => sum + n, 0), reduced: 0 };
  }

  for (const [rel, current] of Object.entries(counts)) {
    const allowed = baseline[rel] ?? 0;
    if (allowed === 0) {
      errors.push(`[扩展契约门禁] 禁止在驱动表/schema 之外新增散落 source.kind 判断：${rel}（发现 ${current} 处，请收拢至 @miyoo/schema 或 surface-drivers.mjs）`);
    } else if (current > allowed) {
      errors.push(`[扩展契约门禁] ${rel} 的散落 source.kind 判断数上升：当前 ${current} > 基线上限 ${allowed}（只降不升）`);
    }
  }

  let reduced = 0;
  for (const [rel, allowed] of Object.entries(baseline)) {
    const current = counts[rel] ?? 0;
    if (current < allowed) reduced += allowed - current;
  }

  errors.push(...findFigmaFrameCrossImportViolations(rootDir));
  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
  return { errors, counts, total, reduced };
}

function main() {
  const args = new Set(process.argv.slice(2));
  if (args.has('--update')) {
    const counts = scanScatteredSourceKindCounts(defaultRoot);
    const payload = writeExtensionContractsBaseline(counts, defaultRoot);
    console.log(`[extension-contracts] 已更新基线：${Object.keys(payload.scatteredSourceKind).length} 个文件，共 ${payload.total} 处散落 source.kind 判断`);
    return;
  }
  const result = checkExtensionContracts(defaultRoot);
  if (result.errors.length > 0) {
    for (const err of result.errors) console.error(err);
    process.exit(1);
  }
  const hint = result.reduced > 0 ? `（检测到 ${result.reduced} 处已收敛，可运行 --update 锁定新低）` : '';
  console.log(`[extension-contracts] 实测通过：散落 source.kind 存量 ${result.total} 处（只降不升），figma/frame 0 互引${hint}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main();
}
