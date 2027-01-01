import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createNativeLiveSessionManager, isMostlyBlankLiveFrame } from '../src/domains/surfaces/native-live-session.mjs';
import { handleSurfaceProjectRoutes } from '../src/domains/kernel/server-surfaces-routes.mjs';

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

    // 断开后重选同一画板 A：热重连零冗余 simctl launch，直接抓最新帧返回
    mgr.detach({ boardId: 'ios-a' });
    calls.length = 0;
    const warmA = await mgr.attach({ board: boardA });
    assert.equal(warmA.warmReconnect, true);
    assert.equal(calls.some(c => c[0] === 'xcrun' && c[1] === 'simctl' && c[2] === 'launch'), false);

    // 显式 forceReload: true 时强制重启并直达目标页
    calls.length = 0;
    await mgr.attach({ board: boardA, forceReload: true });
    assert.ok(calls.some(c => c.join(' ') === 'xcrun simctl launch --terminate-running-process IOS-1 com.demo.app -OPEN_A 1'));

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

  // prewarm：公网 403 拒绝，本机非阻塞立刻返回 accepted: true
  let prewarmCalled = false;
  let releasePrewarm;
  const prewarmGate = new Promise(r => { releasePrewarm = r; });
  let receivedForceReload = false;
  const prewarmLive = {
    ...fakeLive,
    attach: async opts => {
      receivedForceReload = Boolean(opts?.forceReload);
      return { ok: true, boardId: 'ios-a', platform: 'ios', deviceId: 'IOS-1' };
    },
    prewarm: async () => {
      prewarmCalled = true;
      await prewarmGate;
      return { ok: true };
    },
    getBoardStatus: boardId => ({ boardId, attached: false, phase: 'booting_simulator' }),
  };
  const pubPrewarm = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-live', headers: { host: 'miyoo.localhost:48123' } },
    '/api/native-live',
    { origin, rt, nativeLive: prewarmLive, isPublicReview: true, readJsonBody: async () => ({ action: 'prewarm', boardId: 'ios-a' }) },
  );
  assert.equal(pubPrewarm.status, 403);
  assert.equal(pubPrewarm.body.code, 'PUBLIC_FORBIDDEN');

  const prewarmRes = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-live', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-live',
    { origin, rt, nativeLive: prewarmLive, readJsonBody: async () => ({ action: 'prewarm', boardId: 'ios-a' }) },
  );
  assert.equal(prewarmRes.status, 200);
  assert.equal(prewarmRes.body.ok, true);
  assert.equal(prewarmRes.body.accepted, true);
  assert.equal(prewarmRes.body.status.phase, 'booting_simulator');
  assert.equal(prewarmCalled, true);
  releasePrewarm();

  // attach 透传 forceReload
  const reloadRes = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-live', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-live',
    { origin, rt, nativeLive: prewarmLive, readJsonBody: async () => ({ action: 'attach', boardId: 'ios-a', forceReload: true }) },
  );
  assert.equal(reloadRes.status, 200);
  assert.equal(receivedForceReload, true);
});

