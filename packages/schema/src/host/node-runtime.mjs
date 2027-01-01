// @ts-check
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';

export const MIN_NODE_VERSION = '22.13.0';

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
 * 解析可用的子进程 cwd：优先使用调用方传入且存在可读的目录，否则回退 fallbackDir（默认 homedir()）。
 * @param {string | undefined | null} preferredDir
 * @param {string} [fallbackDir]
 * @returns {string | undefined}
 */
export function resolveSafeCwd(preferredDir, fallbackDir = homedir()) {
  if (typeof preferredDir === 'string' && isReadableDir(preferredDir)) return preferredDir;
  if (isReadableDir(fallbackDir)) return fallbackDir;
  const home = homedir();
  if (isReadableDir(home)) return home;
  return undefined;
}

/**
 * 校验当前进程 cwd 是否有效；失效时自动切换至 fallbackDir（默认 homedir()）。
 * @param {string} [fallbackDir]
 * @param {{ getCwd?: () => string, chdir?: (dir: string) => void }} [options]
 * @returns {{ changed: boolean, cwd: string | null }}
 */
export function ensureSafeProcessCwd(
  fallbackDir = homedir(),
  { getCwd = () => process.cwd(), chdir = dir => process.chdir(dir) } = {},
) {
  try {
    const current = getCwd();
    if (isReadableDir(current)) return { changed: false, cwd: current };
  } catch {
    // 当前工作目录已被清理或不可访问，继续尝试回退到安全目录。
  }
  const target = resolveSafeCwd(fallbackDir, homedir());
  if (!target) return { changed: false, cwd: null };
  try {
    chdir(target);
    return { changed: true, cwd: target };
  } catch {
    return { changed: false, cwd: null };
  }
}

/**
 * 解析 Node.js 版本字符串为三段 semver。
 * @param {unknown} value
 * @returns {ParsedNodeVersion | null}
 */
export function parseNodeVersion(value) {
  if (typeof value !== 'string') return null;
  const match = SEMVER_VERSION_RE.exec(value.trim());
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
 * 解析用于执行 Node 探测或拉起 `server.mjs` 的中性工作目录。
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
  for (const candidate of [...candidates, ...fallbackDirs]) {
    if (typeof candidate !== 'string' || !candidate.trim()) continue;
    if (!checkDir(candidate)) continue;
    if (excludeDir && isSameOrInsideDir(excludeDir, candidate, platform)) continue;
    return candidate;
  }
  return undefined;
}

/** @param {unknown} execPath */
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

/** @param {string} dirPath @returns {DirEntryLite[]} */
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
  if (platform === 'win32') return env?.USERPROFILE || env?.HOME || homedir();
  return env?.HOME || homedir();
}

/** @param {Array<string | null | undefined>} items @returns {string[]} */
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
 * @param {NodeCandidate[]} collected
 * @param {(dirPath: string) => DirEntryLite[]} listDir
 * @param {{ versionsRoot?: string | null, manager: string, buildBinPath: (entryName: string) => string }} params
 */
function scanManagerVersionDirs(collected, listDir, { versionsRoot, manager, buildBinPath }) {
  if (!versionsRoot) return;
  for (const entry of listDir(versionsRoot)) {
    if (!entry.isDirectory || entry.name.startsWith('.')) continue;
    collected.push({
      cmd: buildBinPath(entry.name),
      how: `${manager}:${entry.name}`,
      hintVersion: parseNodeVersion(entry.name),
    });
  }
}

/**
 * @param {{ env: Record<string, string | undefined> | NodeJS.ProcessEnv, homeDir: string, listDir: (dirPath: string) => DirEntryLite[] }} params
 * @returns {NodeCandidate[]}
 */
function collectWin32ManagerCandidates({ env, homeDir, listDir }) {
  const pathMod = path.win32;
  /** @type {NodeCandidate[]} */
  const collected = [];
  const localAppData = env.LOCALAPPDATA || pathMod.join(homeDir, 'AppData', 'Local');
  const appData = env.APPDATA || pathMod.join(homeDir, 'AppData', 'Roaming');

  const voltaHome = env.VOLTA_HOME || pathMod.join(localAppData, 'Volta');
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(voltaHome, 'tools', 'image', 'node'),
    manager: 'volta',
    buildBinPath: ver => pathMod.join(voltaHome, 'tools', 'image', 'node', ver, 'node.exe'),
  });
  const nvmHome = env.NVM_HOME || pathMod.join(appData, 'nvm');
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: nvmHome,
    manager: 'nvm',
    buildBinPath: ver => pathMod.join(nvmHome, ver, 'node.exe'),
  });
  for (const root of uniqueNonEmptyStrings([env.FNM_DIR, pathMod.join(appData, 'fnm'), pathMod.join(localAppData, 'fnm')])) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, 'node-versions'),
      manager: 'fnm',
      buildBinPath: ver => pathMod.join(root, 'node-versions', ver, 'installation', 'node.exe'),
    });
  }
  for (const root of uniqueNonEmptyStrings([env.MISE_DATA_DIR, pathMod.join(localAppData, 'mise')])) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, 'installs', 'node'),
      manager: 'mise',
      buildBinPath: ver => pathMod.join(root, 'installs', 'node', ver, 'node.exe'),
    });
  }
  return collected;
}

