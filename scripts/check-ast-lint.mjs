import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IGNORED_SYSTEM_FILES, walkFiles } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const oxlintBin = path.join(defaultRoot, 'node_modules/.bin/oxlint');
const TARGET_PACKAGES = ['schema', 'server', 'mcp', 'plugin', 'canvas'];
const EXTRA_TARGET_DIRS = ['packages/mcp/stage-kit', 'packages/plugin/panels'];
const SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|mts|tsx)$/;

const HARD_BLOCK_CODES = new Set([
  'eslint(no-const-assign)',
  'eslint(no-dupe-keys)',
  'eslint(no-dupe-class-members)',
  'eslint(no-unreachable)',
  'eslint(no-debugger)',
  'eslint(valid-typeof)',
  'eslint(no-self-assign)',
  'react-hooks(rules-of-hooks)',
  'react(rules-of-hooks)',
]);

const RATCHET_CODE_MAP = new Map([
  ['eslint(no-empty)', 'no-empty'],
  ['eslint(no-unused-vars)', 'no-unused-vars'],
  ['react-hooks(exhaustive-deps)', 'react/exhaustive-deps'],
  ['react(exhaustive-deps)', 'react/exhaustive-deps'],
]);

const SILENT_PROMISE_CATCH_RE = /\.catch\s*\(\s*(?:(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*=>\s*(?:\{\s*\}|null|undefined|false|true|0|''|""|\[\]|\(\s*\{\s*\}\s*\)|void\s+0)|function(?:\s+[A-Za-z_$][\w$]*)?\s*\([^)]*\)\s*\{\s*(?:return\s+(?:null|undefined|false|true|0|''|""|\[\]|\{\})\s*;?)?\s*\})\s*\)/g;

function stripComments(source) {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, match => match.replace(/[^\n]/g, ' '))
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
}

export function countSilentPromiseCatches(source) {
  const cleaned = stripComments(source);
  const matches = cleaned.match(SILENT_PROMISE_CATCH_RE);
  return matches ? matches.length : 0;
}

function normalizeRelPath(rootDir, filename) {
  const abs = path.isAbsolute(filename) ? filename : path.resolve(rootDir, filename);
  return path.relative(rootDir, abs).split(path.sep).join('/');
}

function collectTargetDirs(rootDir) {
  const dirs = [];
  for (const pkg of TARGET_PACKAGES) {
    const dir = path.join(rootDir, 'packages', pkg, 'src');
    if (existsSync(dir)) dirs.push(dir);
  }
  for (const rel of EXTRA_TARGET_DIRS) {
    const dir = path.join(rootDir, rel);
    if (existsSync(dir)) dirs.push(dir);
  }
  return dirs;
}

