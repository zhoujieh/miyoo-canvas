// @ts-check
import { redactHeadersAndSecrets } from '../security-public/public-redaction.mjs';

export const SIDECAR_KILL_GRACE_MS = 1500;
export const SIDECAR_STDERR_RING_BYTES = 4096;
export const SIDECAR_STDERR_LOG_MAX_BYTES = 512;

/** @type {Set<any>} */
const activeSidecarProcesses = new Set();
let globalExitHookInstalled = false;

/** @param {any} child */
function isChildAlreadyExited(child) {
  if (!child) return true;
  const hasExitCode = child.exitCode !== null && child.exitCode !== undefined;
  const hasSignalCode = child.signalCode !== null && child.signalCode !== undefined;
  return hasExitCode || hasSignalCode;
}

function ensureGlobalSidecarExitHook() {
  if (globalExitHookInstalled) return;
  globalExitHookInstalled = true;
  process.once('exit', () => {
    for (const child of [...activeSidecarProcesses]) {
      activeSidecarProcesses.delete(child);
      if (isChildAlreadyExited(child)) continue;
      try { child.kill?.('SIGKILL'); } catch { /* 进程退出同步兜底忽略 ESRCH */ }
    }
  });
}

/**
 * 将语音边车子进程登记至全局退出兜底集合，主进程退出时同步发送 SIGKILL 防孤儿泄漏
 * @param {any} child
 * @returns {() => void}
 */
export function trackSidecarProcess(child) {
  if (!child || typeof child.kill !== 'function') return () => {};
  ensureGlobalSidecarExitHook();
  activeSidecarProcesses.add(child);
  const untrack = () => { activeSidecarProcesses.delete(child); };
  child.once?.('exit', untrack);
  return untrack;
}

export function getTrackedSidecarCount() {
  return activeSidecarProcesses.size;
}

/**
 * 按 UTF-8 字节边界安全截取尾部文本，避免切半多字节字符
 * @param {string} text
 * @param {number} maxBytes
 */
function sliceUtf8Tail(text, maxBytes) {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let start = buf.length - maxBytes;
  while (start < buf.length && (buf[start] & 0xc0) === 0x80) start += 1;
  return buf.subarray(start).toString('utf8').trim();
}

/**
 * 为语音边车挂载固定 4KB 环形 stderr 尾部缓冲：
 * - ready 前后持续定长覆盖写入，零无限增长；
 * - 仅在启动失败或 ready 后非预期异常退出时打印脱敏尾行，主动停止静默回收
 * @param {any} child
 * @param {{ tag?: string, prefix?: string, logger?: any, ringBytes?: number, maxLogBytes?: number }} [opts]
 */
export function attachSidecarStderr(child, {
  tag = 'miyoo-voice-sidecar',
  prefix = '',
  logger = console,
  ringBytes = SIDECAR_STDERR_RING_BYTES,
  maxLogBytes = SIDECAR_STDERR_LOG_MAX_BYTES,
} = {}) {
  const capacity = Number.isInteger(ringBytes) && ringBytes > 0 ? ringBytes : SIDECAR_STDERR_RING_BYTES;
  const ring = Buffer.allocUnsafe(capacity);
  let writePos = 0;
  let size = 0;
  let ready = false;
  let expectedStop = false;
  let detached = false;
  let logged = false;

  /** @param {any} chunk */
  const onData = chunk => {
    if (detached || !chunk) return;
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    if (buf.length === 0) return;
    if (buf.length >= capacity) {
      buf.copy(ring, 0, buf.length - capacity);
      writePos = 0;
      size = capacity;
      return;
    }
    const firstLen = Math.min(buf.length, capacity - writePos);
    buf.copy(ring, writePos, 0, firstLen);
    if (buf.length > firstLen) {
      buf.copy(ring, 0, firstLen);
    }
    writePos = (writePos + buf.length) % capacity;
    size = Math.min(capacity, size + buf.length);
  };

  const readFormattedTail = () => {
    if (size === 0) return '';
    const ordered = size < capacity
      ? ring.subarray(0, size)
      : Buffer.concat([ring.subarray(writePos), ring.subarray(0, writePos)], capacity);
    let start = 0;
    while (start < ordered.length && (ordered[start] & 0xc0) === 0x80) start += 1;
    const rawUtf8 = ordered.subarray(start).toString('utf8');
    const redacted = redactHeadersAndSecrets(rawUtf8).replace(/\s+/g, ' ').trim();
    if (!redacted) return '';
    return sliceUtf8Tail(redacted, maxLogBytes);
  };

  const detach = () => {
    if (detached) return;
    detached = true;
    size = 0;
    writePos = 0;
    if (typeof child?.stderr?.off === 'function') child.stderr.off('data', onData);
    else child?.stderr?.removeListener?.('data', onData);
    child?.stderr?.resume?.();
  };

  /** @param {string} reason */
  const emitFailureLog = reason => {
    if (logged || expectedStop) return;
    const snippet = readFormattedTail();
    if (!snippet) return;
    logged = true;
    const label = prefix ? `${prefix}${reason}` : reason;
    logger?.error?.(`[${tag}] ${label} stderr: ${snippet}`);
  };

  const onChildExit = () => {
    if (!expectedStop) {
      emitFailureLog(ready ? '运行期异常退出' : '启动后异常退出');
    }
    detach();
  };

  child?.stderr?.on?.('data', onData);
  child?.stderr?.resume?.();
  child?.once?.('exit', onChildExit);

  return {
    capacity,
    get bufferedBytes() { return size; },
    markReady() { ready = true; },
    markStopping() { expectedStop = true; },
    /** @param {string} reason */
    logFailure(reason) {
      emitFailureLog(reason);
      detach();
    },
    detach,
  };
}

/**
 * 终止语音边车子进程：立即发送 SIGTERM，超时 1500ms 未退出则升级 SIGKILL 硬回收
 * @param {any} child
 * @param {{ graceMs?: number, isExited?: () => boolean, setTimer?: typeof setTimeout, clearTimer?: typeof clearTimeout }} [opts]
 * @returns {Promise<boolean>}
 */
export function terminateSidecarProcess(child, {
  graceMs = SIDECAR_KILL_GRACE_MS,
  isExited = undefined,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
} = {}) {
  const checkDone = () => Boolean(isExited?.()) || isChildAlreadyExited(child);
  if (!child || typeof child.kill !== 'function' || checkDone()) {
    activeSidecarProcesses.delete(child);
    return Promise.resolve(false);
  }
  try { child.kill('SIGTERM'); } catch { /* 已退出忽略 */ }
  if (checkDone() || typeof child.once !== 'function') {
    activeSidecarProcesses.delete(child);
    return Promise.resolve(true);
  }
  return new Promise(resolve => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      if (typeof child.off === 'function') child.off('exit', finish);
      else child.removeListener?.('exit', finish);
      activeSidecarProcesses.delete(child);
      resolve(true);
    };
    child.once('exit', finish);
    const timer = setTimer(() => {
      if (!checkDone()) {
        try { child.kill('SIGKILL'); } catch { /* 已退出忽略 */ }
      }
      finish();
    }, graceMs);
    timer?.unref?.();
  });
}
