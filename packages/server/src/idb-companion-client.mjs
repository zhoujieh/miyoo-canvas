import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { accessSync, constants, rmSync } from 'node:fs';
import http2 from 'node:http2';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { buildToolExecEnv } from './surface-capture.mjs';

const DEFAULT_RPC_TIMEOUT_MS = 15_000;
const A11Y_TIMEOUT_MS = 18_000;
const COMPANION_READY_TIMEOUT_MS = 10_000;
const COMPANION_POLL_MS = 80;
const COMMAND_KEYCODE = 227;
const DEFAULT_SWIPE_DELTA = 10.0;
const RETRYABLE_GRPC_STATUS = new Set([13, 14]);
const DEVICE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;

const activeCompanionPools = new Set();
let processExitHookInstalled = false;

function handleProcessExit() {
  for (const pool of activeCompanionPools) {
    pool.dispose();
  }
  activeCompanionPools.clear();
}

function registerActivePool(pool) {
  activeCompanionPools.add(pool);
  if (!processExitHookInstalled) {
    processExitHookInstalled = true;
    process.once('exit', handleProcessExit);
  }
}

function unregisterActivePool(pool) {
  activeCompanionPools.delete(pool);
  if (processExitHookInstalled && activeCompanionPools.size === 0) {
    process.removeListener('exit', handleProcessExit);
    processExitHookInstalled = false;
  }
}

function delay(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function encodeVarint(value) {
  let n = BigInt(value);
  if (n < 0n) n = BigInt.asUintN(64, n);
  const bytes = [];
  while (n >= 0x80n) {
    bytes.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  bytes.push(Number(n));
  return Buffer.from(bytes);
}

function encodeTag(fieldNo, wireType) {
  return encodeVarint((fieldNo << 3) | wireType);
}

function encodeVarintField(fieldNo, value) {
  return Buffer.concat([encodeTag(fieldNo, 0), encodeVarint(value)]);
}

function encodeDoubleField(fieldNo, value) {
  const buf = Buffer.allocUnsafe(8);
  buf.writeDoubleLE(Number(value), 0);
  return Buffer.concat([encodeTag(fieldNo, 1), buf]);
}

function encodeBytesField(fieldNo, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '');
  return Buffer.concat([encodeTag(fieldNo, 2), encodeVarint(buf.length), buf]);
}

function readVarint(buf, offset) {
  let val = 0n;
  let shift = 0n;
  let pos = offset;
  while (pos < buf.length) {
    const b = buf[pos++];
    val |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) return { value: Number(val), next: pos };
    shift += 7n;
  }
  throw new Error('protobuf varint truncated');
}

function extractFirstBytesField(buf, targetFieldNo = 1) {
  let pos = 0;
  while (pos < buf.length) {
    const tag = readVarint(buf, pos);
    pos = tag.next;
    const fieldNo = tag.value >>> 3;
    const wire = tag.value & 7;
    if (wire === 0) {
      pos = readVarint(buf, pos).next;
    } else if (wire === 1) {
      pos += 8;
    } else if (wire === 5) {
      pos += 4;
    } else if (wire === 2) {
      const len = readVarint(buf, pos);
      const start = len.next;
      const end = start + len.value;
      if (fieldNo === targetFieldNo) return buf.subarray(start, end);
      pos = end;
    } else {
      throw new Error(`unsupported protobuf wire type: ${wire}`);
    }
  }
  return Buffer.alloc(0);
}

function frameGrpc(payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload ?? '');
  const out = Buffer.allocUnsafe(5 + buf.length);
  out[0] = 0;
  out.writeUInt32BE(buf.length, 1);
  buf.copy(out, 5);
  return out;
}

function encodePoint(x, y) {
  return Buffer.concat([encodeDoubleField(1, x), encodeDoubleField(2, y)]);
}

function encodeTouchPressFrame(x, y, direction) {
  const touch = encodeBytesField(1, encodePoint(x, y));
  const action = encodeBytesField(1, touch);
  const parts = [encodeBytesField(1, action)];
  if (direction !== 0) parts.push(encodeVarintField(2, direction));
  return frameGrpc(encodeBytesField(1, Buffer.concat(parts)));
}

function encodeKeyPressFrame(keycode, direction) {
  const key = encodeVarintField(1, keycode);
  const action = encodeBytesField(3, key);
  const parts = [encodeBytesField(1, action)];
  if (direction !== 0) parts.push(encodeVarintField(2, direction));
  return frameGrpc(encodeBytesField(1, Buffer.concat(parts)));
}

