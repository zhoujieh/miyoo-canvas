import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, realpath, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { deflateSync } from 'node:zlib';
import { projectIdFor } from '../../server/src/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { removeTempDir, waitFor, withBrowser } from './cdp.mjs';

function makeSolidPng(width, height, r, g, b) {
  const crcTable = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[i] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (const byte of buf) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const typeBuf = Buffer.from(type, 'ascii');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
    return Buffer.concat([len, typeBuf, data, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 2; // RGB
  const row = Buffer.alloc(1 + width * 3);
  row[0] = 0;
  for (let x = 0; x < width; x++) {
    row[1 + x * 3] = r;
    row[2 + x * 3] = g;
    row[3 + x * 3] = b;
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const BLUE_PNG = makeSolidPng(80, 80, 37, 99, 235);
const cookieSeenOnHeadless = [];

const upstream = createServer((req, res) => {
  if (req.url === '/login') {
    res.writeHead(200, {
      'Content-Type': 'application/json',
      'Set-Cookie': 'miyoo_e2e_sid=secret-ok; Path=/; HttpOnly; SameSite=Lax',
    });
    return res.end(JSON.stringify({ ok: true }));
  }
  if (req.url === '/api/me') {
    const authed = String(req.headers.cookie ?? '').includes('miyoo_e2e_sid=secret-ok');
    res.writeHead(200, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
    return res.end(JSON.stringify({ authed }));
  }
  if (req.url === '/bg.png') {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' });
    return res.end(BLUE_PNG);
  }
  if (req.url === '/home') {
    if (String(req.headers['user-agent'] ?? '').includes('Headless') && req.headers.cookie) {
      cookieSeenOnHeadless.push(req.headers.cookie);
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
    return res.end(`<!doctype html>
      <meta charset="utf-8">
      <style>
        html, body { margin: 0; width: 100%; height: 100%; background: #dc2626; }
        #bg-box { width: 140px; height: 140px; margin: 20px; }
      </style>
      <div id="bg-box"></div>
      <div id="status">loading</div>
      <script>
        setTimeout(async () => {
          await fetch('/login', { credentials: 'same-origin' });
          const me = await fetch('/api/me', { credentials: 'same-origin' }).then(r => r.json());
          if (me.authed) {
            document.documentElement.style.background = '#16a34a';
            document.body.style.background = '#16a34a';
            document.getElementById('bg-box').style.backgroundImage = 'url(/bg.png)';
            document.getElementById('bg-box').style.backgroundSize = 'cover';
            document.getElementById('status').textContent = 'authed';
          }
        }, 700);
      </script>`);
  }
  res.writeHead(204).end();
});

const root = await mkdtemp(path.join(tmpdir(), 'miyoo-snap-121-'));
const project = path.join(root, 'project');
const profile = path.join(root, 'profile');
const canvas = path.join(project, 'canvas');
const browser = path.join(root, 'browser');
let app;

try {
  upstream.listen(0, '127.0.0.1');
  await once(upstream, 'listening');
  for (const dir of [canvas, profile, browser]) await mkdir(dir, { recursive: true });
  const write = (dir, name, data) =>
    writeFile(path.join(dir, name + '.json'), JSON.stringify({ schema: 'miyoo/0', ...data }));
  await write(profile, 'profile', {
    id: projectIdFor(await realpath(project)),
    services: [{ id: 'web', origin: 'http://127.0.0.1:' + upstream.address().port, proxy: true }],
  });
  await write(canvas, 'canvas', {
    title: '快照补抓与安全验证',
    scenes: [
      { id: 'home', title: '首页', device: { w: 360, h: 640 }, source: { kind: 'url', service: 'web', path: '/home' } },
    ],
  });
  await write(canvas, 'layout', {
    view: { x: 0, y: 0, zoom: 1, focus: 'home' },
    nodes: { home: { x: 0, y: 0 } },
  });

  app = await start({ project, profile, port: 0 });
  await withBrowser(browser, async b => {
    await b.call('Network.enable');
    await b.call('Page.navigate', { url: app.origin + '/' + app.slug + '/' });
    await b.wait('.canvas-plane');
    await b.wait('[data-board="home"] iframe[data-miyoo-bridge="ready"]');

    // 等待 700ms 异步登录渲染 + 450ms 静默补抓完成（远超旧版 180ms 单次锁死）。
    await delay(1600);

    // 缩小到 0.2 触发卸载实时 iframe，检查缩略图像素：背景应为绿色登录态，#bg-box 应为蓝色 background-image。
    await b.evaluate(() => {
      document.querySelector('.canvas-plane').dispatchEvent(new WheelEvent('wheel', {
        bubbles: true, cancelable: true, deltaY: -Math.log(0.2) / 0.005,
        clientX: 720, clientY: 480, ctrlKey: true,
      }));
    });
    await waitFor(async () => !(await b.query('[data-board="home"] iframe')), '缩小后卸载实时 iframe', 4000);
    await waitFor(() => b.evaluate(() =>
      (document.querySelector('[data-board="home"] img[data-content-state="snapshot"]')?.naturalWidth ?? 0) > 0),
      '缩略图已解码显示', 4000);

    const pixels = await b.evaluate(() => {
      const img = document.querySelector('[data-board="home"] img[data-content-state="snapshot"]');
      const c = document.createElement('canvas');
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx = c.getContext('2d');
      ctx.drawImage(img, 0, 0);
      return {
        w: c.width,
        h: c.height,
        bgBox: [...ctx.getImageData(60, 60, 1, 1).data],
        body: [...ctx.getImageData(260, 400, 1, 1).data],
      };
    });
    assert.ok(pixels.body[1] > 120 && pixels.body[0] < 80, '缩略图应保留 700ms 异步登录后的绿底 ' + JSON.stringify(pixels.body));
    assert.ok(pixels.bgBox[2] > 180 && pixels.bgBox[0] < 80, '缩略图应内联同源 background-image 蓝块 ' + JSON.stringify(pixels.bgBox));
    assert.equal(b.networkRequests.filter(url => url.includes('/api/board-snapshot')).length, 0, '已打开的实时画板不应回退无头快照');

    // 验证 /api/snapshot-image 鉴权与 SSRF 拦截。
    const probe = await b.evaluate(async localPort => {
      const base = location.pathname.replace(/\/$/, '') + '/api/snapshot-image';
      const token = document.querySelector('meta[name="miyoo-page-token"]')?.content ?? '';
      const noTok = (await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ boardId: 'home', url: 'https://example.com/a.png' }),
      })).status;
      const ssrfLoop = (await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': token },
        body: JSON.stringify({ boardId: 'home', url: `http://127.0.0.1:${localPort}/bg.png` }),
      })).status;
      const ssrfMeta = (await fetch(base, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': token },
        body: JSON.stringify({ boardId: 'home', url: 'http://169.254.169.254/latest/meta-data/' }),
      })).status;
      return { hasToken: token.length === 64, noTok, ssrfLoop, ssrfMeta };
    }, upstream.address().port);
    assert.deepEqual(probe, { hasToken: true, noTok: 403, ssrfLoop: 403, ssrfMeta: 403 });

    // 确认无头服务端从未收到用户 HttpOnly Cookie。
    const headlessRes = await fetch(app.origin + '/' + app.slug + '/api/board-snapshot?id=home', {
      method: 'POST',
      headers: { Origin: app.origin, 'Sec-Fetch-Site': 'same-origin' },
    });
    assert.equal(headlessRes.status, 200);
    assert.deepEqual(cookieSeenOnHeadless, []);

    console.log('实测 #121 异步登录态补抓、同源 background-image 内联、无头不透传 Cookie 及 /api/snapshot-image SSRF 拦截全部通过', pixels);
  });
} finally {
  await app?.close();
  upstream.closeAllConnections();
  await new Promise(resolve => upstream.close(resolve));
  await removeTempDir(root);
}
