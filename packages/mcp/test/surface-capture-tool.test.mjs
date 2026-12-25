import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '@miyoo/server/project-location';
import { detectProjectSurfaces, initProject } from '../src/init-project.mjs';
import { createCanvasTools } from '../src/server.mjs';

test('[MCP] miyoo_capture_surface 支持小程序工程上墙、活页服务自动规整与胶囊碰撞返回', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-cap-'));
  try {
    const projectDir = path.join(root, 'proj');
    const miyooHomeDir = path.join(root, 'home');
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await mkdir(path.join(projectDir, 'miniapp', 'pages', 'home'), { recursive: true });
    await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
      schema: 'miyoo/0',
      title: '多端测试',
      groups: [],
      pages: [],
      scenes: [],
      links: [],
    }, null, 2));
    await writeFile(path.join(projectDir, 'miniapp', 'project.config.json'), JSON.stringify({ appid: 'wx112233' }));
    await writeFile(path.join(projectDir, 'miniapp', 'app.json'), JSON.stringify({
      pages: ['pages/home/index', 'pages/mine/index'],
      window: { navigationBarTitleText: '小程序首页', navigationBarBackgroundColor: '#ffffff', navigationStyle: 'custom' },
      tabBar: { list: [{ pagePath: 'pages/home/index', text: '首页' }, { pagePath: 'pages/mine/index', text: '我的' }] },
    }));
    await writeFile(path.join(projectDir, 'miniapp', 'pages', 'home', 'index.wxml'), '<button id="go-btn" bindtap="go">去结算</button>\n');

    const callTool = createCanvasTools({
      project: projectDir,
      server: 'http://127.0.0.1:49999',
      miyooHomeDir,
    });

    const probe = await callTool('miyoo_capture_surface', { mode: 'probe', miniappDir: 'miniapp' });
    assert.equal(probe.ok, true);
    assert.equal(probe.miniapp.detected, true);
    assert.equal(probe.miniapp.appId, 'wx112233');

    const placed = await callTool('miyoo_capture_surface', {
      mode: 'miniapp',
      miniappDir: 'miniapp',
      entryPath: 'pages/home/index',
      url: 'http://127.0.0.1:8088/pages/home/index',
      uiTree: {
        surfaceKind: 'miniapp',
        unit: 'px',
        viewport: { w: 393, h: 852, designWidth: 750 },
        nodes: [{ nodeId: 'bad-btn', role: 'button', text: '遮挡按钮', bounds: { x: 320, y: 52, w: 60, h: 24 }, unit: 'px', interactive: true }],
      },
    });

    assert.equal(placed.ok, true);
    assert.equal(placed.board.source.kind, 'miniapp');
    assert.equal(placed.board.source.url, 'http://127.0.0.1:8088/pages/home/index');
    assert.equal(placed.board.source.appId, 'wx112233');
    assert.equal(placed.board.context.tabBar.items.length, 2);
    assert.equal(placed.capsuleCollisions.hasCollisions, true);

    const saved = JSON.parse(await readFile(path.join(projectDir, 'canvas', 'canvas.json'), 'utf8'));
    assert.equal(saved.groups[0].id, 'miniapp-surfaces');
    assert.equal(saved.scenes.length, 1);

    await assert.rejects(
      () => callTool('miyoo_capture_surface', { mode: 'miniapp', snapshotSrc: '/etc/passwd' }),
      /canvas\/assets/,
    );

    // 真实外部 profile.json 且未配 codeRoot 时，不应写入越界的 packageDir 导致校验失败
    const extProfileDir = path.join(root, 'ext-profile');
    await mkdir(extProfileDir, { recursive: true });
    await writeFile(path.join(extProfileDir, 'profile.json'), JSON.stringify({
      schema: 'miyoo/0',
      id: 'proj-ext',
      services: [],
    }));
    const callToolWithProfile = createCanvasTools({
      project: projectDir,
      server: 'http://127.0.0.1:49999',
      profile: extProfileDir,
      miyooHomeDir,
    });
    const placedWithProfile = await callToolWithProfile('miyoo_capture_surface', {
      mode: 'miniapp',
      boardId: 'mp-with-profile',
      miniappDir: 'miniapp',
      entryPath: 'pages/home/index',
    });
    assert.equal(placedWithProfile.ok, true);
    assert.equal(placedWithProfile.board.source.packageDir, undefined);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

