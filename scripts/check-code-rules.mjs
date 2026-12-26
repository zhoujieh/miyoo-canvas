import { buildSync } from 'esbuild';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countLines, walkFiles } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_BASELINE_REL = 'scripts/code-rules-baseline.json';
export const MAX_TEST_LINES = 800;

export const INTERNAL_PKGS = Object.freeze(['schema', 'canvas', 'server', 'mcp', 'plugin']);
export const PACKAGE_DAG_ALLOWLIST = Object.freeze({
  schema: new Set(),
  canvas: new Set(['schema']),
  server: new Set(['schema']),
  mcp: new Set(['schema', 'server']),
  plugin: new Set(['schema', 'server']),
});

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(name => `node:${name}`),
]);
const SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|tsx)$/;
const HARDCODED_SCHEMA_VERSION_RE = /['"]?schemaVersion['"]?\s*:\s*['"]0\.\d+(?:\.\d+)?['"]/g;
const READ_SRC_CALL_RE = /\breadFile(?:Sync)?\s*\([^;\n)]*(?:src\/|\.\.\/(?:packages\/)?(?:canvas|server|mcp|plugin|schema)\/src\/|\.(?:css|jsx|tsx)\b)/;
const REGEX_ASSERT_RE = /assert\.(?:match|doesNotMatch)\s*\(|\.match\s*\(|\.test\s*\(/;
const SKIP_ONLY_RE = /\b(?:test|it|describe)\s*\.\s*(?:skip|only)\s*\(/;
const EXEMPT_SOURCE_READ_BASENAMES = new Set(['design-tokens.test.mjs']);
const BARE_TAG_SELECTOR_RE = /^(?:button|a|input|span|div)$/i;
const QUERY_FOCUS_CALL_RE = /\bquerySelector(?:All)?(?:\?\.)?\s*\(\s*(['"`])([^'"`]+)\1\s*\)[^;\n]{0,40}\.focus(?:\?\.)?\s*\(/g;

export function findBareQueryFocusViolations(code, rel) {
  const clean = code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  const found = [];
  for (const match of clean.matchAll(QUERY_FOCUS_CALL_RE)) {
    const rawSel = match[2];
    const parts = rawSel.split(',').map(p => p.trim()).filter(Boolean);
    if (parts.some(p => BARE_TAG_SELECTOR_RE.test(p))) {
      found.push(`[J1 精确聚焦] 禁止 querySelector(...).focus() 使用裸标签或逗号回退到裸标签：${rel} -> "${rawSel}"`);
    }
  }
  return found;
}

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

function extractImportSpecifiers(code, rel) {
  const loader = rel.endsWith('.tsx')
    ? 'tsx'
    : /\.([cm]?ts)$/.test(rel)
      ? 'ts'
      : rel.endsWith('.jsx')
        ? 'jsx'
        : 'js';
  const { metafile } = buildSync({
    stdin: { contents: code, loader, sourcefile: rel },
    bundle: true,
    format: 'esm',
    external: ['*'],
    write: false,
    metafile: true,
    logLevel: 'silent',
    treeShaking: false,
    tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
  });
  const specs = Object.values(metafile.inputs).flatMap(input => input.imports.map(item => item.path));
  if (loader === 'ts' || loader === 'tsx') {
    const stripped = code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
    for (const [, spec] of stripped.matchAll(/\b(?:import|export)\s+type\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g)) {
      specs.push(spec);
    }
  }
  return specs;
}

function resolveRelativeTargetPkg(rel, spec) {
  const normalized = spec.startsWith('.')
    ? path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec))
    : path.posix.normalize(spec);
  const match = /(?:^|\/)packages\/(schema|canvas|server|mcp|plugin)(?:\/|$)/.exec(normalized);
  return match ? match[1] : null;
}

function parsePackageName(spec) {
  if (spec.startsWith('@')) {
    const parts = spec.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : spec;
  }
  return spec.split('/')[0];
}

function stripCommentsAndStrings(code) {
  return code.replace(
    /\/\*[\s\S]*?\*\/|\/\/[^\n]*|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`/g,
    ' ',
  );
}

function readDeclaredDeps(rootDir, pkg) {
  const pkgJsonPath = path.join(rootDir, 'packages', pkg, 'package.json');
  if (!existsSync(pkgJsonPath)) return null;
  const raw = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
  return new Set([
    ...Object.keys(raw.dependencies ?? {}),
    ...Object.keys(raw.peerDependencies ?? {}),
  ]);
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
 * 1) esbuild metafile extraction across all 5 internal packages:
 *    - Enforces explicit 5-package DAG allowlist (hard block)
 *    - Enforces declared dependencies / peerDependencies (no ghost dependencies)
 *    - Blocks new cross-package `../<pkg>/src/...` deep imports (one-way ratchet)
 * 2) Test governance:
 *    - Hard-blocks test.skip / test.only / it.skip / it.only / describe.skip / describe.only
 *    - Enforces <= 800 lines (one-way ratchet), zero hardcoded schemaVersion "0.x",
 *      and no new readFile/readFileSync regex assertions against src/ or CSS/JSX/TSX
 * 3) One-way ratchet:
 *    - `--update` / `--write` only lowers limits or removes cleared entries;
 *      adding new baseline entries requires explicit `--allow-new-exemption`.
 */
export function checkCodeRules(
  rootDir = defaultRoot,
  { baselineRel = DEFAULT_BASELINE_REL, update = false, allowNewExemption = false } = {},
) {
  const baselinePath = path.join(rootDir, baselineRel);
  const baseline = readBaseline(baselinePath);
  const errors = [];

  if (baseline.missing && !update) {
    errors.push(`缺少代码规则基线文件：${baselineRel}`);
    return { errors, changed: false, stats: null };
  }

  // 1) esbuild metafile DAG + ghost dependency + cross-package deep import check
  const baseDeepSet = new Set(baseline.deepImports);
  const foundDeepImports = new Set();
  for (const pkg of INTERNAL_PKGS) {
    const allowedTargets = PACKAGE_DAG_ALLOWLIST[pkg];
    const declaredDeps = readDeclaredDeps(rootDir, pkg);
    for (const rel of collectPackageSrcFiles(rootDir, pkg)) {
      const code = readFileSync(path.join(rootDir, rel), 'utf8');
      if (pkg === 'canvas' && /\.[cm]?[jt]sx?$/.test(rel)) {
        errors.push(...findBareQueryFocusViolations(code, rel));
      }
      let specs;
      try {
        specs = extractImportSpecifiers(code, rel);
      } catch (error) {
        errors.push(`[语法解析失败] 无法解析导入图：${rel}（${error.message}）`);
        continue;
      }
      for (const spec of specs) {
        // 1a) Relative cross-package checks (DAG hard-block + all subpaths deep-import)
        if (spec.startsWith('.') || spec.startsWith('/')) {
          const targetPkg = resolveRelativeTargetPkg(rel, spec);
          if (targetPkg && targetPkg !== pkg) {
            const entry = `${rel} -> ${spec}`;
            if (pkg === 'schema') {
              errors.push(`[@miyoo/schema 反向依赖] 禁止依赖其他内部包：${entry}`);
            } else if (!allowedTargets.has(targetPkg) && !baseDeepSet.has(entry)) {
              errors.push(`[包依赖 DAG] @miyoo/${pkg} 不允许依赖 @miyoo/${targetPkg}：${entry}`);
            }
            foundDeepImports.add(entry);
          }
          continue;
        }

        // 1b) Skip Node built-ins
        if (NODE_BUILTINS.has(spec)) continue;

        const pkgName = parsePackageName(spec);

        // 1c) Internal @miyoo/* DAG allowlist
        if (pkgName.startsWith('@miyoo/')) {
          const targetPkg = pkgName.slice('@miyoo/'.length);
          if (pkg === 'schema') {
            errors.push(`[@miyoo/schema 反向依赖] 禁止依赖其他内部包：${rel} -> ${spec}`);
          } else if (targetPkg !== pkg && !allowedTargets.has(targetPkg)) {
            errors.push(`[包依赖 DAG] @miyoo/${pkg} 不允许依赖 ${pkgName}：${rel} -> ${spec}`);
          }
        }

        // 1d) Ghost dependency check against packages/<pkg>/package.json
        if (declaredDeps && !declaredDeps.has(pkgName)) {
          errors.push(`[幽灵依赖] packages/${pkg}/package.json 未声明依赖 ${pkgName}：${rel} -> ${spec}`);
        }
      }
    }
  }

  const nextDeepImports = [];
  let changed = baseline.missing;

  for (const entry of [...foundDeepImports].sort()) {
    if (baseDeepSet.has(entry)) {
      nextDeepImports.push(entry);
    } else if (update && allowNewExemption) {
      nextDeepImports.push(entry);
      changed = true;
    } else {
      errors.push(`[跨包深链] 禁止新增相对路径跨包引用，请改走包 exports：${entry}`);
    }
  }
  for (const entry of baseDeepSet) {
    if (!foundDeepImports.has(entry)) {
      if (update) changed = true;
      else errors.push(`[跨包深链] 基线条目已消除，请运行 npm run check:code-rules -- --update 移出基线：${entry}`);
    }
  }

  // 2) Test bloat, skip/only & behavior-test guards
  const testFiles = collectTestFiles(rootDir);
  const baseOversized = baseline.oversizedTests;
  const nextOversized = {};
  const foundSourceReadTests = new Set();

  for (const rel of testFiles) {
    const text = readFileSync(path.join(rootDir, rel), 'utf8');
    const lines = countLines(text);

    // 2a) Test file line limit (one-way ratchet)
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
      if (update && allowNewExemption) {
        nextOversized[rel] = lines;
        changed = true;
      } else {
        errors.push(`[单测体量] 新增测试文件超过 ${baseline.maxTestLines} 行上限：${rel}（${lines} 行）`);
      }
    }

    // 2b) Hardcoded schemaVersion "0.x..." (hard block)
    const versionHits = [...text.matchAll(HARDCODED_SCHEMA_VERSION_RE)];
    if (versionHits.length > 0) {
      errors.push(`[硬编码 schemaVersion] 请改用 SCHEMA_VERSION 常量：${rel}（${versionHits[0][0]}）`);
    }

    // 2c) Ban test.skip / test.only / it.skip / it.only / describe.skip / describe.only (hard block)
    const skipOnlyHit = SKIP_ONLY_RE.exec(stripCommentsAndStrings(text));
    if (skipOnlyHit) {
      errors.push(`[禁用 skip/only] 测试文件禁止提交 ${skipOnlyHit[0].replace(/\s+/g, '')}：${rel}`);
    }

    // 2d) readFile/readFileSync regex assertions against src/ or CSS/JSX/TSX (one-way ratchet)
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
  const nextSourceReadTests = [];
  for (const rel of [...foundSourceReadTests].sort()) {
    if (baseSourceReadSet.has(rel)) {
      nextSourceReadTests.push(rel);
    } else if (update && allowNewExemption) {
      nextSourceReadTests.push(rel);
      changed = true;
    } else {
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
  const allowNewExemption = args.includes('--allow-new-exemption');
  const rootArg = args.find(arg => !arg.startsWith('--'));
  const result = checkCodeRules(rootArg || defaultRoot, { update, allowNewExemption });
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
