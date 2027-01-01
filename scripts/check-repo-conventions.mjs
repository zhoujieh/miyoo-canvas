import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { IGNORED_SYSTEM_FILES, sha256File, walkFiles as walkFilesBase } from './fs-utils.mjs';
import { isValidSemver, WORKSPACE_DIRS } from './release-bump.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const kebabFilePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.(?:mjs|js|jsx|ts|tsx|css|json|html|svg|mp4|woff2?|ttf|test\.mjs|check\.ts|schema\.json|d\.ts|d\.mts))?$/;
const headerPattern = /^X-Miyoo-(?:[A-Z][a-z0-9]*)(?:-[A-Z][a-z0-9]*)*$/;
const channelPattern = /^miyoo-[a-z0-9-]+\/\d+$/;
const apiRoutePattern = /^\/api\/[a-z][a-z0-9-]*(?:\/[a-z0-9-]+)*\/?$/;
const mcpToolPattern = /^miyoo_[a-z][a-z0-9_]*$/;
const mcpPromptPattern = /^(?!miyoo_)[a-z][a-z0-9-]*$/;
const requiredGitignoreEntries = ['.artifacts/', '.miyoo-local/', '/docs/local/', 'packages/*/dist/'];
const bannedLegacyAssetPattern = /\.v0\.(?:svg|ico|png|webp)$/i;
const brandIconTargets = [
  ['packages/canvas/assets/favicon.svg', 'favicon.svg'],
  ['packages/canvas/assets/apple-touch-icon.png', 'apple-touch-icon.png'],
  ['packages/canvas/assets/icon-192.png', 'icon-192.png'],
  ['packages/canvas/assets/icon-512.png', 'icon-512.png'],
  ['assets/icon-512.png', 'icon-512.png'],
];
const forbiddenHome = '/' + 'Users' + '/';
const forbiddenPrivTmp = '/' + 'private' + '/tmp/';

