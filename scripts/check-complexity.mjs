import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import ts from 'typescript';
import { countLines, IGNORED_SYSTEM_FILES, walkFiles } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const TARGET_PACKAGES = ['schema', 'server', 'mcp', 'plugin', 'canvas'];
const EXTRA_TARGET_DIRS = ['packages/mcp/stage-kit', 'packages/plugin/panels'];
const SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|mts|tsx)$/;

export const COMPLEXITY_LIMITS = Object.freeze({
  jsxLines: 500,
  jsLines: 600,
  stateHooks: 6,
  effectHooks: 4,
  refHooks: 6,
  imports: 20,
  entryImports: 30,
  maxParams: 4,
  maxFnLines: 140,
});

const ENTRY_IMPORT_ALLOWLIST = new Set([
  'packages/server/src/server.mjs',
  'packages/canvas/src/workspace.jsx',
]);

const METRIC_LABELS = Object.freeze({
  lines: '文件行数',
  stateHooks: 'useState+useReducer 数量',
  effectHooks: 'useEffect+useLayoutEffect 数量',
  refHooks: 'useRef 数量',
  imports: '静态 import 扇出数',
  maxParams: '函数位置入参数',
  maxFnLines: '单函数行数',
});

const METRIC_KEYS = Object.keys(METRIC_LABELS);

function resolveScriptKind(rel) {
  if (rel.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (rel.endsWith('.ts') || rel.endsWith('.mts')) return ts.ScriptKind.TS;
  if (rel.endsWith('.jsx')) return ts.ScriptKind.JSX;
  return ts.ScriptKind.JS;
}

function getCalleeHookName(expr) {
  if (ts.isIdentifier(expr)) return expr.text;
  if (
    ts.isPropertyAccessExpression(expr)
    && ts.isIdentifier(expr.expression)
    && expr.expression.text === 'React'
  ) {
    return expr.name.text;
  }
  return '';
}

function getFileLimits(rel) {
  const isJsx = rel.endsWith('.jsx') || rel.endsWith('.tsx');
  const isCanvasJsx = rel.startsWith('packages/canvas/src/') && rel.endsWith('.jsx');
  return {
    lines: isJsx ? COMPLEXITY_LIMITS.jsxLines : COMPLEXITY_LIMITS.jsLines,
    stateHooks: isCanvasJsx ? COMPLEXITY_LIMITS.stateHooks : Infinity,
    effectHooks: isCanvasJsx ? COMPLEXITY_LIMITS.effectHooks : Infinity,
    refHooks: isCanvasJsx ? COMPLEXITY_LIMITS.refHooks : Infinity,
    imports: ENTRY_IMPORT_ALLOWLIST.has(rel)
      ? COMPLEXITY_LIMITS.entryImports
      : COMPLEXITY_LIMITS.imports,
    maxParams: COMPLEXITY_LIMITS.maxParams,
    maxFnLines: COMPLEXITY_LIMITS.maxFnLines,
  };
}

export function analyzeFileComplexity(rel, source) {
  const lines = countLines(source);
  const sf = ts.createSourceFile(rel, source, ts.ScriptTarget.Latest, true, resolveScriptKind(rel));
  const isCanvasJsx = rel.startsWith('packages/canvas/src/') && rel.endsWith('.jsx');

  let imports = 0;
  for (const stmt of sf.statements) {
    if (ts.isImportDeclaration(stmt) && !stmt.importClause?.isTypeOnly) {
      imports += 1;
    }
  }

  let stateHooks = 0;
  let effectHooks = 0;
  let refHooks = 0;
  let maxParams = 0;
  let maxFnLines = 0;

  const visit = (node) => {
    if (isCanvasJsx && ts.isCallExpression(node)) {
      const name = getCalleeHookName(node.expression);
      if (name === 'useState' || name === 'useReducer') stateHooks += 1;
      else if (name === 'useEffect' || name === 'useLayoutEffect') effectHooks += 1;
      else if (name === 'useRef') refHooks += 1;
    }

    if (
      ts.isFunctionDeclaration(node)
      || ts.isFunctionExpression(node)
      || ts.isArrowFunction(node)
      || ts.isMethodDeclaration(node)
    ) {
      const paramCount = node.parameters.length;
      if (paramCount > maxParams) maxParams = paramCount;
      const startLine = sf.getLineAndCharacterOfPosition(node.getStart(sf)).line;
      const endLine = sf.getLineAndCharacterOfPosition(node.getEnd()).line;
      const span = endLine - startLine + 1;
      if (span > maxFnLines) maxFnLines = span;
    }

    ts.forEachChild(node, visit);
  };

  visit(sf);

  return { lines, stateHooks, effectHooks, refHooks, imports, maxParams, maxFnLines };
}

function collectComplexityMetrics(rootDir = defaultRoot) {
  const metricsByFile = new Map();
  const exceedingByFile = new Map();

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
      const metrics = analyzeFileComplexity(rel, source);
      metricsByFile.set(rel, metrics);

      const limits = getFileLimits(rel);
      const exceeding = {};
      for (const key of METRIC_KEYS) {
        if (metrics[key] > limits[key]) {
          exceeding[key] = metrics[key];
        }
      }
      if (Object.keys(exceeding).length > 0) {
        exceedingByFile.set(rel, exceeding);
      }
    }
  }

  return { metricsByFile, exceedingByFile };
}

