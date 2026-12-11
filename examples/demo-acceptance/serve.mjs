import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(root, 'fixtures');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
};

function createFixtureServer(tag) {
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/favicon.ico') return res.writeHead(204).end();

    const rel = url.pathname === '/' ? 'device-light.html' : url.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(fixturesDir, rel);
    if (!filePath.startsWith(fixturesDir + path.sep)) {
      return res.writeHead(403).end('Forbidden');
    }
    try {
      let content = await readFile(filePath, 'utf8');
      if (tag && rel === 'preview.html') {
        content = content.replace(
          'id="preview-badge">多预览验证</span>',
          `id="preview-badge">${tag}</span>`,
        );
      }
      const ext = path.extname(filePath);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] ?? 'application/octet-stream' });
      res.end(content);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
    }
  });
}

function parsePort(value, flag) {
  const port = Number(value);
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new Error(`端口参数 ${flag}=${value} 无效`);
  }
  return port;
}

function listenOnce(server, port) {
  return new Promise((resolve, reject) => {
    const onError = error => reject(error);
    server.once('error', onError);
    server.listen(port, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve(`http://127.0.0.1:${server.address().port}`);
    });
  });
}

async function listenWithOptions(server, { port, name, flag, autoFallback }) {
  try {
    return await listenOnce(server, port);
  } catch (error) {
    if (error?.code === 'EADDRINUSE') {
      if (autoFallback && port !== 0) {
        const origin = await listenOnce(server, 0);
        const actualPort = server.address().port;
        console.log(`提示：端口 ${port}（${name}）已被占用，已自动改用空闲端口 ${actualPort}`);
        return origin;
      }
      throw new Error(`端口 ${port}（${name}）已被占用，请通过 ${flag} <端口> 指定其他端口`);
    }
    throw error;
  }
}

async function closeHttpServer(server) {
  server.closeAllConnections?.();
  if (!server.listening) return;
  await new Promise(resolve => server.close(resolve));
}

export async function registerPreview(canvasOrigin, previewId, origin, label) {
  const res = await fetch(`${canvasOrigin.replace(/\/$/, '')}/api/previews`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      previewId,
      serviceId: 'demo-web',
      origin,
      agentName: 'demo-runner',
      label,
      ttlMs: 180000,
    }),
  });
  if (!res.ok) {
    throw new Error(`注册预览 ${previewId} 失败 (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

export async function startDemoFixtures({
  webPort = 4173,
  rawPort = 4174,
  previewAPort = 4175,
  previewBPort = 4176,
  canvasOrigin,
  autoFallback = false,
} = {}) {
  const webServer = createFixtureServer();
  const rawServer = createFixtureServer();
  const previewAServer = createFixtureServer('预览分支 A · preview-a');
  const previewBServer = createFixtureServer('预览分支 B · preview-b');
  const servers = [webServer, rawServer, previewAServer, previewBServer];

  let webOrigin;
  let rawOrigin;
  let previewAOrigin;
  let previewBOrigin;

  try {
    [webOrigin, rawOrigin, previewAOrigin, previewBOrigin] = await Promise.all([
      listenWithOptions(webServer, {
        port: parsePort(webPort, '--web-port'),
        name: 'demo-web',
        flag: '--web-port',
        autoFallback,
      }),
      listenWithOptions(rawServer, {
        port: parsePort(rawPort, '--raw-port'),
        name: 'demo-raw',
        flag: '--raw-port',
        autoFallback,
      }),
      listenWithOptions(previewAServer, {
        port: parsePort(previewAPort, '--preview-a-port'),
        name: 'preview-a',
        flag: '--preview-a-port',
        autoFallback,
      }),
      listenWithOptions(previewBServer, {
        port: parsePort(previewBPort, '--preview-b-port'),
        name: 'preview-b',
        flag: '--preview-b-port',
        autoFallback,
      }),
    ]);
  } catch (error) {
    await Promise.all(servers.map(closeHttpServer));
    throw error;
  }

  let timer;
  async function startPreviewHeartbeat(targetCanvasOrigin) {
    if (timer) clearInterval(timer);
    const sync = async () => {
      try {
        const a = await registerPreview(targetCanvasOrigin, 'preview-a', previewAOrigin, '演示分支 A');
        const b = await registerPreview(targetCanvasOrigin, 'preview-b', previewBOrigin, '演示分支 B');
        console.log(`已登记多预览：${a.preview?.proxyOrigin} | ${b.preview?.proxyOrigin}`);
      } catch (err) {
        console.error('多预览心跳登记失败:', err.message);
      }
    };
    await sync();
    timer = setInterval(sync, 60000).unref();
  }

  if (canvasOrigin) {
    await startPreviewHeartbeat(canvasOrigin);
  }

  async function close() {
    if (timer) {
      clearInterval(timer);
      timer = undefined;
    }
    await Promise.all(servers.map(closeHttpServer));
  }

  return {
    webOrigin,
    rawOrigin,
    previewAOrigin,
    previewBOrigin,
    ports: {
      web: webServer.address().port,
      raw: rawServer.address().port,
      previewA: previewAServer.address().port,
      previewB: previewBServer.address().port,
    },
    startPreviewHeartbeat,
    close,
  };
}

async function runCli() {
  const { values } = parseArgs({
    options: {
      'web-port': { type: 'string', default: '4173' },
      'raw-port': { type: 'string', default: '4174' },
      'preview-a-port': { type: 'string', default: '4175' },
      'preview-b-port': { type: 'string', default: '4176' },
      canvas: { type: 'string' },
    },
  });

  const fixtures = await startDemoFixtures({
    webPort: values['web-port'],
    rawPort: values['raw-port'],
    previewAPort: values['preview-a-port'],
    previewBPort: values['preview-b-port'],
    canvasOrigin: values.canvas,
    autoFallback: false,
  });

  console.log('演示静态服务已启动：');
  console.log(`  demo-web (safeAreaRewrite=true):  ${fixtures.webOrigin}`);
  console.log(`  demo-raw (safeAreaRewrite=false): ${fixtures.rawOrigin}`);
  console.log(`  preview-a 上游:                   ${fixtures.previewAOrigin}`);
  console.log(`  preview-b 上游:                   ${fixtures.previewBOrigin}`);

  let closing = false;
  async function shutdown() {
    if (closing) return;
    closing = true;
    await fixtures.close();
  }
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.once(sig, () => void shutdown());
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  runCli().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
