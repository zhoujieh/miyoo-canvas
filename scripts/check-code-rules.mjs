import { buildSync } from 'esbuild';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { builtinModules } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countLines, walkFiles } from './fs-utils.mjs';
import {
  CROSS_PACKAGE_SUBPATH_ALLOWLIST,
  findCrossPackageAnyCasts,
  findDeadServerExportSubpaths,
  reconcileCrossPackageAnyCasts,
} from './check-code-rules-cross-pkg.mjs';

export {
  CROSS_PACKAGE_SUBPATH_ALLOWLIST,
  findCrossPackageAnyCasts,
  findDeadServerExportSubpaths,
};

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_BASELINE_REL = 'scripts/code-rules-baseline.json';
export const MAX_TEST_LINES = 800;

export const INTERNAL_PKGS = Object.freeze(['schema', 'canvas', 'server', 'mcp', 'plugin']);
export const PACKAGE_DAG_ALLOWLIST = Object.freeze({
  schema: new Set(),
  canvas: new Set(['schema']),
  server: new Set(['schema']),
  mcp: new Set(['schema', 'server']),
  plugin: new Set(['schema']),
});

const NODE_BUILTINS = new Set([
  ...builtinModules,
  ...builtinModules.map(name => `node:${name}`),
]);
const SOURCE_EXT_RE = /\.(?:mjs|js|jsx|ts|tsx)$/;
const HARDCODED_SCHEMA_VERSION_RE = /['"]?schemaVersion['"]?\s*:\s*['"]0\.\d+(?:\.\d+)?['"]/g;
const READ_SRC_CALL_RE = /\breadFile(?:Sync)?\s*\([^;\n)]*(?:src\/|\.\.\/(?:packages\/)?(?:canvas|server|mcp|plugin|schema)\/src\/|\.(?:css|jsx|tsx)\b)/;
const REGEX_ASSERT_RE = /assert\.(?:match|doesNotMatch)\s*\(|\.match\s*\(|\.test\s*\(/;
const OUTPUT_FILES_TEXT_RE = /\boutputFiles\s*\[\s*0\s*\]\s*\.\s*text\b/;
const OUTPUT_FILES_VAR_RE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*[^;\n]*\boutputFiles\s*\[\s*0\s*\]\s*\.\s*text\b/g;
const SKIP_ONLY_RE = /\b(?:test|it|describe)\s*\.\s*(?:skip|only)\s*\(/;
const EXEMPT_SOURCE_READ_BASENAMES = new Set(['design-tokens.test.mjs']);
const BARE_TAG_SELECTOR_RE = /^(?:button|a|input|span|div)$/i;
const QUERY_FOCUS_CALL_RE = /\bquerySelector(?:All)?(?:\?\.)?\s*\(\s*(['"`])([^'"`]+)\1\s*\)[^;\n]{0,40}\.focus(?:\?\.)?\s*\(/g;

function findEsbuildOutputTextMatchViolations(code, rel) {
  if (!OUTPUT_FILES_TEXT_RE.test(code)) return [];
  const clean = code.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  const targets = ['(?:[A-Za-z_$][\\w$]*\\.)?outputFiles\\s*\\[\\s*0\\s*\\]\\s*\\.\\s*text'];
  for (const m of clean.matchAll(OUTPUT_FILES_VAR_RE)) {
    targets.push(m[1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  }
  const targetGroup = `(?:${targets.join('|')})`;
  const directAssertRe = new RegExp(`assert\\.(?:match|doesNotMatch)\\s*\\(\\s*${targetGroup}\\b`);
  const methodMatchRe = new RegExp(`\\b${targetGroup}\\s*\\.\\s*(?:includes|match)\\s*\\(`);
  const regexTestVarRe = new RegExp(`\\.test\\s*\\(\\s*${targetGroup}\\s*\\)`);
  if (directAssertRe.test(clean) || methodMatchRe.test(clean) || regexTestVarRe.test(clean)) {
    return [`[行为测试] 禁止借 esbuild outputFiles[0].text 做正则或 includes 匹配绕过源码断言（仅允许 base64 动态执行/渲染）：${rel}`];
  }
  return [];
}

const SERVER_SRC_ALLOWED_ROOT_FILES = new Set(['server.mjs']);
const SERVER_SRC_ALLOWED_ROOT_DIRS = new Set(['bridge', 'domains']);
const IGNORED_OS_ENTRIES = new Set(['.DS_Store', 'Thumbs.db']);

export function findServerRootLayoutViolations(rootDir) {
  const serverSrcDir = path.join(rootDir, 'packages/server/src');
  if (!existsSync(serverSrcDir)) return [];
  const errors = [];
  for (const entry of readdirSync(serverSrcDir, { withFileTypes: true })) {
    if (IGNORED_OS_ENTRIES.has(entry.name)) continue;
    if (entry.isDirectory()) {
      if (!SERVER_SRC_ALLOWED_ROOT_DIRS.has(entry.name)) {
        errors.push(`[服务端目录收口] packages/server/src/ 禁止新增未登记顶层目录，请归入 domains/<domain>/：packages/server/src/${entry.name}/`);
      }
    } else if (!SERVER_SRC_ALLOWED_ROOT_FILES.has(entry.name)) {
      errors.push(`[服务端目录收口] packages/server/src/ 根目录除 server.mjs 外禁止平铺文件，请归入 domains/<domain>/：packages/server/src/${entry.name}`);
    }
  }
  return errors;
}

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

const DIFF_SOURCE_EXT_RE = /\.(?:css|scss|less|jsx|tsx|js|mjs|ts)$/;
const DIFF_ABS_PATH_EXT_RE = /\.(?:mjs|js|jsx|ts|tsx|css|scss|less|json|sh)$/;
const CANVAS_SRC_PREFIX = 'packages/canvas/src/';
const CANVAS_TOKEN_OR_FIXTURE_RE = /(?:^|\/)(?:tokens|theme|fixture|fixtures)(?:[.-][^/]*)?\.(?:css|mjs|js|jsx|ts|tsx)$|\/fixtures?\//i;
const ASTRYX_OVERRIDE_RE = /\.astryx-[a-zA-Z0-9_-]+/;
const FIXED_PREVIEW_PORT_RE = new RegExp('(?<![0-9])(?:' + '476' + '31|' + '476' + '32)(?![0-9])');
const FORBIDDEN_HOME_PREFIX = '/' + 'Users' + '/';
const FORBIDDEN_PRIV_TMP_PREFIX = '/' + 'private' + '/tmp/';
const BARE_HEX_COLOR_RE = /(?<![\w&/-])#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})\b/;
const BORDER_RADIUS_PX_RE = /\bborder-radius\s*:\s*(?!0(?:\.0+)?px\b)\d+(?:\.\d+)?px\b/i;
const JSX_BORDER_RADIUS_PX_RE = /\bborderRadius\s*:\s*['"](?!0(?:\.0+)?px\b)\d+(?:\.\d+)?px['"]/i;
const PROMPT_FIELD_LEAK_RE = /(?:['"`][^'"`]*\bprompt\s*:|>\s*[^<{]*\bprompt\s*:)/i;
const LONG_HASH_LEAK_RE = /(?<![0-9a-zA-Z_])[0-9a-f]{16,}(?![0-9a-zA-Z_])/i;
const PURE_COMMENT_LINE_RE = /^\s*(?:\/\/|\/\*|\*)/;

function isTestFilePath(file) {
  return /(?:^|\/)[^/]+\.test\.mjs$/.test(file);
}

/**
 * Scan unified=0 git diff text and check ONLY added (`+`) lines for incremental rules:
 * 1) `.astryx-*` private style overrides in style/frontend source
 * 2) Hardcoded preview ports 47631 / 47632 in `*.test.mjs`
 * 3) Local absolute paths (user home or private temp prefixes) in source/tests
 * 4) Bare #hex colors, hardcoded pixel border-radius, and exposed `prompt:` / long hash IDs
 *    in `packages/canvas/src/` (excluding tokens.css and explicit token/fixture files)
 */
export function checkAddedDiffRules(diffText) {
  if (!diffText || typeof diffText !== 'string') return [];
  const errors = new Set();
  let currentFile = '';
  let nextLineNo = 0;

  for (const rawLine of diffText.split(/\r?\n/)) {
    if (rawLine.startsWith('+++ ')) {
      const target = rawLine.slice(4).trim();
      currentFile = target === '/dev/null' ? '' : target.replace(/^b\//, '');
      nextLineNo = 0;
      continue;
    }
    if (rawLine.startsWith('@@ ')) {
      const hunkMatch = /\+(\d+)(?:,\d+)?\s+@@/.exec(rawLine);
      nextLineNo = hunkMatch ? Number(hunkMatch[1]) : 0;
      continue;
    }
    if (!rawLine.startsWith('+') || rawLine.startsWith('+++') || !currentFile) continue;

    const line = rawLine.slice(1);
    const loc = nextLineNo > 0 ? `${currentFile}:${nextLineNo}` : currentFile;
    if (nextLineNo > 0) nextLineNo += 1;

    const isTest = isTestFilePath(currentFile);
    const isComment = PURE_COMMENT_LINE_RE.test(line);

    // 1) `.astryx-*` private style override in style/frontend source
    if (
      !isTest
      && !isComment
      && !currentFile.startsWith('scripts/')
      && !currentFile.includes('/audit/')
      && DIFF_SOURCE_EXT_RE.test(currentFile)
      && ASTRYX_OVERRIDE_RE.test(line)
    ) {
      errors.add(`[私有样式覆盖] 禁止新增 .astryx-* 私有样式覆盖：${loc}`);
    }

    // 2) Fixed preview ports 47631 / 47632 in *.test.mjs
    if (isTest && !isComment && FIXED_PREVIEW_PORT_RE.test(line)) {
      errors.add(`[固定预览端口] 测试文件禁止新增固定预览端口 47631/47632 占用，请改用临时端口：${loc}`);
    }

    // 3) Local absolute paths in source/tests
    if (
      DIFF_ABS_PATH_EXT_RE.test(currentFile)
      && (line.includes(FORBIDDEN_HOME_PREFIX) || line.includes(FORBIDDEN_PRIV_TMP_PREFIX))
    ) {
      errors.add(`[本机绝对路径] 禁止新增本机绝对路径（用户目录或临时目录）：${loc}`);
    }

    // 4) Canvas UI source visual & internal-field rules
    if (
      currentFile.startsWith(CANVAS_SRC_PREFIX)
      && !isTest
      && !isComment
      && DIFF_SOURCE_EXT_RE.test(currentFile)
      && !CANVAS_TOKEN_OR_FIXTURE_RE.test(currentFile)
    ) {
      if (BARE_HEX_COLOR_RE.test(line)) {
        errors.add(`[画布硬编码色值] packages/canvas/src/ 禁止新增裸 #hex 色值，请改用语义 Token：${loc}`);
      }
      if (BORDER_RADIUS_PX_RE.test(line) || JSX_BORDER_RADIUS_PX_RE.test(line)) {
        errors.add(`[画布硬编码圆角] packages/canvas/src/ 禁止新增像素圆角 border-radius: Npx，请改用 var(--radius-...)：${loc}`);
      }
      if (PROMPT_FIELD_LEAK_RE.test(line)) {
        errors.add(`[内部字段裸露] UI 渲染层禁止直接裸露内部字段 prompt:：${loc}`);
      }
      if (LONG_HASH_LEAK_RE.test(line)) {
        errors.add(`[内部字段裸露] UI 渲染层禁止直接展示长哈希 ID：${loc}`);
      }
    }
  }

  return [...errors].sort();
}

export function readIncrementalDiff(rootDir = defaultRoot) {
  const chunks = [];
  for (const args of [
    ['diff', '--cached', '--unified=0', '--no-color'],
    ['diff', 'HEAD', '--unified=0', '--no-color'],
  ]) {
    const res = spawnSync('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (res.status === 0 && res.stdout) chunks.push(res.stdout);
  }
  return chunks.join('\n');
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

const NODE_ONLY_SCHEMA_SPECS = new Set([
  '@miyoo/schema',
  '@miyoo/schema/host',
  '@miyoo/schema/store',
  '@miyoo/schema/validate',
  '@miyoo/schema/validate-schema',
  '@miyoo/schema/schema-backup',
  '@miyoo/schema/cli',
]);

function isBrowserBoundaryFile(rel) {
  return rel.startsWith('packages/canvas/src/') || rel.startsWith('packages/server/src/bridge/');
}

function resolveIntraPackageTarget(rel, spec, srcFileSet) {
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(rel), spec));
  if (srcFileSet.has(base)) return base;
  for (const ext of ['.mjs', '.js', '.jsx', '.ts', '.tsx']) {
    if (srcFileSet.has(base + ext)) return base + ext;
  }
  for (const idx of ['/index.mjs', '/index.js', '/index.jsx', '/index.ts', '/index.tsx']) {
    if (srcFileSet.has(base + idx)) return base + idx;
  }
  return null;
}

export function findCircularDependencySccs(adjMap) {
  let indexCounter = 0;
  const indices = new Map();
  const lowlink = new Map();
  const stack = [];
  const onStack = new Set();
  const cycles = [];

  function strongConnect(node) {
    indices.set(node, indexCounter);
    lowlink.set(node, indexCounter);
    indexCounter += 1;
    stack.push(node);
    onStack.add(node);

    for (const neighbor of adjMap.get(node) ?? []) {
      if (!indices.has(neighbor)) {
        strongConnect(neighbor);
        lowlink.set(node, Math.min(lowlink.get(node), lowlink.get(neighbor)));
      } else if (onStack.has(neighbor)) {
        lowlink.set(node, Math.min(lowlink.get(node), indices.get(neighbor)));
      }
    }

    if (lowlink.get(node) === indices.get(node)) {
      const component = [];
      while (true) {
        const w = stack.pop();
        onStack.delete(w);
        component.push(w);
        if (w === node) break;
      }
      if (component.length >= 2) {
        cycles.push(component.sort().join(' <-> '));
      }
    }
  }

  for (const node of [...adjMap.keys()].sort()) {
    if (!indices.has(node)) strongConnect(node);
  }
  return cycles.sort();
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
      circularDeps: [],
      crossPackageAnyCasts: {},
      oversizedTests: {},
      sourceReadTests: [],
      missing: true,
    };
  }
  const raw = JSON.parse(readFileSync(baselinePath, 'utf8'));
  return {
    maxTestLines: Number.isInteger(raw.maxTestLines) && raw.maxTestLines > 0 ? raw.maxTestLines : MAX_TEST_LINES,
    deepImports: Array.isArray(raw.deepImports) ? raw.deepImports : [],
    circularDeps: Array.isArray(raw.circularDeps) ? raw.circularDeps : [],
    crossPackageAnyCasts: raw.crossPackageAnyCasts && typeof raw.crossPackageAnyCasts === 'object' && !Array.isArray(raw.crossPackageAnyCasts)
      ? raw.crossPackageAnyCasts
      : {},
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

  // 1) esbuild metafile DAG + subpath allowlist + ghost dependency + cross-package deep import + cross-package any-cast + intra-package SCC + isomorphic boundary check
  const baseDeepSet = new Set(baseline.deepImports);
  const baseCircularSet = new Set(baseline.circularDeps);
  const baseAnyCasts = baseline.crossPackageAnyCasts;
  const foundDeepImports = new Set();
  const foundCircularDeps = new Set();
  const foundAnyCastHits = new Map();
  const allSrcFiles = new Set();
  for (const pkg of INTERNAL_PKGS) {
    const allowedTargets = PACKAGE_DAG_ALLOWLIST[pkg];
    const allowedSubpaths = CROSS_PACKAGE_SUBPATH_ALLOWLIST[pkg] ?? null;
    const declaredDeps = readDeclaredDeps(rootDir, pkg);
    const pkgFiles = collectPackageSrcFiles(rootDir, pkg);
    const pkgFileSet = new Set(pkgFiles);
    const adjMap = new Map(pkgFiles.map(file => [file, new Set()]));
    for (const rel of pkgFiles) {
      allSrcFiles.add(rel);
      const code = readFileSync(path.join(rootDir, rel), 'utf8');
      if (pkg === 'canvas' && /\.[cm]?[jt]sx?$/.test(rel)) {
        errors.push(...findBareQueryFocusViolations(code, rel));
      }
      const anyHits = findCrossPackageAnyCasts(code, rel);
      if (anyHits.length > 0) {
        foundAnyCastHits.set(rel, anyHits);
      }
      let specs;
      try {
        specs = extractImportSpecifiers(code, rel);
      } catch (error) {
        errors.push(`[语法解析失败] 无法解析导入图：${rel}（${error.message}）`);
        continue;
      }
      for (const spec of specs) {
        // 1a) Relative cross-package checks (DAG hard-block + all subpaths deep-import) & intra-package adjacency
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
          } else if (spec.startsWith('.')) {
            const resolved = resolveIntraPackageTarget(rel, spec, pkgFileSet);
            if (resolved && resolved !== rel) {
              adjMap.get(rel).add(resolved);
            }
          }
          continue;
        }

        // 1b) Skip Node built-ins
        if (NODE_BUILTINS.has(spec)) continue;

        // 1b-iso) Isomorphic boundary lock for browser-side code
        if (isBrowserBoundaryFile(rel) && NODE_ONLY_SCHEMA_SPECS.has(spec)) {
          errors.push(`[同构边界] 浏览器端代码禁止导入含 Node 依赖的 @miyoo/schema 入口或子路径：${rel} -> ${spec}`);
        }

        const pkgName = parsePackageName(spec);

        // 1c) Internal @miyoo/* DAG allowlist + explicit cross-package subpath allowlist
        if (pkgName.startsWith('@miyoo/')) {
          const targetPkg = pkgName.slice('@miyoo/'.length);
          if (pkg === 'schema') {
            errors.push(`[@miyoo/schema 反向依赖] 禁止依赖其他内部包：${rel} -> ${spec}`);
          } else if (targetPkg !== pkg && !allowedTargets.has(targetPkg)) {
            errors.push(`[包依赖 DAG] @miyoo/${pkg} 不允许依赖 ${pkgName}：${rel} -> ${spec}`);
          } else if (targetPkg !== pkg && allowedSubpaths && !allowedSubpaths.has(spec)) {
            errors.push(`[跨包子路径白名单] @miyoo/${pkg} 未授权导入跨包子路径 ${spec}：${rel}`);
          }
        }

        // 1d) Ghost dependency check against packages/<pkg>/package.json
        if (declaredDeps && !declaredDeps.has(pkgName)) {
          errors.push(`[幽灵依赖] packages/${pkg}/package.json 未声明依赖 ${pkgName}：${rel} -> ${spec}`);
        }
      }
    }
    for (const cycle of findCircularDependencySccs(adjMap)) {
      foundCircularDeps.add(cycle);
    }
  }

  // 1e) Dead subpath check for packages/server/package.json#exports
  errors.push(...findDeadServerExportSubpaths(rootDir));

  // 1e-layout) Enforce packages/server/src/ root closure (only server.mjs, bridge/, domains/)
  errors.push(...findServerRootLayoutViolations(rootDir));

  // 1f) Ensure every workspace & root scripts.test invoking `node --test` loads test-guard-miyoo-home.mjs
  const guardPkgRels = new Set(['package.json', ...INTERNAL_PKGS.map(pkg => `packages/${pkg}/package.json`)]);
  const rootPkgJsonPath = path.join(rootDir, 'package.json');
  if (existsSync(rootPkgJsonPath)) {
    try {
      const rootPkgJson = JSON.parse(readFileSync(rootPkgJsonPath, 'utf8'));
      for (const ws of rootPkgJson.workspaces ?? []) {
        guardPkgRels.add(`${String(ws).replace(/\/$/, '')}/package.json`);
      }
    } catch {
      // Invalid package.json is handled elsewhere.
    }
  }
  const testGuardRe = /\bnode\s+--test\b[^\n;&|]*--import(?:=|\s+)[^\s;&|]*test-guard-miyoo-home\.mjs/;
  for (const pkgRel of [...guardPkgRels].sort()) {
    const pkgFull = path.join(rootDir, pkgRel);
    if (!existsSync(pkgFull)) continue;
    let pkgJson;
    try {
      pkgJson = JSON.parse(readFileSync(pkgFull, 'utf8'));
    } catch {
      continue;
    }
    const testScript = pkgJson?.scripts?.test;
    if (typeof testScript !== 'string') continue;
    for (const seg of testScript.split(/&&|\|\||;|\n/)) {
      if (/\bnode\s+--test\b/.test(seg) && !testGuardRe.test(seg)) {
        errors.push(`[测试隔离守卫] ${pkgRel} 的 scripts.test 调用 node --test 缺少 --import test-guard-miyoo-home.mjs`);
      }
    }
  }

  const nextDeepImports = [];
  const nextCircularDeps = [];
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

  for (const cycle of [...foundCircularDeps].sort()) {
    if (baseCircularSet.has(cycle)) {
      nextCircularDeps.push(cycle);
    } else if (update && allowNewExemption) {
      nextCircularDeps.push(cycle);
      changed = true;
    } else {
      errors.push(`[循环依赖] 禁止新增包内循环依赖：${cycle}`);
    }
  }
  for (const cycle of baseCircularSet) {
    if (!foundCircularDeps.has(cycle)) {
      if (update) changed = true;
      else errors.push(`[循环依赖] 基线循环依赖已消除，请运行 npm run check:code-rules -- --update 移出基线：${cycle}`);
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

    // 2e) Ban esbuild outputFiles[0].text regex/includes bypasses (hard block)
    if (!rel.startsWith('scripts/')) {
      errors.push(...findEsbuildOutputTextMatchViolations(text, rel));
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

  const { nextAnyCasts, changed: anyCastsChanged } = reconcileCrossPackageAnyCasts({
    foundAnyCastHits,
    baseAnyCasts,
    allSrcFiles,
    update,
    allowNewExemption,
    errors,
  });
  if (anyCastsChanged) changed = true;

  if (update && changed) {
    const payload = {
      maxTestLines: baseline.maxTestLines,
      deepImports: nextDeepImports,
      circularDeps: nextCircularDeps,
      crossPackageAnyCasts: Object.fromEntries(
        Object.entries(nextAnyCasts).sort(([a], [b]) => a.localeCompare(b)),
      ),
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
      circularDeps: nextCircularDeps.length,
      crossPackageAnyCasts: Object.keys(nextAnyCasts).length,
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
  const targetRoot = rootArg || defaultRoot;
  const result = checkCodeRules(targetRoot, { update, allowNewExemption });
  const diffErrors = checkAddedDiffRules(readIncrementalDiff(targetRoot));
  const allErrors = [...result.errors, ...diffErrors];
  if (update && result.changed) {
    console.log('已更新代码规则基线');
  }
  if (allErrors.length > 0) {
    console.error(allErrors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `实测 代码规则门禁通过（跨包深链基线 ${result.stats.deepImports} 处，循环依赖基线 ${result.stats.circularDeps} 组，超长单测基线 ${result.stats.oversizedTests} 个，源码读取正则测试基线 ${result.stats.sourceReadTests} 个，增量 diff 规则 0 违规）`,
    );
  }
}