function walkFiles(dir, prefix = '', skipDirs = new Set(['dist', 'node_modules', '.git'])) {
  return walkFilesBase(dir, { prefix, skipNames: IGNORED_SYSTEM_FILES, skipDirs });
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

function parseSemverTuple(value) {
  if (typeof value !== 'string') return null;
  const cleaned = value.trim().replace(/^v/, '').split(/[+-]/, 1)[0];
  const m = /^(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(cleaned);
  if (!m) return null;
  return [
    Number(m[1]),
    m[2] !== undefined ? Number(m[2]) : 0,
    m[3] !== undefined ? Number(m[3]) : 0,
  ];
}

function compareSemverTuples(a, b) {
  for (let i = 0; i < 3; i += 1) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return 0;
}

function satisfiesComparator(ver, token) {
  if (!token || token === '*' || token === 'x' || token === 'X') return true;
  const m = /^(>=|<=|>|<|=|\^|~)?\s*(.+)$/.exec(token.trim());
  if (!m) return false;
  const op = m[1] || '=';
  const target = parseSemverTuple(m[2]);
  if (!target) return false;
  const cmp = compareSemverTuples(ver, target);
  if (op === '=') return cmp === 0;
  if (op === '>=') return cmp >= 0;
  if (op === '<=') return cmp <= 0;
  if (op === '>') return cmp > 0;
  if (op === '<') return cmp < 0;
  if (op === '~') {
    const upper = [target[0], target[1] + 1, 0];
    return cmp >= 0 && compareSemverTuples(ver, upper) < 0;
  }
  if (op === '^') {
    const upper = target[0] > 0
      ? [target[0] + 1, 0, 0]
      : target[1] > 0
        ? [0, target[1] + 1, 0]
        : [0, 0, target[2] + 1];
    return cmp >= 0 && compareSemverTuples(ver, upper) < 0;
  }
  return false;
}

export function satisfiesSemverRange(version, range) {
  const ver = parseSemverTuple(String(version ?? ''));
  if (!ver) return false;
  const rawRange = String(range ?? '').trim();
  if (!rawRange) return false;
  const orBranches = rawRange.split('||').map(part => part.trim()).filter(Boolean);
  if (!orBranches.length) return false;
  return orBranches.some(branch => {
    const tokens = branch.replace(/(>=|<=|>|<|=|\^|~)\s+/g, '$1').split(/\s+/).filter(Boolean);
    return tokens.length > 0 && tokens.every(token => satisfiesComparator(ver, token));
  });
}

function resolveBundledConstString(text, ident) {
  const escaped = ident.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const decl = new RegExp(`(?:\\b(?:var|const|let)\\s+|,)\\s*${escaped}\\s*=\\s*['"]([^'"]+)['"]`).exec(text);
  return decl ? decl[1] : null;
}

function extractFunctionBody(text, fnName) {
  const fnEsc = fnName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const head = new RegExp(`\\bfunction\\s+${fnEsc}\\s*\\([^)]*\\)\\s*\\{`).exec(text);
  if (!head) return null;
  let depth = 1;
  let idx = head.index + head[0].length;
  const limit = Math.min(text.length, idx + 2000);
  while (idx < limit && depth > 0) {
    const ch = text[idx];
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    idx += 1;
  }
  return depth === 0 ? text.slice(head.index + head[0].length, idx - 1) : null;
}

function extractBundledVersion(text, usageRegex) {
  const usage = usageRegex.exec(text);
  if (!usage) return null;
  const ref = usage[1];
  if (/^['"]/.test(ref)) return ref.slice(1, -1);
  const direct = resolveBundledConstString(text, ref);
  if (direct) return direct;
  const escaped = ref.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const callInit = new RegExp(`(?:\\b(?:var|const|let)\\s+|,)\\s*${escaped}\\s*=\\s*([A-Za-z_$][\\w$]*)\\s*\\(\\s*\\)`).exec(text);
  if (!callInit) return null;
  const body = extractFunctionBody(text, callInit[1]);
  if (!body) return null;
  const returnMatches = [...body.matchAll(/\breturn\s+([A-Za-z_$][\w$]*|['"][^'"]+['"])\s*(?:;|$)/g)];
  const lastReturn = returnMatches.at(-1)?.[1];
  if (!lastReturn) return null;
  if (/^['"]/.test(lastReturn)) return lastReturn.slice(1, -1);
  return resolveBundledConstString(text, lastReturn);
}

function resolveExpectedVersion(entries, preferredVersion) {
  if (!entries.length) return null;
  const counts = new Map();
  for (const { version } of entries) {
    counts.set(version, (counts.get(version) ?? 0) + 1);
  }
  let bestCount = 0;
  const tied = [];
  for (const [version, count] of counts) {
    if (count > bestCount) {
      bestCount = count;
      tied.length = 0;
      tied.push(version);
    } else if (count === bestCount) {
      tied.push(version);
    }
  }
  if (preferredVersion && tied.includes(preferredVersion)) return preferredVersion;
  return tied[0];
}

/**
 * Check repository code, package, plugin, naming, and optional dist-parity conventions.
 */
export function repoConventionViolations(rootDir = defaultRoot, { checkDist = false } = {}) {
  const errors = [];

  const versionEntries = [];
  const checkedWorkspaces = new Set();
  let rootPkg = null;
  const rootPkgPath = path.join(rootDir, 'package.json');
  if (existsSync(rootPkgPath)) {
    rootPkg = readJson(rootPkgPath);
    if (rootPkg.type !== 'module') errors.push('package.json 必须设置 "type": "module"');
    if (!rootPkg.engines?.node) errors.push('package.json 必须声明 engines.node');
    if (typeof rootPkg.version === 'string' && rootPkg.version) {
      versionEntries.push({ label: 'package.json version', version: rootPkg.version });
    } else {
      errors.push('package.json 缺少 version');
    }
    for (const ws of rootPkg.workspaces ?? []) {
      const wsDir = ws.replace(/\/$/, '');
      checkedWorkspaces.add(wsDir);
      const wsPkgPath = path.join(rootDir, wsDir, 'package.json');
      if (!existsSync(wsPkgPath)) {
        errors.push(`工作区缺少 package.json：${ws}`);
        continue;
      }
      const wsPkg = readJson(wsPkgPath);
      const expectedName = '@miyoo/' + path.basename(wsDir);
      if (wsPkg.name !== expectedName) errors.push(`${wsDir}/package.json 包名必须为 ${expectedName}，实际为 ${wsPkg.name}`);
      if (wsPkg.type !== 'module') errors.push(`${wsDir}/package.json 必须设置 "type": "module"`);
      if (rootPkg.engines?.node && wsPkg.engines?.node !== rootPkg.engines.node) {
        errors.push(`${wsDir}/package.json engines.node (${wsPkg.engines?.node ?? '缺失'}) 与根 package.json (${rootPkg.engines.node}) 不一致`);
      }
      if (typeof wsPkg.version === 'string' && wsPkg.version) {
        versionEntries.push({ label: `${wsDir}/package.json version`, version: wsPkg.version });
      } else {
        errors.push(`${wsDir}/package.json 缺少 version`);
      }
      if (wsPkg.dependencies && Object.hasOwn(wsPkg.dependencies, '@miyoo/schema')) {
        versionEntries.push({
          label: `${wsDir}/package.json dependencies["@miyoo/schema"]`,
          version: wsPkg.dependencies['@miyoo/schema'],
        });
      }
      if (wsPkg.dependencies && Object.hasOwn(wsPkg.dependencies, '@miyoo/server')) {
        versionEntries.push({
          label: `${wsDir}/package.json dependencies["@miyoo/server"]`,
          version: wsPkg.dependencies['@miyoo/server'],
        });
      }
    }
  }
  for (const wsDir of WORKSPACE_DIRS) {
    if (checkedWorkspaces.has(wsDir)) continue;
    const wsPkgPath = path.join(rootDir, wsDir, 'package.json');
    if (!existsSync(wsPkgPath)) continue;
    checkedWorkspaces.add(wsDir);
    const wsPkg = readJson(wsPkgPath);
    if (typeof wsPkg.version === 'string' && wsPkg.version) {
      versionEntries.push({ label: `${wsDir}/package.json version`, version: wsPkg.version });
    } else {
      errors.push(`${wsDir}/package.json 缺少 version`);
    }
    if (wsPkg.dependencies && Object.hasOwn(wsPkg.dependencies, '@miyoo/schema')) {
      versionEntries.push({
        label: `${wsDir}/package.json dependencies["@miyoo/schema"]`,
        version: wsPkg.dependencies['@miyoo/schema'],
      });
    }
    if (wsPkg.dependencies && Object.hasOwn(wsPkg.dependencies, '@miyoo/server')) {
      versionEntries.push({
        label: `${wsDir}/package.json dependencies["@miyoo/server"]`,
        version: wsPkg.dependencies['@miyoo/server'],
      });
    }
  }

  const gitignorePath = path.join(rootDir, '.gitignore');
  if (existsSync(gitignorePath)) {
    const gitignoreLines = new Set(readFileSync(gitignorePath, 'utf8').split(/\r?\n/).map(l => l.trim()).filter(Boolean));
    for (const entry of requiredGitignoreEntries) {
      if (!gitignoreLines.has(entry)) {
        errors.push(`.gitignore 缺少隔离/隐私目录规则：${entry}`);
      }
    }
  }

  const pluginPath = path.join(rootDir, 'orca-plugin.json');
  const versionJsPath = path.join(rootDir, 'packages/server/src/domains/kernel/version.mjs');
  if (existsSync(pluginPath)) {
    const plugin = readJson(pluginPath);
    if (plugin.id !== 'miyoo-canvas') errors.push(`orca-plugin.json id 必须为 miyoo-canvas，实际为 ${plugin.id}`);
    if (plugin.execution !== 'trusted-worker') errors.push(`orca-plugin.json execution 必须为 trusted-worker`);
    if (typeof plugin.version === 'string' && plugin.version) {
      versionEntries.push({ label: 'orca-plugin.json version', version: plugin.version });
    } else {
      errors.push('orca-plugin.json 缺少 version');
    }
    for (const cmd of plugin.contributes?.commands ?? []) {
      if (!/^miyoo\.[a-z]+\.[a-z][A-Za-z0-9]*$/.test(cmd.id) || cmd.id.includes('.probe.')) {
        errors.push(`orca-plugin.json 命令 ID 不符合规范：${cmd.id}`);
      }
    }
    for (const item of plugin.contributes?.statusBarItems ?? []) {
      if (!/^[a-z][a-z0-9-]*$/.test(item.id)) errors.push(`orca-plugin.json 状态栏 ID 非 kebab-case：${item.id}`);
    }
    for (const srv of plugin.contributes?.mcpServers ?? []) {
      if (!/^miyoo-[a-z0-9-]+$/.test(srv.name)) errors.push(`orca-plugin.json MCP Server 名不符合规范：${srv.name}`);
    }
  }
  if (existsSync(versionJsPath)) {
    const versionText = readFileSync(versionJsPath, 'utf8');
    const vMatch = /RUNTIME_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(versionText);
    if (vMatch) {
      versionEntries.push({ label: 'packages/server/src/domains/kernel/version.mjs (RUNTIME_VERSION)', version: vMatch[1] });
    } else {
      errors.push('packages/server/src/domains/kernel/version.mjs 缺少有效的 RUNTIME_VERSION 常量');
    }
    const minNodeMatch = /MIN_NODE_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(versionText);
    if (minNodeMatch && rootPkg?.engines?.node && `>=${minNodeMatch[1]}` !== rootPkg.engines.node) {
      errors.push(`packages/server/src/domains/kernel/version.mjs MIN_NODE_VERSION (${minNodeMatch[1]}) 与根 package.json engines.node (${rootPkg.engines.node}) 不一致`);
    }
  }
  const checkNodePath = path.join(rootDir, 'scripts/check-node-version.mjs');
  if (rootPkg?.engines?.node && existsSync(checkNodePath)) {
    const checkNodeText = readFileSync(checkNodePath, 'utf8');
    const majorMatch = /MIN_NODE_MAJOR\s*=\s*(\d+)/.exec(checkNodeText);
    const minorMatch = /MIN_NODE_MINOR\s*=\s*(\d+)/.exec(checkNodeText);
    if (majorMatch && minorMatch && `>=${majorMatch[1]}.${minorMatch[1]}.0` !== rootPkg.engines.node) {
      errors.push(`scripts/check-node-version.mjs 最低版本 (>=${majorMatch[1]}.${minorMatch[1]}.0) 与根 package.json engines.node (${rootPkg.engines.node}) 不一致`);
    }
  }

  const expectedVersion = resolveExpectedVersion(versionEntries, rootPkg?.version);
  if (expectedVersion) {
    const bumpHint = isValidSemver(expectedVersion) ? expectedVersion : '<x.y.z>';
    if (!isValidSemver(expectedVersion)) {
      errors.push(`源码版本号格式非法（${expectedVersion}），请运行 npm run release:bump -- <x.y.z>`);
    }
    for (const { label, version } of versionEntries) {
      if (version !== expectedVersion) {
        errors.push(`${label} (${version}) 与源码一致版本 (${expectedVersion}) 不一致，请运行 npm run release:bump -- ${bumpHint}`);
      }
    }
    const lockPath = path.join(rootDir, 'package-lock.json');
    if (existsSync(lockPath)) {
      const lock = readJson(lockPath);
      if (typeof lock.version === 'string' && lock.version !== expectedVersion) {
        errors.push(`package-lock.json version (${lock.version}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run release:bump -- ${bumpHint}`);
      }
      if (lock.packages && typeof lock.packages === 'object') {
        if (typeof lock.packages['']?.version === 'string' && lock.packages[''].version !== expectedVersion) {
          errors.push(`package-lock.json packages[""].version (${lock.packages[''].version}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run release:bump -- ${bumpHint}`);
        }
        for (const wsDir of checkedWorkspaces) {
          const lp = lock.packages[wsDir];
          if (!lp || typeof lp !== 'object') continue;
          if (typeof lp.version === 'string' && lp.version !== expectedVersion) {
            errors.push(`package-lock.json packages["${wsDir}"].version (${lp.version}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run release:bump -- ${bumpHint}`);
          }
          if (lp.dependencies && Object.hasOwn(lp.dependencies, '@miyoo/schema') && lp.dependencies['@miyoo/schema'] !== expectedVersion) {
            errors.push(`package-lock.json packages["${wsDir}"].dependencies["@miyoo/schema"] (${lp.dependencies['@miyoo/schema']}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run release:bump -- ${bumpHint}`);
          }
          if (lp.dependencies && Object.hasOwn(lp.dependencies, '@miyoo/server') && lp.dependencies['@miyoo/server'] !== expectedVersion) {
            errors.push(`package-lock.json packages["${wsDir}"].dependencies["@miyoo/server"] (${lp.dependencies['@miyoo/server']}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run release:bump -- ${bumpHint}`);
          }
        }
      }
    }
  }

  const codeRoots = [];
  if (existsSync(path.join(rootDir, 'packages'))) {
    for (const pkg of readdirSync(path.join(rootDir, 'packages'), { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const pkgDir = path.join(rootDir, 'packages', pkg.name);
      for (const entry of readdirSync(pkgDir, { withFileTypes: true })) {
        if (IGNORED_SYSTEM_FILES.has(entry.name)) continue;
        if (entry.isFile() && /\.(?:mjs|js|jsx|css|json|html)$/.test(entry.name) && !kebabFilePattern.test(entry.name)) {
          errors.push('代码文件或目录名非小写 kebab-case：packages/' + pkg.name + '/' + entry.name);
        }
      }
      for (const sub of ['src', 'test', 'audit', 'e2e', 'schema', 'panels']) {
        const target = path.join(rootDir, 'packages', pkg.name, sub);
        if (existsSync(target)) codeRoots.push([`packages/${pkg.name}/${sub}`, target]);
      }
    }
  }
  for (const top of ['scripts']) {
    const target = path.join(rootDir, top);
    if (existsSync(target)) codeRoots.push([top, target]);
  }
  for (const [prefix, dir] of codeRoots) {
    for (const rel of walkFiles(dir)) {
      for (const seg of rel.split('/')) {
        if (!kebabFilePattern.test(seg)) errors.push(`代码文件或目录名非小写 kebab-case：${prefix}/${rel}`);
      }
    }
  }

  const scanRoots = ['packages', 'scripts']
    .filter(d => existsSync(path.join(rootDir, d)))
    .flatMap(d => walkFiles(path.join(rootDir, d)).map(rel => `${d}/${rel}`));
  for (const rootFile of ['package.json', 'orca-plugin.json']) {
    if (existsSync(path.join(rootDir, rootFile))) scanRoots.push(rootFile);
  }
  for (const rel of scanRoots) {
    if (!/\.(?:mjs|js|jsx|ts|tsx|css|json|html)$/.test(rel)) continue;
    const text = readFileSync(path.join(rootDir, rel), 'utf8');
    if (text.includes(forbiddenHome)) errors.push(`代码中出现本机用户目录前缀：${rel}`);
    if (text.includes(forbiddenPrivTmp)) errors.push(`代码中出现硬编码本机临时路径前缀：${rel}`);
    if (/^(?:packages|scripts)\//.test(rel) && /\.(?:mjs|js|jsx|ts|tsx)$/.test(rel)) {
      for (const m of text.matchAll(/\bX-Miyoo-[A-Za-z0-9-]+\b/g)) {
        if (!headerPattern.test(m[0])) errors.push(`HTTP 头不符合 X-Miyoo-* 命名规范：${rel} -> ${m[0]}`);
      }
      for (const m of text.matchAll(/['"`](miyoo-[a-z0-9-]+\/\d+)['"`]/g)) {
        if (!channelPattern.test(m[1])) errors.push(`postMessage 通道名不符合规范：${rel} -> ${m[1]}`);
      }
      for (const m of text.matchAll(/mkdtemp\(\s*path\.join\(\s*tmpdir\(\)\s*,\s*['"]([^'"]+)['"]\s*\)\s*\)/g)) {
        if (!m[1].startsWith('miyoo-')) {
          errors.push(`系统临时目录前缀必须为 miyoo-：${rel} -> ${m[1]}`);
        }
      }
      if (/^packages\/server\/src\/.+\.(?:mjs|js|ts)$/.test(rel)) {
        for (const m of text.matchAll(/['"](\/api\/[^'"?#]+)/g)) {
          if (!apiRoutePattern.test(m[1])) errors.push(`HTTP API 路径不符合小写 kebab-case 规范：${rel} -> ${m[1]}`);
        }
      }
    }
  }

  const mcpSrcDir = path.join(rootDir, 'packages/mcp/src');
  if (existsSync(mcpSrcDir)) {
    for (const rel of walkFiles(mcpSrcDir)) {
      if (!rel.endsWith('.mjs')) continue;
      const mcpText = readFileSync(path.join(mcpSrcDir, rel), 'utf8');
      for (const m of mcpText.matchAll(/\btool\(\s*['"]([^'"]+)['"]/g)) {
        if (!mcpToolPattern.test(m[1])) errors.push(`MCP 工具名不符合 miyoo_<snake_case> 规范：${m[1]}`);
      }
      const promptsBlock = /\bconst\s+prompts\s*=\s*\[([\s\S]*?)\];/.exec(mcpText);
      if (promptsBlock) {
        for (const m of promptsBlock[1].matchAll(/\{\s*name:\s*['"]([^'"]+)['"]/g)) {
          if (!mcpPromptPattern.test(m[1])) errors.push(`MCP Prompt 名不能带 miyoo_ 前缀且须小写：${m[1]}`);
        }
      }
    }
  }

  // 禁止 *.v0.{svg,ico,png,webp} 历史品牌图标残留
  const assetScanSkip = new Set(['dist', 'node_modules', '.git', '.artifacts', '.miyoo-local', '.demo']);
  for (const rel of walkFiles(rootDir, '', assetScanSkip)) {
    if (bannedLegacyAssetPattern.test(path.posix.basename(rel))) {
      errors.push(`禁止保留历史品牌图标残留（*.v0.{svg,ico,png,webp}）：${rel}`);
    }
  }

  // @zhoujieh/miyoo-design peerDependencies（@astryxdesign/*）semver 区间校验 + design-truth.json 强哈希校验
  const canvasPkgPath = path.join(rootDir, 'packages/canvas/package.json');
  let canvasDeclaresMiyooDesign = false;
  if (existsSync(canvasPkgPath)) {
    const canvasPkg = readJson(canvasPkgPath);
    canvasDeclaresMiyooDesign = Boolean(
      canvasPkg.dependencies?.['@zhoujieh/miyoo-design']
      || canvasPkg.devDependencies?.['@zhoujieh/miyoo-design']
      || canvasPkg.peerDependencies?.['@zhoujieh/miyoo-design'],
    );
  }
  const hasNodeModules = existsSync(path.join(rootDir, 'node_modules'))
    || existsSync(path.join(rootDir, 'packages/canvas/node_modules'));
  const miyooDesignDirCandidates = [
    path.join(rootDir, 'node_modules/@zhoujieh/miyoo-design'),
    path.join(rootDir, 'packages/canvas/node_modules/@zhoujieh/miyoo-design'),
  ];
  const miyooDesignDir = miyooDesignDirCandidates.find(dir => existsSync(path.join(dir, 'package.json')));
  if (!miyooDesignDir && hasNodeModules && canvasDeclaresMiyooDesign) {
    errors.push('已存在 node_modules 且 packages/canvas 声明依赖 @zhoujieh/miyoo-design，但缺少已安装包，无法校验 peerDependencies 与品牌图标真源');
  }
  if (miyooDesignDir) {
    const designPkg = readJson(path.join(miyooDesignDir, 'package.json'));
    const peerDeps = designPkg.peerDependencies ?? {};
    const peerMeta = designPkg.peerDependenciesMeta ?? {};
    for (const [peerName, peerRange] of Object.entries(peerDeps)) {
      if (!peerName.startsWith('@astryxdesign/')) continue;
      const installedPkgPath = [
        path.join(rootDir, 'node_modules', peerName, 'package.json'),
        path.join(rootDir, 'packages/canvas/node_modules', peerName, 'package.json'),
      ].find(p => existsSync(p));
      if (!installedPkgPath) {
        if (!peerMeta[peerName]?.optional) {
          errors.push(`缺少 @zhoujieh/miyoo-design 声明的 peerDependency：${peerName}@${peerRange}`);
        }
        continue;
      }
      const installedVersion = readJson(installedPkgPath).version;
      if (!satisfiesSemverRange(installedVersion, peerRange)) {
        errors.push(
          `@zhoujieh/miyoo-design peerDependency ${peerName} 版本不满足要求：声明 ${peerRange}，本仓实际安装 ${installedVersion}`,
        );
      }
    }

    const truthPath = path.join(miyooDesignDir, 'design-truth.json');
    if (!existsSync(truthPath)) {
      errors.push('已安装的 @zhoujieh/miyoo-design 缺少 design-truth.json，请升级至 >= 0.2.1');
    } else {
      const truth = readJson(truthPath);
      const brandAssets = truth.brandAssets ?? {};
      for (const [repoRel, assetKey] of brandIconTargets) {
        const expectedHash = brandAssets[assetKey]?.sha256;
        if (typeof expectedHash !== 'string' || !/^[a-f0-9]{64}$/.test(expectedHash)) {
          errors.push(`design-truth.json 缺少有效的 brandAssets.${assetKey}.sha256`);
          continue;
        }
        const absFile = path.join(rootDir, repoRel);
        if (!existsSync(absFile)) {
          errors.push(`缺少品牌图标真源同步文件：${repoRel}`);
          continue;
        }
        const actualHash = sha256File(absFile);
        if (actualHash !== expectedHash) {
          errors.push(`品牌图标 ${repoRel} SHA-256 与 design-truth.json(${assetKey}) 不一致：实际 ${actualHash}，期望 ${expectedHash}`);
        }
      }
    }
  }

  if (checkDist) {
    const requiredDistTriples = [
      ['packages/server/package.json', 'packages/server/src/server.mjs', 'packages/server/dist/server.mjs'],
      ['packages/server/package.json', 'packages/server/src/bridge/index.js', 'packages/server/dist/bridge.js'],
      ['packages/mcp/package.json', 'packages/mcp/src/server.mjs', 'packages/mcp/dist/mcp-stdio.mjs'],
      ['packages/mcp/package.json', 'packages/mcp/src/server.mjs', 'packages/mcp/dist/runtime-manifest.json'],
      ['packages/canvas/package.json', 'packages/canvas/src/workspace.jsx', 'packages/canvas/dist/index.html'],
      ['packages/canvas/package.json', 'packages/canvas/src/workspace.jsx', 'packages/canvas/dist/workspace.js'],
      ['packages/canvas/package.json', 'packages/canvas/src/workspace.jsx', 'packages/canvas/dist/workspace.css'],
      ['packages/plugin/package.json', 'packages/plugin/src/main.mjs', 'packages/plugin/dist/main.mjs'],
      ['packages/plugin/package.json', 'packages/plugin/src/update-runner.mjs', 'packages/plugin/dist/update-runner.mjs'],
    ];
    for (const [pkgRel, srcRel, distRel] of requiredDistTriples) {
      if (existsSync(path.join(rootDir, pkgRel)) && existsSync(path.join(rootDir, srcRel)) && !existsSync(path.join(rootDir, distRel))) {
        errors.push(`缺少构建产物 ${distRel}，请运行 npm run build`);
      }
    }
    const guideSrc = path.join(rootDir, 'packages/mcp/guide.md');
    const guideDist = path.join(rootDir, 'packages/mcp/dist/guide.md');
    if (existsSync(guideSrc) && (!existsSync(guideDist) || sha256File(guideSrc) !== sha256File(guideDist))) {
      errors.push('packages/mcp/dist/guide.md 与 packages/mcp/guide.md 内容不一致，请运行 npm run build');
    }
    const schemaDir = path.join(rootDir, 'packages/schema/schema');
    if (existsSync(schemaDir)) {
      for (const entry of readdirSync(schemaDir)) {
        if (!entry.endsWith('.schema.json')) continue;
        const srcHash = sha256File(path.join(schemaDir, entry));
        for (const target of ['packages/mcp/dist/schema', 'packages/server/dist/schema']) {
          const distSchema = path.join(rootDir, target, entry);
          if (!existsSync(distSchema) || sha256File(distSchema) !== srcHash) {
            errors.push(`${target}/${entry} 与 packages/schema/schema/${entry} 不一致，请运行 npm run build`);
          }
        }
      }
    }
    if (expectedVersion) {
      const manifestPath = path.join(rootDir, 'packages/mcp/dist/runtime-manifest.json');
      if (existsSync(manifestPath)) {
        const manifest = readJson(manifestPath);
        if (typeof manifest.version === 'string' && manifest.version !== expectedVersion) {
          errors.push(`packages/mcp/dist/runtime-manifest.json version (${manifest.version}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run build`);
        }
      }
      const serverDistPath = path.join(rootDir, 'packages/server/dist/server.mjs');
      if (existsSync(serverDistPath)) {
        const bundled = extractBundledVersion(
          readFileSync(serverDistPath, 'utf8'),
          /\bok\s*:\s*(?:!0|true)\s*,\s*version\s*:\s*([A-Za-z_$][\w$]*|['"][^'"]+['"])/,
        );
        if (bundled && bundled !== expectedVersion) {
          errors.push(`packages/server/dist/server.mjs 运行时版本 (${bundled}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run build`);
        }
      }
      const mcpDistPath = path.join(rootDir, 'packages/mcp/dist/mcp-stdio.mjs');
      if (existsSync(mcpDistPath)) {
        const bundled = extractBundledVersion(
          readFileSync(mcpDistPath, 'utf8'),
          /\bserverInfo\s*:\s*\{\s*name\s*:\s*['"]miyoo-canvas['"]\s*,\s*version\s*:\s*([A-Za-z_$][\w$]*|['"][^'"]+['"])/,
        );
        if (bundled && bundled !== expectedVersion) {
          errors.push(`packages/mcp/dist/mcp-stdio.mjs 运行时版本 (${bundled}) 与源码版本 (${expectedVersion}) 不一致，请运行 npm run build`);
        }
      }
    }
  }

  return errors.sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const checkDist = process.argv.includes('--check-dist');
  const rootArg = process.argv.slice(2).find(a => !a.startsWith('--'));
  const errors = repoConventionViolations(rootArg || defaultRoot, { checkDist });
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('实测 仓库代码与包命名规范检查通过');
  }
}