/**
 * @param {{ env: Record<string, string | undefined> | NodeJS.ProcessEnv, homeDir: string, listDir: (dirPath: string) => DirEntryLite[] }} params
 * @returns {NodeCandidate[]}
 */
function collectPosixManagerCandidates({ env, homeDir, listDir }) {
  const pathMod = path.posix;
  /** @type {NodeCandidate[]} */
  const collected = [];
  const voltaHome = env.VOLTA_HOME || pathMod.join(homeDir, '.volta');
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(voltaHome, 'tools', 'image', 'node'),
    manager: 'volta',
    buildBinPath: ver => pathMod.join(voltaHome, 'tools', 'image', 'node', ver, 'bin', 'node'),
  });
  const nvmDir = env.NVM_DIR || pathMod.join(homeDir, '.nvm');
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(nvmDir, 'versions', 'node'),
    manager: 'nvm',
    buildBinPath: ver => pathMod.join(nvmDir, 'versions', 'node', ver, 'bin', 'node'),
  });
  const fnmRoots = uniqueNonEmptyStrings([
    env.FNM_DIR,
    pathMod.join(homeDir, '.local', 'share', 'fnm'),
    pathMod.join(homeDir, 'Library', 'Application Support', 'fnm'),
    pathMod.join(homeDir, '.fnm'),
  ]);
  for (const root of fnmRoots) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, 'node-versions'),
      manager: 'fnm',
      buildBinPath: ver => pathMod.join(root, 'node-versions', ver, 'installation', 'bin', 'node'),
    });
  }
  const asdfDataDir = env.ASDF_DATA_DIR || pathMod.join(homeDir, '.asdf');
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(asdfDataDir, 'installs', 'nodejs'),
    manager: 'asdf',
    buildBinPath: ver => pathMod.join(asdfDataDir, 'installs', 'nodejs', ver, 'bin', 'node'),
  });
  const miseRoots = uniqueNonEmptyStrings([
    env.MISE_DATA_DIR,
    env.XDG_DATA_HOME ? pathMod.join(env.XDG_DATA_HOME, 'mise') : undefined,
    pathMod.join(homeDir, '.local', 'share', 'mise'),
  ]);
  for (const root of miseRoots) {
    scanManagerVersionDirs(collected, listDir, {
      versionsRoot: pathMod.join(root, 'installs', 'node'),
      manager: 'mise',
      buildBinPath: ver => pathMod.join(root, 'installs', 'node', ver, 'bin', 'node'),
    });
  }
  const nodenvRoot = env.NODENV_ROOT || pathMod.join(homeDir, '.nodenv');
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(nodenvRoot, 'versions'),
    manager: 'nodenv',
    buildBinPath: ver => pathMod.join(nodenvRoot, 'versions', ver, 'bin', 'node'),
  });
  const nPrefix = env.N_PREFIX || '/usr/local';
  scanManagerVersionDirs(collected, listDir, {
    versionsRoot: pathMod.join(nPrefix, 'n', 'versions', 'node'),
    manager: 'n',
    buildBinPath: ver => pathMod.join(nPrefix, 'n', 'versions', 'node', ver, 'bin', 'node'),
  });
  for (const optDir of ['/opt/homebrew/opt', '/usr/local/opt']) {
    for (const entry of listDir(optDir)) {
      if (!entry.isDirectory) continue;
      const match = HOMEBREW_NODE_DIR_RE.exec(entry.name);
      if (!match) continue;
      const hintVersion = match[1]
        ? { major: Number(match[1]), minor: match[2] !== undefined ? Number(match[2]) : 999, patch: 0, raw: `${match[1]}.${match[2] ?? '0'}.0` }
        : null;
      collected.push({ cmd: pathMod.join(optDir, entry.name, 'bin', 'node'), how: `homebrew:${entry.name}`, hintVersion });
    }
  }
  return collected;
}