test('[Server] native-live-session 拒绝静默吞掉启动错误并支持开机中 detach 不中止后台', async () => {
  // 1) iOS 未安装目标 bundleId → 立即报错 422 APP_NOT_INSTALLED，注明 bundleId 与模拟器名
  const iosMissingMgr = createNativeLiveSessionManager({
    idleHibernateMs: 0,
    execFileImpl: async (cmd, args) => {
      if (cmd === 'xcrun' && args.includes('available')) {
        return {
          stdout: JSON.stringify({
            devices: { 'iOS 18': [{ udid: 'IOS-1', name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] },
          }),
        };
      }
      if (cmd === 'xcrun' && args[1] === 'launch') {
        const err = new Error('FBSOpenApplicationServiceErrorDomain code=4');
        err.stderr = 'An error was encountered processing the command (domain=FBSOpenApplicationServiceErrorDomain, code=4): The application could not be found.';
        throw err;
      }
      return { stdout: '' };
    },
  });
  try {
    await assert.rejects(
      () => iosMissingMgr.attach({
        board: { id: 'ios-miss', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.missing.app' } },
      }),
      err => err.code === 'APP_NOT_INSTALLED' && err.status === 422 && /com\.missing\.app/.test(err.message) && /iPhone 18 Pro/.test(err.message),
    );
    assert.equal(iosMissingMgr.getBoardStatus('ios-miss').phase, 'error');
  } finally {
    iosMissingMgr.dispose();
  }

  // 2) Android am start 返回 exit 0 但 stdout 含 Error: Activity class ... does not exist → 报错透出
  const androidErrMgr = createNativeLiveSessionManager({
    idleHibernateMs: 0,
    execFileImpl: async (cmd, args) => {
      if (cmd === 'adb' && args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device model:Pixel_8\n' };
      }
      if (cmd === 'adb' && args.includes('sys.boot_completed')) return { stdout: '1\n' };
      if (cmd === 'adb' && args.includes('start')) {
        return { stdout: 'Starting: Intent { cmp=com.demo/.BadActivity }\nError type 3\nError: Activity class {com.demo/com.demo.BadActivity} does not exist.\n' };
      }
      return { stdout: '' };
    },
  });
  try {
    await assert.rejects(
      () => androidErrMgr.attach({
        board: { id: 'and-miss', w: 412, h: 915, source: { kind: 'native-app', platform: 'android', appId: 'com.demo', route: '.BadActivity' } },
      }),
      err => err.code === 'APP_LAUNCH_FAILED' && /com\.demo\/\.BadActivity/.test(err.message) && /does not exist/.test(err.message),
    );
  } finally {
    androidErrMgr.dispose();
  }

  // 3) 正在 launching_app 时调用 detach 不删除/不中止会话
  let releaseLaunch;
  const launchGate = new Promise(resolve => { releaseLaunch = resolve; });
  const bootingMgr = createNativeLiveSessionManager({
    idleHibernateMs: 0,
    execFileImpl: async (cmd, args) => {
      if (cmd === 'xcrun' && args.includes('available')) {
        return {
          stdout: JSON.stringify({
            devices: { 'iOS 18': [{ udid: 'IOS-1', name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] },
          }),
        };
      }
      if (cmd === 'xcrun' && args[1] === 'launch') {
        await launchGate;
        return { stdout: '' };
      }
      if (cmd === 'xcrun' && args.includes('screenshot')) {
        await writeFile(args[args.length - 1], makePng(1206, 2622, 0x44));
        return { stdout: '' };
      }
      return { stdout: '' };
    },
  });
  try {
    const board = { id: 'ios-boot', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } };
    const p1 = bootingMgr.attach({ board });
    await new Promise(r => setTimeout(r, 15));
    assert.equal(bootingMgr.getPlatformState('ios').phase, 'launching_app');
    const detachRes = bootingMgr.detach({ boardId: 'ios-boot' });
    assert.equal(detachRes.keptBooting, true);
    // 再次点击同一画板复用同一 promise
    const p2 = bootingMgr.attach({ board });
    releaseLaunch();
    const [r1, r2] = await Promise.all([p1, p2]);
    assert.equal(r1.ok, true);
    assert.equal(r2.ok, true);
    assert.equal(r1.hasFrame, true);
    assert.equal(bootingMgr.getPlatformState('ios').phase, 'streaming');
  } finally {
    bootingMgr.dispose();
  }
});

test('[Server] /api/native-simulators/status 与 /action 物理拦截公网评审、15s 缓存并保护真机', async () => {
  const origin = 'http://miyoo.localhost:48123';
  const rt = { verifyPageToken: t => t === 'valid-token', load: async () => ({ view: { scenes: [] } }) };
  let simctlCalls = 0;
  let clock = 100_000;
  const fakeLive = {
    getAllPlatformStates: () => ({
      ios: { platform: 'ios', phase: 'booting_simulator', message: '正在启动 iPhone 18 Pro…', deviceName: 'iPhone 18 Pro', error: '' },
      android: { platform: 'android', phase: 'idle', message: '', error: '' },
    }),
    startSimulator: async ({ platform }) => ({ ok: true, platform, device: { id: 'IOS-1', name: 'iPhone 18 Pro' } }),
    stopSimulator: async ({ platform }) => ({ ok: true, platform, stopped: [], skippedPhysical: [{ id: 'R58M998877', reason: '物理真机不会被自动关闭' }] }),
  };
  const fakeExec = async (cmd, args) => {
    if (cmd === 'xcode-select') return { stdout: '/Applications/Xcode.app/Contents/Developer\n' };
    if (cmd === 'xcrun' && args.includes('available')) {
      simctlCalls += 1;
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-1', name: 'iPhone 18 Pro', state: 'Shutdown', isAvailable: true, dataPath: '/host/secret' }] },
        }),
      };
    }
    if (cmd === 'adb') return { stdout: 'List of devices attached\nR58M998877 device model:Galaxy_S24\n' };
    if (cmd === 'open') return { stdout: '' };
    return { stdout: '' };
  };
  const baseCtx = { origin, rt, nativeLive: fakeLive, execFileImpl: fakeExec, hostPlatform: 'darwin', now: () => clock };

  // 公网评审模式物理 403
  const pubStatus = await handleSurfaceProjectRoutes(
    { method: 'GET', url: '/api/native-simulators/status', headers: { host: 'miyoo.localhost:48123' } },
    '/api/native-simulators/status',
    { ...baseCtx, isPublicReview: true },
  );
  assert.equal(pubStatus.status, 403);
  assert.equal(pubStatus.body.code, 'PUBLIC_FORBIDDEN');

  const pubAction = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-simulators/action', headers: { host: 'miyoo.localhost:48123' } },
    '/api/native-simulators/action',
    { ...baseCtx, isPublicReview: true },
  );
  assert.equal(pubAction.status, 403);
  assert.equal(pubAction.body.code, 'PUBLIC_FORBIDDEN');

  // 首次查询探测并合并 live booting 态，15s 内复用缓存
  const s1 = await handleSurfaceProjectRoutes(
    { method: 'GET', url: '/api/native-simulators/status', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/status',
    baseCtx,
  );
  assert.equal(s1.status, 200);
  assert.equal(s1.body.platforms.ios.state, 'booting');
  assert.equal(s1.body.platforms.ios.phase, 'booting_simulator');
  assert.equal(simctlCalls, 1);

  clock += 5000;
  await handleSurfaceProjectRoutes(
    { method: 'GET', url: '/api/native-simulators/status', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/status',
    baseCtx,
  );
  assert.equal(simctlCalls, 1);

  // ?refresh=1 强制刷新
  await handleSurfaceProjectRoutes(
    { method: 'GET', url: '/api/native-simulators/status?refresh=1', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/status',
    baseCtx,
  );
  assert.equal(simctlCalls, 2);

  // action: stop 透传 skippedPhysical；open-window 仅允许 ios
  const stopRes = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-simulators/action', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/action',
    { ...baseCtx, readJsonBody: async () => ({ platform: 'android', action: 'stop' }) },
  );
  assert.equal(stopRes.status, 200);
  assert.equal(stopRes.body.skippedPhysical[0].id, 'R58M998877');

  const badWinRes = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-simulators/action', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/action',
    { ...baseCtx, readJsonBody: async () => ({ platform: 'android', action: 'open-window' }) },
  );
  assert.equal(badWinRes.status, 400);

  const okWinRes = await handleSurfaceProjectRoutes(
    { method: 'POST', url: '/api/native-simulators/action', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/action',
    { ...baseCtx, readJsonBody: async () => ({ platform: 'ios', action: 'open-window' }) },
  );
  assert.equal(okWinRes.status, 200);
});

