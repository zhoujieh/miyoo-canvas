import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IGNORED_SYSTEM_FILES, walkFiles } from './fs-utils.mjs';
import { checkAnyRatchet } from './check-any-ratchet.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const defaultBaselinePath = path.join(defaultRoot, 'scripts/typecheck-baseline.json');

const RATCHET_PACKAGES = ['server', 'mcp', 'plugin', 'canvas'];
const JS_EXT_RE = /\.(?:mjs|js|jsx)$/;
const TS_CHECK_RE = /^\s*\/\/\s*@ts-check\b/m;

function hasTsCheckHeader(filePath) {
  const head = readFileSync(filePath, 'utf8').slice(0, 1024);
  return TS_CHECK_RE.test(head);
}

export function scanUncheckedJsFiles(rootDir = defaultRoot) {
  const unchecked = [];
  for (const pkg of RATCHET_PACKAGES) {
    const srcDir = path.join(rootDir, 'packages', pkg, 'src');
    if (!existsSync(srcDir)) continue;
    const files = walkFiles(srcDir, {
      prefix: `packages/${pkg}/src`,
      skipNames: IGNORED_SYSTEM_FILES,
      skipDirs: new Set(['dist', 'node_modules', '.git']),
    });
    for (const rel of files) {
      if (!JS_EXT_RE.test(rel)) continue;
      if (rel.endsWith('.d.ts') || rel.endsWith('.d.mts')) continue;
      const full = path.join(rootDir, rel);
      if (!hasTsCheckHeader(full)) {
        unchecked.push(rel);
      }
    }
  }
  return unchecked.sort();
}

export function checkTypecheckBaseline(rootDir = defaultRoot, baselinePath = path.join(rootDir, 'scripts/typecheck-baseline.json')) {
  const current = scanUncheckedJsFiles(rootDir);
  if (!existsSync(baselinePath)) {
    return {
      ok: false,
      current,
      added: current,
      removed: [],
      errors: [`缺少类型检查棘轮基线文件：${path.relative(rootDir, baselinePath) || baselinePath}`],
    };
  }
  const baseline = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const baselineList = Array.isArray(baseline.uncheckedFiles) ? baseline.uncheckedFiles : [];
  const baselineSet = new Set(baselineList);
  const currentSet = new Set(current);

  const added = current.filter(file => !baselineSet.has(file));
  const removed = baselineList.filter(file => !currentSet.has(file));
  const errors = added.map(file =>
    `新增未开启类型检查的 JS 文件：${file}（新文件必须顶部声明 // @ts-check 或使用 .ts/.mts/.tsx）`,
  );

  return {
    ok: errors.length === 0,
    current,
    added,
    removed,
    errors,
  };
}

export function runTscBuild(rootDir = defaultRoot, tsconfigPath = path.join(rootDir, 'tsconfig.json')) {
  const tscBin = path.join(defaultRoot, 'node_modules/typescript/bin/tsc');
  execFileSync(process.execPath, [tscBin, '-b', tsconfigPath, '--pretty', 'false'], {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: 'pipe',
  });
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const updateMode = args.includes('--update');
  const rootArg = args.find(a => !a.startsWith('--'));
  const rootDir = rootArg ? path.resolve(rootArg) : defaultRoot;
  const baselinePath = path.join(rootDir, 'scripts/typecheck-baseline.json');

  try {
    runTscBuild(rootDir);
  } catch (error) {
    const out = [error.stdout, error.stderr].filter(Boolean).join('\n').trim();
    console.error('TypeScript 类型检查失败（tsc -b）：\n' + out);
    process.exit(1);
  }

  if (updateMode) {
    const current = scanUncheckedJsFiles(rootDir);
    if (existsSync(baselinePath)) {
      const prev = JSON.parse(readFileSync(baselinePath, 'utf8'));
      const prevSet = new Set(Array.isArray(prev.uncheckedFiles) ? prev.uncheckedFiles : []);
      const added = current.filter(file => !prevSet.has(file));
      if (added.length > 0) {
        console.error('棘轮基线仅允许收敛（只减不增），以下新增文件必须开启 // @ts-check 或改用 TS：\n' + added.join('\n'));
        process.exit(1);
      }
    }
    const nextDoc = {
      version: 1,
      description: '渐进类型检查棘轮基线：仅允许减少（只减不增），新文件必须声明 // @ts-check 或使用 .ts/.mts/.tsx',
      uncheckedFiles: current,
    };
    writeFileSync(baselinePath, JSON.stringify(nextDoc, null, 2) + '\n', 'utf8');
    console.log(`已更新类型检查棘轮基线（剩余 ${current.length} 个存量未检 JS 文件）`);
    process.exit(0);
  }

  const ratchet = checkTypecheckBaseline(rootDir, baselinePath);
  if (!ratchet.ok) {
    console.error(ratchet.errors.join('\n'));
    process.exit(1);
  }
  const anyRatchet = checkAnyRatchet(rootDir);
  if (!anyRatchet.ok) {
    console.error(anyRatchet.errors.join('\n'));
    process.exit(1);
  }
  const shrinkHint = ratchet.removed.length > 0
    ? `（检测到 ${ratchet.removed.length} 个存量文件已收敛，可运行 node scripts/check-typecheck.mjs --update 锁定新低）`
    : '';
  console.log(`实测 TypeScript 类型检查与渐进棘轮通过（存量未检 JS：${ratchet.current.length} 个，存量 any：${anyRatchet.total} 处）${shrinkHint}`);
}