function makeTestPng(width, height, tagByte) {
  const header = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdrLen = Buffer.from([0x00, 0x00, 0x00, 0x0d]);
  const ihdrType = Buffer.from('IHDR');
  const ihdrData = Buffer.alloc(13);
  ihdrData.writeUInt32BE(width, 0);
  ihdrData.writeUInt32BE(height, 4);
  ihdrData[8] = 8;
  ihdrData[9] = 6;
  const ihdrCrc = Buffer.from([0x00, 0x00, 0x00, 0x00]);
  const iend = Buffer.from([0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, tagByte, 0x00, 0x00, 0x00]);
  return Buffer.concat([header, ihdrLen, ihdrType, ihdrData, ihdrCrc, iend]);
}

test('[MCP] detectProjectSurfaces 与 initProject 自动识别多端并消除纯非 Web 项目的 5173 误报', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-init-surf-'));
  const miyooHomeDir = await mkdtemp(path.join(tmpdir(), 'miyoo-init-home-'));
  try {
    // 1) 纯小程序工程
    const mpDir = path.join(root, 'pure-mp');
    await mkdir(mpDir, { recursive: true });
    await writeFile(path.join(mpDir, 'project.config.json'), JSON.stringify({ appid: 'wx9988' }));
    const mpDetected = await detectProjectSurfaces(mpDir);
    assert.deepEqual(mpDetected.surfaces, ['miniapp']);
    const mpInit = await initProject({
      workspaceRoot: mpDir,
      serverOrigin: 'http://127.0.0.1:49998',
      args: { startServer: false },
      miyooHomeDir,
    });
    assert.deepEqual(mpInit.detectedSurfaces, ['miniapp']);
    assert.equal(mpInit.needsConfirmation.length, 0);

    // 2) 纯 iOS 工程（ios/ 子目录）
    const iosDir = path.join(root, 'pure-ios');
    await mkdir(path.join(iosDir, 'ios', 'App.xcodeproj'), { recursive: true });
    const iosInit = await initProject({
      workspaceRoot: iosDir,
      serverOrigin: 'http://127.0.0.1:49998',
      args: { startServer: false },
      miyooHomeDir,
    });
    assert.deepEqual(iosInit.detectedSurfaces, ['ios']);
    assert.equal(iosInit.needsConfirmation.length, 0);

    // 3) 纯 Android 工程
    const androidDir = path.join(root, 'pure-android');
    await mkdir(path.join(androidDir, 'android'), { recursive: true });
    await writeFile(path.join(androidDir, 'android', 'build.gradle.kts'), '// gradle\n');
    const androidInit = await initProject({
      workspaceRoot: androidDir,
      serverOrigin: 'http://127.0.0.1:49998',
      args: { startServer: false },
      miyooHomeDir,
    });
    assert.deepEqual(androidInit.detectedSurfaces, ['android']);
    assert.equal(androidInit.needsConfirmation.length, 0);

    // 4) 空目录仍提示确认 Web 端口
    const emptyDir = path.join(root, 'empty-web');
    await mkdir(emptyDir, { recursive: true });
    const emptyInit = await initProject({
      workspaceRoot: emptyDir,
      serverOrigin: 'http://127.0.0.1:49998',
      args: { startServer: false },
      miyooHomeDir,
    });
    assert.deepEqual(emptyInit.detectedSurfaces, []);
    assert.match(emptyInit.needsConfirmation[0], /5173/);
  } finally {
    await rm(root, { recursive: true, force: true });
    await rm(miyooHomeDir, { recursive: true, force: true });
  }
});

