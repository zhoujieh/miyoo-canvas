import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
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