test('[Server] native-live 启动/跳转命令使用独立超时 (>=30s) 且状态接口支持 live/booting/booted 映射', async () => {
  const iosOptions = [];
  const iosMgr = createNativeLiveSessionManager({
    idleHibernateMs: 0,
    execFileImpl: async (cmd, args, options) => {
      if (cmd === 'xcrun' && args.includes('available')) {
        return {
          stdout: JSON.stringify({
            devices: { 'iOS 18': [{ udid: 'IOS-1', name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] },
          }),
        };
      }
      if (cmd === 'xcrun' && args[1] === 'launch') {
        iosOptions.push(options);
      }
      return { stdout: '' };
    },
  });
  try {
    await iosMgr.attach({
      board: { id: 'ios-timeout', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } },
    });
    assert.equal(iosOptions.length, 1);
    assert.ok(iosOptions[0]?.timeout >= 30_000, `期望 simctl launch timeout >= 30000，实际为 ${iosOptions[0]?.timeout}`);
  } finally {
    iosMgr.dispose();
  }

  const androidOptions = [];
  const androidMgr = createNativeLiveSessionManager({
    idleHibernateMs: 0,
    execFileImpl: async (cmd, args, options) => {
      if (cmd === 'adb' && args[0] === 'devices') {
        return { stdout: 'List of devices attached\nemulator-5554 device model:Pixel_8\n' };
      }
      if (cmd === 'adb' && args.includes('sys.boot_completed')) return { stdout: '1\n' };
      if (cmd === 'adb' && args.includes('start')) {
        androidOptions.push(options);
        return { stdout: 'Starting: Intent { cmp=com.demo/.MainActivity }\n' };
      }
      return { stdout: '' };
    },
  });
  try {
    await androidMgr.attach({
      board: { id: 'and-timeout', w: 412, h: 915, source: { kind: 'native-app', platform: 'android', appId: 'com.demo', route: '.MainActivity' } },
    });
    assert.equal(androidOptions.length, 1);
    assert.ok(androidOptions[0]?.timeout >= 30_000, `期望 am start timeout >= 30000，实际为 ${androidOptions[0]?.timeout}`);
  } finally {
    androidMgr.dispose();
  }

  const origin = 'http://miyoo.localhost:48123';
  const rt = { verifyPageToken: t => t === 'valid-token', load: async () => ({ view: { scenes: [] } }) };
  const fakeLive = {
    getAllPlatformStates: () => ({
      ios: { platform: 'ios', phase: 'live', deviceId: 'IOS-1', deviceName: 'iPhone 18 Pro', message: '', error: '' },
      android: { platform: 'android', phase: 'launching_app', deviceId: 'emulator-5554', deviceName: 'Pixel 8', message: '正在启动…', error: '' },
    }),
  };
  const fakeExec = async (cmd, args) => {
    if (cmd === 'xcode-select') return { stdout: '/Applications/Xcode.app/Contents/Developer\n' };
    if (cmd === 'xcrun' && args.includes('available')) {
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-1', name: 'iPhone 18 Pro', state: 'Shutdown', isAvailable: true }] },
        }),
      };
    }
    if (cmd === 'adb') return { stdout: 'List of devices attached\n' };
    return { stdout: '' };
  };
  const res = await handleSurfaceProjectRoutes(
    { method: 'GET', url: '/api/native-simulators/status?refresh=1', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/status',
    { origin, rt, nativeLive: fakeLive, execFileImpl: fakeExec, hostPlatform: 'darwin' },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.platforms.ios.state, 'booted');
  assert.equal(res.body.platforms.ios.activeDeviceName, 'iPhone 18 Pro');
  assert.equal(res.body.platforms.android.state, 'booting');
});