test('[MCP] 原生重抓内容哈希、liveAttach 参数、孤儿清理与 miyoo_report_changes 自动重抓', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-native-hash-'));
  const origPath = process.env.PATH;
  const origOrcaSession = process.env.ORCA_AGENT_SESSION_ID;
  delete process.env.ORCA_AGENT_SESSION_ID;
  try {
    const projectDir = await realpath(await mkdir(path.join(root, 'proj'), { recursive: true }).then(() => path.join(root, 'proj')));
    const miyooHomeDir = path.join(root, 'home');
    const binDir = path.join(root, 'bin');
    const stateFile = path.join(root, 'shot-state.json');
    await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
    await mkdir(binDir, { recursive: true });
    await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      title: '原生重抓测试',
      groups: [{ id: 'native-surfaces', title: '原生客户端', kind: 'free', nav: true }],
      pages: [],
      scenes: [],
      links: [],
    }, null, 2));

    const fakeXcrun = path.join(binDir, 'xcrun');
    const fakeScript = path.join(root, 'fake-xcrun.mjs');
    await writeFile(fakeScript, `
      import fs from 'node:fs';
      const args = process.argv.slice(2);
      const state = JSON.parse(fs.readFileSync(${JSON.stringify(stateFile)}, 'utf8'));
      if (args[0] === 'simctl' && args[1] === 'list') {
        const devices = state.online ? { 'iOS': [{ udid: 'SIM-1', name: 'iPhone 15 Pro', state: 'Booted' }] } : {};
        process.stdout.write(JSON.stringify({ devices }));
      } else if (args[0] === 'simctl' && args[1] === 'io' && args[3] === 'screenshot') {
        if (!state.online) process.exit(1);
        const png = Buffer.from(state.pngBase64, 'base64');
        process.stdout.write(png);
      } else {
        process.exit(1);
      }
    `);
    await writeFile(fakeXcrun, `#!/bin/sh\nexec "${process.execPath}" "${fakeScript}" "$@"\n`);
    await chmod(fakeXcrun, 0o755);
    const fakeIdb = path.join(binDir, 'idb');
    await writeFile(fakeIdb, '#!/bin/sh\nexit 1\n');
    await chmod(fakeIdb, 0o755);
    process.env.PATH = `${binDir}${path.delimiter}${origPath}`;

    const callTool = createCanvasTools({
      project: projectDir,
      server: 'http://127.0.0.1:49999',
      miyooHomeDir,
      agentId: 'agent-ios',
    });

    const setShot = async (online, tagByte) => {
      await writeFile(stateFile, JSON.stringify({
        online,
        pngBase64: makeTestPng(1179, 2556, tagByte).toString('base64'),
      }));
    };

    // 第 1 次抓取：生成 hashA 并写入 liveAttach.interactive 与 launchArgs
    await setShot(true, 0x11);
    const cap1 = await callTool('miyoo_capture_surface', {
      mode: 'ios-simulator',
      boardId: 'ios-home',
      route: '/home',
      launchArgs: ['-OPEN_HOME', '1'],
    });
    const hashA = cap1.board.source.snapshotSrc;
    assert.match(hashA, /^assets\/ios-home-[0-9a-f]{8}\.png$/);
    assert.equal(cap1.board.source.liveAttach.interactive, true);
    assert.deepEqual(cap1.board.source.liveAttach.launchArgs, ['-OPEN_HOME', '1']);

    // 第 2 次抓取（新图 hashB）：未引用旧图 hashA 自动清理
    await setShot(true, 0x22);
    const cap2 = await callTool('miyoo_capture_surface', { mode: 'ios-simulator', boardId: 'ios-home', route: '/home' });
    const hashB = cap2.board.source.snapshotSrc;
    assert.notEqual(hashB, hashA);
    const filesAfter2 = await readdir(path.join(projectDir, 'canvas', 'assets'));
    assert.equal(filesAfter2.includes(path.basename(hashA)), false);
    assert.equal(filesAfter2.includes(path.basename(hashB)), true);

    // 第 3 次抓取（新图 hashC）：仅保留当前最新 hashC
    await setShot(true, 0x33);
    const cap3 = await callTool('miyoo_capture_surface', { mode: 'ios-simulator', boardId: 'ios-home', route: '/home' });
    const hashC = cap3.board.source.snapshotSrc;
    const filesAfter3 = await readdir(path.join(projectDir, 'canvas', 'assets'));
    assert.equal(filesAfter3.includes(path.basename(hashB)), false);
    assert.equal(filesAfter3.includes(path.basename(hashC)), true);

    // 准备已接单修改单批次
    const projectId = projectIdFor(projectDir);
    const profileDir = path.join(miyooHomeDir, 'projects', projectId);
    await mkdir(profileDir, { recursive: true });
    await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectId,
      name: '原生重抓测试',
      agentBindings: {
        projectId,
        defaultAgent: { agentId: 'agent-ios', host: 'orca', targetAddress: 'sess-ios', environment: 'local', agentLabel: 'iOS Agent' },
      },
    }));
    const now = new Date().toISOString();
    const writeBatch = async (batchId, itemId, rev) => {
      await writeFile(path.join(projectDir, 'canvas', 'changes.json'), JSON.stringify({
        schema: SCHEMA_VERSION,
        projectId,
        updatedAt: now,
        items: [{
          id: itemId,
          projectId,
          sceneId: 'ios-home',
          sceneTitle: '/home',
          kind: 'comment',
          status: 'acked',
          revision: rev,
          activeBatchId: batchId,
          text: '调整按钮间距',
          createdAt: now,
          updatedAt: now,
        }],
        batches: [{
          batchId,
          projectId,
          agentId: 'agent-ios',
          agentLabel: 'iOS Agent',
          status: 'acked',
          deliveryState: 'acked',
          payloadHash: batchId === 'batch-off' ? 'a'.repeat(64) : 'b'.repeat(64),
          frozenItems: [{ id: itemId, revision: rev, sceneId: 'ios-home', kind: 'comment', text: '调整按钮间距' }],
          frozenAt: now,
          ackedAt: now,
          updatedAt: now,
        }],
      }));
    };

    // 设备离线时 miyoo_report_changes 不阻塞，返回 refreshed: false
    await setShot(false, 0x44);
    await writeBatch('batch-off', 'chg-off', 1);
    const repOff = await callTool('miyoo_report_changes', {
      batchId: 'batch-off',
      results: [{ id: 'chg-off', revision: 1, summary: '已调整' }],
    });
    assert.equal(repOff.ok, true);
    assert.equal(repOff.autoSurfaceRefresh.length, 1);
    assert.equal(repOff.autoSurfaceRefresh[0].refreshed, false);

    // 设备在线且截图变化时 miyoo_report_changes 自动重抓并刷新 snapshotSrc
    await setShot(true, 0x44);
    await writeBatch('batch-on', 'chg-on', 1);
    const repOn = await callTool('miyoo_report_changes', {
      batchId: 'batch-on',
      results: [{ id: 'chg-on', revision: 1, summary: '已调整并重编' }],
    });
    assert.equal(repOn.ok, true);
    assert.equal(repOn.autoSurfaceRefresh.length, 1);
    assert.equal(repOn.autoSurfaceRefresh[0].refreshed, true);
    const updatedCanvas = JSON.parse(await readFile(path.join(projectDir, 'canvas', 'canvas.json'), 'utf8'));
    const updatedBoard = updatedCanvas.scenes.find(s => s.id === 'ios-home');
    assert.equal(updatedBoard.source.snapshotSrc, repOn.autoSurfaceRefresh[0].snapshotSrc);
  } finally {
    process.env.PATH = origPath;
    if (origOrcaSession === undefined) delete process.env.ORCA_AGENT_SESSION_ID;
    else process.env.ORCA_AGENT_SESSION_ID = origOrcaSession;
    await rm(root, { recursive: true, force: true });
  }
});
