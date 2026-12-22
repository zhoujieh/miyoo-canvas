import http from 'node:http';
import https from 'node:https';
import { lookup } from 'node:dns';
import { brotliDecompressSync, gunzipSync, inflateSync } from 'node:zlib';

export const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]']);

/**
 * DNS 回调守卫：即使本机解析配置变化，也只允许连接到回环地址（127.0.0.1 / ::1）。
 */
export function lookupLoopback(hostname, options, callback) {
  lookup(hostname, { ...options, all: true }, (error, addresses) => {
    if (error) return callback(error);
    const local = addresses.filter(({ address }) => address === '127.0.0.1' || address === '::1');
    if (!local.length) return callback(new Error('上游主机未解析到回环地址'));
    if (options.all) callback(null, local);
    else callback(null, local[0].address, local[0].family);
  });
}

/**
 * 根据 Content-Encoding 解压 HTTP 响应体，并严格限制最大解压输出字节数。
 * `onUnknown: 'null'` 用于代理改写路径，`onUnknown: 'passthrough'` 用于接口录制路径。
 */
export function decompressResponseBody(buffer, encoding, { maxOutputLength, onUnknown = 'passthrough' } = {}) {
  const enc = String(encoding ?? '').trim().toLowerCase();
  if (!enc || enc === 'identity') return buffer;
  const options = Number.isFinite(maxOutputLength) ? { maxOutputLength } : undefined;
  if (enc === 'gzip' || enc === 'x-gzip') return gunzipSync(buffer, options);
  if (enc === 'br') return brotliDecompressSync(buffer, options);
  if (enc === 'deflate') return inflateSync(buffer, options);
  return onUnknown === 'null' ? null : buffer;
}

/**
 * 向本机回环服务发起录制请求，内置回环主机校验、响应体积上限、超时与解压。
 */
export async function requestLoopbackEndpoint({
  origin,
  method = 'GET',
  reqPath = '/',
  headers = {},
  body = null,
  maxBytes = 2 * 1024 * 1024,
  timeoutMs = 10_000,
  hostErrorMessage = '仅允许录制本机回环服务的接口',
  sizeErrorMessage = '录制响应体积超过 2MB 上限',
  timeoutErrorMessage = '录制请求超时',
  statusOnError = false,
} = {}) {
  const target = URL.parse(origin);
  if (!target || !['http:', 'https:'].includes(target.protocol) || target.origin !== origin || !LOOPBACK_HOSTS.has(target.hostname)) {
    const err = new Error(hostErrorMessage);
    if (statusOnError) err.status = 400;
    throw err;
  }

  return new Promise((resolve, reject) => {
    const transport = target.protocol === 'https:' ? https : http;
    const req = transport.request(target, {
      path: reqPath,
      method: method.toUpperCase(),
      headers,
      lookup: lookupLoopback,
      timeout: timeoutMs,
    }, res => {
      const chunks = [];
      let total = 0;
      res.on('data', chunk => {
        total += chunk.length;
        if (total > maxBytes) {
          const err = new Error(sizeErrorMessage);
          if (statusOnError) err.status = 413;
          req.destroy(err);
          return;
        }
        chunks.push(chunk);
      });
      res.once('end', () => {
        try {
          const raw = Buffer.concat(chunks);
          const decoded = decompressResponseBody(raw, res.headers['content-encoding'], {
            maxOutputLength: maxBytes,
            onUnknown: 'passthrough',
          });
          resolve({ status: res.statusCode ?? 200, headers: res.headers, bodyBuffer: decoded });
        } catch (err) {
          reject(err);
        }
      });
    });
    req.on('timeout', () => {
      const err = new Error(timeoutErrorMessage);
      if (statusOnError) err.status = 504;
      req.destroy(err);
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}
