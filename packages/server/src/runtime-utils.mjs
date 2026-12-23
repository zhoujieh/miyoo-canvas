import { createHash, timingSafeEqual } from 'node:crypto';
import { accessSync, constants, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function isReadableDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  try {
    if (!statSync(dirPath).isDirectory()) return false;
    accessSync(dirPath, constants.R_OK | constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function isStandardNodeExecPath(execPath) {
  if (typeof execPath !== 'string' || !execPath) return false;
  const base = path.basename(execPath.replaceAll('\\', '/')).toLowerCase();
  return base === 'node' || base === 'node.exe';
}

/**
 * 查找用于启动 `.mjs` 脚本的系统 `node` 可执行文件；非 Electron/Bun 宿主仅在 execPath 为标准 node 时直接复用。
 * Electron 宿主找不到系统 node 时允许回退 ELECTRON_RUN_AS_NODE=1；Bun AOT 宿主绝不回退自身二进制。
 */
export function findSystemNode({
  execPath = process.execPath,
  versions = process.versions,
  env = process.env,
  platform = process.platform,
  checkExecutable = (candidate) => {
    accessSync(candidate, constants.X_OK);
    return statSync(candidate).isFile();
  },
} = {}) {
  const isElectron = Boolean(versions?.electron);
  const isBun = Boolean(versions?.bun);
  if (!isElectron && !isBun && isStandardNodeExecPath(execPath)) {
    return { cmd: execPath, env: {}, how: 'execPath' };
  }
  const dirs = (env?.PATH || '').split(path.delimiter).filter(Boolean);
  const candidates = platform === 'win32' ? ['node.exe', 'node'] : ['node'];
  const searchDirs = platform === 'win32'
    ? dirs
    : [...dirs, '/usr/local/bin', '/opt/homebrew/bin'];
  for (const dir of searchDirs) {
    for (const binName of candidates) {
      const candidate = path.join(dir, binName);
      try {
        if (checkExecutable(candidate)) {
          return { cmd: candidate, env: {}, how: `PATH:${dir}` };
        }
      } catch { /* 尝试下一个目录。 */ }
    }
  }
  if (isElectron) {
    return { cmd: execPath, env: { ELECTRON_RUN_AS_NODE: '1' }, how: 'execPath+ELECTRON_RUN_AS_NODE' };
  }
  throw new Error(
    `未找到系统 node 可执行文件（当前宿主 ${execPath || 'unknown'} 非标准 Node 运行时），请安装 Node.js >= 22.13.0 并确保 node 在 PATH 中。`,
  );
}

/**
 * 解析可用的子进程 cwd：优先使用调用方传入且存在可读的目录，否则回退 fallbackDir（默认 homedir()）。
 */
export function resolveSafeCwd(preferredDir, fallbackDir = homedir()) {
  if (isReadableDir(preferredDir)) return preferredDir;
  if (isReadableDir(fallbackDir)) return fallbackDir;
  const home = homedir();
  if (isReadableDir(home)) return home;
  return undefined;
}

/**
 * 校验当前进程 cwd 是否有效；失效时自动切换至 fallbackDir（默认 homedir()），兜底异常不阻断启动。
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
 * 常量时间字符串比对：任一参数非字符串或长度不一致时返回 `false`。
 */
export function safeEqualText(provided, expected) {
  if (typeof provided !== 'string' || typeof expected !== 'string') return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * 判断值是否为非数组普通对象。
 */
export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 根据 Orca 会话 ID 推导预期的 `orca-<12位hex>` Agent ID。
 */
export function expectedOrcaAgentId(sessionId) {
  return 'orca-' + createHash('sha256').update(sessionId).digest('hex').slice(0, 12);
}

/**
 * 判断当前模块是否作为 CLI 入口脚本直接运行。
 */
export function isMainEntry(moduleUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  try {
    return realpathSync(argv1) === realpathSync(fileURLToPath(moduleUrl));
  } catch {
    return path.resolve(argv1) === fileURLToPath(moduleUrl);
  }
}

/**
 * 创建轻量异步串行队列，保证后入任务等待前序任务结算后再执行。
 */
export function createSerialQueue() {
  let tail = Promise.resolve();
  return function enqueue(task) {
    const next = tail.then(task, task);
    tail = next.catch(() => {});
    return next;
  };
}
