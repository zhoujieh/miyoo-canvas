#!/usr/bin/env node
/**
 * 官网（apps/site）与根仓版本 / CHANGELOG.md / 中文句末禁「。」一致性门禁。
 * 复用 @zhoujieh/miyoo-design/site 的 checkSiteChangelogSync 校验规则。
 */
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));
const requireFromRoot = createRequire(import.meta.url);

/**
 * 将 `## v0.16.1 (2026-12-28)` 归一化为 `## [0.16.1] - 2026-12-28`，
 * 以便复用 @zhoujieh/miyoo-design/site 的 parseChangelogMarkdown / checkSiteChangelogSync。
 */
export function normalizeChangelogHeadings(markdown) {
  return String(markdown).replace(
    /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[^\s\]]+)?)\]?\s*\((\d{4}-\d{2}-\d{2})\)\s*$/gm,
    '## [$1] - $2',
  );
}

async function loadSyncChecker(rootDir, overrideEntry) {
  const candidates = [];
  if (overrideEntry !== undefined) {
    candidates.push(overrideEntry);
  } else {
    candidates.push(
      path.join(rootDir, 'node_modules', '@zhoujieh', 'miyoo-design', 'dist', 'site', 'changelog.js'),
    );
    try {
      const truthFile = requireFromRoot.resolve('@zhoujieh/miyoo-design/design-truth.json');
      candidates.push(path.join(path.dirname(truthFile), 'dist', 'site', 'changelog.js'));
    } catch {
      // 回退到根仓 node_modules 物理路径检查，缺失时直接红灯。
    }
    candidates.push(
      path.join(repoRoot, 'node_modules', '@zhoujieh', 'miyoo-design', 'dist', 'site', 'changelog.js'),
    );
  }
  for (const pkgEntry of candidates) {
    if (!pkgEntry || !fs.existsSync(pkgEntry)) continue;
    const mod = await import(pathToFileURL(pkgEntry).href);
    if (typeof mod.checkSiteChangelogSync === 'function') {
      return mod.checkSiteChangelogSync;
    }
  }
  return null;
}

function extractTopChangelogSection(markdown) {
  const match = /^##\s+/m.exec(markdown);
  if (!match) return '';
  const rest = markdown.slice(match.index);
  const nextHeading = /^##\s+/m.exec(rest.slice(match[0].length));
  return nextHeading ? rest.slice(0, match[0].length + nextHeading.index) : rest;
}

function findTrailingZhPeriodsInTopSection(markdown) {
  const section = extractTopChangelogSection(markdown);
  const hits = [];
  for (const line of section.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('-')) continue;
    if (/。$/.test(trimmed)) {
      hits.push(trimmed);
    }
  }
  return hits;
}

export async function checkSiteSync({ root = repoRoot, expectedVersion, checkerEntry } = {}) {
  const absRoot = path.resolve(root);
  const pkgPath = path.join(absRoot, 'package.json');
  const changelogPath = path.join(absRoot, 'CHANGELOG.md');
  const sitePkgPath = path.join(absRoot, 'apps', 'site', 'package.json');
  const siteDataPath = path.join(absRoot, 'apps', 'site', 'src', 'data', 'siteData.ts');
  const siteChangelogDataPath = path.join(absRoot, 'apps', 'site', 'src', 'data', 'changelogData.ts');

  const errors = [];
  if (!fs.existsSync(pkgPath)) {
    return { ok: false, errors: ['MISSING_FILE: 缺少根目录 package.json'] };
  }
  if (!fs.existsSync(changelogPath)) {
    return { ok: false, errors: ['MISSING_FILE: 缺少根目录 CHANGELOG.md'] };
  }

  const rootPkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  const pkgVersion = expectedVersion ?? rootPkg.version;
  const changelogMarkdown = fs.readFileSync(changelogPath, 'utf8');

  let sitePkgVersion;
  if (fs.existsSync(sitePkgPath)) {
    const sitePkg = JSON.parse(fs.readFileSync(sitePkgPath, 'utf8'));
    sitePkgVersion = sitePkg.version;
  }

  const checkFn = await loadSyncChecker(absRoot, checkerEntry);
  if (typeof checkFn !== 'function') {
    return {
      ok: false,
      pkgVersion,
      sitePkgVersion,
      latestChangelogVersion: null,
      errors: [
        ...errors,
        'MISSING_SITE_SYNC_CHECKER: 未找到 @zhoujieh/miyoo-design/dist/site/changelog.js（checkSiteChangelogSync），严禁静默降级通过',
      ],
    };
  }
  const syncResult = checkFn({
    pkgVersion,
    changelogMarkdown: normalizeChangelogHeadings(changelogMarkdown),
    siteVersion: sitePkgVersion,
  });
  if (!syncResult.ok) {
    errors.push(...syncResult.errors.map(msg => `SITE_SYNC_MISMATCH: ${msg}`));
  }

  if (fs.existsSync(siteDataPath)) {
    const siteData = fs.readFileSync(siteDataPath, 'utf8');
    const isDynamic = /export const CURRENT_VERSION\s*=\s*`v\$\{rootPkg\.version\}`/.test(siteData);
    const literalMatch = siteData.match(/export const CURRENT_VERSION\s*=\s*['"]v?([^'"]+)['"]/);
    if (!isDynamic && (!literalMatch || literalMatch[1] !== pkgVersion)) {
      errors.push(
        `SITE_CURRENT_VERSION_DRIFT: apps/site/src/data/siteData.ts CURRENT_VERSION 未与 ${pkgVersion} 对齐`,
      );
    }
  }

  if (fs.existsSync(siteChangelogDataPath)) {
    const siteChangelogData = fs.readFileSync(siteChangelogDataPath, 'utf8');
    const parsesRootChangelog = /from\s+['"]\.\.\/\.\.\/\.\.\/\.\.\/CHANGELOG\.md\?raw['"]/.test(siteChangelogData);
    const hasExplicitVersion = siteChangelogData.includes(`'v${pkgVersion}'`) || siteChangelogData.includes(`"v${pkgVersion}"`);
    if (!parsesRootChangelog && !hasExplicitVersion) {
      errors.push(
        `SITE_CHANGELOG_DRIFT: apps/site/src/data/changelogData.ts 未直接解析根仓 CHANGELOG.md 且缺少 v${pkgVersion}`,
      );
    }
  }

  const periodHits = findTrailingZhPeriodsInTopSection(changelogMarkdown);
  if (periodHits.length > 0) {
    errors.push(`CHANGELOG_TRAILING_PERIOD: CHANGELOG.md 最新版本条目含 ${periodHits.length} 处段末中文句号「。」`);
  }

  return {
    ok: errors.length === 0,
    pkgVersion,
    sitePkgVersion,
    latestChangelogVersion: syncResult.latestChangelogVersion,
    errors,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const args = process.argv.slice(2);
  const rootIdx = args.indexOf('--target');
  const targetRoot = rootIdx >= 0 && args[rootIdx + 1] ? args[rootIdx + 1] : repoRoot;
  const result = await checkSiteSync({ root: targetRoot });
  if (!result.ok) {
    console.error(`[site-sync] 失败（${result.errors.length} 项）：`);
    for (const err of result.errors) console.error('  -', err);
    process.exitCode = 1;
  } else {
    console.log(
      `[site-sync] 实测通过：root=${result.pkgVersion}, changelog=${result.latestChangelogVersion}, site=${result.sitePkgVersion ?? 'n/a'}`,
    );
  }
}
