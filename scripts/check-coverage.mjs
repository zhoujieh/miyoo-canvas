import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_TOLERANCE = 0.5;

export const CORE_PACKAGES = Object.freeze([
  { name: '@miyoo/schema', dir: 'packages/schema', extraArgs: ['--import', '../../scripts/test-guard-miyoo-home.mjs'] },
  { name: '@miyoo/server', dir: 'packages/server', extraArgs: ['--import', '../../scripts/test-guard-miyoo-home.mjs'] },
  { name: '@miyoo/mcp', dir: 'packages/mcp', extraArgs: ['--import', '../../scripts/test-guard-miyoo-home.mjs'] },
  {
    name: '@miyoo/canvas',
    dir: 'packages/canvas',
    extraArgs: ['--enable-source-maps', '--import', '../../scripts/test-guard-miyoo-home.mjs', 'test/**/*.test.mjs'],
  },
]);

function round2(value) {
  return Math.round(value * 100) / 100;
}

export function parseLcovSummary(lcovText, pkgDir) {
  const srcRoot = path.resolve(pkgDir, 'src') + path.sep;
  let totalLF = 0;
  let totalLH = 0;
  let totalBRF = 0;
  let totalBRH = 0;
  let active = false;

  for (const rawLine of String(lcovText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('SF:')) {
      const sf = line.slice(3).trim();
      const abs = path.isAbsolute(sf) ? path.resolve(sf) : path.resolve(pkgDir, sf);
      active = abs.startsWith(srcRoot);
    } else if (line === 'end_of_record') {
      active = false;
    } else if (!active) {
      continue;
    } else if (line.startsWith('LF:')) {
      totalLF += Number(line.slice(3)) || 0;
    } else if (line.startsWith('LH:')) {
      totalLH += Number(line.slice(3)) || 0;
    } else if (line.startsWith('BRF:')) {
      totalBRF += Number(line.slice(4)) || 0;
    } else if (line.startsWith('BRH:')) {
      totalBRH += Number(line.slice(4)) || 0;
    }
  }

  return {
    lines: totalLF > 0 ? round2((totalLH / totalLF) * 100) : 0,
    branches: totalBRF > 0 ? round2((totalBRH / totalBRF) * 100) : 0,
    linesHit: totalLH,
    linesFound: totalLF,
    branchesHit: totalBRH,
    branchesFound: totalBRF,
  };
}

export function collectPackageCoverage(rootDir, pkgSpec) {
  const pkgDir = path.join(rootDir, pkgSpec.dir);
  const concurrency = Math.max(1, Math.min(4, availableParallelism()));
  const args = [
    '--test',
    `--test-concurrency=${concurrency}`,
    '--experimental-test-coverage',
    '--test-reporter=lcov',
    '--test-reporter-destination=stdout',
    '--test-reporter=spec',
    '--test-reporter-destination=stderr',
    ...pkgSpec.extraArgs,
  ];
  let stdout = '';
  try {
    stdout = execFileSync(process.execPath, args, {
      cwd: pkgDir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 64 * 1024 * 1024,
    });
  } catch (error) {
    const stderrTail = String(error.stderr ?? '').trim().split(/\r?\n/).slice(-30).join('\n');
    throw new Error(`${pkgSpec.name} 覆盖率采集失败（退出码 ${error.status ?? 'unknown'}）${stderrTail ? `：\n${stderrTail}` : ''}`);
  }
  return parseLcovSummary(stdout, pkgDir);
}

export function compareCoverage(currentByPkg, baselineDoc, tolerance = DEFAULT_TOLERANCE) {
  const errors = [];
  const tol = Number.isFinite(baselineDoc?.tolerance) ? baselineDoc.tolerance : tolerance;
  const expectedPkgs = baselineDoc?.packages ?? {};

  for (const [pkgName, expected] of Object.entries(expectedPkgs)) {
    const actual = currentByPkg[pkgName];
    if (!actual) {
      errors.push(`[覆盖率防跌] 缺少包 ${pkgName} 的实测覆盖率数据`);
      continue;
    }
    if (actual.lines + tol < expected.lines) {
      errors.push(
        `[覆盖率防跌] ${pkgName} 行覆盖率跌破基线：当前 ${actual.lines.toFixed(2)}% < 基线 ${expected.lines.toFixed(2)}% - 容差 ${tol}%`,
      );
    }
    if (actual.branches + tol < expected.branches) {
      errors.push(
        `[覆盖率防跌] ${pkgName} 分支覆盖率跌破基线：当前 ${actual.branches.toFixed(2)}% < 基线 ${expected.branches.toFixed(2)}% - 容差 ${tol}%`,
      );
    }
  }

  return { ok: errors.length === 0, errors, tolerance: tol };
}

export function mergeCoverageBaseline(prevDoc, currentByPkg) {
  const prevPkgs = prevDoc?.packages ?? {};
  const nextPkgs = {};
  for (const [pkgName, cur] of Object.entries(currentByPkg)) {
    const prev = prevPkgs[pkgName];
    nextPkgs[pkgName] = {
      lines: prev ? Math.max(prev.lines, cur.lines) : cur.lines,
      branches: prev ? Math.max(prev.branches, cur.branches) : cur.branches,
    };
  }
  return {
    version: 1,
    tolerance: DEFAULT_TOLERANCE,
    description: '核心包覆盖率防跌基线（行/分支覆盖率，0.5% 容差，只升不降）',
    packages: nextPkgs,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const updateMode = args.includes('--update');
  const rootArg = args.find(a => !a.startsWith('--'));
  const rootDir = rootArg ? path.resolve(rootArg) : defaultRoot;
  const baselinePath = path.join(rootDir, 'scripts/coverage-baseline.json');

  const measured = {};
  for (const pkgSpec of CORE_PACKAGES) {
    measured[pkgSpec.name] = collectPackageCoverage(rootDir, pkgSpec);
  }

  if (updateMode) {
    const prevDoc = existsSync(baselinePath) ? JSON.parse(readFileSync(baselinePath, 'utf8')) : null;
    const nextDoc = mergeCoverageBaseline(prevDoc, measured);
    writeFileSync(baselinePath, JSON.stringify(nextDoc, null, 2) + '\n', 'utf8');
    console.log('已更新覆盖率防跌基线：');
    for (const [name, stats] of Object.entries(nextDoc.packages)) {
      console.log(`  - ${name}: lines ${stats.lines.toFixed(2)}%, branches ${stats.branches.toFixed(2)}%`);
    }
    process.exit(0);
  }

  if (!existsSync(baselinePath)) {
    console.error(`缺少覆盖率基线文件：${path.relative(rootDir, baselinePath) || baselinePath}`);
    process.exit(1);
  }

  const baselineDoc = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const result = compareCoverage(measured, baselineDoc);
  if (!result.ok) {
    console.error(result.errors.join('\n'));
    process.exit(1);
  }
  const summary = Object.entries(measured)
    .map(([name, s]) => `${name}(L:${s.lines.toFixed(2)}%/B:${s.branches.toFixed(2)}%)`)
    .join('，');
  console.log(`实测 核心包覆盖率防跌门禁通过（容差 ±${result.tolerance}%）：${summary}`);
}
