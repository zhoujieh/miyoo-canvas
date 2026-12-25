import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNativeLiveSessionManager } from '../src/native-live-session.mjs';
import { handleSurfaceProjectRoutes } from '../src/server-surfaces-routes.mjs';

function makePng(width = 1179, height = 2556, byte = 0x10) {
  const buf = Buffer.alloc(33, byte);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8;
  buf[25] = 6;
  return buf;
}

function makeFakeSpawn(log) {
  return (cmd, args) => {
    const child = new EventEmitter();
    child.stderr = new EventEmitter();
    child.stdin = {
      end(buf) {
        log.push({ cmd, args, stdin: buf.toString('utf8') });
        queueMicrotask(() => child.emit('close', 0));
      },
    };
    return child;
  };
}

test('[Server] createNativeLiveSessionManager 每端单共享模拟器复用、手势与中文输入派发及 ETag 缓存', async () => {
  const calls = [];
  const spawnLog = [];
  let frameByte = 0x11;
  const fakeExec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'xcrun' && args.includes('booted')) {
      return { stdout: JSON.stringify({ devices: { iOS: [{ udid: 'IOS-1', name: 'iPhone 16 Pro', state: 'Booted' }] } }) };
    }
    if (cmd === 'xcrun' && args.includes('screenshot')) {
      const outFile = args[args.length - 1];
      await writeFile(outFile, makePng(1206, 2622, frameByte));
      return { stdout: '' };
    }
    return { stdout: '' };
  };

  const mgr = createNativeLiveSessionManager({
    execFileImpl: fakeExec,
    spawnImpl: makeFakeSpawn(spawnLog),
    idleHibernateMs: 0,
  });
  try {
    const boardA = { id: 'ios-a', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app', route: 'HomeVC', liveAttach: { launchArgs: ['-OPEN_A', '1'] } } };
    const boardA2 = { id: 'ios-a2', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app', route: 'HomeVC', liveAttach: { launchArgs: ['-OPEN_A2', '1'] } } };
    const boardB = { id: 'ios-b', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app', scheme: 'demo://detail' } };

    const a = await mgr.attach({ board: boardA });
    assert.equal(a.ok, true);
    assert.equal(mgr.getActiveSessions().length, 1);
    assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl launch IOS-1 com.demo.app -OPEN_A 1'));

    // 断开后重选同一画板 A：不加 --terminate-running-process，避免杀死前台 App 黑屏闪断
    mgr.detach({ boardId: 'ios-a' });
    calls.length = 0;
    await mgr.attach({ board: boardA });
    assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl launch IOS-1 com.demo.app -OPEN_A 1'));
    assert.equal(calls.some(c => c.includes('--terminate-running-process')), false);

    // 切到不同启动参数画板 A2：自动 terminate 重启切到新页面
    calls.length = 0;
    await mgr.attach({ board: boardA2 });
    assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl launch --terminate-running-process IOS-1 com.demo.app -OPEN_A2 1'));

    // 切到 Board B 复用同一台 IOS-1，自动接管并走 deep link scheme
    const b = await mgr.attach({ board: boardB });
    assert.equal(b.deviceId, 'IOS-1');
    assert.equal(mgr.getActiveSessions().length, 1);
    assert.equal(mgr.getActiveSessions()[0].boardId, 'ios-b');
    assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl openurl IOS-1 demo://detail'));

    // 输入派发：点击 / 滑动 / ASCII / 中文输入（pbcopy + Cmd+V）
    await mgr.sendInput({ boardId: 'ios-b', event: { kind: 'tap', x: 0.5, y: 0.5 } });
    assert.ok(calls.some(c => c.join(' ') === 'idb ui tap --udid IOS-1 201 437'));

    await mgr.sendInput({ boardId: 'ios-b', event: { kind: 'swipe', x1: 0.5, y1: 0.8, x2: 0.5, y2: 0.2, durationMs: 200 } });
    assert.ok(calls.some(c => c.join(' ') === 'idb ui swipe --duration 0.20 --udid IOS-1 201 699 201 175'));

    await mgr.sendInput({ boardId: 'ios-b', event: { kind: 'text', text: 'hello' } });
    assert.ok(calls.some(c => c.join(' ') === 'idb ui text --udid IOS-1 -- hello'));

    await mgr.sendInput({ boardId: 'ios-b', event: { kind: 'text', text: '你好' } });
    assert.equal(spawnLog.at(-1)?.cmd, 'xcrun');
    assert.equal(spawnLog.at(-1)?.stdin, '你好');
    assert.ok(calls.some(c => c.join(' ') === 'idb ui key --command --udid IOS-1 25'));

    // 帧 ETag 变化
    const f1 = await mgr.captureFrame({ boardId: 'ios-b', force: true });
    frameByte = 0x22;
    const f2 = await mgr.captureFrame({ boardId: 'ios-b', force: true });
    assert.notEqual(f1.etag, f2.etag);

    // Detach 旧画板 A 不误伤当前画板 B
    assert.equal(mgr.detach({ boardId: 'ios-a' }).detached, false);
    assert.equal(mgr.detach({ boardId: 'ios-b' }).detached, true);
    assert.equal(mgr.getActiveSessions().length, 0);
  } finally {
    mgr.dispose();
  }
});

test('[Server] /api/native-live 路由支持 304 零字节帧复用并拒绝公网评审模式', async () => {
  const origin = 'http://miyoo.localhost:48123';
  const png = makePng(1206, 2622, 0x33);
  const fakeLive = {
    attach: async () => ({ ok: true, boardId: 'ios-a', platform: 'ios', deviceId: 'IOS-1' }),
    captureFrame: async () => ({ buffer: png, mime: 'image/png', etag: 'abc123def4567890' }),
    sendInput: async () => ({ ok: true }),
    syncTree: async () => ({ ok: true, nodeCount: 2 }),
    detach: () => ({ ok: true, detached: true }),
  };
  const rt = {
    verifyPageToken: t => t === 'valid-token',
    load: async () => ({
      view: { scenes: [{ id: 'ios-a', source: { kind: 'native-app', platform: 'ios' } }] },
    }),
  };

  // 公网评审模式必须 403 PUBLIC_FORBIDDEN
  const pubRes = await handleSurfaceProjectRoutes(
    { method: 'GET', url: '/api/native-live?boardId=ios-a', headers: { host: 'miyoo.localhost:48123' } },
    '/api/native-live',
    { origin, rt, nativeLive: fakeLive, isPublicReview: true },
  );
  assert.equal(pubRes.status, 403);
  assert.equal(pubRes.body.code, 'PUBLIC_FORBIDDEN');

  // 200 返回二进制 + ETag
  const res200 = await handleSurfaceProjectRoutes(
    {
      method: 'GET',
      url: '/api/native-live?boardId=ios-a',
      headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' },
    },
    '/api/native-live',
    { origin, rt, nativeLive: fakeLive },
  );
  assert.equal(res200.status, 200);
  assert.equal(res200.raw, true);
  assert.equal(res200.headers.ETag, '"abc123def4567890"');

  // 304 零字节复用
  const res304 = await handleSurfaceProjectRoutes(
    {
      method: 'GET',
      url: '/api/native-live?boardId=ios-a',
      headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token', 'if-none-match': '"abc123def4567890"' },
    },
    '/api/native-live',
    { origin, rt, nativeLive: fakeLive },
  );
  assert.equal(res304.status, 304);
  assert.equal(res304.raw, true);
  assert.equal(res304.body, '');
});
