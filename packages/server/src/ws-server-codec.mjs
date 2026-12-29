// @ts-check
import { createHash } from 'node:crypto';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const DEFAULT_MAX_PAYLOAD_BYTES = 8 * 1024 * 1024;

/**
 * @param {string} key
 * @returns {string}
 */
function computeAcceptKey(key) {
  return createHash('sha1').update(`${key}${WS_GUID}`, 'utf8').digest('base64');
}

/**
 * @param {number} opcode
 * @param {Buffer | Uint8Array | string} payloadBuf
 * @returns {Buffer}
 */
function encodeFrame(opcode, payloadBuf) {
  const payload = Buffer.isBuffer(payloadBuf)
    ? payloadBuf
    : (typeof payloadBuf === 'string' ? Buffer.from(payloadBuf, 'utf8') : Buffer.from(payloadBuf ?? []));
  const len = payload.length;
  let header;
  if (len < 126) {
    header = Buffer.allocUnsafe(2);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = len;
  } else if (len < 65536) {
    header = Buffer.allocUnsafe(4);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.allocUnsafe(10);
    header[0] = 0x80 | (opcode & 0x0f);
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payload]);
}

/**
 * @param {Buffer} buf
 * @param {number} start
 * @param {number} length
 * @param {number} maskOffset
 * @returns {Buffer}
 */
function decodeMaskedPayload(buf, start, length, maskOffset) {
  const out = Buffer.allocUnsafe(length);
  for (let i = 0; i < length; i += 1) {
    out[i] = buf[start + i] ^ buf[maskOffset + (i & 3)];
  }
  return out;
}

/**
 * 等待底层 Socket 可写缓冲区 drain、关闭或兜底超时，防止巨帧背压死锁。
 * @param {import('./server-types-b.d.mts').UpgradeSocket | any} socket
 * @param {() => boolean} isClosed
 * @param {number} [timeoutMs]
 */
function waitForSocketDrain(socket, isClosed, timeoutMs = 1500) {
  if (isClosed() || socket.destroyed || !socket.writable || typeof socket.once !== 'function') {
    return Promise.resolve();
  }
  return new Promise(resolve => {
    let settled = false;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let timer = null;
    const done = () => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      socket.off?.('drain', done);
      socket.off?.('close', done);
      socket.off?.('end', done);
      socket.off?.('error', done);
      resolve(undefined);
    };
    socket.once('drain', done);
    socket.once('close', done);
    socket.once('end', done);
    socket.once('error', done);
    if (timeoutMs > 0) {
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
    }
  });
}

/**
 * 从字节缓冲解析单条完整客户端帧（带掩码与最大载荷校验）。
 * @param {Buffer} buffer
 * @param {number} maxPayloadBytes
 * @returns {{ status: 'incomplete' } | { status: 'error', code: number, reason: string } | { status: 'ok', fin: boolean, opcode: number, payload: Buffer, rest: Buffer }}
 */
function parseNextClientFrame(buffer, maxPayloadBytes) {
  if (buffer.length < 2) return { status: 'incomplete' };
  const byte0 = buffer[0];
  const byte1 = buffer[1];
  if (!(byte1 & 0x80)) {
    return { status: 'error', code: 1002, reason: 'client frame must be masked' };
  }
  let payloadLen = byte1 & 0x7f;
  let offset = 2;
  if (payloadLen === 126) {
    if (buffer.length < 4) return { status: 'incomplete' };
    payloadLen = buffer.readUInt16BE(2);
    offset = 4;
  } else if (payloadLen === 127) {
    if (buffer.length < 10) return { status: 'incomplete' };
    const bigLen = buffer.readBigUInt64BE(2);
    if (bigLen > BigInt(maxPayloadBytes)) {
      return { status: 'error', code: 1009, reason: 'message too large' };
    }
    payloadLen = Number(bigLen);
    offset = 10;
  }
  if (payloadLen > maxPayloadBytes) {
    return { status: 'error', code: 1009, reason: 'message too large' };
  }
  const frameEnd = offset + 4 + payloadLen;
  if (buffer.length < frameEnd) return { status: 'incomplete' };
  return {
    status: 'ok',
    fin: Boolean(byte0 & 0x80),
    opcode: byte0 & 0x0f,
    payload: decodeMaskedPayload(buffer, offset + 4, payloadLen, offset),
    rest: buffer.subarray(frameEnd),
  };
}

/**
 * 零外部依赖的轻量 RFC 6455 服务端 WebSocket 升级与帧编解码器。
 * 仅用于本机同源控制与投屏通道（支持文本帧、分片重组、Ping/Pong 与 Close）。
 * @param {import('./server-types-b.d.mts').HttpRequest | any} request
 * @param {import('./server-types-b.d.mts').UpgradeSocket | any} socket
 * @param {Buffer | Uint8Array | null | undefined} head
 * @param {{ maxPayloadBytes?: number }} [options]
 */
