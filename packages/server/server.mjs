import http from 'node:http';
import { constants } from 'node:fs';
import { lstat, open, realpath, readFile, mkdir, writeFile, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { pipeline } from 'node:stream/promises';
import { loadProject, within } from './project.mjs';

const port = 47631;
const host = 'canvas.localhost:' + port;
const dist = fileURLToPath(new URL('../canvas/dist/', import.meta.url));
const defaultProject = fileURLToPath(new URL('../../examples/schema-v0/', import.meta.url));
const types = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.woff': 'font/woff', '.woff2': 'font/woff2', '.ttf': 'font/ttf',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.avif': 'image/avif', '.ico': 'image/x-icon',
};

const send = (response, status, body, headers = {}) => {
  response.writeHead(status, headers);
  response.end(body);
};

function pidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

async function acquireLock() {
  const runtime = path.join(process.env.MIYOO_HOME || path.join(os.homedir(), '.miyoo'), 'runtime');
  const lock = path.join(runtime, 'server.lock');
  await mkdir(runtime, { recursive: true });
  try {
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), port }), { flag: 'wx' });
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let held;
    try { held = JSON.parse(await readFile(lock, 'utf8')); } catch { /* 探针可能仍在写锁。 */ }
    if (pidAlive(held?.pid) || !held?.pid && Date.now() - (await lstat(lock)).mtimeMs < 5000) {
      throw new Error('固定端口的服务实例锁已被占用');
    }
    await unlink(lock);
    await writeFile(lock, JSON.stringify({ pid: process.pid, startedAt: Date.now(), port }), { flag: 'wx' });
  }
  return async () => {
    try {
      const held = JSON.parse(await readFile(lock, 'utf8'));
      if (held.pid === process.pid) await unlink(lock);
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('无法释放实例锁', error.message);
    }
  };
}

async function checkedAsset(descDir, parts) {
  const project = await realpath(path.dirname(descDir));
  const expectedBase = path.join(project, 'canvas', 'assets');
  const base = await realpath(path.join(descDir, 'assets'));
  if (base !== expectedBase) return;
  let file = base;
  for (const part of parts) {
    file = path.join(file, part);
    if ((await lstat(file)).isSymbolicLink()) return;
  }
  if (!within(base, file) || await realpath(file) !== file) return;
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const opened = await handle.stat();
    const named = await lstat(file);
    if (opened.isFile() && named.dev === opened.dev && named.ino === opened.ino && await realpath(file) === file) {
      return handle;
    }
  } catch (error) {
    await handle.close();
    throw error;
  }
  await handle.close();
}

async function serveAsset(response, descDir, parts) {
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..' || /[\\\p{Cc}]/u.test(part))) {
    return send(response, 403, '素材路径无效');
  }
  let handle;
  try {
    handle = await checkedAsset(descDir, parts);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR', 'ELOOP'].includes(error.code)) return send(response, 404, '素材不存在');
    throw error;
  }
  if (!handle) return send(response, 403, '素材路径无效');
  const type = types[path.extname(parts.at(-1)).toLowerCase()];
  const isImage = type?.startsWith('image/');
  response.writeHead(200, {
    'Content-Type': isImage ? type : 'application/octet-stream',
    'Content-Security-Policy': "sandbox; default-src 'none'; style-src 'unsafe-inline'",
    ...(!isImage && { 'Content-Disposition': 'attachment' }),
  });
  await pipeline(handle.createReadStream(), response);
}

async function start() {
  const { values } = parseArgs({ options: { project: { type: 'string' }, profile: { type: 'string' } } });
  const projectDir = values.project === undefined ? defaultProject : path.resolve(values.project);
  const profileDir = values.profile === undefined ? undefined : path.resolve(values.profile);
  const descDir = path.join(projectDir, 'canvas');
  await readFile(path.join(dist, 'index.html'));
  let release;
  const server = http.createServer(async (request, response) => {
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('Cache-Control', 'no-store');
    if (request.headers.host !== host) return send(response, 421, 'Host 不匹配');
    if (request.method !== 'GET') return send(response, 405, '只支持 GET', { Allow: 'GET' });
    if (!release) return send(response, 503, '服务正在启动');

    let pathname;
    try {
      pathname = decodeURIComponent(request.url.split('?')[0]);
    } catch {
      return send(response, 400, '请求路径无效');
    }
    try {
      if (pathname === '/api/canvas') {
        const data = await loadProject(projectDir, profileDir);
        return send(response, data.canvas ? 200 : 422, JSON.stringify(data), { 'Content-Type': 'application/json; charset=utf-8' });
      }
      if (pathname.startsWith('/assets/')) return await serveAsset(response, descDir, pathname.slice(8).split('/'));
      if (pathname === '/' || /^\/ui\/[\w.-]+\.(?:js|css|svg|woff2?|ttf)$/.test(pathname)) {
        const file = path.join(dist, pathname === '/' ? 'index.html' : pathname.slice(4));
        const body = await readFile(file);
        return send(response, 200, body, {
          'Content-Type': types[path.extname(file)],
          'Content-Security-Policy': "default-src 'self'; img-src 'self' data: http: https:; style-src 'self' 'unsafe-inline'; frame-src 'none'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        });
      }
      return send(response, 404, '路径不存在');
    } catch (error) {
      if (response.headersSent) return response.destroy();
      if (error.code === 'ENOENT') return send(response, 404, '文件不存在');
      console.error(error.message);
      return send(response, 500, '读取失败');
    }
  });

  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, '127.0.0.1', resolve);
    });
    release = await acquireLock();
  } catch (error) {
    if (server.listening) server.close();
    throw error;
  }
  for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => server.close(() => void release()));
  console.log('画板服务 http://' + host);
}

start().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
