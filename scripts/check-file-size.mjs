import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countLines, walkFiles } from './fs-utils.mjs';

export { countLines };

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_BASELINE_REL = 'scripts/file-size-baseline.json';
export const DEFAULT_MAX_LINES = 800;
export const DEFAULT_TOLERANCE = 0;
export const EXEMPT_MAX_LINES = 1200;
export const EXEMPT_REASON_RE = /状态机|协议表|纯数据映射/;

const SOURCE_EXTS = new Set(['.js', '.mjs', '.jsx', '.ts', '.tsx']);
const SKIP_DIRS = new Set([
  '.artifacts',
  '.demo',
  '.git',
  '.miyoo-local',
  'dist',
  'examples',
  'node_modules',
  'test',
]);
const SKIP_REL_PREFIXES = ['packages/canvas/audit'];
const TEST_FILE_PATTERN = /\.test\.[^/]+$/;

export function collectSourceFiles(rootDir = defaultRoot) {
  return walkFiles(rootDir, {
    skipNames: null,
    skipDirs: SKIP_DIRS,
    skipRelPrefixes: SKIP_REL_PREFIXES,
  }).filter(rel => {
    const base = path.posix.basename(rel);
    return SOURCE_EXTS.has(path.extname(base)) && !TEST_FILE_PATTERN.test(base);
  }).sort();
}

function parseBaselineEntry(raw) {
  if (Number.isInteger(raw) && raw > 0) {
    return { lines: raw, exemptReason: null, isExempt: false };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const lines = raw.lines;
    const exemptReason = typeof raw.exemptReason === 'string' ? raw.exemptReason.trim() : '';
    if (Number.isInteger(lines) && lines > 0) {
      return { lines, exemptReason, isExempt: true };
    }
  }
  return null;
}

function readBaseline(baselinePath) {
  if (!existsSync(baselinePath)) {
    return {
      maxLines: DEFAULT_MAX_LINES,
      tolerance: DEFAULT_TOLERANCE,
      files: {},
      missing: true,
    };
  }
  const raw = JSON.parse(readFileSync(baselinePath, 'utf8'));
  const maxLines = Number.isInteger(raw.maxLines) && raw.maxLines > 0 ? raw.maxLines : DEFAULT_MAX_LINES;
  const tolerance = Number.isInteger(raw.tolerance) && raw.tolerance >= 0 ? raw.tolerance : DEFAULT_TOLERANCE;
  const files = raw.files && typeof raw.files === 'object' && !Array.isArray(raw.files) ? raw.files : {};
  return { maxLines, tolerance, files, missing: false };
}

function formatEntry(lines, exemptReason) {
  return exemptReason ? { lines, exemptReason } : lines;
}

/**
 * Check repository source file line counts against the one-way size ratchet baseline.
 * - Normal `update: true` only lowers baseline entries or removes cleared/deleted entries;
 *   it never raises existing limits and never adds new keys.
 * - Adding a new exemption requires `allowNewExemption: true` with a valid `exemptReason`
 *   (状态机 / 协议表 / 纯数据映射) and `lines <= EXEMPT_MAX_LINES (1200)`.
 */
