// @ts-check
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { MIN_NODE_VERSION } from './version.mjs';

export { MIN_NODE_VERSION };

const PROBE_TIMEOUT_MS = 1500;
const SEMVER_VERSION_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:[-+].*)?$/i;
const HOMEBREW_NODE_DIR_RE = /^node(?:@(\d+)(?:\.(\d+))?)?$/;

/**
 * @typedef {{ major: number, minor: number, patch: number, raw: string }} ParsedNodeVersion
 * @typedef {{ name: string, isDirectory: boolean }} DirEntryLite
 * @typedef {{ cmd: string, how: string, hintVersion: ParsedNodeVersion | null }} NodeCandidate
 * @typedef {{ cmd: string, env: Record<string, string>, how: string }} ResolvedNodeRuntime
 */

/** @param {unknown} dirPath */
export function isReadableDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * 解析 Node.js 版本字符串（如 `v24.22.3`、`22.13.0`）为三段 semver。
 * @param {unknown} value
 * @returns {ParsedNodeVersion | null}
 */
export function parseNodeVersion(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = SEMVER_VERSION_RE.exec(trimmed);
  if (!match) return null;
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  return { major, minor, patch, raw: `${major}.${minor}.${patch}` };
}

/**
 * 比较两个已解析的 Node semver 版本；`a > b` 返回正数，`a < b` 返回负数，相等返回 0。
 * @param {ParsedNodeVersion} a
 * @param {ParsedNodeVersion} b
 * @returns {number}
 */
export function compareNodeVersions(a, b) {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  return a.patch - b.patch;
}

/**
 * 判断版本字符串或已解析版本是否满足最低 Node 版本要求（默认 `>=22.13.0`）。
 * @param {string | ParsedNodeVersion | null | undefined} version
 * @param {string} [minVersion]
 * @returns {boolean}
 */
export function isSupportedNodeVersion(version, minVersion = MIN_NODE_VERSION) {
  const parsed = typeof version === 'string' ? parseNodeVersion(version) : (version ?? null);
  const minimum = parseNodeVersion(minVersion);
  if (!parsed || !minimum) return false;
  return compareNodeVersions(parsed, minimum) >= 0;
}

/**
 * @param {string} targetPath
 * @param {string} [platform]
 * @returns {string}
 */
function normalizeComparablePath(targetPath, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  let normalized = pathMod.resolve(targetPath);
  if (platform === process.platform) {
    try {
      normalized = realpathSync(normalized);
    } catch { /* 路径不存在或为虚拟路径时保留 resolve 结果。 */ }
  }
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * 判断 `targetDir` 是否等于或位于 `excludedDir` 之内。
 * @param {string} excludedDir
 * @param {string} targetDir
 * @param {string} [platform]
 * @returns {boolean}
 */
function isSameOrInsideDir(excludedDir, targetDir, platform = process.platform) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const base = normalizeComparablePath(excludedDir, platform);
  const target = normalizeComparablePath(targetDir, platform);
  const rel = pathMod.relative(base, target);
  return rel === '' || (!rel.startsWith('..') && !pathMod.isAbsolute(rel));
}

/**
 * 解析用于执行 Node 探测或拉起 `server.mjs` 的中性工作目录，避开业务项目目录及其子目录，
 * 防止 Volta / nvm / fnm / asdf / mise / nodenv 按 `cwd` 自动降级到低版本 Node。
 * @param {Array<string | null | undefined>} [candidates]
 * @param {{ excludeDir?: string | null, fallbackDirs?: Array<string | null | undefined>, checkDir?: (dir: string) => boolean, platform?: string }} [options]
 * @returns {string | undefined}
 */
export function resolveNeutralCwd(
  candidates = [],
  {
    excludeDir = null,
    fallbackDirs = [homedir(), tmpdir()],
    checkDir = isReadableDir,
    platform = process.platform,
  } = {},
) {
  const allCandidates = [...candidates, ...fallbackDirs];
  for (const candidate of allCandidates) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (!checkDir(candidate)) continue;
    if (excludeDir && isSameOrInsideDir(excludeDir, candidate, platform)) continue;
    return candidate;
  }
  return undefined;
}

/**
 * @param {unknown} execPath
 * @returns {boolean}
 */
