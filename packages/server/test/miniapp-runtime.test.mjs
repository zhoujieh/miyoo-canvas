import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { test } from 'node:test';
import {
  MINIAPP_LOCAL_SERVICE_ID,
  MINIAPP_RUNTIME_MARKER,
  MINIAPP_RUNTIME_PACKAGE,
  MINIAPP_RUNTIME_VERSION,
  NO_LOGIN_SETUP_FILENAME,
  buildMiniappBoardPath,
  createMiniappRuntimeManager,
  inspectMiniappProject,
  isMiniappRuntimeInstalled,
  resolveMiniappRuntimePaths,
  upsertMiniappLocalService,
} from '../src/domains/surfaces/miniapp-runtime.mjs';

function makeFakeChild({ stdoutLines = [], stderrLines = [], exitCode = 0, autoExit = true } = {}) {
  const child = new EventEmitter();
  child.pid = 42424;
  child.exitCode = null;
  child.signalCode = null;
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.kill = signal => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.signalCode = signal || 'SIGTERM';
    child.emit('exit', null, child.signalCode);
  };
  queueMicrotask(() => {
    for (const line of stderrLines) child.stderr.write(line + '\n');
    for (const line of stdoutLines) child.stdout.write(line + '\n');
    if (autoExit) {
      child.exitCode = exitCode;
      child.emit('exit', exitCode, null);
    }
  });
  return child;
}

async function seedMiniappProject(baseDir, rel = 'miniapp') {
  const root = path.join(baseDir, rel);
  await mkdir(path.join(root, 'miniprogram', 'pages', 'chat'), { recursive: true });
  await mkdir(path.join(root, 'miniprogram', 'pages', 'records'), { recursive: true });
  await mkdir(path.join(root, 'miniprogram', 'packages', 'settings', 'pages', 'about'), { recursive: true });
  await writeFile(path.join(root, 'project.config.json'), JSON.stringify({
    appid: 'wx-test-123',
    miniprogramRoot: 'miniprogram/',
  }));
  await writeFile(path.join(root, 'miniprogram', 'app.json'), JSON.stringify({
    pages: ['pages/chat/chat', 'pages/records/records'],
    subPackages: [
      { root: 'packages/settings', name: 'settings', pages: ['pages/about/about'] },
    ],
    window: { navigationBarTitleText: '测试小程序', navigationBarBackgroundColor: '#ffffff' },
  }));
  await writeFile(path.join(root, 'miniprogram', 'pages', 'chat', 'chat.wxml'), '<view><button id="send">发送</button></view>');
  return root;
}

test('[Server] buildMiniappBoardPath 精确构造 wxa-runner 直达路径并拒绝越界与非法字符', () => {
  assert.equal(buildMiniappBoardPath('pages/records/records'), '/?path=pages/records/records');
  assert.equal(buildMiniappBoardPath('/pages/chat/chat.wxml'), '/?path=pages/chat/chat');
  assert.equal(
    buildMiniappBoardPath('packages/settings/pages/about/about', { tab: 'info', path: 'ignored' }),
    '/?path=packages/settings/pages/about/about&tab=info',
  );
  assert.throws(() => buildMiniappBoardPath('../secret/page'), /越界/);
  assert.throws(() => buildMiniappBoardPath('pages/bad page/index'), /非法字符/);
});

