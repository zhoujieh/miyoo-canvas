import { spawn } from 'node:child_process';

const maxBodyBytes = 1024;
const failure = (status, message, headers) => ({ status, body: { message }, headers });

export async function handleOpenExternal(request, origin, { platform = process.platform, launch = spawn, basePath = '/' } = {}) {
  const url = new URL(origin);
  if (request.headers.host !== url.host) return failure(421, 'Host 不匹配');
  if (request.method !== 'POST') return failure(405, '请求方法不受支持', { Allow: 'POST' });
  if (request.headers.origin !== origin) return failure(403, 'Origin 不匹配');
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
        if (code === 0) resolve();
        else reject(new Error(signal ?? `退出码 ${code}`));
      });
    });
    return { status: 200, body: { ok: true } };
  } catch (error) {
    return failure(502, '无法打开系统浏览器：' + (error.code ?? error.message));
  }
}
