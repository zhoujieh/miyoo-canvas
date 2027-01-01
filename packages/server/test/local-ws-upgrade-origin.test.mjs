// @ts-check
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { CANVAS_HOSTNAME } from '../src/domains/kernel/control.mjs';
import { start } from '../src/server.mjs';

const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

/**
 * 发送原始 HTTP/1.1 WebSocket Upgrade 握手并返回状态码与响应头。
 * @param {number} port
 * @param {{ host: string, path?: string, headers?: Record<string, string> }} opts
 * @returns {Promise<{ status: number, head: string, socket: net.Socket }>}
 */
function rawWsUpgrade(port, { host, path: reqPath = '/ws', headers = {} }) {
  return new Promise((resolve, reject) => {
    const socket = net.connect(port, '127.0.0.1');
    const key = Buffer.from('miyoo-local-ws-test').toString('base64');
    const lines = [
      `GET ${reqPath} HTTP/1.1`,
      `Host: ${host}`,
      'Connection: Upgrade',
      'Upgrade: websocket',
      'Sec-WebSocket-Version: 13',
      `Sec-WebSocket-Key: ${key}`,
      ...Object.entries(headers).map(([k, v]) => `${k}: ${v}`),
      '',
      '',
    ];
    let buf = '';
    let settled = false;
    const finish = (/** @type {any} */ fn, /** @type {any} */ val) => {
      if (settled) return;
      settled = true;
      fn(val);
    };
    socket.on('error', err => finish(reject, err));
    socket.on('data', chunk => {
      buf += chunk.toString('utf8');
      const idx = buf.indexOf('\r\n\r\n');
      if (idx === -1) return;
      const head = buf.slice(0, idx);
      const match = /^HTTP\/1\.1\s+(\d{3})/.exec(head);
      finish(resolve, { status: match ? Number(match[1]) : 0, head, socket });
    });
    socket.on('close', () => {
      if (!settled) {
        const match = /^HTTP\/1\.1\s+(\d{3})/.exec(buf);
        finish(resolve, { status: match ? Number(match[1]) : 0, head: buf, socket });
      }
    });
    socket.write(lines.join('\r\n'));
  });
}

test('[安全] 本机代理子域 WebSocket Upgrade 强制同源握手校验：拦截跨站 Origin 与 cross-site/same-site，放行合法 proxyOrigin', async t => {
  const base = await mkdtemp(path.join(os.tmpdir(), 'miyoo-local-ws-origin-'));
  const projectDir = path.join(base, 'demo-ws');
  const profileDir = path.join(base, 'profile');
  const miyooHome = path.join(base, 'miyoo-home');
  await Promise.all([
    mkdir(path.join(projectDir, 'canvas'), { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(miyooHome, { recursive: true, mode: 0o700 }),
  ]);

  /** @type {Array<{ url: string, cookie: string | null }>} */
  const upstreamUpgrades = [];
  /** @type {Set<net.Socket>} */
  const upstreamSockets = new Set();
  const upstream = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  upstream.on('upgrade', (req, socket) => {
    upstreamSockets.add(socket);
    socket.once('close', () => upstreamSockets.delete(socket));
    upstreamUpgrades.push({ url: req.url ?? '', cookie: req.headers.cookie ?? null });
    const accept = createHash('sha1').update((req.headers['sec-websocket-key'] ?? '') + WS_GUID).digest('base64');
    socket.write([
      'HTTP/1.1 101 Switching Protocols',
      'Connection: Upgrade',
      'Upgrade: websocket',
      `Sec-WebSocket-Accept: ${accept}`,
      '',
      '',
    ].join('\r\n'));
  });
  await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
  const upstreamPort = /** @type {import('node:net').AddressInfo} */ (upstream.address()).port;

  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Local WS Security',
    identities: [{ id: 'vip', name: 'VIP', isDefault: true }],
    scenes: [{
      id: 'board-vip',
      title: 'VIP Page',
      source: { kind: 'url', service: 'shop', path: '/home' },
      data: { identity: 'vip' },
    }],
  }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: 'demo-ws',
    services: [{ id: 'shop', origin: `http://127.0.0.1:${upstreamPort}`, proxy: true }],
    identities: {
      vip: { cookies: { sid: 'local-secret-vip-cookie' } },
    },
  }, null, 2));

  const app = await start({
    project: projectDir,
    profile: profileDir,
    port: 0,
    lock: false,
    miyooHome,
  });
  t.after(async () => {
    for (const s of upstreamSockets) s.destroy();
    await app.close();
    upstream.closeAllConnections?.();
    await new Promise(resolve => upstream.close(resolve));
    await rm(base, { recursive: true, force: true });
  });

  const proxyHost = `shop.${app.slug}.${CANVAS_HOSTNAME}:${app.port}`;
  const expectedOrigin = `http://${proxyHost}`;

  // 1) 跨站 Origin -> 403 且上游 0 触发
  const evilOrigin = await rawWsUpgrade(app.port, {
    host: proxyHost,
    headers: { Origin: 'https://attacker.example', 'Sec-Fetch-Site': 'cross-site' },
  });
  evilOrigin.socket.destroy();
  assert.equal(evilOrigin.status, 403);
  assert.equal(upstreamUpgrades.length, 0);

  // 2) 仅伪造跨站 Origin（不带 Sec-Fetch-Site）-> 403 且上游 0 触发
  const originMismatch = await rawWsUpgrade(app.port, {
    host: proxyHost,
    headers: { Origin: 'http://evil.miyoo.localhost:' + app.port },
  });
  originMismatch.socket.destroy();
  assert.equal(originMismatch.status, 403);
  assert.equal(upstreamUpgrades.length, 0);

  // 3) 同站子域 Sec-Fetch-Site: same-site -> 403 且上游 0 触发
  const sameSite = await rawWsUpgrade(app.port, {
    host: proxyHost,
    headers: { Origin: expectedOrigin, 'Sec-Fetch-Site': 'same-site' },
  });
  sameSite.socket.destroy();
  assert.equal(sameSite.status, 403);
  assert.equal(upstreamUpgrades.length, 0);

  // 4) 带 Sec-Fetch-Site: same-origin 但缺失 Origin -> 403 且上游 0 触发
  const missingOrigin = await rawWsUpgrade(app.port, {
    host: proxyHost,
    headers: { 'Sec-Fetch-Site': 'same-origin' },
  });
  missingOrigin.socket.destroy();
  assert.equal(missingOrigin.status, 403);
  assert.equal(upstreamUpgrades.length, 0);

  // 5) 合法同源 Origin === proxyOrigin + Sec-Fetch-Site: same-origin -> 101 正常转发
  const ok = await rawWsUpgrade(app.port, {
    host: proxyHost,
    headers: { Origin: expectedOrigin, 'Sec-Fetch-Site': 'same-origin' },
  });
  ok.socket.destroy();
  assert.equal(ok.status, 101);
  assert.equal(upstreamUpgrades.length, 1);
});