function isStandardNodeExecPath(execPath) {
  if (typeof execPath !== 'string' || !execPath) return false;
  const base = path.basename(execPath.replaceAll('\\', '/')).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

/** @param {string} candidate */
function defaultCheckExecutable(candidate) {
  accessSync(candidate, constants.X_OK);
  return statSync(candidate).isFile();
}

/**
 * @param {string} dirPath
 * @returns {DirEntryLite[]}
 */
function defaultListDir(dirPath) {
  try {
    return readdirSync(dirPath, { withFileTypes: true }).map(entry => ({
      name: entry.name,
      isDirectory: entry.isDirectory() || entry.isSymbolicLink(),
    }));
  } catch {
    return [];
  }
}

/**
 * 在中性工作目录下同步探测候选 `node` 的实际版本号。
 * @param {string} candidate
 * @param {{ cwd?: string, env?: NodeJS.ProcessEnv | Record<string, string | undefined>, timeoutMs?: number }} [options]
 * @returns {string | null}
 */
function defaultProbeNodeVersion(candidate, { cwd, env, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  try {
    const out = execFileSync(candidate, ['-v'], {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      ...(cwd ? { cwd } : {}),
      ...(env ? { env } : {}),
    });
    return typeof out === 'string' ? out.trim() : null;
  } catch {
    return null;
  }
}

/**
 * @param {Record<string, string | undefined> | NodeJS.ProcessEnv | undefined} env
 * @param {string} platform
 * @param {string | undefined} explicitHome
 * @returns {string}
 */
function resolveEffectiveHome(env, platform, explicitHome) {
  if (typeof explicitHome === 'string' && explicitHome.trim()) return explicitHome;
  if (platform === 'win32') {
    return env?.USERPROFILE || env?.HOME || homedir();
  }
  return env?.HOME || homedir();
}

/**
 * 过滤空值并去重字符串数组。
 * @param {Array<string | null | undefined>} items
 * @returns {string[]}
 */
function uniqueNonEmptyStrings(items) {
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of items) {
    if (typeof item !== 'string' || !item || seen.has(item)) continue;
    seen.add(item);
    out.push(item);
  }
  return out;
}

/**
 * 收集版本管理器（Volta / nvm / fnm / asdf / mise / nodenv / n / Homebrew versioned）下的真实 `node` 候选。
 * @param {{
 *   env: Record<string, string | undefined> | NodeJS.ProcessEnv,
 *   platform: string,
 *   homeDir: string,
 *   listDir: (dirPath: string) => DirEntryLite[],
 * }} params
 * @returns {NodeCandidate[]}
 */
function collectVersionManagerCandidates({ env, platform, homeDir, listDir }) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  /** @type {NodeCandidate[]} */
  const collected = [];

  /**
   * @param {string | undefined | null} versionsRoot
   * @param {string} manager
   * @param {(entryName: string) => string} buildBinPath
   */
  const scanVersionDirs = (versionsRoot, manager, buildBinPath) => {
    if (!versionsRoot) return;
    for (const entry of listDir(versionsRoot)) {
      if (!entry.isDirectory || entry.name.startsWith('.')) continue;
      const hintVersion = parseNodeVersion(entry.name);
      collected.push({
        cmd: buildBinPath(entry.name),
        how: `${manager}:${entry.name}`,
        hintVersion,
      });
    }
  };

  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || pathMod.join(homeDir, 'AppData', 'Local');
    const appData = env.APPDATA || pathMod.join(homeDir, 'AppData', 'Roaming');

    const voltaHome = env.VOLTA_HOME || pathMod.join(localAppData, 'Volta');
    scanVersionDirs(
      pathMod.join(voltaHome, 'tools', 'image', 'node'),
      'volta',
      ver => pathMod.join(voltaHome, 'tools', 'image', 'node', ver, 'node.exe'),
    );

    const nvmHome = env.NVM_HOME || pathMod.join(appData, 'nvm');
    scanVersionDirs(nvmHome, 'nvm', ver => pathMod.join(nvmHome, ver, 'node.exe'));

    const fnmRoots = uniqueNonEmptyStrings([
      env.FNM_DIR,
      pathMod.join(appData, 'fnm'),
      pathMod.join(localAppData, 'fnm'),
    ]);
    for (const root of fnmRoots) {
      scanVersionDirs(
        pathMod.join(root, 'node-versions'),
        'fnm',
        ver => pathMod.join(root, 'node-versions', ver, 'installation', 'node.exe'),
      );
    }

    const miseRoots = uniqueNonEmptyStrings([
      env.MISE_DATA_DIR,
      pathMod.join(localAppData, 'mise'),
    ]);
    for (const root of miseRoots) {
      scanVersionDirs(
        pathMod.join(root, 'installs', 'node'),
        'mise',
        ver => pathMod.join(root, 'installs', 'node', ver, 'node.exe'),
      );
    }
    return collected;
  }

  // POSIX (macOS / Linux)
  const voltaHome = env.VOLTA_HOME || pathMod.join(homeDir, '.volta');
  scanVersionDirs(
    pathMod.join(voltaHome, 'tools', 'image', 'node'),
    'volta',
    ver => pathMod.join(voltaHome, 'tools', 'image', 'node', ver, 'bin', 'node'),
  );

  const nvmDir = env.NVM_DIR || pathMod.join(homeDir, '.nvm');
  scanVersionDirs(
    pathMod.join(nvmDir, 'versions', 'node'),
    'nvm',
    ver => pathMod.join(nvmDir, 'versions', 'node', ver, 'bin', 'node'),
  );

  const fnmRoots = uniqueNonEmptyStrings([
    env.FNM_DIR,
    pathMod.join(homeDir, '.local', 'share', 'fnm'),
    pathMod.join(homeDir, 'Library', 'Application Support', 'fnm'),
    pathMod.join(homeDir, '.fnm'),
  ]);
  for (const root of fnmRoots) {
    scanVersionDirs(
      pathMod.join(root, 'node-versions'),
      'fnm',
      ver => pathMod.join(root, 'node-versions', ver, 'installation', 'bin', 'node'),
    );
  }

  const asdfDataDir = env.ASDF_DATA_DIR || pathMod.join(homeDir, '.asdf');
  scanVersionDirs(
    pathMod.join(asdfDataDir, 'installs', 'nodejs'),
    'asdf',
    ver => pathMod.join(asdfDataDir, 'installs', 'nodejs', ver, 'bin', 'node'),
  );

  const miseRoots = uniqueNonEmptyStrings([
    env.MISE_DATA_DIR,
    env.XDG_DATA_HOME ? pathMod.join(env.XDG_DATA_HOME, 'mise') : undefined,
    pathMod.join(homeDir, '.local', 'share', 'mise'),
  ]);
  for (const root of miseRoots) {
    scanVersionDirs(
      pathMod.join(root, 'installs', 'node'),
      'mise',
      ver => pathMod.join(root, 'installs', 'node', ver, 'bin', 'node'),
    );
  }

  const nodenvRoot = env.NODENV_ROOT || pathMod.join(homeDir, '.nodenv');
  scanVersionDirs(
    pathMod.join(nodenvRoot, 'versions'),
    'nodenv',
    ver => pathMod.join(nodenvRoot, 'versions', ver, 'bin', 'node'),
  );

  const nPrefix = env.N_PREFIX || '/usr/local';
  scanVersionDirs(
    pathMod.join(nPrefix, 'n', 'versions', 'node'),
    'n',
    ver => pathMod.join(nPrefix, 'n', 'versions', 'node', ver, 'bin', 'node'),
  );

  // Homebrew keg-only 版本化公式（如 /opt/homebrew/opt/node@22/bin/node）
  for (const optDir of ['/opt/homebrew/opt', '/usr/local/opt']) {
    for (const entry of listDir(optDir)) {
      if (!entry.isDirectory) continue;
      const match = HOMEBREW_NODE_DIR_RE.exec(entry.name);
      if (!match) continue;
      /** @type {ParsedNodeVersion | null} */
      const hintVersion = match[1]
        ? {
            major: Number(match[1]),
            minor: match[2] !== undefined ? Number(match[2]) : 999,
            patch: 0,
            raw: `${match[1]}.${match[2] ?? '0'}.0`,
          }
        : null;
      collected.push({
        cmd: pathMod.join(optDir, entry.name, 'bin', 'node'),
        how: `homebrew:${entry.name}`,
        hintVersion,
      });
    }
  }

  return collected;
}