function resolveCompanionBinary(env = process.env, explicitBinary) {
  if (typeof explicitBinary === 'string' && explicitBinary.trim()) {
    try {
      accessSync(explicitBinary.trim(), constants.X_OK);
      return explicitBinary.trim();
    } catch {
      return null;
    }
  }
  const mergedEnv = buildToolExecEnv(env);
  const dirs = String(mergedEnv.PATH ?? '').split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, 'idb_companion');
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch { /* 继续查找下一目录 */ }
  }
  return null;
}

function defaultSocketPathForUdid(udid) {
  // macOS AF_UNIX sun_path 上限 104 字节，使用短哈希避免长 UUID 超限
  const shortHash = createHash('sha1').update(String(udid)).digest('hex').slice(0, 12);
  return path.join(os.tmpdir(), `miyoo-idb-${process.pid}-${shortHash}.sock`);
}

function waitForSocket(sockPath, isExited, timeoutMs = COMPANION_READY_TIMEOUT_MS) {
  const deadline = Date.now() + timeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      if (isExited()) {
        reject(new Error('idb_companion 进程提前退出'));
        return;
      }
      const sock = net.connect(sockPath);
      const cleanup = () => {
        sock.removeAllListeners();
        sock.destroy();
      };
      sock.once('connect', () => {
        cleanup();
        resolve();
      });
      sock.once('error', () => {
        cleanup();
        if (Date.now() >= deadline) {
          reject(new Error(`等待 idb_companion Unix socket 超时: ${sockPath}`));
          return;
        }
        setTimeout(attempt, COMPANION_POLL_MS).unref?.();
      });
    };
    attempt();
  });
}

function parseGrpcError(status, message) {
  const code = Number(status);
  let decoded = String(message ?? '');
  try {
    decoded = decodeURIComponent(decoded);
  } catch { /* 保持原文 */ }
  const err = new Error(`gRPC ${Number.isFinite(code) ? code : status}: ${decoded}`.trim());
  err.grpcStatus = Number.isFinite(code) ? code : -1;
  return err;
}

function sendGrpcFrames(session, rpcPath, frames, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const req = session.request({
      ':method': 'POST',
      ':path': rpcPath,
      'content-type': 'application/grpc+proto',
      te: 'trailers',
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      req.close?.(http2.constants.NGHTTP2_CANCEL);
      const err = new Error(`gRPC 请求超时 (${timeoutMs}ms): ${rpcPath}`);
      err.grpcStatus = 4;
      reject(err);
    }, timeoutMs);
    timer.unref?.();

    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn(value);
    };

    const chunks = [];
    let grpcStatus = '0';
    let grpcMessage = '';
    const captureHeaders = headers => {
      if (headers['grpc-status'] !== undefined) grpcStatus = String(headers['grpc-status']);
      if (headers['grpc-message'] !== undefined) grpcMessage = String(headers['grpc-message']);
    };

    req.on('response', captureHeaders);
    req.on('trailers', captureHeaders);
    req.on('data', chunk => chunks.push(chunk));
    req.on('error', err => finish(reject, err));
    req.on('end', () => {
      if (grpcStatus !== '0') {
        finish(reject, parseGrpcError(grpcStatus, grpcMessage));
        return;
      }
      const raw = Buffer.concat(chunks);
      if (raw.length < 5) {
        finish(resolve, Buffer.alloc(0));
        return;
      }
      const len = raw.readUInt32BE(1);
      finish(resolve, raw.subarray(5, 5 + len));
    });

    for (const frame of frames) {
      req.write(frame);
    }
    req.end();
  });
}

function destroyEntry(entry) {
  if (!entry) return;
  try {
    entry.session?.destroy();
  } catch { /* 忽略已关闭连接 */ }
  entry.session = null;
  if (entry.child && !entry.childExited) {
    try {
      entry.child.kill('SIGTERM');
    } catch { /* 忽略已退出进程 */ }
  }
  if (entry.ownsSocket && entry.sockPath) {
    try {
      rmSync(entry.sockPath, { force: true });
    } catch { /* 忽略清理失败 */ }
  }
}

/**
 * 直连 `idb_companion` Unix domain socket 的零依赖 HTTP/2 gRPC 客户端池。
 * 每个 iOS 模拟器 UDID 维护一个独占受管的 `idb_companion` 子进程与复用连接，
 * 避免 Python `idb` CLI 冷启动和 `simctl io screenshot` 落盘开销。
 */
