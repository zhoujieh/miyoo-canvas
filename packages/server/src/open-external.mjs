// @ts-check
import { spawn } from 'node:child_process';
import { authorizeLocalProtectedRequest } from './domains/security-public/local-trust-auth.mjs';

const maxBodyBytes = 1024;
/**
 * @param {number} status
 * @param {string} message
 * @param {Record<string, string>} [headers]
 */
const failure = (status, message, headers) => ({ status, body: { message }, headers });

/**
 * @param {import('node:http').IncomingMessage} request
 * @param {string} origin
 * @param {{ platform?: string, launch?: typeof spawn, basePath?: string, verifyPageToken?: ((token: string) => boolean) | null, verifyControlToken?: ((token: string) => boolean) | null, verifyAgentToken?: ((token: string) => unknown) | null, requirePageToken?: boolean }} [options]
 */
export async function handleOpenExternal(request, origin, {
  platform = process.platform,
  launch = spawn,
  basePath = '/',
  verifyPageToken = null,
  verifyControlToken = null,
  verifyAgentToken = null,
  requirePageToken = true,
} = {}) {
  const url = new URL(origin);
  if (request.headers.host !== url.host) return failure(421, 'Host 不匹配');
  if (request.method !== 'POST') return failure(405, '请求方法不受支持', { Allow: 'POST' });
  const auth = authorizeLocalProtectedRequest(request, origin, {
    verifyControlToken, verifyAgentToken, verifyPageToken, requirePageToken, requireOrigin: true,
  });
  if (!auth.ok) return { status: auth.status, body: auth.body };
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    return failure(415, '请求体必须是 application/json');
  }
  url.pathname = basePath;

  const tooLarge = () => failure(413, '打开浏览器请求体超过 1 KiB', { Connection: 'close' });
  if (Number(request.headers['content-length']) > maxBodyBytes) return tooLarge();
  let body;
  try {
    const chunks = [];
    let length = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
      length += chunk.length;
      if (length > maxBodyBytes) return tooLarge();
      chunks.push(chunk);
    }
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    return failure(400, '请求体不是有效的 JSON');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).some(key => key !== 'scene')) {
    return failure(400, '请求体只能包含 scene');
  }
  if (typeof body.scene === 'string' && body.scene && !/[^a-zA-Z0-9_.-]/.test(body.scene)) {
    url.searchParams.set('scene', body.scene);
  }

  const address = url.href;
  /** @type {Record<string, [string, string[]]>} */
  const commands = {
    darwin: ['open', [address]],
    linux: ['xdg-open', [address]],
    win32: ['cmd.exe', ['/d', '/c', 'start', '""', address]],
  };
  if (!Object.hasOwn(commands, platform)) return failure(501, '当前平台不支持打开系统浏览器');
  const [command, args] = commands[platform];
  try {
    await new Promise((resolve, reject) => {
      const child = launch(command, args, {
        shell: false, stdio: 'ignore', windowsHide: true,
        // cmd 的 start 要求第一个双引号参数是窗口标题，直接保留空标题的引号。
        windowsVerbatimArguments: platform === 'win32',
      });
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0) resolve(undefined);
        else reject(new Error(signal ?? `退出码 ${code}`));
      });
    });
    return { status: 200, body: { ok: true } };
  } catch (error) {
    const err = /** @type {NodeJS.ErrnoException} */ (error);
    return failure(502, '无法打开系统浏览器：' + (err.code ?? err.message));
  }
}