test('[Server] iOS 冷启动首帧为纯黑极小 JPEG 时自动轮询等待真实页面帧就绪', async () => {
  const blankJpeg = Buffer.alloc(12 * 1024, 0x01);
  const readyJpeg = Buffer.alloc(36 * 1024, 0x22);
  assert.equal(isMostlyBlankLiveFrame(blankJpeg, 'image/jpeg'), true);
  assert.equal(isMostlyBlankLiveFrame(readyJpeg, 'image/jpeg'), false);
  assert.equal(isMostlyBlankLiveFrame(Buffer.alloc(0), 'image/jpeg'), true);
  assert.equal(isMostlyBlankLiveFrame(makePng(), 'image/png'), false);

  let shotCount = 0;
  const fakeExec = async (cmd, args) => {
    if (cmd === 'xcrun' && args.includes('available')) {
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-COLD', name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] },
        }),
      };
    }
    if (cmd === 'xcrun' && args.includes('screenshot')) {
      shotCount += 1;
      const outFile = args[args.length - 1];
      await writeFile(outFile, shotCount < 3 ? blankJpeg : readyJpeg);
      return { stdout: '' };
    }
    return { stdout: '' };
  };

  const mgr = createNativeLiveSessionManager({
    execFileImpl: fakeExec,
    idleHibernateMs: 0,
    waitReadyTimeoutMs: 1000,
    waitReadyPollMs: 15,
  });
  try {
    const res = await mgr.attach({
      board: { id: 'ios-cold-ready', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } },
    });
    const expectedEtag = createHash('sha1').update(readyJpeg).digest('hex').slice(0, 16);
    assert.equal(res.ok, true);
    assert.equal(res.hasFrame, true);
    assert.equal(shotCount, 3);
    assert.equal(res.frameEtag, expectedEtag);
  } finally {
    mgr.dispose();
  }
});

