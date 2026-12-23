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
