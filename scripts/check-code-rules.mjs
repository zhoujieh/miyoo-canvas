import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countLines, walkFiles } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_BASELINE_REL = 'scripts/code-rules-baseline.json';
export const MAX_TEST_LINES = 800;

const INTERNAL_PKGS = ['schema', 'canvas', 'server', 'mcp', 'plugin'];
const SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|tsx)$/;
const IMPORT_SPEC_RE = /(?:import|export)[^;\n]*?\bfrom\s+['"]([^'"]+)['"]|import\s*\(\s*['"]([^'"]+)['"]\s*\)|import\s+['"]([^'"]+)['"]/g;
const HARDCODED_SCHEMA_VERSION_RE = /['"]?schemaVersion['"]?\s*:\s*['"]0\.\d+(?:\.\d+)?['"]/g;
const READ_SRC_CALL_RE = /\breadFile(?:Sync)?\s*\([^;\n)]*(?:src\/|\.\.\/(?:packages\/)?(?:canvas|server|mcp|plugin|schema)\/src\/|\.(?:css|jsx|tsx)\b)/;
const REGEX_ASSERT_RE = /assert\.(?:match|doesNotMatch)\s*\(|\.match\s*\(|\.test\s*\(/;
const EXEMPT_SOURCE_READ_BASENAMES = new Set(['design-tokens.test.mjs']);

function collectPackageSrcFiles(rootDir, pkg) {
  const srcDir = path.join(rootDir, 'packages', pkg, 'src');
  if (!existsSync(srcDir)) return [];
  return walkFiles(srcDir, { skipDirs: new Set(['node_modules', 'dist']) })
    .filter(rel => SOURCE_EXT_RE.test(rel))
    .map(rel => `packages/${pkg}/src/${rel}`)
    .sort();
}

function collectTestFiles(rootDir) {
  const files = [];
  for (const pkg of INTERNAL_PKGS) {
    const testDir = path.join(rootDir, 'packages', pkg, 'test');
    if (!existsSync(testDir)) continue;
    for (const rel of walkFiles(testDir, { skipDirs: new Set(['node_modules', 'dist']) })) {
      if (rel.endsWith('.test.mjs')) files.push(`packages/${pkg}/test/${rel}`);
    }
  }
  const scriptsDir = path.join(rootDir, 'scripts');
  if (existsSync(scriptsDir)) {
    for (const rel of walkFiles(scriptsDir, { skipDirs: new Set(['node_modules', 'dist']) })) {
      if (!rel.includes('/') && rel.endsWith('.test.mjs')) files.push(`scripts/${rel}`);
    }
  }
  return files.sort();
}

function extractImportSpecifiers(code) {
  const specs = [];
  for (const m of code.matchAll(IMPORT_SPEC_RE)) {
    const spec = m[1] || m[2] || m[3];
    if (spec) specs.push(spec);
  }
  return specs;
}

function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) {
    return {
      maxTestLines: MAX_TEST_LINES,
      deepImports: [],
      oversizedTests: {},
      sourceReadTests: [],
      missing: true,
    };
  }
  const raw = JSON.parse(readFileSync(baselinePath, 'utf8'));
  return {
    maxTestLines: Number.isInteger(raw.maxTestLines) && raw.maxTestLines > 0 ? raw.maxTestLines : MAX_TEST_LINES,
    deepImports: Array.isArray(raw.deepImports) ? raw.deepImports : [],
    oversizedTests: raw.oversizedTests && typeof raw.oversizedTests === 'object' && !Array.isArray(raw.oversizedTests)
      ? raw.oversizedTests
      : {},
    sourceReadTests: Array.isArray(raw.sourceReadTests) ? raw.sourceReadTests : [],
    missing: false,
  };
}

/**
 * Scan repository code-governance rules:
 * 1) @miyoo/schema has zero reverse internal package dependencies.
 * 2) packages/<pkg>/src/ blocks new cross-package `../<pkg>/src/...` deep imports (baseline ratchet).
 * 3) Test files enforce <= 800 lines (baseline ratchet), zero hardcoded schemaVersion "0.x",
 *    and no new readFile/readFileSync regex assertions against src/ or CSS/JSX/TSX (baseline ratchet).
 */
export function checkCodeRules(
  rootDir = defaultRoot,
  { baselineRel = DEFAULT_BASELINE_REL, update = false } = {},
) {
  const baselinePath = path.join(rootDir, baselineRel);
  const baseline = readBaseline(baselinePath);
  const errors = [];

  if (baseline.missing && !update) {
    errors.push(`缺少代码规则基线文件：${baselineRel}`);
    return { errors, changed: false, stats: null };
  }

  // 1) @miyoo/schema reverse dependency check (hard block, zero baseline)
  for (const rel of collectPackageSrcFiles(rootDir, 'schema')) {
    const code = readFileSync(path.join(rootDir, rel), 'utf8');
    for (const spec of extractImportSpecifiers(code)) {
      if (spec.startsWith('@miyoo/') || /(?:^|\/)\.\.\/(?:canvas|server|mcp|plugin)(?:\/|$)/.test(spec)) {
        errors.push(`[@miyoo/schema 反向依赖] 禁止依赖其他内部包：${rel} -> ${spec}`);
      }
    }
  }

  // 2) Cross-package deep import check across packages/*/src/ (ratchet)
  const foundDeepImports = new Set();
  for (const pkg of INTERNAL_PKGS) {
    for (const rel of collectPackageSrcFiles(rootDir, pkg)) {
      const code = readFileSync(path.join(rootDir, rel), 'utf8');
      for (const spec of extractImportSpecifiers(code)) {
        const hit = /\.\.\/(schema|canvas|server|mcp|plugin)\/src(?:\/|$)/.exec(spec);
        if (hit && hit[1] !== pkg) {
          foundDeepImports.add(`${rel} -> ${spec}`);
        }
      }
    }
  }
  const baseDeepSet = new Set(baseline.deepImports);
  const nextDeepImports = [...foundDeepImports].sort();
  let changed = baseline.missing;
  for (const entry of nextDeepImports) {
    if (!baseDeepSet.has(entry) && !update) {
      errors.push(`[跨包深链] 禁止新增 ../<其他包>/src/... 引用，请改走包 exports：${entry}`);
    }
  }
  for (const entry of baseDeepSet) {
    if (!foundDeepImports.has(entry)) {
      if (update) changed = true;
      else errors.push(`[跨包深链] 基线条目已消除，请运行 npm run check:code-rules -- --update 移出基线：${entry}`);
    }
  }

  // 3) Test bloat & behavior-test guards
  const testFiles = collectTestFiles(rootDir);
  const baseOversized = baseline.oversizedTests;
  const nextOversized = {};
  const foundSourceReadTests = new Set();

  for (const rel of testFiles) {
    const text = readFileSync(path.join(rootDir, rel), 'utf8');
    const lines = countLines(text);

    // 3a) Test file line limit (ratchet)
    if (Object.hasOwn(baseOversized, rel)) {
      const baseLimit = baseOversized[rel];
      if (!Number.isInteger(baseLimit) || baseLimit <= 0) {
        errors.push(`[单测体量] 基线行数配置无效：${rel} -> ${JSON.stringify(baseLimit)}`);
      } else if (lines <= baseline.maxTestLines) {
        if (update) changed = true;
        else errors.push(`[单测体量] 基线测试文件已降至 ${baseline.maxTestLines} 行以内，请运行 npm run check:code-rules -- --update 移出基线：${rel}（当前 ${lines} 行）`);
      } else if (lines < baseLimit) {
        if (update) {
          nextOversized[rel] = lines;
          changed = true;
        } else {
          nextOversized[rel] = baseLimit;
          errors.push(`[单测体量] 基线测试文件已缩小，请运行 npm run check:code-rules -- --update 下调基线：${rel}（当前 ${lines} 行，基线 ${baseLimit} 行）`);
        }
      } else {
        nextOversized[rel] = baseLimit;
        if (lines > baseLimit) {
          errors.push(`[单测体量] 基线测试文件超限（只降不增）：${rel}（当前 ${lines} 行，基线 ${baseLimit} 行）`);
        }
      }
    } else if (lines > baseline.maxTestLines) {
      if (update) {
        nextOversized[rel] = lines;
        changed = true;
      } else {
        errors.push(`[单测体量] 新增测试文件超过 ${baseline.maxTestLines} 行上限：${rel}（${lines} 行）`);
      }
    }

    // 3b) Hardcoded schemaVersion "0.x..." (hard block)
    const versionHits = [...text.matchAll(HARDCODED_SCHEMA_VERSION_RE)];
    if (versionHits.length > 0) {
      errors.push(`[硬编码 schemaVersion] 请改用 SCHEMA_VERSION 常量：${rel}（${versionHits[0][0]}）`);
    }

    // 3c) readFile/readFileSync regex assertions against src/ or CSS/JSX/TSX (ratchet)
    if (
      !rel.startsWith('scripts/')
      && !EXEMPT_SOURCE_READ_BASENAMES.has(path.posix.basename(rel))
      && REGEX_ASSERT_RE.test(text)
      && text.split(/\r?\n/).some(line => READ_SRC_CALL_RE.test(line))
    ) {
      foundSourceReadTests.add(rel);
    }
  }

  for (const rel of Object.keys(baseOversized)) {
    if (!testFiles.includes(rel)) {
      if (update) changed = true;
      else errors.push(`[单测体量] 基线测试文件已删除，请运行 npm run check:code-rules -- --update 移出基线：${rel}`);
    }
  }

  const baseSourceReadSet = new Set(baseline.sourceReadTests);
  const nextSourceReadTests = [...foundSourceReadTests].sort();
  for (const rel of nextSourceReadTests) {
    if (!baseSourceReadSet.has(rel) && !update) {
      errors.push(`[行为测试] 禁止新增 readFile/readFileSync 正则匹配 src/ 或 CSS/JSX/TSX 文本的测试：${rel}`);
    }
  }
  for (const rel of baseSourceReadSet) {
    if (!foundSourceReadTests.has(rel)) {
      if (update) changed = true;
      else errors.push(`[行为测试] 基线文件已不再包含源码读取正则断言，请运行 npm run check:code-rules -- --update 移出基线：${rel}`);
    }
  }

  if (update && changed) {
    const payload = {
      maxTestLines: baseline.maxTestLines,
      deepImports: nextDeepImports,
      oversizedTests: Object.fromEntries(
        Object.entries(nextOversized).sort(([a], [b]) => a.localeCompare(b)),
      ),
      sourceReadTests: nextSourceReadTests,
    };
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  return {
    errors: errors.sort(),
    changed,
    stats: {
      deepImports: nextDeepImports.length,
      oversizedTests: Object.keys(nextOversized).length,
      sourceReadTests: nextSourceReadTests.length,
    },
  };
}

export function codeRuleViolations(rootDir = defaultRoot, options = {}) {
  return checkCodeRules(rootDir, options).errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const update = args.includes('--update') || args.includes('--write');
  const rootArg = args.find(arg => !arg.startsWith('--'));
  const result = checkCodeRules(rootArg || defaultRoot, { update });
  if (update && result.changed) {
    console.log('已更新代码规则基线');
  }
  if (result.errors.length > 0) {
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `实测 代码规则门禁通过（跨包深链基线 ${result.stats.deepImports} 处，超长单测基线 ${result.stats.oversizedTests} 个，源码读取正则测试基线 ${result.stats.sourceReadTests} 个）`,
    );
  }
}