export function createIdbCompanionPool({
  spawnImpl = spawn,
  env = process.env,
  companionBinary,
  socketPathForUdid,
} = {}) {
  const customSocket = typeof socketPathForUdid === 'function';
  const resolvedBinary = resolveCompanionBinary(env, companionBinary);
  const entries = new Map();
  let disposed = false;

  const poolHandle = {
    dispose() {
      if (disposed) return;
      disposed = true;
      unregisterActivePool(poolHandle);
      for (const entry of entries.values()) destroyEntry(entry);
      entries.clear();
    },
  };
  registerActivePool(poolHandle);

  function isAvailable() {
    return Boolean(resolvedBinary || customSocket);
  }

  async function ensureEntry(udid) {
    if (!DEVICE_ID_RE.test(String(udid ?? ''))) {
      throw new Error(`设备标识格式非法：${String(udid ?? '')}`);
    }
    const existing = entries.get(udid);
    if (existing?.session && !existing.session.destroyed && !existing.session.closed && !existing.childExited) {
      return existing;
    }
    if (existing?.connecting) {
      return existing.connecting;
    }
    if (existing) {
      destroyEntry(existing);
      entries.delete(udid);
    }

    const sockPath = customSocket ? socketPathForUdid(udid) : defaultSocketPathForUdid(udid);
    const entry = {
      udid,
      sockPath,
      ownsSocket: !customSocket,
      child: null,
      childExited: false,
      session: null,
      connecting: null,
    };
    entries.set(udid, entry);

    entry.connecting = (async () => {
      if (!customSocket) {
        if (!resolvedBinary) {
          throw new Error('未找到可执行的 idb_companion 二进制');
        }
        try {
          rmSync(sockPath, { force: true });
        } catch { /* 忽略不存在文件 */ }
        const child = spawnImpl(resolvedBinary, ['--udid', udid, '--grpc-domain-sock', sockPath], {
          stdio: ['ignore', 'ignore', 'pipe'],
          env: buildToolExecEnv(env),
        });
        entry.child = child;
        child.once?.('exit', () => { entry.childExited = true; });
        child.once?.('error', () => { entry.childExited = true; });
        child.stderr?.resume?.();
        child.unref?.();
        await waitForSocket(sockPath, () => entry.childExited || disposed);
      }

      const session = http2.connect('http://localhost', {
        createConnection: () => net.connect(sockPath),
      });
      session.on('error', () => {
        if (entries.get(udid) === entry) {
          entry.session = null;
        }
      });
      session.unref?.();
      entry.session = session;
      return entry;
    })();

    try {
      return await entry.connecting;
    } catch (err) {
      destroyEntry(entry);
      if (entries.get(udid) === entry) entries.delete(udid);
      throw err;
    } finally {
      entry.connecting = null;
    }
  }

  async function resetTarget(udid) {
    const entry = entries.get(udid);
    if (!entry) return;
    entries.delete(udid);
    destroyEntry(entry);
  }

  async function callWithRetry(udid, rpcPath, frames, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    let lastError;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const entry = await ensureEntry(udid);
        return await sendGrpcFrames(entry.session, rpcPath, frames, timeoutMs);
      } catch (err) {
        lastError = err;
        const canRetry = attempt === 0 && (
          err?.grpcStatus === undefined
          || RETRYABLE_GRPC_STATUS.has(err.grpcStatus)
        );
        if (!canRetry) throw err;
        await resetTarget(udid);
        await delay(50);
      }
    }
    throw lastError;
  }

  async function screenshot(udid, { quality = 0.65, scaleFactor = 0.5 } = {}) {
    const parts = [
      encodeVarintField(1, 1), // JPEG
      encodeDoubleField(2, quality),
    ];
    if (Number.isFinite(scaleFactor) && scaleFactor > 0 && scaleFactor < 1) {
      parts.push(encodeDoubleField(4, scaleFactor));
    }
    const reqPayload = Buffer.concat(parts);
    const proto = await callWithRetry(udid, '/idb.CompanionService/screenshot', [frameGrpc(reqPayload)]);
    const buffer = extractFirstBytesField(proto, 1);
    return { buffer, mime: 'image/jpeg' };
  }

  /**
   * 订阅 `idb_companion` 原生 MJPEG 推送流（24fps 帧级推送，静止时零带宽）。
   * 返回异步控制器 `{ close() }`，支持在关闭时干净发送 `Stop` 消息并结束流。
   */
  async function openMjpegStream(udid, {
    fps = 24,
    quality = 0.62,
    scaleFactor = 0.5,
    onFrame,
    onError,
    onClose,
  } = {}) {
    const entry = await ensureEntry(udid);
    const startParts = [
      encodeVarintField(2, Math.max(1, Math.min(60, Math.round(fps)))),
      encodeVarintField(3, 2), // MJPEG
      encodeDoubleField(4, quality),
    ];
    if (Number.isFinite(scaleFactor) && scaleFactor > 0 && scaleFactor <= 1) {
      startParts.push(encodeDoubleField(5, scaleFactor));
    }
    const startReq = frameGrpc(encodeBytesField(1, Buffer.concat(startParts)));
    const req = entry.session.request({
      ':method': 'POST',
      ':path': '/idb.CompanionService/video_stream',
      'content-type': 'application/grpc+proto',
      te: 'trailers',
    });

    let closed = false;
    let acc = Buffer.alloc(0);
    let grpcStatus = '0';
    let grpcMessage = '';

    const captureHeaders = headers => {
      if (headers['grpc-status'] !== undefined) grpcStatus = String(headers['grpc-status']);
      if (headers['grpc-message'] !== undefined) grpcMessage = String(headers['grpc-message']);
    };

    req.on('response', captureHeaders);
    req.on('trailers', captureHeaders);
    req.on('data', chunk => {
      if (closed) return;
      acc = acc.length ? Buffer.concat([acc, chunk]) : Buffer.from(chunk);
      if (acc.length > 16 * 1024 * 1024) {
        acc = Buffer.alloc(0);
        return;
      }
      while (acc.length >= 5) {
        const len = acc.readUInt32BE(1);
        if (acc.length < 5 + len) break;
        const msg = acc.subarray(5, 5 + len);
        acc = acc.subarray(5 + len);
        try {
          const payload = extractFirstBytesField(msg, 2);
          const data = payload.length ? extractFirstBytesField(payload, 2) : Buffer.alloc(0);
          if (data.length > 2 && data[0] === 0xff && data[1] === 0xd8) {
            onFrame?.(Buffer.from(data));
          }
        } catch { /* 忽略异常分片，继续解析后续帧 */ }
      }
    });
    req.on('error', err => {
      if (closed) return;
      closed = true;
      onError?.(err);
      onClose?.();
    });
    req.on('end', () => {
      if (!closed && grpcStatus !== '0') {
        onError?.(parseGrpcError(grpcStatus, grpcMessage));
      }
      if (!closed) {
        closed = true;
        onClose?.();
      }
    });

    req.write(startReq);

    return {
      close() {
        if (closed) return;
        closed = true;
        try {
          req.write(frameGrpc(encodeBytesField(2, Buffer.alloc(0))));
          req.end();
        } catch {
          try { req.close?.(http2.constants.NGHTTP2_CANCEL); } catch { /* 忽略已关闭流 */ }
        }
      },
    };
  }

  async function tap(udid, x, y) {
    const frames = [
      encodeTouchPressFrame(x, y, 0),
      encodeTouchPressFrame(x, y, 1),
    ];
    await callWithRetry(udid, '/idb.CompanionService/hid', frames);
  }

  async function swipe(udid, x1, y1, x2, y2, durationSec = 0.18) {
    const swipePayload = Buffer.concat([
      encodeBytesField(1, encodePoint(x1, y1)),
      encodeBytesField(2, encodePoint(x2, y2)),
      encodeDoubleField(5, DEFAULT_SWIPE_DELTA),
      encodeDoubleField(6, durationSec),
    ]);
    const frame = frameGrpc(encodeBytesField(2, swipePayload));
    await callWithRetry(udid, '/idb.CompanionService/hid', [frame]);
  }

  async function key(udid, keycode, { command = false } = {}) {
    const frames = command
      ? [
          encodeKeyPressFrame(COMMAND_KEYCODE, 0),
          encodeKeyPressFrame(keycode, 0),
          encodeKeyPressFrame(keycode, 1),
          encodeKeyPressFrame(COMMAND_KEYCODE, 1),
        ]
      : [
          encodeKeyPressFrame(keycode, 0),
          encodeKeyPressFrame(keycode, 1),
        ];
    await callWithRetry(udid, '/idb.CompanionService/hid', frames);
  }

  async function text(udid, value) {
    const textPayload = encodeBytesField(1, Buffer.from(String(value ?? ''), 'utf8'));
    const frame = frameGrpc(encodeBytesField(9, textPayload));
    await callWithRetry(udid, '/idb.CompanionService/hid', [frame]);
  }

  async function accessibilityInfo(udid) {
    const proto = await callWithRetry(
      udid,
      '/idb.CompanionService/accessibility_info',
      [frameGrpc(Buffer.from([0x18, 0x01]))],
      A11Y_TIMEOUT_MS,
    );
    return extractFirstBytesField(proto, 1).toString('utf8');
  }

  function dispose() {
    poolHandle.dispose();
  }

  return {
    isAvailable,
    resetTarget,
    screenshot,
    openMjpegStream,
    tap,
    swipe,
    key,
    text,
    accessibilityInfo,
    dispose,
  };
}