function summarizeExceeding(exceedingObj) {
  const byMetric = {};
  for (const metrics of Object.values(exceedingObj)) {
    for (const key of Object.keys(metrics)) {
      byMetric[key] = (byMetric[key] ?? 0) + 1;
    }
  }
  const sortedByMetric = Object.fromEntries(
    Object.entries(byMetric).sort(([a], [b]) => a.localeCompare(b)),
  );
  return {
    filesWithBaseline: Object.keys(exceedingObj).length,
    byMetric: sortedByMetric,
  };
}

export function checkComplexity({
  rootDir = defaultRoot,
  baselinePath = path.join(rootDir, 'scripts/complexity-baseline.json'),
  enforceRatchet = false,
} = {}) {
  const { metricsByFile, exceedingByFile } = collectComplexityMetrics(rootDir);
  const errors = [];
  const improved = [];

  if (!existsSync(baselinePath)) {
    return {
      ok: false,
      errors: [`缺少复杂度棘轮基线文件：${path.relative(rootDir, baselinePath) || baselinePath}`],
      improved,
      summary: summarizeExceeding(Object.fromEntries(exceedingByFile)),
      fileCount: metricsByFile.size,
    };
  }

  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const baseFiles = baseline.files && typeof baseline.files === 'object' ? baseline.files : {};

  for (const [rel, exceeding] of exceedingByFile.entries()) {
    const limits = getFileLimits(rel);
    const baseEntry = baseFiles[rel] && typeof baseFiles[rel] === 'object' ? baseFiles[rel] : {};
    for (const [key, actual] of Object.entries(exceeding)) {
      const limit = limits[key];
      const baseVal = Number.isInteger(baseEntry[key]) ? baseEntry[key] : null;
      const cap = baseVal !== null ? Math.max(limit, baseVal) : limit;
      if (actual > cap) {
        if (baseVal !== null) {
          errors.push(
            `[棘轮回退] ${rel} 的${METRIC_LABELS[key]}升至 ${actual}（基线 ${baseVal}，阈值 ${limit}）`,
          );
        } else {
          errors.push(
            `[硬阻断] ${rel} 的${METRIC_LABELS[key]}为 ${actual}，超出上限 ${limit}`,
          );
        }
      }
    }
  }

  for (const [rel, baseEntry] of Object.entries(baseFiles)) {
    const actualEntry = exceedingByFile.get(rel) ?? {};
    for (const [key, baseVal] of Object.entries(baseEntry)) {
      const currentVal = actualEntry[key] ?? 0;
      if (currentVal < baseVal) {
        improved.push({ file: rel, metric: key, from: baseVal, to: currentVal });
      }
      if (enforceRatchet && !Object.hasOwn(actualEntry, key)) {
        errors.push(
          `[基线未收紧] ${rel} 的 ${key}（${METRIC_LABELS[key] ?? key}）已降至阈值内，请运行 node scripts/check-complexity.mjs --update 锁死棘轮`,
        );
      }
    }
  }

  const sortedExceeding = Object.fromEntries(
    [...exceedingByFile.entries()].sort(([a], [b]) => a.localeCompare(b)),
  );

  return {
    ok: errors.length === 0,
    errors: errors.sort(),
    improved,
    summary: summarizeExceeding(sortedExceeding),
    fileCount: metricsByFile.size,
  };
}

function buildBaselineDoc(exceedingByFile) {
  const files = {};
  for (const rel of [...exceedingByFile.keys()].sort()) {
    const entry = exceedingByFile.get(rel);
    files[rel] = Object.fromEntries(
      Object.entries(entry).sort(([a], [b]) => a.localeCompare(b)),
    );
  }
  return {
    version: 1,
    description: '四维正交复杂度单向棘轮基线：只降不增，新文件与已清零指标严格受阈值硬拦截',
    limits: COMPLEXITY_LIMITS,
    summary: summarizeExceeding(files),
    files,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const updateMode = args.includes('--update') || args.includes('--write');
  const enforceRatchet = args.includes('--enforce-ratchet');
  const rootArg = args.find(arg => !arg.startsWith('--'));
  const rootDir = rootArg ? path.resolve(rootArg) : defaultRoot;
  const baselinePath = path.join(rootDir, 'scripts/complexity-baseline.json');

  if (updateMode) {
    if (existsSync(baselinePath)) {
      const check = checkComplexity({ rootDir, baselinePath });
      if (!check.ok) {
        console.error('复杂度棘轮基线仅允许收敛（只降不增），发现超标或回退：\n' + check.errors.join('\n'));
        process.exit(1);
      }
    }
    const { exceedingByFile } = collectComplexityMetrics(rootDir);
    const nextDoc = buildBaselineDoc(exceedingByFile);
    writeFileSync(baselinePath, `${JSON.stringify(nextDoc, null, 2)}\n`, 'utf8');
    console.log(
      `已更新四维复杂度棘轮基线（锁定 ${nextDoc.summary.filesWithBaseline} 个存量超标文件：${JSON.stringify(nextDoc.summary.byMetric)}）`,
    );
    process.exit(0);
  }

  const result = checkComplexity({ rootDir, baselinePath, enforceRatchet });
  if (!result.ok) {
    console.error(result.errors.join('\n'));
    process.exit(1);
  }
  const shrinkHint = result.improved.length > 0
    ? `（检测到 ${result.improved.length} 项存量复杂度已收敛，可运行 node scripts/check-complexity.mjs --update 锁定新低）`
    : '';
  console.log(
    `实测 四维复杂度单向棘轮检查通过（扫描 ${result.fileCount} 文件，存量锁定 ${result.summary.filesWithBaseline} 文件：${JSON.stringify(result.summary.byMetric)}）${shrinkHint}`,
  );
}
