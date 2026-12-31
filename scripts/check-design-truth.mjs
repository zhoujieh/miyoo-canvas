#!/usr/bin/env node
/**
 * 可移植的品牌与设计真源校验脚本（CI 与本地一致可用）。
 * 直接读取 node_modules/@zhoujieh/miyoo-design/design-truth.json，无需依赖本机 ~/.orca/shared/。
 *
 * 检查项：
 *   1. 全仓禁止出现 bannedAssetPatterns（如 *.v0.svg）命中的废弃旧资产。
 *   2. 仓内同名品牌资产（含 apps/site/public/ 与 packages/canvas/assets/ 等）SHA-256 须与 design-truth.json 一致。
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const requireFromRoot = createRequire(import.meta.url);
const defaultTruthPath = path.join(repoRoot, 'node_modules', '@zhoujieh', 'miyoo-design', 'design-truth.json');
const skipDirs = new Set(['node_modules', '.git', 'dist', '.next', 'coverage']);

export function resolveBrandTruthEntry(targetRoot = repoRoot) {
  const candidates = [
    path.join(path.resolve(targetRoot), 'node_modules', '@zhoujieh', 'miyoo-design', 'bin', 'check-brand-truth.mjs'),
  ];
  try {
    candidates.push(requireFromRoot.resolve('@zhoujieh/miyoo-design/brand-check'));
  } catch {
    // 若 createRequire 无法解析，回退到根 node_modules 物理路径检查。
  }
  candidates.push(path.join(repoRoot, 'node_modules', '@zhoujieh', 'miyoo-design', 'bin', 'check-brand-truth.mjs'));
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function globToRegex(pattern) {
  const esc = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${esc}$`, 'i');
}

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile()) out.push(full);
  }
  return out;
}

export function checkDesignTruth({ root = repoRoot, truthPath = defaultTruthPath } = {}) {
  const absRoot = path.resolve(root);
  const absTruth = path.resolve(truthPath);
  if (!fs.existsSync(absTruth)) {
    return {
      ok: false,
      checked: [],
      errors: [`MISSING_TRUTH: 未找到设计真源清单 ${path.relative(absRoot, absTruth) || absTruth}`],
    };
  }
  const truth = JSON.parse(fs.readFileSync(absTruth, 'utf8'));
  const bannedRegexes = (truth.bannedAssetPatterns ?? []).map(p => ({ p, re: globToRegex(p) }));
  const brandAssets = truth.brandAssets ?? {};
  const files = walk(absRoot);
  const errors = [];
  const checked = [];

  for (const file of files) {
    const base = path.basename(file);
    const rel = path.relative(absRoot, file).replaceAll('\\', '/');
    for (const { p, re } of bannedRegexes) {
      if (re.test(base)) {
        errors.push(`BANNED_ASSET: ${rel} 命中禁用资产模式 ${p}`);
      }
    }
    if (Object.hasOwn(brandAssets, base)) {
      const expected = brandAssets[base]?.sha256;
      const actual = sha256(file);
      if (actual !== expected) {
        errors.push(`HASH_DRIFT: ${rel} SHA-256 (${actual.slice(0, 12)}) 与 design-truth.json (${String(expected).slice(0, 12)}) 不一致`);
      } else {
        checked.push(rel);
      }
    }
  }

  return { ok: errors.length === 0, checked: checked.sort(), errors: errors.sort() };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const getArg = flag => {
    const i = args.indexOf(flag);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const targetRoot = getArg('--target') ?? repoRoot;
  const truthPath = getArg('--truth') ?? defaultTruthPath;
  const result = checkDesignTruth({
    root: targetRoot,
    truthPath,
  });
  const errors = [...result.errors];

  const siteDir = path.join(targetRoot, 'apps', 'site');
  if (fs.existsSync(siteDir)) {
    const brandCheckEntry = getArg('--brand-checker') ?? resolveBrandTruthEntry(targetRoot);
    if (!brandCheckEntry || !fs.existsSync(brandCheckEntry)) {
      errors.push('MISSING_BRAND_CHECKER: 未找到 @zhoujieh/miyoo-design/bin/check-brand-truth.mjs，严禁静默跳过跨仓品牌门禁');
    } else {
      const { checkBrandTruth } = await import(pathToFileURL(brandCheckEntry).href);
      const brandResult = checkBrandTruth({
        targetDir: siteDir,
        truthPath: fs.existsSync(truthPath) ? truthPath : undefined,
        verifyHashes: true,
      });
      if (!brandResult.ok) {
        for (const v of brandResult.violations ?? []) {
          const loc = v.file ? (v.line ? `${v.file}:${v.line}` : v.file) : 'apps/site';
          errors.push(`BRAND_TRUTH(${v.rule ?? 'CHECK'}): ${loc}: ${v.message}`);
        }
      }
    }
  }

  if (errors.length > 0) {
    console.error(`[design-truth] 失败（${errors.length} 项）：`);
    for (const err of errors) console.error('  -', err);
    process.exitCode = 1;
  } else {
    console.log(`[design-truth] 实测通过：0 禁用资产，${result.checked.length} 项品牌资产哈希一致，apps/site 跨仓品牌门禁通过`);
  }
}