test('[Server] inspectMiniappProject 解析 miniprogramRoot、主包与分包全量路由且零写入业务目录', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mp-inspect-'));
  try {
    await seedMiniappProject(root, 'app');
    const info = await inspectMiniappProject({ projectDir: root, miniappDir: 'app' });
    assert.equal(info.hasConfig, true);
    assert.equal(info.appId, 'wx-test-123');
    assert.equal(info.miniprogramRoot, 'miniprogram');
    assert.deepEqual(info.pages, [
      'pages/chat/chat',
      'pages/records/records',
      'packages/settings/pages/about/about',
    ]);
    assert.equal(info.subPackages.length, 1);
    assert.equal(info.subPackages[0].root, 'packages/settings');
    assert.equal(info.boardPaths['packages/settings/pages/about/about'], '/?path=packages/settings/pages/about/about');

    await assert.rejects(() => inspectMiniappProject({ projectDir: root, miniappDir: '../outside' }), /越出/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[Server] miniapp-runtime 独立缓存防误写非托管目录、防符号链接并生成真实 no-login 守卫', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mp-cache-'));
  try {
    const miyooHomeDir = path.join(root, 'home');
    const paths = resolveMiniappRuntimePaths({ miyooHomeDir });
    assert.equal(paths.version, MINIAPP_RUNTIME_VERSION);
    assert.equal(paths.versionDir, path.join(miyooHomeDir, 'miniapp-runtime', MINIAPP_RUNTIME_VERSION));
    assert.equal(isMiniappRuntimeInstalled({ miyooHomeDir }), false);

    // 非托管目录拒绝覆盖
    await mkdir(paths.versionDir, { recursive: true });
    await writeFile(path.join(paths.versionDir, 'foreign.txt'), 'do-not-touch');
    const unmanagedMgr = createMiniappRuntimeManager({
      miyooHomeDir,
      installImpl: async () => { throw new Error('should not install'); },
    });
    await assert.rejects(() => unmanagedMgr.ensureInstalled(), /非 MiYoo 托管目录/);
    await rm(paths.versionDir, { recursive: true, force: true });

    // 符号链接越界拒绝
    const outside = path.join(root, 'outside');
    await mkdir(outside, { recursive: true });
    await symlink(outside, paths.versionDir);
    await assert.rejects(() => unmanagedMgr.ensureInstalled(), /符号链接/);
    await rm(paths.versionDir, { recursive: true, force: true });

    // 注入安装：写入受管标记与真实 no-login 守卫（绝不伪造 wx.login code）
    const installedMgr = createMiniappRuntimeManager({
      miyooHomeDir,
      installImpl: async ({ paths: p }) => {
        await mkdir(path.dirname(p.entryFile), { recursive: true });
        await writeFile(p.entryFile, 'export class DevServer {}');
      },
    });
    const res = await installedMgr.ensureInstalled();
    assert.equal(res.installed, true);
    assert.equal(isMiniappRuntimeInstalled({ miyooHomeDir }), true);
    const marker = JSON.parse(await readFile(path.join(paths.versionDir, MINIAPP_RUNTIME_MARKER), 'utf8'));
    assert.equal(marker.package, MINIAPP_RUNTIME_PACKAGE);
    assert.equal(marker.version, MINIAPP_RUNTIME_VERSION);
    const setupSource = await readFile(path.join(paths.versionDir, NO_LOGIN_SETUP_FILENAME), 'utf8');
    assert.ok(setupSource.includes('wx.login'));
    assert.ok(setupSource.includes('throw new Error'));
    assert.ok(!setupSource.includes('wxa_mock_code'));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[Server] miniapp-runtime 安装失败时保留 stderr 尾行（严禁静默吞错）', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mp-stderr-'));
  try {
    const mgr = createMiniappRuntimeManager({
      miyooHomeDir: path.join(root, 'home'),
      spawnImpl: () => makeFakeChild({
        stderrLines: ['npm ERR! code E404', 'npm ERR! registry unavailable detail'],
        exitCode: 1,
        autoExit: true,
      }),
    });
    await assert.rejects(
      () => mgr.ensureInstalled(),
      err => err.message.includes('registry unavailable detail') && err.message.includes('code=1'),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[Server] miniapp-runtime 单例复用、健康检查、profile 服务登记与公网 403 拒绝', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mp-lifecycle-'));
  try {
    const projectDir = path.join(root, 'proj');
    const miyooHomeDir = path.join(root, 'home');
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await seedMiniappProject(projectDir, 'app');

    let startCount = 0;
    let stopCount = 0;
    const mgr = createMiniappRuntimeManager({
      miyooHomeDir,
      createSessionImpl: async ({ inspected }) => {
        startCount += 1;
        return {
          url: 'http://127.0.0.1:43210',
          port: 43210,
          pid: 10001,
          appId: inspected.appId,
          baseLibVersion: '3.7.0',
          pages: inspected.pages,
          stop: async () => { stopCount += 1; },
        };
      },
      fetchImpl: async url => ({
        ok: true,
        status: 200,
        json: async () => ({
          appid: 'wx-test-123',
          baseLibVersion: '3.7.0',
          pages: ['pages/chat/chat', 'pages/records/records', 'packages/settings/pages/about/about'],
          url,
        }),
      }),
    });

    const s1 = await mgr.start({ projectDir, miniappDir: 'app' });
    const s2 = await mgr.start({ projectDir, miniappDir: 'app' });
    assert.equal(startCount, 1);
    assert.equal(s1.url, s2.url);
    assert.equal(s1.boardPaths['pages/records/records'], '/?path=pages/records/records');

    const health = await mgr.healthCheck({ projectDir, miniappDir: 'app' });
    assert.equal(health.ok, true);
    assert.equal(health.pageCount, 3);

    const registered = await upsertMiniappLocalService({
      projectDir,
      miyooHomeDir,
      slug: 'demo-mp',
      origin: s1.url,
    });
    assert.equal(registered.serviceId, MINIAPP_LOCAL_SERVICE_ID);
    const profileJson = JSON.parse(await readFile(path.join(registered.profileDir, 'profile.json'), 'utf8'));
    assert.equal(profileJson.services[0].id, MINIAPP_LOCAL_SERVICE_ID);
    assert.equal(profileJson.services[0].origin, 'http://127.0.0.1:43210');

    // 更新端口时保留同一服务 ID 且不新增重复条目
    const updated = await upsertMiniappLocalService({
      projectDir,
      miyooHomeDir,
      slug: 'demo-mp',
      origin: 'http://127.0.0.1:43211',
    });
    assert.equal(updated.reused, true);
    const profileAfter = JSON.parse(await readFile(path.join(registered.profileDir, 'profile.json'), 'utf8'));
    assert.equal(profileAfter.services.length, 1);
    assert.equal(profileAfter.services[0].origin, 'http://127.0.0.1:43211');

    // 路由公网 403 拒绝
    const pubRes = await mgr.handleRoute({ method: 'GET', url: '/api/miniapp-runtime', headers: {} }, '/api/miniapp-runtime', {
      origin: 'https://review.example.com',
      meta: { projectDir, slug: 'demo-mp' },
      isPublicReview: true,
    });
    assert.equal(pubRes.status, 403);
    assert.equal(pubRes.body.code, 'PUBLIC_ROUTE_FORBIDDEN');

    // 本地 GET 状态与 POST health/stop
    const localGet = await mgr.handleRoute(
      { method: 'GET', url: '/api/miniapp-runtime?miniappDir=app', headers: { origin: 'http://127.0.0.1:47632', 'sec-fetch-site': 'same-origin' } },
      '/api/miniapp-runtime',
      {
        origin: 'http://127.0.0.1:47632',
        meta: { projectDir, slug: 'demo-mp' },
        rt: { load: async () => ({ routing: { summary: { services: [] } }, profile: {} }) },
        isPublicReview: false,
      },
    );
    assert.equal(localGet.status, 200);
    assert.equal(localGet.body.running, true);
    assert.equal(localGet.body.miniapp.pageCount, 3);

    await mgr.stopAll();
    assert.equal(stopCount, 1);
    assert.equal(mgr.listSessions().length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[隔离] miniapp-runtime：ready 后移除启动 stdout 监听、支持空闲回收与项目卸载回收及 stopAll 等在途启动', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mp-reap-'));
  try {
    const projectDir = path.join(root, 'proj');
    const miyooHomeDir = path.join(root, 'home');
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await seedMiniappProject(projectDir, 'sub-mp');

    const paths = resolveMiniappRuntimePaths({ miyooHomeDir });
    let spawnedChild = null;
    let clock = 1000;
    const timers = [];
    const mgr = createMiniappRuntimeManager({
      miyooHomeDir,
      idleTimeoutMs: 60_000,
      stopGraceMs: 30,
      now: () => clock,
      setTimer: (fn, ms) => {
        const entry = { fn, ms, cleared: false, unref() {} };
        timers.push(entry);
        return entry;
      },
      clearTimer: entry => { if (entry) entry.cleared = true; },
      installImpl: async ({ paths: p }) => {
        await mkdir(path.dirname(p.entryFile), { recursive: true });
        await writeFile(p.entryFile, 'export class DevServer {}');
      },
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 0;
        child.exitCode = null;
        child.signalCode = null;
        child.stdout = new PassThrough();
        child.stderr = new PassThrough();
        child.signals = [];
        child.kill = sig => {
          child.signals.push(sig);
          child.signalCode = sig;
          queueMicrotask(() => child.emit('exit', null, sig));
        };
        spawnedChild = child;
        queueMicrotask(() => {
          child.stdout.write(JSON.stringify({ type: 'ready', url: 'http://127.0.0.1:45123', port: 45123, pages: ['pages/chat/chat'] }) + '\n');
        });
        return child;
      },
    });

    await mgr.start({ projectDir, miniappDir: 'sub-mp' });
    assert.ok(spawnedChild);
    // ready 后启动期 stdout data 解析监听已卸载，且流处于 flowing 态不阻塞管道
    assert.equal(spawnedChild.stdout.listenerCount('data'), 0);
    assert.equal(spawnedChild.stdout.readableFlowing, true);

    // 空闲超时触发自动回收
    clock += 60_001;
    const idleTimer = timers.filter(item => !item.cleared && item.ms === 60_000).at(-1);
    assert.ok(idleTimer);
    idleTimer.fn();
    await new Promise(resolve => setTimeout(resolve, 15));
    assert.equal(mgr.listSessions().length, 0);
    assert.ok(spawnedChild.signals.includes('SIGTERM'));

    // 子目录小程序会话在项目卸载 stopForProject(projectDir)（不传 miniappDir）时同样精准回收
    await mgr.start({ projectDir, miniappDir: 'sub-mp' });
    assert.equal(mgr.listSessions().length, 1);
    const unloaded = await mgr.stopForProject(projectDir);
    assert.equal(unloaded.stopped, true);
    assert.equal(mgr.listSessions().length, 0);

    // stopAll 先等待在途 startingPromises 完成再统一停止，防止滞后插入孤儿会话
    let releaseStart;
    const startGate = new Promise(resolve => { releaseStart = resolve; });
    let slowStopped = 0;
    const raceMgr = createMiniappRuntimeManager({
      miyooHomeDir,
      createSessionImpl: async ({ inspected }) => {
        await startGate;
        return {
          url: 'http://127.0.0.1:45124',
          port: 45124,
          pid: 10009,
          pages: inspected.pages,
          stop: async () => { slowStopped += 1; },
        };
      },
    });
    const pendingStart = raceMgr.start({ projectDir, miniappDir: 'sub-mp' });
    await new Promise(resolve => setTimeout(resolve, 10));
    const pendingStopAll = raceMgr.stopAll();
    releaseStart();
    await Promise.all([pendingStart, pendingStopAll]);
    assert.equal(slowStopped, 1);
    assert.equal(raceMgr.listSessions().length, 0);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('[回归][P1] surface-capture 经 esbuild 打包后 dist/server.mjs 内含 miniapp-runtime 且可从隔离目录加载', async t => {
  const { buildServer } = await import('../build.mjs');
  await buildServer();
  const distDir = path.resolve(new URL('../dist', import.meta.url).pathname);
  const distServer = await readFile(path.join(distDir, 'server.mjs'), 'utf8');
  assert.match(distServer, /miyoo-miniapp-runtime/);
  assert.match(distServer, /\/miniapp-runtime\/health/);
  assert.doesNotMatch(distServer, /import\(["']\.\/miniapp-runtime\.mjs["']\)/);
  const isoDir = await mkdtemp(path.join(tmpdir(), 'miyoo-dist-iso-'));
  t.after(() => rm(isoDir, { recursive: true, force: true }));
  const { cp } = await import('node:fs/promises');
  await cp(distDir, isoDir, { recursive: true });
  const { pathToFileURL } = await import('node:url');
  const mod = await import(pathToFileURL(path.join(isoDir, 'server.mjs')).href);
  assert.equal(typeof mod.start, 'function');
});
