import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const FORBIDDEN_TEST_DIRS = new Set(['helpers', 'fixtures']);

function collectTestFiles(dir, relPrefix = '') {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist') continue;
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...collectTestFiles(full, rel));
    } else if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
      results.push(rel.replace(/\\/g, '/'));
    }
  }
  return results.sort();
}

function listSubdirs(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter(e => e.isDirectory())
    .map(e => e.name)
    .sort();
}

/**
 * 解析 package.json scripts.test 中 `node --test [pattern]` 的扫描范围。
 */
export function parseNodeTestPattern(testScript) {
  if (typeof testScript !== 'string') return { kind: 'missing', raw: '' };
  const match = /\bnode\s+--test\b(?:\s+(?:'([^']+)'|"([^"]+)"|([^\s;&|]+)))?/.exec(testScript);
  if (!match) return { kind: 'missing', raw: testScript };
  const pattern = match[1] || match[2] || match[3] || '';
  if (!pattern || pattern.startsWith('-')) return { kind: 'all', pattern: '' };
  return { kind: 'glob', pattern };
}

export function matchesTestPattern(relFromTestDir, parsed) {
  const pkgRel = `test/${relFromTestDir}`;
  if (parsed.kind === 'all') return true;
  if (parsed.kind !== 'glob') return false;
  const p = parsed.pattern.replace(/\\/g, '/');
  if (p === 'test/**/*.test.mjs') return true;
  if (p === 'test/*/*.test.mjs') return relFromTestDir.split('/').length === 2;
  if (p === 'test/*.test.mjs') return !relFromTestDir.includes('/');
  // 通用简单 glob 匹配：仅支持 ** 与 *
  const reStr = '^' + p
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*/g, '<<GLOBSTAR>>')
    .replace(/\*/g, '[^/]*')
    .replace(/<<GLOBSTAR>>/g, '.*') + '$';
  return new RegExp(reStr).test(pkgRel);
}

export function checkTestDiscovery(rootDir = defaultRoot) {
  const errors = [];
  const packagesDir = path.join(rootDir, 'packages');
  if (!existsSync(packagesDir)) return errors;

  for (const pkgName of listSubdirs(packagesDir)) {
    const pkgDir = path.join(packagesDir, pkgName);
    const pkgJsonPath = path.join(pkgDir, 'package.json');
    const testDir = path.join(pkgDir, 'test');
    if (!existsSync(pkgJsonPath) || !existsSync(testDir)) continue;

    const testFiles = collectTestFiles(testDir);
    if (testFiles.length === 0) continue;

    const pkg = JSON.parse(readFileSync(pkgJsonPath, 'utf8'));
    const parsed = parseNodeTestPattern(pkg.scripts?.test);
    if (parsed.kind === 'missing') {
      errors.push(`[test-discovery] packages/${pkgName}/package.json 的 scripts.test 未找到 node --test 命令`);
      continue;
    }

    const srcDomains = new Set(listSubdirs(path.join(pkgDir, 'src')));
    const testSubdirs = listSubdirs(testDir).filter(d => !FORBIDDEN_TEST_DIRS.has(d));
    const hasDomainDirs = testSubdirs.length > 0;

    for (const rel of testFiles) {
      const parts = rel.split('/');
      const topDir = parts.length > 1 ? parts[0] : null;

      if (topDir && FORBIDDEN_TEST_DIRS.has(topDir)) {
        errors.push(`[test-discovery] 禁止在 ${topDir}/ 下放置测试文件：packages/${pkgName}/test/${rel}`);
        continue;
      }

      if (!matchesTestPattern(rel, parsed)) {
        errors.push(`[test-discovery] 测试文件未被 scripts.test 扫描（漏跑风险）：packages/${pkgName}/test/${rel}`);
      }

      if (hasDomainDirs) {
        if (!topDir) {
          errors.push(`[test-discovery] packages/${pkgName}/test/ 已按领域分目录，不应在根目录散落测试文件：packages/${pkgName}/test/${rel}`);
        } else if (!srcDomains.has(topDir)) {
          errors.push(`[test-discovery] packages/${pkgName}/test/${topDir}/ 与 src/ 领域目录不对应：packages/${pkgName}/test/${rel}`);
        }
      }
    }
  }

  return errors;
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  const errors = checkTestDiscovery();
  if (errors.length > 0) {
    for (const err of errors) console.error(err);
    process.exit(1);
  }
  console.log('实测 测试文件发现与目录归类检查通过');
}
