import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const kebabFilePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*(?:\.(?:mjs|js|jsx|css|json|html|svg|mp4|woff2?|ttf|test\.mjs|schema\.json|d\.ts))?$/;
const headerPattern = /^X-Miyoo-(?:[A-Z][a-z0-9]*)(?:-[A-Z][a-z0-9]*)*$/;
const channelPattern = /^miyoo-[a-z0-9-]+\/\d+$/;
const apiRoutePattern = /^\/api\/[a-z][a-z0-9-]*(?:\/[a-z0-9-]+)*\/?$/;
const mcpToolPattern = /^miyoo_[a-z][a-z0-9_]*$/;
const mcpPromptPattern = /^(?!miyoo_)[a-z][a-z0-9-]*$/;
const requiredGitignoreEntries = ['.artifacts/', '.miyoo-local/', '.demo/', '/docs/local/'];
const forbiddenHome = '/' + 'Users' + '/';
const forbiddenPrivTmp = '/' + 'private' + '/tmp/';

function walkFiles(dir, prefix = '', skipDirs = new Set(['dist', 'node_modules', '.git'])) {
  if (!existsSync(dir)) return [];
  const results = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const rel = prefix ? prefix + '/' + entry.name : entry.name;
    if (entry.isDirectory()) {
      results.push(...walkFiles(path.join(dir, entry.name), rel, skipDirs));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function readJson(file) {
  return JSON.parse(readFileSync(file, 'utf8'));
}

/**
 * Check repository code, package, plugin, naming, and optional dist-parity conventions.
 */
export function repoConventionViolations(rootDir = defaultRoot, { checkDist = false } = {}) {
  const errors = [];

  const rootPkgPath = path.join(rootDir, 'package.json');
  if (existsSync(rootPkgPath)) {
    const rootPkg = readJson(rootPkgPath);
    if (rootPkg.type !== 'module') errors.push('package.json 必须设置 "type": "module"');
    if (!rootPkg.engines?.node) errors.push('package.json 必须声明 engines.node');
    for (const ws of rootPkg.workspaces ?? []) {
      const wsDir = ws.replace(/\/$/, '');
      const wsPkgPath = path.join(rootDir, wsDir, 'package.json');
      if (!existsSync(wsPkgPath)) {
        errors.push(`工作区缺少 package.json：${ws}`);
        continue;
      }
      const wsPkg = readJson(wsPkgPath);
      const expectedName = '@miyoo/' + path.basename(wsDir);
      if (wsPkg.name !== expectedName) errors.push(`${wsDir}/package.json 包名必须为 ${expectedName}，实际为 ${wsPkg.name}`);
      if (wsPkg.type !== 'module') errors.push(`${wsDir}/package.json 必须设置 "type": "module"`);
      if (rootPkg.version && wsPkg.version && wsPkg.version !== rootPkg.version) {
        errors.push(`${wsDir}/package.json version (${wsPkg.version}) 与根 package.json (${rootPkg.version}) 不一致`);
      }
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
  const versionJsPath = path.join(rootDir, 'packages/server/version.mjs');
  if (existsSync(pluginPath)) {
    const plugin = readJson(pluginPath);
    if (plugin.id !== 'miyoo-ux-canvas') errors.push(`orca-plugin.json id 必须为 miyoo-ux-canvas，实际为 ${plugin.id}`);
    if (plugin.execution !== 'trusted-worker') errors.push(`orca-plugin.json execution 必须为 trusted-worker`);
    if (existsSync(versionJsPath)) {
      const vMatch = /RUNTIME_VERSION\s*=\s*['"]([^'"]+)['"]/.exec(readFileSync(versionJsPath, 'utf8'));
      if (vMatch && plugin.version && vMatch[1] !== plugin.version) {
        errors.push(`packages/server/version.mjs (${vMatch[1]}) 与 orca-plugin.json version (${plugin.version}) 不一致`);
      }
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

  const codeRoots = [];
  if (existsSync(path.join(rootDir, 'packages'))) {
    for (const pkg of readdirSync(path.join(rootDir, 'packages'), { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const pkgDir = path.join(rootDir, 'packages', pkg.name);
      for (const entry of readdirSync(pkgDir, { withFileTypes: true })) {
        if (entry.isFile() && /\.(?:mjs|js|jsx|css|json|html)$/.test(entry.name) && !kebabFilePattern.test(entry.name)) {
          errors.push('代码文件或目录名非小写 kebab-case：packages/' + pkg.name + '/' + entry.name);
        }
      }
      for (const sub of ['src', 'test', 'audit', 'e2e', 'schema']) {
        const target = path.join(rootDir, 'packages', pkg.name, sub);
        if (existsSync(target)) codeRoots.push([`packages/${pkg.name}/${sub}`, target]);
      }
    }
  }
  for (const top of ['scripts', 'worker']) {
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

  const scanRoots = ['packages', 'scripts', 'worker', 'examples']
    .filter(d => existsSync(path.join(rootDir, d)))
    .flatMap(d => walkFiles(path.join(rootDir, d)).map(rel => `${d}/${rel}`));
  for (const rootFile of ['package.json', 'orca-plugin.json']) {
    if (existsSync(path.join(rootDir, rootFile))) scanRoots.push(rootFile);
  }
  for (const rel of scanRoots) {
    if (!/\.(?:mjs|js|jsx|css|json|html)$/.test(rel)) continue;
    const text = readFileSync(path.join(rootDir, rel), 'utf8');
    if (text.includes(forbiddenHome)) errors.push(`代码中出现本机用户目录前缀：${rel}`);
    if (text.includes(forbiddenPrivTmp)) errors.push(`代码中出现硬编码本机临时路径前缀：${rel}`);
    if (/^(?:packages|scripts|worker)\//.test(rel) && /\.(?:mjs|js|jsx)$/.test(rel)) {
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
      if (/^packages\/server\/[^/]+\.(?:mjs|js)$/.test(rel)) {
        for (const m of text.matchAll(/['"](\/api\/[^'"?#]+)/g)) {
          if (!apiRoutePattern.test(m[1])) errors.push(`HTTP API 路径不符合小写 kebab-case 规范：${rel} -> ${m[1]}`);
        }
      }
    }
  }

  const mcpServerPath = path.join(rootDir, 'packages/mcp/server.mjs');
  if (existsSync(mcpServerPath)) {
    const mcpText = readFileSync(mcpServerPath, 'utf8');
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

  if (checkDist) {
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
