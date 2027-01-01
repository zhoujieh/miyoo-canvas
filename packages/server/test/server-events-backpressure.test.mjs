import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import net from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { ensureProjectServer } from '../src/domains/kernel/control.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { proxyRequest, proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';
import {
  SSE_HEARTBEAT_INTERVAL_MS,
  SSE_KEEPALIVE_DELAY_MS,
  SSE_MAX_BACKLOG_BYTES,
  createProjectEvents,
  createSseBroadcastHub,
} from '../src/domains/kernel/server-events.mjs';
import { start } from '../src/server.mjs';

async function makeTempDir(t, prefix = 'miyoo-p06-') {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

describe('P0-6 SSE 有界背压队列、心跳、本地 WS 卸载清理与反代首包超时', () => {
  test('[代理] server-events：真实 HTTP/SSE 连续发送多帧 48KB 消息 → 经背压排队与 drain 完整送达不断连', async t => {
    const tmp = await makeTempDir(t, 'miyoo-sse-48k-');
    const descDir = path.join(tmp, 'proj', 'canvas');
    await mkdir(descDir, { recursive: true });
    await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: 'SSE 48KB Burst',
      scenes: [],
    }));

    const events = createProjectEvents(descDir, {
      projectDir: path.join(tmp, 'proj'),
      miyooHomeDir: path.join(tmp, 'home'),
    });
    await events.prime();
    t.after(() => events.close());

    const rawSseServer = http.createServer((_sReq, sRes) => {
      events.connect(sRes);
    });
    await new Promise(resolve => rawSseServer.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => rawSseServer.close(resolve)));

    const frameCount = 8;
    let burstText = '';
    let burstPrematureEnd = false;
    let resolveBurst;
    const burstDone = new Promise(resolve => { resolveBurst = resolve; });
    const burstClient = http.get({
      hostname: '127.0.0.1',
      port: rawSseServer.address().port,
      path: '/api/events',
    }, sRes => {
      assert.equal(sRes.statusCode, 200);
      sRes.setEncoding('utf8');
      // 暂停客户端读取制造真实 TCP 窗口与服务端 ServerResponse 背压，随后恢复消费触发 drain
      sRes.pause();
      setTimeout(() => sRes.resume(), 50);
      sRes.on('data', chunk => {
        burstText += chunk;
        if (burstText.includes(`"turnId":"burst-turn-${frameCount - 1}"`)) resolveBurst();
      });
      sRes.on('end', () => { burstPrematureEnd = true; });
    });
    t.after(() => burstClient.destroy());

    for (let i = 0; i < 40 && events.clientCount() === 0; i += 1) {
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    assert.equal(events.clientCount(), 1);

    const payload48k = 'P'.repeat(48 * 1024);
    for (let i = 0; i < frameCount; i += 1) {
      events.emitThreadStream({
        turnId: `burst-turn-${i}`,
        sceneGroupId: 'scene-1',
        status: 'streaming',
        text: `${i}:${payload48k}`,
      });
    }
    assert.equal(events.clientCount(), 1, '连续 8 帧 48KB (384KB < 512KB) 背压期间绝不可误杀连接');

    await burstDone;
    assert.equal(burstPrematureEnd, false);
    assert.equal(events.clientCount(), 1);
    const seqPositions = Array.from({ length: frameCount }, (_, i) => burstText.indexOf(`"turnId":"burst-turn-${i}"`));
    for (let i = 0; i < frameCount; i += 1) {
      assert.ok(seqPositions[i] >= 0, `缺失第 ${i} 帧 48KB 消息`);
      if (i > 0) assert.ok(seqPositions[i] > seqPositions[i - 1], '48KB 消息必须严格保序到达');
    }
    burstClient.destroy();
  });

  test('[隔离] createSseBroadcastHub：慢连接超 512KB 或 15s 未 drain 驱逐，同 turnId 折叠且开启 25s 心跳与 keepAlive', () => {
    assert.equal(SSE_MAX_BACKLOG_BYTES, 512 * 1024);
    assert.equal(SSE_HEARTBEAT_INTERVAL_MS, 25_000);
    assert.equal(SSE_KEEPALIVE_DELAY_MS, 30_000);

    const drainTimers = [];
    const intervals = [];
    const hub = createSseBroadcastHub({
      setTimer: (fn, ms) => { const e = { fn, ms, cleared: false, unref() {} }; drainTimers.push(e); return e; },
      clearTimer: e => { if (e) e.cleared = true; },
      setIntervalImpl: (fn, ms) => { const e = { fn, ms, cleared: false, unrefCalled: false, unref() { this.unrefCalled = true; } }; intervals.push(e); return e; },
      clearIntervalImpl: e => { if (e) e.cleared = true; },
    });

    function makeMockSseRes({ canWrite = true } = {}) {
      const res = new EventEmitter();
      res.canWrite = canWrite;
      res.destroyed = false;
      res.writableEnded = false;
      res.writes = [];
      res.keepAliveArgs = null;
      res.socket = { setKeepAlive: (enable, delay) => { res.keepAliveArgs = [enable, delay]; } };
      res.write = chunk => {
        res.writes.push(chunk);
        return res.canWrite;
      };
      res.destroy = () => {
        res.destroyed = true;
        res.emit('close');
      };
      res.end = () => {
        res.writableEnded = true;
        res.emit('close');
      };
      return res;
    }

    const healthy = makeMockSseRes({ canWrite: true });
    const slow = makeMockSseRes({ canWrite: true });
    hub.register(healthy);
    hub.register(slow);

    // 验证 TCP keepAlive(true, 30_000) 与单个 25_000ms .unref() 心跳定时器
    assert.deepEqual(healthy.keepAliveArgs, [true, 30_000]);
    assert.equal(intervals.filter(i => !i.cleared).length, 1);
    assert.equal(intervals[0].ms, 25_000);
    assert.equal(intervals[0].unrefCalled, true);

    // 心跳触发向健康客户端发送 `: ping\n\n`
    intervals[0].fn();
    assert.equal(healthy.writes.at(-1), ': ping\n\n');

    // 第一帧让 slow 进入背压，随后测试同 turnId thread-stream 与 presence 折叠 + delta 保序
    slow.canWrite = false;
    hub.broadcast('data: {"rev":1}\n\n');
    assert.equal(slow.destroyed, false);

    hub.broadcast('event: thread-stream\ndata: {"turnId":"t-1","text":"草稿1"}\n\n', { coalesceKey: 'thread-stream:t-1' });
    hub.broadcast('data: {"rev":2}\n\n');
    hub.broadcast('event: presence\ndata: {"v":1}\n\n', { coalesceKey: 'presence' });
    hub.broadcast('event: thread-stream\ndata: {"turnId":"t-1","text":"草稿2"}\n\n', { coalesceKey: 'thread-stream:t-1' });
    hub.broadcast('data: {"rev":3}\n\n');
    hub.broadcast('event: presence\ndata: {"v":2}\n\n', { coalesceKey: 'presence' });

    // 触发 slow drain：同 turnId 与 presence 仅发送折叠后的最新帧，rev=2 与 rev=3 严格保序不丢
    slow.writes.length = 0;
    slow.canWrite = true;
    slow.emit('drain');
    assert.deepEqual(slow.writes, [
      'event: thread-stream\ndata: {"turnId":"t-1","text":"草稿2"}\n\n',
      'data: {"rev":2}\n\n',
      'event: presence\ndata: {"v":2}\n\n',
      'data: {"rev":3}\n\n',
    ]);

    // 慢连接积压超过 512KB 时立即 destroy 驱逐，健康连接不受影响
    slow.canWrite = false;
    hub.broadcast('data: {"startBackpressure":true}\n\n');
    const frame64k = `data: "${'Z'.repeat(64 * 1024)}"\n\n`;
    for (let i = 0; i < 9; i += 1) hub.broadcast(frame64k);
    assert.equal(slow.destroyed, true);
    assert.equal(healthy.destroyed, false);
    assert.equal(hub.size(), 1);

    // 15s 未 drain 超时同样驱逐死连接，客户端归零后自动停止心跳定时器
    const stalled = makeMockSseRes({ canWrite: false });
    hub.register(stalled);
    hub.broadcast('data: {"stall":1}\n\n');
    const activeDrainTimer = drainTimers.find(item => !item.cleared && item.ms === 15_000);
    assert.ok(activeDrainTimer);
    activeDrainTimer.fn();
    assert.equal(stalled.destroyed, true);

    healthy.end();
    assert.equal(hub.size(), 0);
    assert.equal(hub.hasActiveTimer(), false);
  });

  test('[隔离] 本地模式 WebSocket 纳入 wsRegistry → 项目运行时空闲卸载时自动断开连接', async t => {
    const tmp = await makeTempDir(t, 'miyoo-local-ws-');
    const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
    const upstreamSockets = new Set();
    const upstream = http.createServer((_req, res) => res.writeHead(200).end('ok'));
    upstream.on('upgrade', (req, socket) => {
      upstreamSockets.add(socket);
      socket.once('close', () => upstreamSockets.delete(socket));
      const accept = createHash('sha1').update((req.headers['sec-websocket-key'] ?? '') + WS_GUID).digest('base64');
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      for (const s of upstreamSockets) s.destroy();
      return new Promise(resolve => upstream.close(resolve));
    });

    const projectA = path.join(tmp, 'proj-a');
    const profileA = path.join(tmp, 'prof-a');
    await mkdir(path.join(projectA, 'canvas'), { recursive: true });
    await mkdir(profileA, { recursive: true });
    await writeFile(path.join(profileA, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectIdFor(await realpath(projectA)),
      slug: 'wsproj',
      services: [{ id: 'dev', origin: `http://127.0.0.1:${upstream.address().port}` }],
    }));
    await writeFile(path.join(projectA, 'canvas', 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: 'Local WS',
      scenes: [{ id: 'b1', title: 'B1', source: { kind: 'url', service: 'dev', path: '/' } }],
    }));

    // 设置 idleMs=160 使项目运行时在无 SSE 客户端时快速触发空闲卸载（interval=200ms），检验本地 WS 是否随 rt.close() 断开
    const app = await start({
      project: projectA,
      profile: profileA,
      port: 0,
      lock: false,
      idleMs: 0,
      miyooHome: path.join(tmp, 'home'),
    });
    t.after(() => app.close());

    const proxyHost = `dev.wsproj.miyoo.localhost:${app.port}`;
    const clientSocket = net.connect(app.port, '127.0.0.1');
    t.after(() => clientSocket.destroy());

    const upgraded = await new Promise((resolve, reject) => {
      clientSocket.once('error', reject);
      clientSocket.once('connect', () => {
        clientSocket.write([
          'GET /hmr HTTP/1.1',
          `Host: ${proxyHost}`,
          'Connection: Upgrade',
          'Upgrade: websocket',
          'Sec-WebSocket-Version: 13',
          'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
          '',
          '',
        ].join('\r\n'));
      });
      clientSocket.once('data', buf => resolve(buf.toString('utf8')));
    });
    assert.match(upgraded, /^HTTP\/1\.1 101 /);

    const closedOnUnload = new Promise(resolve => clientSocket.once('close', resolve));
    await app.close();
    await closedOnUnload;
  });

  test('[代理] proxyRequest：普通 HTTP 上游首包超时返回 502，收到 text/event-stream 响应头后取消首包超时', async t => {
    let releaseSse;
    const sseEnded = new Promise(resolve => { releaseSse = resolve; });
    const upstream = http.createServer((req, res) => {
      if (req.url === '/hang') {
        // 永远不发响应头，模拟上游假死
        return;
      }
      if (req.url === '/sse-quiet') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache' });
        res.flushHeaders();
        // 超过首包超时窗口后再发送首个事件，验证 SSE 流不被首包超时误杀
        const timer = setTimeout(() => {
          if (!res.destroyed) res.end('data: {"hello":"sse"}\n\n');
          releaseSse();
        }, 120);
        timer.unref?.();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('fast-ok');
    });
    await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve));
    t.after(() => {
      upstream.closeAllConnections?.();
      return new Promise(resolve => upstream.close(resolve));
    });

    const host = 'miyoo.localhost:49999';
    const routing = proxyRuntime({
      id: 'p-timeout',
      slug: 'demo',
      services: [{ id: 'api', origin: `http://127.0.0.1:${upstream.address().port}` }],
    }, host, [], 'demo');
    const service = [...routing.services.values()][0];

    const callProxy = (urlPath, firstByteTimeoutMs) => new Promise(resolve => {
      const req = new PassThrough();
      req.method = 'GET';
      req.url = urlPath;
      req.headers = { host: `api.demo.${host}`, accept: 'application/json' };
      req.end();

      let status = 0;
      const chunks = [];
      const res = new PassThrough();
      res.writeHead = (code) => { status = code; return res; };
      res.flushHeaders = () => {};
      const origEnd = res.end.bind(res);
      res.end = chunk => {
        if (chunk) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
        origEnd();
        resolve({ status, body: Buffer.concat(chunks).toString('utf8') });
        return res;
      };
      res.on('data', chunk => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk))));
      proxyRequest(req, res, service, routing, { firstByteTimeoutMs });
    });

    // 1) 普通 HTTP 请求上游挂起超过 firstByteTimeoutMs=60ms → 快速返回 502
    const t0 = Date.now();
    const hungRes = await callProxy('/hang', 60);
    assert.equal(hungRes.status, 502);
    assert.ok(Date.now() - t0 < 1000);

    // 2) text/event-stream 立即发响应头但静默 120ms (>60ms) 后才推首帧 → 首包超时已取消，完整收到 200 事件流
    const sseRes = await callProxy('/sse-quiet', 60);
    await sseEnded;
    assert.equal(sseRes.status, 200);
    assert.match(sseRes.body, /"hello":"sse"/);
  });

  test('[隔离] ensureProjectServer：启动探活超时且锁文件非新 PID → 自动终止刚拉起的孤儿进程', async t => {
    const tmp = await makeTempDir(t, 'miyoo-ctrl-boot-timeout-');
    const projectDir = path.join(tmp, 'proj');
    const miyooHome = path.join(tmp, 'home');
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await mkdir(miyooHome, { recursive: true });
    await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: 'Boot Timeout',
      scenes: [],
    }));

    // 分配一个空闲临时端口（不监听任何 HTTP 服务，令探活超时）
    const freePort = await new Promise((resolve, reject) => {
      const s = net.createServer();
      s.listen(0, '127.0.0.1', () => {
        const p = s.address().port;
        s.close(err => (err ? reject(err) : resolve(p)));
      });
    });

    const signals = [];
    const fakeChild = new EventEmitter();
    fakeChild.pid = 0;
    fakeChild.exitCode = null;
    fakeChild.signalCode = null;
    fakeChild.unref = () => {};
    fakeChild.kill = sig => {
      signals.push(sig);
      if (sig === 'SIGKILL') fakeChild.signalCode = 'SIGKILL';
    };

    await assert.rejects(
      () => ensureProjectServer({
        projectDir,
        port: freePort,
        serverScript: path.join(tmp, 'noop-server.mjs'),
        extraEnv: { MIYOO_HOME: miyooHome },
        trackRecent: false,
        bootTimeoutMs: 120,
        bootKillGraceMs: 40,
        spawnImpl: () => fakeChild,
      }),
      /启动画布服务超时/,
    );
    await new Promise(resolve => setTimeout(resolve, 60));
    assert.deepEqual(signals, ['SIGTERM', 'SIGKILL']);
  });
});