export function checkFileSizes(
  rootDir = defaultRoot,
  {
    baselineRel = DEFAULT_BASELINE_REL,
    update = false,
    allowNewExemption = false,
    exemptReason = '',
  } = {},
) {
  const baselinePath = path.join(rootDir, baselineRel);
  const { maxLines, tolerance, files: rawFiles, missing } = readBaseline(baselinePath);
  const errors = [];

  if (missing && !update) {
    errors.push(`缺少大文件体量基线文件：${baselineRel}`);
    return { errors, changed: false, fileCounts: new Map(), baselineCount: 0, maxLines, tolerance };
  }

  const sourceFiles = collectSourceFiles(rootDir);
  const fileCounts = new Map();
  for (const rel of sourceFiles) {
    const text = readFileSync(path.join(rootDir, rel), 'utf8');
    fileCounts.set(rel, countLines(text));
  }

  const nextFiles = {};
  let changed = missing;

  for (const rel of Object.keys(rawFiles).sort()) {
    const parsed = parseBaselineEntry(rawFiles[rel]);
    if (!parsed) {
      errors.push(`基线行数配置无效：${rel} -> ${JSON.stringify(rawFiles[rel])}`);
      continue;
    }
    const { lines: base, exemptReason: entryReason, isExempt } = parsed;
    if (isExempt) {
      if (!EXEMPT_REASON_RE.test(entryReason)) {
        errors.push(`豁免条目 exemptReason 仅限状态机/协议表/纯数据映射：${rel}（当前：${JSON.stringify(entryReason)}）`);
      }
      if (base > EXEMPT_MAX_LINES) {
        errors.push(`豁免条目基线超出 ${EXEMPT_MAX_LINES} 行硬上限：${rel}（基线 ${base} 行）`);
      }
    }

    const lines = fileCounts.get(rel);
    if (lines === undefined) {
      if (update) {
        changed = true;
      } else {
        errors.push(`基线文件已删除或移出扫描范围，请运行 npm run check:file-size -- --update 同步移出基线：${rel}`);
      }
      continue;
    }
    if (lines <= maxLines) {
      if (update) {
        changed = true;
      } else {
        errors.push(
          `基线文件已降至 ${maxLines} 行以内，请运行 npm run check:file-size -- --update 移出基线：${rel}（当前 ${lines} 行，基线 ${base} 行）`,
        );
      }
      continue;
    }
    if (isExempt && lines > EXEMPT_MAX_LINES) {
      nextFiles[rel] = formatEntry(base, entryReason);
      errors.push(`豁免文件超出 ${EXEMPT_MAX_LINES} 行硬上限：${rel}（当前 ${lines} 行，上限 ${EXEMPT_MAX_LINES} 行）`);
      continue;
    }
    if (lines < base) {
      if (update) {
        nextFiles[rel] = formatEntry(lines, entryReason);
        changed = true;
      } else {
        nextFiles[rel] = formatEntry(base, entryReason);
        errors.push(
          `基线文件已缩小，请运行 npm run check:file-size -- --update 下调基线：${rel}（当前 ${lines} 行，基线 ${base} 行）`,
        );
      }
      continue;
    }
    nextFiles[rel] = formatEntry(base, entryReason);
    if (lines > base + tolerance) {
      errors.push(
        `基线文件超出 +${tolerance} 行容差上限（只降不增）：${rel}（当前 ${lines} 行，基线 ${base} 行，上限 ${base + tolerance} 行）`,
      );
    }
  }

  const trimmedReason = typeof exemptReason === 'string' ? exemptReason.trim() : '';
  for (const [rel, lines] of fileCounts) {
    if (Object.hasOwn(rawFiles, rel)) continue;
    if (lines <= maxLines) continue;
    if (update && allowNewExemption) {
      if (!EXEMPT_REASON_RE.test(trimmedReason)) {
        errors.push(`新增豁免必须提供有效 exemptReason（限状态机/协议表/纯数据映射）：${rel}`);
      } else if (lines > EXEMPT_MAX_LINES) {
        errors.push(`新增豁免文件超出 ${EXEMPT_MAX_LINES} 行硬上限：${rel}（${lines} 行）`);
      } else {
        nextFiles[rel] = { lines, exemptReason: trimmedReason };
        changed = true;
      }
    } else {
      errors.push(`未登记源码文件超过 ${maxLines} 行上限：${rel}（${lines} 行）`);
    }
  }

  if (update && changed) {
    const sortedFiles = Object.fromEntries(
      Object.entries(nextFiles).sort(([a], [b]) => a.localeCompare(b)),
    );
    const payload = { maxLines, tolerance, files: sortedFiles };
    writeFileSync(baselinePath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
  }

  return {
    errors: errors.sort(),
    changed,
    fileCounts,
    baselineCount: Object.keys(nextFiles).length,
    maxLines,
    tolerance,
  };
}

/**
 * Return only the list of ratchet violation messages for test/lint integration.
 */
export function fileSizeViolations(rootDir = defaultRoot, options = {}) {
  return checkFileSizes(rootDir, options).errors;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const update = args.includes('--update') || args.includes('--write');
  const allowNewExemption = args.includes('--allow-new-exemption');
  let exemptReason = '';
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--exempt-reason' && args[i + 1]) {
      exemptReason = args[i + 1];
      i += 1;
    } else if (args[i].startsWith('--exempt-reason=')) {
      exemptReason = args[i].slice('--exempt-reason='.length);
    }
  }
  const rootArg = args.find((arg, idx) => !arg.startsWith('--') && args[idx - 1] !== '--exempt-reason');
  const result = checkFileSizes(rootArg || defaultRoot, { update, allowNewExemption, exemptReason });
  if (update && result.changed) {
    console.log(`已同步更新大文件体量基线（当前基线 ${result.baselineCount} 个文件）`);
  }
  if (result.errors.length) {
    console.error(result.errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log(
      `实测 大文件体量棘轮检查通过（基线 ${result.baselineCount} 个文件，上限 ${result.maxLines} 行，容差 +${result.tolerance} 行）`,
    );
  }
}