export function runOxlintJson(rootDir, configPath = path.join(defaultRoot, '.oxlintrc.json')) {
  const targets = collectTargetDirs(rootDir);
  if (targets.length === 0) return { diagnostics: [] };
  let stdout = '';
  try {
    stdout = execFileSync(oxlintBin, ['-c', configPath, '--format', 'json', ...targets], {
      cwd: rootDir,
      encoding: 'utf8',
      stdio: 'pipe',
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch (error) {
    stdout = String(error.stdout ?? '');
    if (!stdout.trim().startsWith('{')) {
      throw new Error(`oxlint 执行失败：${String(error.stderr ?? error.message)}`);
    }
  }
  return JSON.parse(stdout || '{"diagnostics":[]}');
}

export function collectAstMetrics(rootDir = defaultRoot, configPath = path.join(defaultRoot, '.oxlintrc.json')) {
  const report = runOxlintJson(rootDir, configPath);
  const hardErrors = [];
  const countsByFile = new Map();

  const bump = (rel, rule, delta = 1) => {
    if (!countsByFile.has(rel)) countsByFile.set(rel, {});
    const entry = countsByFile.get(rel);
    entry[rule] = (entry[rule] ?? 0) + delta;
  };

  for (const diag of report.diagnostics ?? []) {
    const rel = normalizeRelPath(rootDir, diag.filename ?? '');
    const code = diag.code ?? '';
    if (HARD_BLOCK_CODES.has(code) || diag.severity === 'error') {
      const span = diag.labels?.[0]?.span;
      const loc = span?.line ? `:${span.line}` : '';
      hardErrors.push(`[硬阻断] ${rel}${loc} ${code}: ${diag.message}`);
      continue;
    }
    const ratchetKey = RATCHET_CODE_MAP.get(code);
    if (ratchetKey) {
      bump(rel, ratchetKey, 1);
    }
  }

  const scanRoots = [
    ...TARGET_PACKAGES.map(pkg => `packages/${pkg}/src`),
    ...EXTRA_TARGET_DIRS,
  ];
  for (const prefix of scanRoots) {
    const srcDir = path.join(rootDir, prefix);
    if (!existsSync(srcDir)) continue;
    const files = walkFiles(srcDir, {
      prefix,
      skipNames: IGNORED_SYSTEM_FILES,
      skipDirs: new Set(['dist', 'node_modules', '.git']),
    });
    for (const rel of files) {
      if (!SOURCE_EXT_RE.test(rel) || rel.endsWith('.d.ts') || rel.endsWith('.d.mts')) continue;
      const source = readFileSync(path.join(rootDir, rel), 'utf8');
      const silentCount = countSilentPromiseCatches(source);
      if (silentCount > 0) bump(rel, 'silent-promise-catch', silentCount);
    }
  }

  const sortedFiles = {};
  for (const rel of [...countsByFile.keys()].sort()) {
    const rules = countsByFile.get(rel);
    const sortedRules = {};
    for (const rule of Object.keys(rules).sort()) {
      sortedRules[rule] = rules[rule];
    }
    sortedFiles[rel] = sortedRules;
  }

  return { hardErrors, files: sortedFiles };
}

export function checkAstLint({
  rootDir = defaultRoot,
  baselinePath = path.join(rootDir, 'scripts/ast-lint-baseline.json'),
  configPath = path.join(defaultRoot, '.oxlintrc.json'),
} = {}) {
  const { hardErrors, files } = collectAstMetrics(rootDir, configPath);
  const errors = [...hardErrors];

  if (!existsSync(baselinePath)) {
    errors.push(`缺少 AST Lint 棘轮基线文件：${path.relative(rootDir, baselinePath) || baselinePath}`);
    return { ok: false, errors, hardErrors, files, improvedCount: 0 };
  }

  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const baselineFiles = baseline.files ?? {};
  let improvedCount = 0;

  for (const [rel, rules] of Object.entries(files)) {
    const prevRules = baselineFiles[rel] ?? {};
    for (const [rule, count] of Object.entries(rules)) {
      const cap = prevRules[rule] ?? 0;
      if (count > cap) {
        errors.push(`[棘轮拦截] ${rel} 规则 ${rule} 违例数上升：当前 ${count} > 基线上限 ${cap}`);
      }
    }
  }

  for (const [rel, prevRules] of Object.entries(baselineFiles)) {
    const curRules = files[rel] ?? {};
    for (const [rule, cap] of Object.entries(prevRules)) {
      if ((curRules[rule] ?? 0) < cap) improvedCount += cap - (curRules[rule] ?? 0);
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    hardErrors,
    files,
    improvedCount,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const updateMode = args.includes('--update');
  const rootArg = args.find(a => !a.startsWith('--'));
  const rootDir = rootArg ? path.resolve(rootArg) : defaultRoot;
  const baselinePath = path.join(rootDir, 'scripts/ast-lint-baseline.json');

  if (updateMode) {
    const { hardErrors, files } = collectAstMetrics(rootDir);
    if (hardErrors.length > 0) {
      console.error('存在零容忍硬阻断违例，无法更新基线：\n' + hardErrors.join('\n'));
      process.exit(1);
    }
    if (existsSync(baselinePath)) {
      const prev = JSON.parse(readFileSync(baselinePath, 'utf8')).files ?? {};
      const regressions = [];
      for (const [rel, rules] of Object.entries(files)) {
        for (const [rule, count] of Object.entries(rules)) {
          const cap = prev[rel]?.[rule] ?? 0;
          if (count > cap) regressions.push(`${rel} ${rule}: ${count} > ${cap}`);
        }
      }
      if (regressions.length > 0) {
        console.error('棘轮基线仅允许收敛（只降不增），发现违例增长：\n' + regressions.join('\n'));
        process.exit(1);
      }
    }
    const totals = {};
    for (const rules of Object.values(files)) {
      for (const [rule, count] of Object.entries(rules)) {
        totals[rule] = (totals[rule] ?? 0) + count;
      }
    }
    const doc = {
      version: 1,
      description: 'Oxlint AST 与静默吞错单向棘轮基线：只降不增，新文件上限为 0',
      totals,
      files,
    };
    writeFileSync(baselinePath, JSON.stringify(doc, null, 2) + '\n', 'utf8');
    console.log(`已更新 AST Lint 棘轮基线：${JSON.stringify(totals)}`);
    process.exit(0);
  }

  const result = checkAstLint({ rootDir, baselinePath });
  if (!result.ok) {
    console.error(result.errors.join('\n'));
    process.exit(1);
  }
  const totals = {};
  for (const rules of Object.values(result.files)) {
    for (const [rule, count] of Object.entries(rules)) {
      totals[rule] = (totals[rule] ?? 0) + count;
    }
  }
  const hint = result.improvedCount > 0
    ? `（检测到 ${result.improvedCount} 处违例已收敛，可运行 node scripts/check-ast-lint.mjs --update 锁定新低）`
    : '';
  console.log(`实测 Oxlint AST 门禁与单向棘轮通过（零容忍 0 违例，存量棘轮：${JSON.stringify(totals)}）${hint}`);
}