/**
 * 收集常见系统安装目录下的 `node` 候选。
 * @param {{
 *   env: Record<string, string | undefined> | NodeJS.ProcessEnv,
 *   platform: string,
 *   homeDir: string,
 * }} params
 * @returns {NodeCandidate[]}
 */
function collectSystemDirCandidates({ env, platform, homeDir }) {
  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const dirs = uniqueNonEmptyStrings([
      pathMod.join(env.ProgramFiles || 'C:\\Program Files', 'nodejs'),
      pathMod.join(env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'nodejs'),
      env.LOCALAPPDATA ? pathMod.join(env.LOCALAPPDATA, 'Programs', 'nodejs') : null,
      pathMod.join(homeDir, 'scoop', 'apps', 'nodejs', 'current'),
      pathMod.join(homeDir, 'scoop', 'apps', 'nodejs-lts', 'current'),
    ]);
    return dirs.map(dir => ({
      cmd: pathMod.join(dir, 'node.exe'),
      how: `system:${dir}`,
      hintVersion: null,
    }));
  }
  return ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].map(dir => ({
    cmd: pathMod.join(dir, 'node'),
    how: `system:${dir}`,
    hintVersion: null,
  }));
}

/**
 * 按目录名解析出的版本提示降序排列版本管理器候选（高版本优先，无提示版本靠后）。
 * @param {NodeCandidate[]} list
 * @returns {NodeCandidate[]}
 */
