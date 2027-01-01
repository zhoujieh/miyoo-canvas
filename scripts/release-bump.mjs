import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));

export const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;

export const VERSION_SOURCE_FILES = [
  { relPath: 'package.json', type: 'json' },
  { relPath: 'packages/schema/package.json', type: 'json' },
  { relPath: 'packages/canvas/package.json', type: 'json', schemaDep: true },
  { relPath: 'packages/server/package.json', type: 'json', schemaDep: true },
  { relPath: 'packages/mcp/package.json', type: 'json', schemaDep: true, serverDep: true },
  { relPath: 'packages/plugin/package.json', type: 'json', schemaDep: true },
  { relPath: 'orca-plugin.json', type: 'json' },
  { relPath: 'apps/site/package.json', type: 'json' },
  { relPath: 'packages/server/src/domains/kernel/version.mjs', type: 'runtime-version' },
];

export const WORKSPACE_DIRS = [
  'packages/schema',
  'packages/canvas',
  'packages/server',
  'packages/mcp',
  'packages/plugin',
];

export function isValidSemver(value) {
  return typeof value === 'string' && SEMVER_PATTERN.test(value);
}

function updateJsonFields(raw, targetVersion, { schemaDep = false, serverDep = false } = {}) {
  let next = raw.replace(/("version"\s*:\s*)"[^"]*"/, `$1${JSON.stringify(targetVersion)}`);
  if (schemaDep) {
    next = next.replace(/("@miyoo\/schema"\s*:\s*)"[^"]*"/, `$1${JSON.stringify(targetVersion)}`);
  }
  if (serverDep) {
    next = next.replace(/("@miyoo\/server"\s*:\s*)"[^"]*"/, `$1${JSON.stringify(targetVersion)}`);
  }
  let parsed;
  try {
    parsed = JSON.parse(next);
  } catch {
    parsed = null;
  }
  const needsFallback = !parsed
    || parsed.version !== targetVersion
    || (schemaDep && parsed.dependencies?.['@miyoo/schema'] !== targetVersion)
    || (serverDep && parsed.dependencies?.['@miyoo/server'] !== targetVersion);
  if (needsFallback) {
    const obj = JSON.parse(raw);
    obj.version = targetVersion;
    if (schemaDep) {
      obj.dependencies ??= {};
      obj.dependencies['@miyoo/schema'] = targetVersion;
    }
    if (serverDep) {
      obj.dependencies ??= {};
      obj.dependencies['@miyoo/server'] = targetVersion;
    }
    const eol = raw.endsWith('\n') ? '\n' : '';
    next = JSON.stringify(obj, null, 2) + eol;
  }
  return next;
}

function updatePackageLock(raw, targetVersion, workspaceDirs) {
  const lock = JSON.parse(raw);
  if (typeof lock.version === 'string') {
    lock.version = targetVersion;
  }
  if (lock.packages && typeof lock.packages === 'object') {
    if (lock.packages[''] && typeof lock.packages[''] === 'object') {
      lock.packages[''].version = targetVersion;
    }
    for (const wsDir of workspaceDirs) {
      const entry = lock.packages[wsDir];
      if (!entry || typeof entry !== 'object') continue;
      if (typeof entry.version === 'string') {
        entry.version = targetVersion;
      }
      if (entry.dependencies && typeof entry.dependencies['@miyoo/schema'] === 'string') {
        entry.dependencies['@miyoo/schema'] = targetVersion;
      }
      if (entry.dependencies && typeof entry.dependencies['@miyoo/server'] === 'string') {
        entry.dependencies['@miyoo/server'] = targetVersion;
      }
    }
  }
  const eol = raw.endsWith('\n') ? '\n' : '';
  return JSON.stringify(lock, null, 2) + eol;
}

function updateRuntimeVersion(raw, targetVersion) {
  const pattern = /(export\s+const\s+RUNTIME_VERSION\s*=\s*)(['"])[^'"]*\2/;
  if (!pattern.test(raw)) {
    throw new Error('packages/server/src/domains/kernel/version.mjs 缺少 RUNTIME_VERSION 声明');
  }
  return raw.replace(pattern, `$1$2${targetVersion}$2`);
}

/**
 * Synchronize all 7 source version declarations and workspace entries in package-lock.json.
 */
export function bumpReleaseVersion(version, rootDir = defaultRoot) {
  if (!isValidSemver(version)) {
    throw new Error(`非法版本号 "${version}"：须符合 semver 格式（例如 0.2.2 或 0.3.0-rc.1，不要带 v 前缀）`);
  }

  const pendingWrites = [];
  for (const target of VERSION_SOURCE_FILES) {
    const fullPath = path.join(rootDir, target.relPath);
    if (!existsSync(fullPath)) {
      throw new Error(`缺少版本目标文件：${target.relPath}`);
    }
    const raw = readFileSync(fullPath, 'utf8');
    const content = target.type === 'runtime-version'
      ? updateRuntimeVersion(raw, version)
      : updateJsonFields(raw, version, { schemaDep: Boolean(target.schemaDep), serverDep: Boolean(target.serverDep) });
    pendingWrites.push({ relPath: target.relPath, fullPath, content });
  }

  const rootPkg = JSON.parse(pendingWrites[0].content);
  const workspaceDirs = Array.from(new Set([
    ...WORKSPACE_DIRS,
    ...(rootPkg.workspaces ?? []).map(ws => ws.replace(/\/$/, '')),
  ]));

  const lockRel = 'package-lock.json';
  const lockPath = path.join(rootDir, lockRel);
  if (!existsSync(lockPath)) {
    throw new Error(`缺少版本目标文件：${lockRel}`);
  }
  const lockRaw = readFileSync(lockPath, 'utf8');
  pendingWrites.push({
    relPath: lockRel,
    fullPath: lockPath,
    content: updatePackageLock(lockRaw, version, workspaceDirs),
  });

  for (const item of pendingWrites) {
    writeFileSync(item.fullPath, item.content, 'utf8');
  }

  return {
    version,
    updatedFiles: pendingWrites.map(item => item.relPath),
  };
}

function parseCliArgs(argv) {
  let rootDir = defaultRoot;
  const positional = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { help: true };
    }
    if (arg === '--root') {
      const next = argv[i + 1];
      if (!next) throw new Error('--root 缺少目录参数');
      rootDir = path.resolve(next);
      i += 1;
      continue;
    }
    if (arg.startsWith('--root=')) {
      const val = arg.slice('--root='.length);
      if (!val) throw new Error('--root 缺少目录参数');
      rootDir = path.resolve(val);
      continue;
    }
    if (arg.startsWith('-')) {
      throw new Error(`不支持的参数：${arg}`);
    }
    positional.push(arg);
  }
  if (positional.length !== 1) {
    throw new Error('用法：npm run release:bump -- <x.y.z>');
  }
  return { help: false, version: positional[0], rootDir };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const parsed = parseCliArgs(process.argv.slice(2));
    if (parsed.help) {
      console.log('用法：npm run release:bump -- <x.y.z>');
    } else {
      const result = bumpReleaseVersion(parsed.version, parsed.rootDir);
      console.log(`已同步版本号至 ${result.version}（共更新 ${result.updatedFiles.length} 个文件）：`);
      for (const file of result.updatedFiles) {
        console.log(`- ${file}`);
      }
      console.log('下一步请运行：npm run build && npm run lint && npm test');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