export function acceptWebSocketUpgrade(request, socket, head, { maxPayloadBytes = DEFAULT_MAX_PAYLOAD_BYTES } = {}) {
  const upgradeHeader = String(request.headers.upgrade ?? '').toLowerCase();
  const key = String(request.headers['sec-websocket-key'] ?? '').trim();
  if (upgradeHeader !== 'websocket' || !key) {
    socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
    socket.destroy();
    return null;
  }

  const accept = computeAcceptKey(key);
  socket.write(
    'HTTP/1.1 101 Switching Protocols\r\n'
    + 'Upgrade: websocket\r\n'
    + 'Connection: Upgrade\r\n'
    + `Sec-WebSocket-Accept: ${accept}\r\n`
    + '\r\n',
  );
  socket.setNoDelay?.(true);

  /** @type {Set<(message: string | Buffer) => void>} */
  const messageListeners = new Set();
  /** @type {Set<(code: number, reason: string) => void>} */
  const closeListeners = new Set();
  /** @type {Buffer} */
  let buffer = Buffer.alloc(0);
  /** @type {Buffer[]} */
  let fragmentedChunks = [];
  let fragmentedLength = 0;
  /** @type {number | null} */
  let fragmentedOpcode = null;
  let closed = false;

  /**
   * @param {number} [code]
   * @param {string} [reason]
   */
  function emitClose(code = 1000, reason = '') {
    if (closed) return;
    closed = true;
    for (const listener of closeListeners) {
      try { listener(code, reason); } catch { /* 忽略清理回调异常 */ }
    }
    closeListeners.clear();
    messageListeners.clear();
  }

  /**
   * @param {number} opcode
   * @param {Buffer | Uint8Array | string} payload
   * @returns {boolean}
   */
  function sendRawFrame(opcode, payload) {
    if (closed || socket.destroyed || !socket.writable) return false;
    try {
      socket.write(encodeFrame(opcode, payload));
      return true;
    } catch {
      return false;
    }
  }

  function close(code = 1000, reason = '') {
    if (closed) return;
    const reasonBuf = Buffer.from(String(reason ?? ''), 'utf8').subarray(0, 123);
    const payload = Buffer.allocUnsafe(2 + reasonBuf.length);
    payload.writeUInt16BE(code, 0);
    reasonBuf.copy(payload, 2);
    sendRawFrame(0x8, payload);
    emitClose(code, reason);
    try { socket.end(); } catch { socket.destroy(); }
  }

  function failProtocol(code = 1002, reason = 'protocol error') {
    close(code, reason);
    socket.destroy();
  }

  function processBuffer() {
    while (!closed && buffer.length >= 2) {
      const frame = parseNextClientFrame(buffer, maxPayloadBytes);
      if (frame.status === 'incomplete') return;
      if (frame.status === 'error') {
        failProtocol(frame.code, frame.reason);
        return;
      }
      const { fin, opcode, payload, rest } = frame;
      buffer = rest;

      if (opcode === 0x8) {
        const code = payload.length >= 2 ? payload.readUInt16BE(0) : 1000;
        const reason = payload.length > 2 ? payload.subarray(2).toString('utf8') : '';
        close(code, reason);
        return;
      }
      if (opcode === 0x9) {
        sendRawFrame(0xA, payload);
        continue;
      }
      if (opcode === 0xA) {
        continue;
      }
      if (opcode === 0x0 || opcode === 0x1 || opcode === 0x2) {
        if (opcode !== 0x0) {
          fragmentedOpcode = opcode;
          fragmentedChunks = [payload];
          fragmentedLength = payload.length;
        } else {
          if (fragmentedOpcode === null) {
            failProtocol(1002, 'unexpected continuation');
            return;
          }
          fragmentedLength += payload.length;
          if (fragmentedLength > maxPayloadBytes) {
            failProtocol(1009, 'message too large');
            return;
          }
          fragmentedChunks.push(payload);
        }
        if (fin) {
          const full = fragmentedChunks.length === 1
            ? fragmentedChunks[0]
            : Buffer.concat(fragmentedChunks, fragmentedLength);
          const resolvedOpcode = fragmentedOpcode;
          fragmentedChunks = [];
          fragmentedLength = 0;
          fragmentedOpcode = null;
          const message = resolvedOpcode === 0x1 ? full.toString('utf8') : full;
          for (const listener of messageListeners) {
            try { listener(message); } catch { /* 单条消息异常不破坏连接 */ }
          }
        }
      }
    }
  }

  socket.on('data', /** @param {Buffer} chunk */ chunk => {
    if (closed) return;
    buffer = buffer.length ? Buffer.concat([buffer, chunk]) : chunk;
    processBuffer();
  });
  socket.once('close', () => emitClose(1006, 'closed'));
  socket.once('end', () => emitClose(1000, 'ended'));
  socket.on('error', () => emitClose(1006, 'error'));

  if (head && head.length > 0) {
    buffer = Buffer.from(head);
    processBuffer();
  }

  return {
    /** @param {any} data */
    send(data) {
      if (typeof data === 'string') return sendRawFrame(0x1, Buffer.from(data, 'utf8'));
      if (Buffer.isBuffer(data)) return sendRawFrame(0x2, data);
      return sendRawFrame(0x1, Buffer.from(JSON.stringify(data), 'utf8'));
    },
    close,
    isOpen: () => !closed && !socket.destroyed && socket.writable,
    getBufferedAmount: () => Number(socket.writableLength) || 0,
    /** @param {number} [timeoutMs] */
    whenDrained: (timeoutMs = 1500) => waitForSocketDrain(socket, () => closed, timeoutMs),
    /** @param {(message: string | Buffer) => void} listener */
    onMessage(listener) {
      messageListeners.add(listener);
      return () => messageListeners.delete(listener);
    },
    /** @param {(code: number, reason: string) => void} listener */
    onClose(listener) {
      closeListeners.add(listener);
      return () => closeListeners.delete(listener);
    },
  };
}
