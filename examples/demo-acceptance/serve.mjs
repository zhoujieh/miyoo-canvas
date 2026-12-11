import { readFile } from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(root, 'fixtures');

const { values } = parseArgs({
  options: {
    'web-port': { type: 'string', default: '4173' },
    'raw-port': { type: 'string', default: '4174' },
    'preview-a-port': { type: 'string', default: '4175' },
    'preview-b-port': { type: 'string', default: '4176' },
    canvas: { type: 'string' },
  },
});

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

async function listen(server, port) {
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(Number(port), '127.0.0.1', resolve);
  });
  return `http://127.0.0.1:${server.address().port}`;
}

async function registerPreview(canvasOrigin, previewId, origin, label) {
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

const webServer = createFixtureServer();
const rawServer = createFixtureServer();
const previewAServer = createFixtureServer('预览分支 A · preview-a');
const previewBServer = createFixtureServer('预览分支 B · preview-b');

const [webOrigin, rawOrigin, previewAOrigin, previewBOrigin] = await Promise.all([
  listen(webServer, values['web-port']),
  listen(rawServer, values['raw-port']),
  listen(previewAServer, values['preview-a-port']),
  listen(previewBServer, values['preview-b-port']),
]);

console.log('演示静态服务已启动：');
console.log(`  demo-web (safeAreaRewrite=true):  ${webOrigin}`);
console.log(`  demo-raw (safeAreaRewrite=false): ${rawOrigin}`);
console.log(`  preview-a 上游:                   ${previewAOrigin}`);
console.log(`  preview-b 上游:                   ${previewBOrigin}`);

let timer;
if (values.canvas) {
  const sync = async () => {
    try {
      const a = await registerPreview(values.canvas, 'preview-a', previewAOrigin, '演示分支 A');
      const b = await registerPreview(values.canvas, 'preview-b', previewBOrigin, '演示分支 B');
      console.log(`已登记多预览：${a.preview?.proxyOrigin} | ${b.preview?.proxyOrigin}`);
    } catch (err) {
      console.error('多预览心跳登记失败:', err.message);
    }
  };
  await sync();
  timer = setInterval(sync, 60000).unref();
}

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.once(sig, () => {
    if (timer) clearInterval(timer);
    webServer.close();
    rawServer.close();
    previewAServer.close();
    previewBServer.close();
    process.exit(0);
  });
}
