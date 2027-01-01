import { execFile, execFileSync } from 'node:child_process';
import { existsSync, globSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const defaultRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));
export const DEFAULT_TOLERANCE = 0.5;

export const CORE_PACKAGES = Object.freeze([
  { name: '@miyoo/schema', dir: 'packages/schema', extraArgs: ['--import', '../../scripts/test-guard-miyoo-home.mjs'] },
  { name: '@miyoo/server', dir: 'packages/server', extraArgs: ['--import', '../../scripts/test-guard-miyoo-home.mjs'] },
  { name: '@miyoo/mcp', dir: 'packages/mcp', extraArgs: ['--import', '../../scripts/test-guard-miyoo-home.mjs'] },
  {
    name: '@miyoo/canvas',
    dir: 'packages/canvas',
    perFileGlob: 'test/**/*.test.mjs',
    extraArgs: ['--enable-source-maps', '--import', '../../scripts/test-guard-miyoo-home.mjs'],
  },
]);

function round2(value) {
  return Math.round(value * 100) / 100;
}

function createFileBucket() {
  return {
    lines: new Map(),
    branches: new Map(),
    fallbackLF: 0,
    fallbackLH: 0,
    fallbackBRF: 0,
    fallbackBRH: 0,
  };
}

function ingestLcovLine(line, bucket) {
  if (line.startsWith('DA:')) {
    const [rawLine, rawHits] = line.slice(3).split(',');
    const lineNo = Number(rawLine);
    const hits = Number(rawHits) || 0;
    if (Number.isFinite(lineNo)) {
      bucket.lines.set(lineNo, Math.max(bucket.lines.get(lineNo) ?? 0, hits));
    }
    return;
  }
  if (line.startsWith('BRDA:')) {
    const [rawLine, _rawBlock, rawBranch, rawHits] = line.slice(5).split(',');
    // block 编号在不同 esbuild 打包产物间随前置代码偏移变化，跨文件合并须按 (line, branch) 去重
    const key = `${rawLine}:${rawBranch}`;
    const hits = rawHits === '-' ? 0 : (Number(rawHits) || 0);
    bucket.branches.set(key, Math.max(bucket.branches.get(key) ?? 0, hits));
    return;
  }
  if (line.startsWith('LF:')) {
    bucket.fallbackLF = Math.max(bucket.fallbackLF, Number(line.slice(3)) || 0);
  } else if (line.startsWith('LH:')) {
    bucket.fallbackLH = Math.max(bucket.fallbackLH, Number(line.slice(3)) || 0);
  } else if (line.startsWith('BRF:')) {
    bucket.fallbackBRF = Math.max(bucket.fallbackBRF, Number(line.slice(4)) || 0);
  } else if (line.startsWith('BRH:')) {
    bucket.fallbackBRH = Math.max(bucket.fallbackBRH, Number(line.slice(4)) || 0);
  }
}

export function parseLcovSummary(lcovText, pkgDir) {
  const srcRoot = path.resolve(pkgDir, 'src') + path.sep;
  const buckets = new Map();
  let current = null;

  for (const rawLine of String(lcovText ?? '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.startsWith('SF:')) {
      const sf = line.slice(3).trim();
      const abs = path.isAbsolute(sf) ? path.resolve(sf) : path.resolve(pkgDir, sf);
      if (abs.startsWith(srcRoot)) {
        let bucket = buckets.get(abs);
        if (!bucket) {
          bucket = createFileBucket();
          buckets.set(abs, bucket);
        }
        current = bucket;
      } else {
        current = null;
      }
    } else if (line === 'end_of_record') {
      current = null;
    } else if (current) {
      ingestLcovLine(line, current);
    }
  }

  let totalLF = 0;
  let totalLH = 0;
  let totalBRF = 0;
  let totalBRH = 0;
  for (const bucket of buckets.values()) {
    if (bucket.lines.size > 0) {
      totalLF += bucket.lines.size;
      for (const hits of bucket.lines.values()) {
        if (hits > 0) totalLH += 1;
      }
    } else {
      totalLF += bucket.fallbackLF;
      totalLH += bucket.fallbackLH;
    }
    if (bucket.branches.size > 0) {
      totalBRF += bucket.branches.size;
      for (const hits of bucket.branches.values()) {
        if (hits > 0) totalBRH += 1;
      }
    } else {
      totalBRF += bucket.fallbackBRF;
      totalBRH += bucket.fallbackBRH;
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

function formatCoverageError(pkgName, error, extraLabel = '') {
  const stderrTail = String(error.stderr ?? '').trim().split(/\r?\n/).slice(-30).join('\n');
  const suffix = extraLabel ? ` [${extraLabel}]` : '';
  return new Error(
    `${pkgName}${suffix} 覆盖率采集失败（退出码 ${error.status ?? error.code ?? 'unknown'}）${stderrTail ? `：\n${stderrTail}` : ''}`,
  );
}

async function collectPerFileLcov(pkgDir, pkgSpec, env, concurrency) {
  const files = globSync(pkgSpec.perFileGlob, { cwd: pkgDir }).sort();
  const outputs = new Array(files.length);
  let cursor = 0;
  const worker = async () => {
    while (cursor < files.length) {
      const idx = cursor;
      cursor += 1;
      const testFile = files[idx];
      const args = [
        '--test',
        '--test-isolation=none',
        '--experimental-test-coverage',
        '--test-reporter=lcov',
        '--test-reporter-destination=stdout',
        '--test-reporter=spec',
        '--test-reporter-destination=stderr',
        ...pkgSpec.extraArgs,
        testFile,
      ];
      try {
        const { stdout } = await execFileAsync(process.execPath, args, {
          cwd: pkgDir,
          env,
          encoding: 'utf8',
          maxBuffer: 32 * 1024 * 1024,
        });
        outputs[idx] = stdout;
      } catch (error) {
        throw formatCoverageError(pkgSpec.name, error, testFile);
      }
    }
  };
  const workers = Array.from({ length: Math.min(concurrency, Math.max(1, files.length)) }, () => worker());
  await Promise.all(workers);
  return outputs.join('\n');
}

export async function collectPackageCoverage(rootDir, pkgSpec) {
  const pkgDir = path.join(rootDir, pkgSpec.dir);
  const concurrency = Math.max(1, Math.min(4, availableParallelism()));
  const bundleDir = mkdtempSync(path.join(tmpdir(), 'miyoo-cov-bundles-'));
  const env = { ...process.env, TEST_CANVAS_BUNDLE_DIR: bundleDir };
  let stdout = '';
  try {
    if (pkgSpec.perFileGlob) {
      stdout = await collectPerFileLcov(pkgDir, pkgSpec, env, concurrency);
    } else {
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
      try {
        stdout = execFileSync(process.execPath, args, {
          cwd: pkgDir,
          env,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 64 * 1024 * 1024,
        });
      } catch (error) {
        throw formatCoverageError(pkgSpec.name, error);
      }
    }
  } finally {
    rmSync(bundleDir, { recursive: true, force: true });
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
    measured[pkgSpec.name] = await collectPackageCoverage(rootDir, pkgSpec);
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
