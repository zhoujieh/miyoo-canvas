// @ts-check
import { spawn } from 'node:child_process';
import { lstat, mkdir, readlink, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { disposeQuietly, formatErrorMessage, ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { redactHeadersAndSecrets } from './public-redaction.mjs';

const DEFAULT_COMMAND_TIMEOUT_MS = 15_000;
export const DEFAULT_MAX_PIPE_FRAME_BYTES = 32 * 1024 * 1024;
const STDERR_TAIL_LIMIT = 4096;
const SINGLETON_LOCK_FILES = ['SingletonLock', 'SingletonSocket', 'SingletonCookie'];

function logUnexpected(/** @type {string} */ label, /** @type {unknown} */ error) {
  console.error(`[miyoo-docs-browser] ${label}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

function isExpectedTargetClosedError(/** @type {unknown} */ error) {
  const msg = formatErrorMessage(error);
  return /Chrome 进程未运行|Chrome 进程已退出|Target closed|Session with given id not found|No target with given id|was destroyed/i.test(msg);
}

function logCdpUnexpected(/** @type {string} */ label, /** @type {unknown} */ error) {
  if (!isExpectedTargetClosedError(error)) logUnexpected(label, error);
}

function createStderrTailBuffer(limit = STDERR_TAIL_LIMIT) {
  let text = '';
  return {
    push(/** @type {any} */ chunk) {
      const next = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
      text += next;
      if (text.length > limit) text = text.slice(-limit);
    },
    read() {
      return text.trim();
    },
  };
}

/**
 * 清洗 Headless Chrome 默认 UA 中的 HeadlessChrome/ 标识，减少外部站点风控误判。
 * @param {unknown} userAgent
 * @returns {string}
 */
export function sanitizeHeadlessUserAgent(userAgent) {
  if (typeof userAgent !== 'string' || !userAgent) return '';
  return userAgent.replace(/HeadlessChrome\//g, 'Chrome/');
}

/**
 * 按 0x00 字节边界切分 CDP pipeOut 二进制流：使用 Buffer[] 累积避免 O(N^2) 拷贝，并限制单帧最大字节数防 OOM。
 * @param {(msg: any) => void} onMessage
 * @param {(error: unknown) => void} [onError]
 * @param {{ maxFrameBytes?: number }} [options]
 */
export function createPipeMessageParser(onMessage, onError, { maxFrameBytes = DEFAULT_MAX_PIPE_FRAME_BYTES } = {}) {
  /** @type {Buffer[]} */
  let chunks = [];
  let totalBytes = 0;
  let droppingOversized = false;

  /** @param {Buffer} segment */
  function flushFrame(segment) {
    if (droppingOversized) {
      droppingOversized = false;
      chunks = [];
      totalBytes = 0;
      return;
    }
    const frameBytes = totalBytes + segment.length;
    if (frameBytes === 0) return;
    if (frameBytes > maxFrameBytes) {
      chunks = [];
      totalBytes = 0;
      onError?.(new Error(`CDP 管道单帧超出上限（>${maxFrameBytes} 字节）`));
      return;
    }
    const frame = chunks.length === 0
      ? segment
      : Buffer.concat(segment.length > 0 ? [...chunks, segment] : chunks, frameBytes);
    chunks = [];
    totalBytes = 0;
    let msg;
    try {
      msg = JSON.parse(frame.toString('utf8'));
    } catch (err) {
      if (!(err instanceof SyntaxError)) onError?.(err);
      return;
    }
    onMessage(msg);
  }

  return function push(/** @type {Buffer | Uint8Array | string} */ chunk) {
    const buf = Buffer.isBuffer(chunk)
      ? chunk
      : (typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : Buffer.from(chunk));
    if (buf.length === 0) return;
    let offset = 0;
    while (offset < buf.length) {
      const nulIdx = buf.indexOf(0x00, offset);
      if (nulIdx === -1) break;
      flushFrame(buf.subarray(offset, nulIdx));
      offset = nulIdx + 1;
    }
    if (offset >= buf.length || droppingOversized) return;
    const tail = buf.subarray(offset);
    if (totalBytes + tail.length > maxFrameBytes) {
      droppingOversized = true;
      chunks = [];
      totalBytes = 0;
      onError?.(new Error(`CDP 管道单帧超出上限（>${maxFrameBytes} 字节）`));
      return;
    }
    chunks.push(offset > 0 ? Buffer.from(tail) : tail);
    totalBytes += tail.length;
  };
}

/**
 * 探测并清理确认为本机已死进程遗留的 Chrome SingletonLock 孤儿锁。
 * 若锁指向存活进程、远端主机或格式无法确认，绝不误删。
 * @param {string} profileDir
 * @param {{ killFn?: (pid: number, signal?: number | NodeJS.Signals) => boolean, hostnameFn?: () => string }} [options]
 * @returns {Promise<boolean>}
 */
export async function cleanStaleSingletonLock(profileDir, {
  killFn = (pid, sig) => process.kill(pid, sig),
  hostnameFn = () => os.hostname(),
} = {}) {
  const lockPath = path.join(profileDir, 'SingletonLock');
  const stats = await ignoreExpectedError(() => lstat(lockPath), ['ENOENT', 'ENOTDIR'], null);
  if (!stats || !stats.isSymbolicLink()) return false;

  const target = await ignoreExpectedError(() => readlink(lockPath), ['ENOENT', 'EINVAL'], '');
  const match = /^(.+)-(\d+)$/.exec(target);
  if (!match) return false;

  const lockHost = match[1];
  const pid = Number(match[2]);
  if (!Number.isInteger(pid) || pid <= 0) return false;

  const localHost = hostnameFn();
  if (!localHost || lockHost.toLowerCase() !== localHost.toLowerCase()) return false;

  try {
    killFn(pid, 0);
    return false;
  } catch (error) {
    const err = /** @type {NodeJS.ErrnoException} */ (error);
    if (err?.code !== 'ESRCH') return false;
  }

  for (const name of SINGLETON_LOCK_FILES) {
    await ignoreExpectedError(() => unlink(path.join(profileDir, name)), ['ENOENT'], undefined);
  }
  return true;
}

/**
 * 优雅关闭 Chrome 子进程（Browser.close -> SIGTERM -> SIGKILL 兜底）。
 * @param {{ child: any, call: (method: string) => Promise<any>, exitPromise: Promise<any>, isClosed: () => boolean }} params
 */
async function closeChildGracefully({ child, call, exitPromise, isClosed }) {
  /** @type {ReturnType<typeof setTimeout> | null} */
  let graceTimer = null;
  await Promise.race([
    disposeQuietly(() => call('Browser.close'), err => logCdpUnexpected('发送 Browser.close 失败', err)),
    new Promise(resolve => { graceTimer = setTimeout(resolve, 600); graceTimer.unref?.(); }),
  ]);
  if (graceTimer) clearTimeout(graceTimer);
  if (isClosed()) return;
  disposeQuietly(() => child.kill('SIGTERM'), err => { if (!isExpectedErrorCode(err, ['ESRCH'])) logUnexpected('SIGTERM Chrome 失败', err); });
  const forceTimer = setTimeout(() => {
    if (!isClosed()) disposeQuietly(() => child.kill('SIGKILL'), err => { if (!isExpectedErrorCode(err, ['ESRCH'])) logUnexpected('SIGKILL Chrome 失败', err); });
  }, 2000);
  forceTimer.unref?.();
  try {
    await exitPromise;
  } finally {
    clearTimeout(forceTimer);
  }
}

/**
 * 通过 --remote-debugging-pipe 启动本机 Chrome 并提供 CDP 指令调用与事件分发。
 * 严格保留 stderr 尾行缓冲（绝不 stdio: 'ignore' 静默吞错）。
 * @param {{ executable: string, profileDir: string, args: string[], spawnImpl?: any, commandTimeoutMs?: number, onUnexpectedExit?: (reason: string) => void }} params
 */
export async function launchChromePipeSession({
  executable,
  profileDir,
  args,
  spawnImpl = spawn,
  commandTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
  onUnexpectedExit,
}) {
  await mkdir(profileDir, { recursive: true });
  await cleanStaleSingletonLock(profileDir);
  const child = spawnImpl(executable, args, {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stderrTail = createStderrTailBuffer();
  child.stderr?.on?.('data', (/** @type {any} */ chunk) => stderrTail.push(chunk));
  /** @type {Map<number, any>} */
  const pending = new Map();
  /** @type {Set<(msg: any) => void>} */
  const eventListeners = new Set();
  let serial = 0;
  let closed = false;
  let intentionalClose = false;

  function rejectAllPending(/** @type {string} */ reason) {
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error(reason));
    }
    pending.clear();
  }

  const exitPromise = new Promise(resolve => {
    child.once('close', (/** @type {any} */ code, /** @type {any} */ signal) => {
      closed = true;
      const tail = redactHeadersAndSecrets(stderrTail.read());
      const suffix = tail ? `（stderr: ${tail.slice(-300)}）` : '';
      const reason = `Chrome 进程已退出（code=${code ?? 'null'}, signal=${signal ?? 'none'}）${suffix}`;
      rejectAllPending(reason);
      if (!intentionalClose) onUnexpectedExit?.(reason);
      resolve({ code, signal, stderr: tail });
    });
  });

  child.on('error', (/** @type {any} */ error) => {
    closed = true;
    const tail = redactHeadersAndSecrets(stderrTail.read());
    const baseMsg = redactHeadersAndSecrets(formatErrorMessage(error));
    const detail = tail ? `${baseMsg}（stderr: ${tail.slice(-300)}）` : baseMsg;
    rejectAllPending(`启动本机 Chrome 失败：${detail}`);
    if (!intentionalClose) onUnexpectedExit?.(`启动本机 Chrome 失败：${detail}`);
  });

  const pipeIn = child.stdio?.[3];
  const pipeOut = child.stdio?.[4];
  if (!pipeIn || !pipeOut) {
    disposeQuietly(() => child.kill?.('SIGTERM'), err => { if (!isExpectedErrorCode(err, ['ESRCH'])) logUnexpected('终止异常 Chrome 进程失败', err); });
    throw new Error('无法建立 Chrome CDP 调试管道');
  }

  pipeIn.on('error', () => {
    if (!closed) disposeQuietly(() => child.kill?.('SIGTERM'));
  });
  pipeOut.on('error', () => {
    if (!closed) disposeQuietly(() => child.kill?.('SIGTERM'));
  });

  const parsePipeChunk = createPipeMessageParser(msg => {
    if (msg.method) {
      for (const listener of eventListeners) {
        disposeQuietly(() => listener(msg), err => logUnexpected('CDP 事件监听器异常', err));
      }
      return;
    }
    const req = pending.get(msg.id);
    if (!req) return;
    pending.delete(msg.id);
    clearTimeout(req.timer);
    if (msg.error) {
      req.reject(new Error(msg.error.message || `CDP 指令失败：${req.method}`));
    } else {
      req.resolve(msg.result ?? {});
    }
  }, err => logUnexpected('解析 CDP 管道消息失败', err));
  pipeOut.on('data', parsePipeChunk);

  /** @param {string} method @param {Record<string, any>} [params] @param {string} [sessionId] @param {{ timeoutMs?: number }} [callOptions] @returns {Promise<any>} */
  function call(method, params = {}, sessionId = undefined, callOptions = undefined) {
    if (closed) {
      const tail = redactHeadersAndSecrets(stderrTail.read());
      return Promise.reject(new Error(tail ? `Chrome 进程未运行（${tail.slice(-200)}）` : 'Chrome 进程未运行'));
    }
    const id = ++serial;
    const effectiveTimeoutMs = Number(callOptions?.timeoutMs) > 0 ? Number(callOptions?.timeoutMs) : commandTimeoutMs;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP 指令超时：${method}`));
      }, effectiveTimeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      const payload = sessionId ? { id, method, params, sessionId } : { id, method, params };
      try {
        pipeIn.write(JSON.stringify(payload) + '\0');
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  /** @type {Promise<void> | null} */
  let closePromise = null;
  async function close() {
    if (closed) return;
    if (closePromise) return closePromise;
    intentionalClose = true;
    closePromise = closeChildGracefully({ child, call, exitPromise, isClosed: () => closed });
    return closePromise;
  }

  return {
    get pid() { return child.pid ?? null; },
    get closed() { return closed; },
    get stderrTail() { return stderrTail.read(); },
    call,
    /** @param {(msg: any) => void} listener */
    onEvent(listener) {
      eventListeners.add(listener);
      return () => eventListeners.delete(listener);
    },
    close,
  };
}
