import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.dirname(fileURLToPath(import.meta.url));
export const fixturesDir = path.join(root, 'fixtures');

const mimeTypes = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
};

const defaultPromo = '满 199 减 20';

function createFixtureServer(promo = defaultPromo, serveRoot = fixturesDir) {
  const resolvedRoot = path.resolve(serveRoot);
  return http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    if (url.pathname === '/favicon.ico') return res.writeHead(204).end();
    if (url.pathname === '/astryx/theme.css') {
      // 演示页面共用的 Astryx stone 主题令牌由 build.mjs 预构建进 fixtures/theme.css，运行时零 node_modules 依赖。
      try {
        let themeCss;
        try {
          themeCss = await readFile(path.join(resolvedRoot, 'theme.css'), 'utf8');
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error;
          themeCss = await readFile(path.join(fixturesDir, 'theme.css'), 'utf8');
        }
        res.writeHead(200, { 'Content-Type': mimeTypes['.css'], 'Cache-Control': 'no-store' });
        return res.end(themeCss);
      } catch {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
        return res.end('Not Found');
      }
    }

    const rel = url.pathname === '/' ? 'home.html' : url.pathname.replace(/^\/+/, '');
    const filePath = path.resolve(resolvedRoot, rel);
    if (!filePath.startsWith(resolvedRoot + path.sep)) {
      return res.writeHead(403).end('Forbidden');
    }
    try {
      const ext = path.extname(filePath);
      // 图片等二进制文件原样返回，不能按 utf8 解码
      let content = await readFile(filePath);
      if (ext === '.html') content = content.toString('utf8').replaceAll('{{promo}}', promo);
      res.writeHead(200, { 'Content-Type': mimeTypes[ext] ?? 'application/octet-stream', 'Cache-Control': 'no-store' });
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

async function listenWithOptions(server, { port, name, flag, autoFallback, keepBusy = false }) {
  try {
    return await listenOnce(server, port);
  } catch (error) {
    if (error?.code === 'EADDRINUSE') {
      if (keepBusy && port !== 0) {
        // 配置固定了该端口：不改端口也不中断启动，只提示该服务的画板可能显示占用方内容。
        console.warn(`提示：端口 ${port}（${name}）已被占用，沿用占用方提供的内容`);
        return `http://127.0.0.1:${port}`;
      }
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
  keepBusy = false,
  fixturesDir: serveDir = fixturesDir,
} = {}) {
  const resolvedFixturesDir = path.resolve(serveDir);
  const webServer = createFixtureServer(defaultPromo, resolvedFixturesDir);
  const rawServer = createFixtureServer(defaultPromo, resolvedFixturesDir);
  const previewAServer = createFixtureServer('满 199 减 30', resolvedFixturesDir);
  const previewBServer = createFixtureServer('满 299 减 50', resolvedFixturesDir);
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
        keepBusy,
      }),
      listenWithOptions(rawServer, {
        port: parsePort(rawPort, '--raw-port'),
        name: 'demo-raw',
        flag: '--raw-port',
        autoFallback,
        keepBusy,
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
    fixturesDir: resolvedFixturesDir,
    webOrigin,
    rawOrigin,
    previewAOrigin,
    previewBOrigin,
    ports: {
      web: Number(new URL(webOrigin).port),
      raw: Number(new URL(rawOrigin).port),
      previewA: Number(new URL(previewAOrigin).port),
      previewB: Number(new URL(previewBOrigin).port),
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
      'fixtures-dir': { type: 'string' },
      canvas: { type: 'string' },
    },
  });

  const fixtures = await startDemoFixtures({
    webPort: values['web-port'],
    rawPort: values['raw-port'],
    previewAPort: values['preview-a-port'],
    previewBPort: values['preview-b-port'],
    fixturesDir: values['fixtures-dir'],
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
