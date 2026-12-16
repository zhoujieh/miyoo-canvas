import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
export const DEFAULT_BASELINE_REL = 'scripts/file-size-baseline.json';
export const DEFAULT_MAX_LINES = 800;
export const DEFAULT_TOLERANCE = 30;

const SOURCE_EXTS = new Set(['.js', '.mjs', '.jsx', '.ts', '.tsx']);
const SKIP_DIRS = new Set([
  '.artifacts',
  '.demo',
  '.git',
  '.miyoo-local',
  'dist',
  'e2e',
  'examples',
  'node_modules',
  'test',
]);
const SKIP_REL_PREFIXES = ['packages/canvas/audit'];
const TEST_FILE_PATTERN = /\.test\.[^/]+$/;

/**
 * Count lines in a UTF-8 text file, matching `wc -l` for newline-terminated files
 * while also counting a non-empty final line without a trailing newline.
 */
export function countLines(text) {
  if (!text) return 0;
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === '') lines.pop();
  return lines.length;
}

/**
 * Walk repository source files (.js/.mjs/.jsx/.ts/.tsx), excluding build outputs,
 * tests, examples, audit scripts, and local/runtime directories.
 */
export function collectSourceFiles(rootDir = defaultRoot) {
  const results = [];
  function walk(dir, prefix = '') {
    if (!existsSync(dir)) return;
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        if (SKIP_REL_PREFIXES.some(p => rel === p || rel.startsWith(`${p}/`))) continue;
        walk(path.join(dir, entry.name), rel);
      } else if (entry.isFile()) {
        if (!SOURCE_EXTS.has(path.extname(entry.name))) continue;
        if (TEST_FILE_PATTERN.test(entry.name)) continue;
        results.push(rel);
      }
    }
  }
  walk(rootDir);
  return results.sort();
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

/**
 * Check repository source file line counts against the size ratchet baseline.
 * When `update` is true, lowers baseline entries for shrunk files and removes
 * deleted or <= maxLines files, writing the updated baseline file.
 */
export function checkFileSizes(
  rootDir = defaultRoot,
  { baselineRel = DEFAULT_BASELINE_REL, update = false } = {},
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
    const base = rawFiles[rel];
    if (!Number.isInteger(base) || base <= 0) {
      errors.push(`基线行数配置无效：${rel} -> ${JSON.stringify(base)}`);
      continue;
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
    if (lines < base) {
      if (update) {
        nextFiles[rel] = lines;
        changed = true;
      } else {
        nextFiles[rel] = base;
        errors.push(
          `基线文件已缩小，请运行 npm run check:file-size -- --update 下调基线：${rel}（当前 ${lines} 行，基线 ${base} 行）`,
        );
      }
      continue;
    }
    nextFiles[rel] = base;
    if (lines > base + tolerance) {
      errors.push(
        `基线文件超出 +${tolerance} 行容差上限：${rel}（当前 ${lines} 行，基线 ${base} 行，上限 ${base + tolerance} 行）`,
      );
    }
  }

  for (const [rel, lines] of fileCounts) {
    if (Object.hasOwn(rawFiles, rel)) continue;
    if (lines > maxLines) {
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
  const rootArg = args.find(arg => !arg.startsWith('--'));
  const result = checkFileSizes(rootArg || defaultRoot, { update });
  if (update && result.changed) {
    console.log(`已同步下调大文件体量基线（当前基线 ${result.baselineCount} 个文件）`);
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