test('[Server] iOS 冷启动首帧轮询到达等待上限后兜底放行不卡死', async () => {
  const blankJpeg = Buffer.alloc(10 * 1024, 0x03);
  let shotCount = 0;
  const fakeExec = async (cmd, args) => {
    if (cmd === 'xcrun' && args.includes('available')) {
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-SLOW', name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] },
        }),
      };
    }
    if (cmd === 'xcrun' && args.includes('screenshot')) {
      shotCount += 1;
      const outFile = args[args.length - 1];
      await writeFile(outFile, blankJpeg);
      return { stdout: '' };
    }
    return { stdout: '' };
  };

  const mgr = createNativeLiveSessionManager({
    execFileImpl: fakeExec,
    idleHibernateMs: 0,
    waitReadyTimeoutMs: 60,
    waitReadyPollMs: 20,
  });
  try {
    const start = Date.now();
    const res = await mgr.attach({
      board: { id: 'ios-cold-timeout', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } },
    });
    const elapsed = Date.now() - start;
    const expectedEtag = createHash('sha1').update(blankJpeg).digest('hex').slice(0, 16);
    assert.equal(res.ok, true);
    assert.equal(res.hasFrame, true);
    assert.equal(res.frameEtag, expectedEtag);
    assert.ok(shotCount >= 2, `期望超时前至少重试抓帧 2 次，实际为 ${shotCount}`);
    assert.ok(elapsed < 1000, `期望超时后及时兜底放行，实际耗时 ${elapsed}ms`);
  } finally {
    mgr.dispose();
  }
});

test('[Server] /api/native-simulators/status 探活超时返回 unavailable 时若正在 live/streaming 仍保留 booted 与设备信息', async () => {
  const origin = 'http://miyoo.localhost:48123';
  const rt = { verifyPageToken: t => t === 'valid-token', load: async () => ({ view: { scenes: [] } }) };
  const fakeLive = {
    getAllPlatformStates: () => ({
      ios: { platform: 'ios', phase: 'streaming', deviceId: 'IOS-LIVE-1', deviceName: 'iPhone 18 Pro', message: '', error: '' },
      android: { platform: 'android', phase: 'idle', deviceId: '', deviceName: '', message: '', error: '' },
    }),
  };
  const fakeExec = async (cmd, args) => {
    if (cmd === 'xcode-select') return { stdout: '/Applications/Xcode.app/Contents/Developer\n' };
    if (cmd === 'xcrun' && args.includes('available')) {
      const err = new Error('simctl timed out');
      err.killed = true;
      throw err;
    }
    if (cmd === 'adb') return { stdout: 'List of devices attached\n' };
    return { stdout: '' };
  };
  const res = await handleSurfaceProjectRoutes(
    { method: 'GET', url: '/api/native-simulators/status?refresh=1', headers: { host: 'miyoo.localhost:48123', 'x-miyoo-page-token': 'valid-token' } },
    '/api/native-simulators/status',
    { origin, rt, nativeLive: fakeLive, execFileImpl: fakeExec, hostPlatform: 'darwin' },
  );
  assert.equal(res.status, 200);
  assert.equal(res.body.platforms.ios.installed, true);
  assert.equal(res.body.platforms.ios.state, 'booted');
  assert.equal(res.body.platforms.ios.activeDeviceName, 'iPhone 18 Pro');
  assert.deepEqual(res.body.platforms.ios.devices, [
    { id: 'IOS-LIVE-1', name: 'iPhone 18 Pro', state: 'Booted', platform: 'ios' },
  ]);
});