/**
 * @param {{ env: Record<string, string | undefined> | NodeJS.ProcessEnv, platform: string, homeDir: string }} params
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
    return dirs.map(dir => ({ cmd: pathMod.join(dir, 'node.exe'), how: `system:${dir}`, hintVersion: null }));
  }
  return ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'].map(dir => ({
    cmd: pathMod.join(dir, 'node'),
    how: `system:${dir}`,
    hintVersion: null,
  }));
}

/** @param {NodeCandidate[]} list @returns {NodeCandidate[]} */
function sortCandidatesByHintDesc(list) {
  return [...list].sort((a, b) => {
    if (a.hintVersion && b.hintVersion) return compareNodeVersions(b.hintVersion, a.hintVersion);
    if (a.hintVersion) return -1;
    if (b.hintVersion) return 1;
    return a.cmd.localeCompare(b.cmd);
  });
}

/**
 * 查找满足最低版本要求（默认 `>=22.13.0`）的系统 `node` 可执行文件。
 * @param {{
 *   execPath?: string,
 *   versions?: NodeJS.ProcessVersions | Record<string, unknown>,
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
  const versionRec = /** @type {Record<string, unknown>} */ (versions ?? {});
  const isElectron = Boolean(versionRec.electron);
  const isBun = Boolean(versionRec.bun);
  /** @type {{ highest: { cmd: string, how: string, version: ParsedNodeVersion } | null }} */
  const rejected = { highest: null };
  /** @param {string} cmd @param {string} how @param {ParsedNodeVersion} parsed */
  const recordRejected = (cmd, how, parsed) => {
    if (!rejected.highest || compareNodeVersions(parsed, rejected.highest.version) > 0) {
      rejected.highest = { cmd, how, version: parsed };
    }
  };

  if (!isElectron && !isBun && isStandardNodeExecPath(execPath)) {
    const rawCurrentVersion = typeof versionRec.node === 'string' ? versionRec.node : null;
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
  const rawPath = effectiveEnv.PATH ?? (platform === 'win32' ? effectiveEnv.Path : '') ?? '';
  const pathDirs = rawPath.split(platform === 'win32' ? ';' : ':').map(dir => dir.trim()).filter(Boolean);
  const binNames = platform === 'win32' ? ['node.exe', 'node'] : ['node'];
  const seen = new Set();

  /** @param {string} candidate @param {string} how @returns {ResolvedNodeRuntime | null} */
  const tryCandidate = (candidate, how) => {
    const normalized = pathMod.normalize(candidate);
    const key = platform === 'win32' ? normalized.toLowerCase() : normalized;
    if (seen.has(key)) return null;
    seen.add(key);
    let executable = false;
    try { executable = Boolean(checkExecutable(candidate)); } catch { executable = false; }
    if (!executable) return null;
    const parsed = parseNodeVersion(probeVersion(candidate, { cwd: probeCwd, env: probeEnv }));
    if (!parsed) return null;
    if (isSupportedNodeVersion(parsed, minVersion)) return { cmd: candidate, env: {}, how };
    recordRejected(candidate, how, parsed);
    return null;
  };

  for (const dir of pathDirs) {
    for (const binName of binNames) {
      const hit = tryCandidate(pathMod.join(dir, binName), `PATH:${dir}`);
      if (hit) return hit;
    }
  }

  const rawManagers = platform === 'win32'
    ? collectWin32ManagerCandidates({ env: effectiveEnv, homeDir: effectiveHome, listDir })
    : collectPosixManagerCandidates({ env: effectiveEnv, homeDir: effectiveHome, listDir });
  const managerCandidates = sortCandidatesByHintDesc(rawManagers);
  /** @type {NodeCandidate[]} */
  const belowMinManagers = [];
  for (const item of managerCandidates) {
    if (!item.hintVersion || isSupportedNodeVersion(item.hintVersion, minVersion)) {
      const hit = tryCandidate(item.cmd, item.how);
      if (hit) return hit;
    } else {
      belowMinManagers.push(item);
    }
  }

  for (const item of collectSystemDirCandidates({ env: effectiveEnv, platform, homeDir: effectiveHome })) {
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
  }

  if (isElectron) {
    const electronNodeVersion = typeof versionRec.node === 'string' ? versionRec.node : null;
    if (!electronNodeVersion || isSupportedNodeVersion(electronNodeVersion, minVersion)) {
      return { cmd: execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'execPath+ELECTRON_RUN_AS_NODE' };
    }
    const parsedElectron = parseNodeVersion(electronNodeVersion);
    if (parsedElectron) recordRejected(execPath, 'electron', parsedElectron);
  }

  for (const item of belowMinManagers) {
    if (rejected.highest && item.hintVersion && compareNodeVersions(item.hintVersion, rejected.highest.version) <= 0) break;
    const hit = tryCandidate(item.cmd, item.how);
    if (hit) return hit;
    if (rejected.highest && item.hintVersion && compareNodeVersions(rejected.highest.version, item.hintVersion) >= 0) break;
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