function sortCandidatesByHintDesc(list) {
  return [...list].sort((a, b) => {
    if (a.hintVersion && b.hintVersion) {
      return compareNodeVersions(b.hintVersion, a.hintVersion);
    }
    if (a.hintVersion) return -1;
    if (b.hintVersion) return 1;
    return a.cmd.localeCompare(b.cmd);
  });
}

/**
 * 查找满足最低版本要求（默认 `>=22.13.0`）的系统 `node` 可执行文件：
 * 1. 非 Electron/Bun 宿主且 `execPath` 为标准 node、版本达标时直接复用 `execPath`；
 * 2. 否则在中性 `cwd` 下按序探测 `PATH` 候选，跳过不可用或版本低于最低要求的 shim/二进制；
 * 3. `PATH` 无达标候选时自动扫描常见版本管理器（Volta / nvm / fnm / asdf / mise / nodenv / n / Homebrew）与系统安装目录，按 semver 降序选取首个实测达标的真实二进制；
 * 4. Electron 宿主在全部系统候选不满足且自身内置 Node 达标时允许回退 `ELECTRON_RUN_AS_NODE=1`；Bun AOT 宿主绝不回退自身二进制。
 * @param {{
 *   execPath?: string,
 *   versions?: NodeJS.ProcessVersions | Record<string, any>,
 *   env?: NodeJS.ProcessEnv | Record<string, string | undefined>,
 *   platform?: string,
 *   homeDir?: string,
 *   cwd?: string,
 *   minVersion?: string,
 *   checkExecutable?: (candidate: string) => boolean,
 *   probeVersion?: (candidate: string, options: { cwd?: string, env?: NodeJS.ProcessEnv | Record<string, string | undefined> }) => string | null,
 *   listDir?: (dirPath: string) => DirEntryLite[],
 * }} [options]
 * @returns {ResolvedNodeRuntime}
 */