test('[Server] prewarm 并行预热 idb_companion、复用运行态且不触发冗余 launch，纯帧门禁不调 accessibilityInfo', async () => {
  const readyJpeg = Buffer.alloc(36 * 1024, 0x22);
  const blankJpeg = Buffer.alloc(10 * 1024, 0x02);
  const calls = [];
  let warmupCount = 0;
  let a11yCalls = 0;
  let shotCount = 0;
  let launchCount = 0;

  const companionPool = {
    isAvailable: () => true,
    warmup: async () => { warmupCount += 1; return true; },
    screenshot: async () => {
      shotCount += 1;
      return { buffer: shotCount < 2 ? blankJpeg : readyJpeg, mime: 'image/jpeg' };
    },
    accessibilityInfo: async () => {
      a11yCalls += 1;
      return '[]';
    },
    resetTarget: async () => {},
    dispose: () => {},
  };

  const fakeExec = async (cmd, args) => {
    calls.push([cmd, ...args]);
    if (cmd === 'xcrun' && args.includes('available')) {
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-WARM', name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] },
        }),
      };
    }
    if (cmd === 'xcrun' && args[1] === 'launch') {
      launchCount += 1;
      return { stdout: '' };
    }
    return { stdout: '' };
  };

  const mgr = createNativeLiveSessionManager({
    execFileImpl: fakeExec,
    companionPool,
    idleHibernateMs: 0,
    waitReadyTimeoutMs: 500,
    waitReadyPollMs: 15,
  });
  try {
    const board = { id: 'ios-prewarm', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } };
    const pre1 = await mgr.prewarm({ board });
    assert.equal(pre1.ok, true);
    assert.equal(pre1.hasFrame, true);
    assert.equal(warmupCount, 1);
    assert.equal(launchCount, 1);
    assert.equal(shotCount, 2);
    // 首帧门禁纯靠轻量截帧，严禁调用 7.5s 的 accessibilityInfo
    assert.equal(a11yCalls, 0);

    // 再次 prewarm（已在 streaming）直接复用，绝不重复 launch
    const pre2 = await mgr.prewarm({ board });
    assert.equal(pre2.reused, true);
    assert.equal(launchCount, 1);

    // 用户点击画板 attach 同目标页：零冗余 launch，直接热重连返回
    const attached = await mgr.attach({ board });
    assert.equal(attached.ok, true);
    assert.equal(attached.warmReconnect, true);
    assert.equal(launchCount, 1);
  } finally {
    mgr.dispose();
  }
});

test('[隔离] native-live-session：detach 立即停流保会话缓存 → 空闲到期统一休眠清理并重置伴生连接', async () => {
  const readyJpeg = Buffer.alloc(36 * 1024, 0x22);
  let streamClosed = 0;
  let resetTargets = [];
  let simctlShutdowns = 0;

  const companionPool = {
    isAvailable: () => true,
    warmup: async () => true,
    screenshot: async () => ({ buffer: readyJpeg, mime: 'image/jpeg' }),
    openMjpegStream: async () => ({ close: () => { streamClosed += 1; } }),
    resetTarget: async id => { resetTargets.push(id); },
    dispose: () => {},
  };

  const fakeExec = async (cmd, args) => {
    if (cmd === 'xcrun' && args.includes('available')) {
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-HIB-1', name: 'iPhone 18 Pro', state: 'Booted', isAvailable: true }] },
        }),
      };
    }
    if (cmd === 'xcrun' && args.includes('booted')) {
      return {
        stdout: JSON.stringify({
          devices: { 'iOS 18': [{ udid: 'IOS-HIB-1', name: 'iPhone 18 Pro', state: 'Booted' }] },
        }),
      };
    }
    if (cmd === 'xcrun' && args[1] === 'shutdown') {
      simctlShutdowns += 1;
      return { stdout: '' };
    }
    return { stdout: '' };
  };

  const mgr = createNativeLiveSessionManager({
    execFileImpl: fakeExec,
    companionPool,
    idleHibernateMs: 50,
    checkIntervalMs: 15,
    waitReadyTimeoutMs: 100,
    waitReadyPollMs: 10,
  });
  try {
    const board = { id: 'ios-hib', w: 402, h: 874, source: { kind: 'native-app', platform: 'ios', bundleId: 'com.demo.app' } };
    await mgr.attach({ board });
    const unsub = mgr.subscribeFrames({ boardId: 'ios-hib', onFrame: () => {} });
    await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(mgr.hasCachedSession('ios'), true);

    // 活跃观察期间即使超过 idleHibernateMs 也绝不误休眠
    await new Promise(resolve => setTimeout(resolve, 65));
    assert.equal(mgr.hasCachedSession('ios'), true);
    assert.equal(resetTargets.length, 0);

    // detach 立即关闭 MJPEG 流、保留 sessionsByPlatform 记录供热重连，随后空闲到期触发休眠清理
    const det = mgr.detach({ boardId: 'ios-hib' });
    assert.equal(det.detached, true);
    assert.equal(streamClosed, 1);
    assert.equal(mgr.hasCachedSession('ios'), true);
    assert.equal(mgr.getActiveSessions().length, 0);
    unsub();

    await new Promise(resolve => setTimeout(resolve, 90));
    assert.equal(mgr.hasCachedSession('ios'), false);
    assert.deepEqual(resetTargets, ['IOS-HIB-1']);
    assert.ok(simctlShutdowns >= 1);
  } finally {
    mgr.dispose();
  }
});
