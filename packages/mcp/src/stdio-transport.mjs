/**
 * stdio JSON-RPC 行帧传输层与双向请求挂起表。
 */
export function createStdioTransport({
  input,
  output,
  maxLineBytes,
  defaultTimeoutMs = 1500,
  onMessage,
  onClose,
}) {
  let closed = false;
  let nextServerRequestId = 0;
  const pendingServerRequests = new Map();

  const send = message => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const error = (id, code, message) => send({ id, error: { code, message } });

  function sendServerRequest(method, params, timeoutMs = defaultTimeoutMs) {
    if (closed) return Promise.reject(new Error('MCP server closed'));
    const reqId = `miyoo-srv-${++nextServerRequestId}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pendingServerRequests.delete(reqId);
        reject(new Error(`客户端请求超时：${method}`));
      }, timeoutMs);
      timer.unref?.();
      pendingServerRequests.set(reqId, { resolve, reject, timer });
      send({ id: reqId, method, ...(params !== undefined ? { params } : {}) });
    });
  }

  function resolveServerResponse(message) {
    const pending = pendingServerRequests.get(message.id);
    if (!pending) return false;
    pendingServerRequests.delete(message.id);
    clearTimeout(pending.timer);
    if (Object.hasOwn(message, 'error')) {
      pending.reject(new Error(message.error?.message ?? 'Client request error'));
    } else {
      pending.resolve(message.result);
    }
    return true;
  }

  function cancelPendingServerRequests() {
    for (const [reqId, pending] of pendingServerRequests.entries()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('MCP server closed'));
      pendingServerRequests.delete(reqId);
    }
  }

  let chunks = [];
  let lineBytes = 0;
  let dropping = false;

  const dispatchJoined = () => {
    let joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
    if (joined.length > 0 && joined[joined.length - 1] === 0x0D) {
      joined = joined.subarray(0, joined.length - 1);
    }
    chunks = [];
    lineBytes = 0;
    void Promise.resolve(onMessage(joined.toString('utf8')))
      .catch(failure => error(null, -32603, failure?.message ?? 'Internal error'));
  };

  const onData = raw => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    let offset = 0;
    while (offset <= buf.length) {
      const nl = buf.indexOf(0x0A, offset);
      const end = nl === -1 ? buf.length : nl;
      const segLen = end - offset;

      if (!dropping) {
        if (lineBytes + segLen > maxLineBytes) {
          chunks = [];
          lineBytes = 0;
          dropping = true;
          error(null, -32600, `请求行超过 ${maxLineBytes} 字节上限`);
        } else if (segLen > 0) {
          chunks.push(offset === 0 && end === buf.length ? buf : buf.subarray(offset, end));
          lineBytes += segLen;
        }
      }

      if (nl === -1) break;
      if (dropping) {
        dropping = false;
      } else {
        dispatchJoined();
      }
      offset = nl + 1;
      if (offset === buf.length) break;
    }
  };

  const onEnd = () => {
    if (!dropping && lineBytes > 0) {
      dispatchJoined();
    } else {
      chunks = [];
      lineBytes = 0;
      dropping = false;
    }
    closed = true;
    cancelPendingServerRequests();
    onClose?.();
  };

  input.on('data', onData);
  input.on('end', onEnd);

  return {
    send,
    error,
    sendServerRequest,
    resolveServerResponse,
    cancelPendingServerRequests,
    isClosed: () => closed,
    close() {
      closed = true;
      cancelPendingServerRequests();
      input.off('data', onData);
      input.off('end', onEnd);
      chunks = [];
      lineBytes = 0;
      dropping = false;
    },
  };
}