export function findSystemNode({
  execPath = process.execPath,
  versions = process.versions,
  env = process.env,
  platform = process.platform,
  homeDir,
  cwd,
  minVersion = MIN_NODE_VERSION,
  checkExecutable = defaultCheckExecutable,
  probeVersion = defaultProbeNodeVersion,
  listDir = defaultListDir,
} = {}) {
  const isElectron = Boolean(/** @type {any} */ (versions)?.electron);
  const isBun = Boolean(/** @type {any} */ (versions)?.bun);
  /** @type {{ highest: { cmd: string, how: string, version: ParsedNodeVersion } | null }} */
  const rejected = { highest: null };

  /**
   * @param {string} cmd
   * @param {string} how
   * @param {ParsedNodeVersion} parsed
   */
  const recordRejected = (cmd, how, parsed) => {
    if (!rejected.highest || compareNodeVersions(parsed, rejected.highest.version) > 0) {
      rejected.highest = { cmd, how, version: parsed };
    }
  };

  if (!isElectron && !isBun && isStandardNodeExecPath(execPath)) {
    const rawCurrentVersion = typeof versions?.node === 'string' ? versions.node : null;
    if (!rawCurrentVersion || isSupportedNodeVersion(rawCurrentVersion, minVersion)) {
      return { cmd: execPath, env: {}, how: 'execPath' };
    }
    const parsedCurrent = parseNodeVersion(rawCurrentVersion);
    if (parsedCurrent) recordRejected(execPath, 'execPath', parsedCurrent);
  }

  const effectiveEnv = env ?? {};
  const effectiveHome = resolveEffectiveHome(effectiveEnv, platform, homeDir);
  const probeCwd = resolveNeutralCwd([cwd, effectiveHome], { platform });
  /** @type {Record<string, string | undefined>} */
  const probeEnv = { ...effectiveEnv };
  delete probeEnv.ELECTRON_RUN_AS_NODE;

  const pathMod = platform === 'win32' ? path.win32 : path.posix;
  const pathDelimiter = platform === 'win32' ? ';' : ':';
  const rawPath = effectiveEnv.PATH ?? (platform === 'win32' ? effectiveEnv.Path : '') ?? '';
  const pathDirs = rawPath.split(pathDelimiter).map(dir => dir.trim()).filter(Boolean);
  const binNames = platform === 'win32' ? ['node.exe', 'node'] : ['node'];

  const seen = new Set();
  /** @param {string} candidate */
  const dedupeKey = candidate => {
    const normalized = pathMod.normalize(candidate);
    return platform === 'win32' ? normalized.toLowerCase() : normalized;
  };

  /**
   * @param {string} candidate
   * @param {string} how
   * @returns {ResolvedNodeRuntime | null}
   */
  const tryCandidate = (candidate, how) => {
    const key = dedupeKey(candidate);
    if (seen.has(key)) return null;
    seen.add(key);

    let executable = false;
    try {
      executable = Boolean(checkExecutable(candidate));
    } catch {
      executable = false;
    }
    if (!executable) return null;

    const probedRaw = probeVersion(candidate, { cwd: probeCwd, env: probeEnv });
    const parsed = parseNodeVersion(probedRaw);
    if (!parsed) return null;
    if (isSupportedNodeVersion(parsed, minVersion)) {
      return { cmd: candidate, env: {}, how };
    }
    recordRejected(candidate, how, parsed);
    return null;
  };

  // 1) 优先按 PATH 顺序在中性 cwd 下探测
  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const hit = tryCandidate(pathMod.join(dir, binName), `PATH:${dir}`);
      if (hit) return hit;
    }
  }

  // 2) 扫描常见版本管理器安装目录（按 semver 降序，优先实测满足最低版本的真实二进制）
  const managerCandidates = sortCandidatesByHintDesc(
    collectVersionManagerCandidates({ env: effectiveEnv, platform, homeDir: effectiveHome, listDir }),
  );
  /** @type {NodeCandidate[]} */
  const eligibleManagers = [];
  /** @type {NodeCandidate[]} */
  const belowMinManagers = [];
  for (const item of managerCandidates) {
    if (!item.hintVersion || isSupportedNodeVersion(item.hintVersion, minVersion)) {
      eligibleManagers.push(item);
    } else {
      belowMinManagers.push(item);
    }
  }

  for (const item of eligibleManagers) {
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
  }

  // 3) 扫描系统标准安装目录（Homebrew / /usr/local/bin / /usr/bin / Windows Program Files / scoop）
  for (const item of collectSystemDirCandidates({ env: effectiveEnv, platform, homeDir: effectiveHome })) {
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
  }

  // 4) Electron 宿主在内置 Node 满足最低版本（或未提供版本号）时允许回退 ELECTRON_RUN_AS_NODE=1
  if (isElectron) {
    const electronNodeVersion = typeof versions?.node === 'string' ? versions.node : null;
    if (!electronNodeVersion || isSupportedNodeVersion(electronNodeVersion, minVersion)) {
      return { cmd: execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'execPath+ELECTRON_RUN_AS_NODE' };
    }
    const parsedElectron = parseNodeVersion(electronNodeVersion);
    if (parsedElectron) recordRejected(execPath, 'electron', parsedElectron);
  }

  // 5) 全量不满足时，仅补充探测最高版本的版本管理器候选以便给出准确诊断
  for (const item of belowMinManagers) {
    if (rejected.highest && item.hintVersion && compareNodeVersions(item.hintVersion, rejected.highest.version) <= 0) {
      break;
    }
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
    if (rejected.highest && item.hintVersion && compareNodeVersions(rejected.highest.version, item.hintVersion) >= 0) {
      break;
    }
  }

  if (rejected.highest) {
    throw new Error(
      `未找到系统 node 可执行文件或版本过低：已检测到最高版本 v${rejected.highest.version.raw}（${rejected.highest.cmd}），要求 Node.js >= ${minVersion}（当前宿主 ${execPath || 'unknown'}），请安装 Node.js >= ${minVersion} 并确保 node 在 PATH 中。`,
    );
  }
  throw new Error(
    `未找到系统 node 可执行文件（要求 Node.js >= ${minVersion}，当前宿主 ${execPath || 'unknown'} 非标准 Node 运行时），请安装 Node.js >= ${minVersion} 并确保 node 在 PATH 中。`,
  );
}
