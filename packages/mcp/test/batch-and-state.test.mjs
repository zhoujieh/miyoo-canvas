import assert from 'node:assert/strict';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { start } from '@miyoo/server';
import { closeAllLedgers } from '../../server/src/domains/storage/sqlite-ledger.mjs';
import { createCanvasTools } from '../src/server.mjs';

const require = createRequire(import.meta.url);
const cjsFsPromises = require('node:fs/promises');
const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);

async function makeFixture(boardCount = 20, sceneCount = 4) {
  const project = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-bs-'));
  const miyooHome = await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-bh-'));
  await cp(fixture, project, { recursive: true });
  const groups = Array.from({ length: sceneCount }, (_, i) => ({
    id: `scene-${String(i).padStart(2, '0')}`,
    title: `场景 ${i}`,
    kind: 'free',
    nav: true,
  }));
  const scenes = Array.from({ length: boardCount }, (_, i) => ({
    id: `b-${String(i).padStart(3, '0')}`,
    title: `页 ${i}`,
    parent: groups[i % sceneCount].id,
    device: 'iphone-14',
    source: i % 3 === 0
      ? { kind: 'miniapp', appId: 'wx-1', entryPath: `/pages/p${i}/index` }
      : i % 3 === 1
        ? { kind: 'native-app', platform: 'android', route: `/act/${i}` }
        : { kind: 'url', url: `https://example.com/${i}` },
  }));
  const links = Array.from({ length: Math.min(boardCount, 20) }, (_, i) => ({
    id: `l-${String(i).padStart(2, '0')}`,
    from: scenes[i].id,
    to: scenes[(i + 1) % boardCount].id,
    kind: 'navigate',
  }));
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({ schema: 'miyoo/0', title: '批量测试', groups, pages: [], scenes, links }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({ schema: 'miyoo/0', nodes: {} }, null, 2));
  return { project, miyooHome };
}

test('[MCP] 渐进式 miyoo_get_state 与 miyoo_batch_mutate：在线直通与离线回退一致性', { timeout: 15000 }, async t => {
  const { project, miyooHome } = await makeFixture(150, 15);
  const app = await start({ project, port: 0, lock: true, miyooHome });
  let closed = false;
  const closeApp = async () => {
    if (closed) return;
    closed = true;
    await app.close().catch(() => {});
  };
  t.after(async () => {
    await closeApp();
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  const onlineCall = createCanvasTools({ project, server: app.origin, miyooHomeDir: miyooHome });
  const summaryOnline = await onlineCall('miyoo_get_state', { scope: 'summary' });
  const fullOnline = await onlineCall('miyoo_get_state', {});
  assert.equal(summaryOnline.fastpath, true);
  assert.ok(Buffer.byteLength(JSON.stringify(summaryOnline), 'utf8') < 4096);
  assert.ok(Buffer.byteLength(JSON.stringify(fullOnline), 'utf8') / Buffer.byteLength(JSON.stringify(summaryOnline), 'utf8') >= 10);
  assert.equal(summaryOnline.surfaceCounts.miniapp, 50);
  assert.equal(summaryOnline.surfaceCounts['native-app'], 50);
  assert.equal(summaryOnline.surfaceCounts.web, 50);

  const sceneOnline = await onlineCall('miyoo_get_state', { scope: 'scene', sceneId: 'scene-01' });
  assert.equal(sceneOnline.fastpath, true);
  assert.equal(sceneOnline.boards.length, 10);

  // 在线批量写入 10 板 15 线
  const ops = [
    ...Array.from({ length: 10 }, (_, i) => ({
      tool: 'miyoo_upsert_board',
      args: {
        boardId: `on-b-${String(i).padStart(2, '0')}`,
        title: `在线批量 ${i}`,
        parent: 'scene-00',
        device: 'iphone-14',
        source: i === 0
          ? {
              kind: 'miniapp', entryPath: '/pages/on/index',
              uiTree: { nodes: [{ nodeId: 'n1', role: 'view', bounds: { x: 0, y: 0, w: 750, h: 100 } }] },
            }
          : { kind: 'placeholder' },
      },
    })),
    ...Array.from({ length: 15 }, (_, i) => ({
      tool: 'miyoo_upsert_link',
      args: {
        linkId: `on-l-${String(i).padStart(2, '0')}`,
        from: `on-b-${String(i % 10).padStart(2, '0')}`,
        to: `on-b-${String((i + 1 + Math.floor(i / 10)) % 10).padStart(2, '0')}`,
      },
    })),
  ];
  const tOnline = performance.now();
  const batOnline = await onlineCall('miyoo_batch_mutate', { ops });
  const onlineMs = performance.now() - tOnline;
  assert.equal(batOnline.fastpath, true);
  assert.deepEqual(batOnline.applied, { sections: 0, boards: 10, links: 15, removed: 0 });
  const maxOnlineMs = process.env.CI ? 3000 : 1500;
  assert.ok(onlineMs < maxOnlineMs, `在线 batch_mutate 耗时过高：${onlineMs.toFixed(1)}ms`);

  // 关闭服务后验证离线文件直写回退
  await closeApp();
  const offlineCall = createCanvasTools({ project, server: app.origin, miyooHomeDir: miyooHome });
  const summaryOffline = await offlineCall('miyoo_get_state', { scope: 'summary' });
  assert.equal(summaryOffline.fastpath, false);
  assert.equal(summaryOffline.boardCount, 160);
  const sceneOffline = await offlineCall('miyoo_get_state', { scope: 'scene', sceneId: 'scene-01' });
  assert.equal(sceneOffline.fastpath, false);
  assert.equal(sceneOffline.boards.length, 10);

  const batOffline = await offlineCall('miyoo_batch_mutate', {
    sections: [{ sectionId: 'off-sec', title: '离线分区', parent: 'scene-02' }],
    boards: [{ boardId: 'off-b-1', title: '离线板 1', parent: 'off-sec', source: { kind: 'native-app', platform: 'harmony', route: '/main' } }],
    links: [{ from: 'off-b-1', to: 'b-002', kind: 'navigate' }],
  });
  assert.equal(batOffline.fastpath, false);
  assert.deepEqual(batOffline.applied, { sections: 1, boards: 1, links: 1, removed: 0 });
});

test('[MCP] miyoo_upsert_board 支持 miniapp 与 native-app（含 uiTree 校验与自动 ready）', async t => {
  const { project, miyooHome } = await makeFixture(2, 1);
  t.after(async () => {
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });
  const call = createCanvasTools({ project, server: 'http://miyoo.localhost:49999', miyooHomeDir: miyooHome });

  // 先建 building 占位板，再点亮为 miniapp 含 uiTree
  await call('miyoo_upsert_board', { boardId: 'mini-home', title: '小程序首页', parent: 'scene-00', 'x-agent-status': 'building' });
  const lit = await call('miyoo_upsert_board', {
    boardId: 'mini-home',
    source: {
      kind: 'miniapp',
      appId: 'wx-shop',
      entryPath: '/pages/home/index',
      uiTree: {
        surfaceKind: 'miniapp',
        unit: 'rpx',
        nodes: [{ nodeId: 'root', role: 'view', bounds: { x: 0, y: 0, w: 750, h: 1624 } }],
      },
    },
  });
  assert.equal(lit.board['x-agent-status'], 'ready');
  assert.equal(lit.board.source.kind, 'miniapp');
  assert.equal(lit.board.source.uiTree.nodes[0].nodeId, 'root');

  // native-app 含非法环引用 uiTree 应拒绝且不落盘
  const before = await readFile(path.join(project, 'canvas/canvas.json'), 'utf8');
  await assert.rejects(
    () => call('miyoo_upsert_board', {
      boardId: 'native-cycle',
      parent: 'scene-00',
      source: {
        kind: 'native-app',
        platform: 'ios',
        route: '/bad',
        uiTree: {
          nodes: [
            { nodeId: 'a', parentId: 'b', bounds: { x: 0, y: 0, w: 10, h: 10 } },
            { nodeId: 'b', parentId: 'a', bounds: { x: 0, y: 0, w: 10, h: 10 } },
          ],
        },
      },
    }),
    /uiTree 校验失败/,
  );
  assert.equal(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'), before);
});

test('[MCP] 离线 miyoo_batch_mutate：递归级联删除子分区/页面/孙画板与 view.focus，且 layout 冲突重试与失败回滚', async t => {
  const { project: rawProject, miyooHome: rawHome } = await makeFixture(1, 1);
  const project = await realpath(rawProject);
  const miyooHome = await realpath(rawHome);
  const canvasFile = path.join(project, 'canvas/canvas.json');
  const layoutFile = path.join(project, 'canvas/layout.json');
  await writeFile(canvasFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '离线级联与冲突测试',
    groups: [
      { id: 'scene-del', title: '待删场景', kind: 'free', nav: true },
      { id: 'sec-sub', title: '子分区', kind: 'section', parent: 'scene-del' },
      { id: 'scene-keep', title: '保留场景', kind: 'free', nav: true },
    ],
    pages: [
      { id: 'page-sub', title: '子页', parent: 'scene-del' },
    ],
    scenes: [
      { id: 'b-grand-sec', title: '分区孙板', parent: 'sec-sub', source: { kind: 'placeholder' } },
      { id: 'b-grand-page', title: '页面孙板', parent: 'page-sub', source: { kind: 'placeholder' } },
      { id: 'b-keep', title: '保留板', parent: 'scene-keep', source: { kind: 'placeholder' } },
    ],
    links: [
      { id: 'lnk-1', from: 'b-grand-sec', to: 'b-keep', kind: 'navigate' },
      { id: 'lnk-2', from: 'b-keep', to: 'b-grand-page', kind: 'navigate' },
    ],
  }, null, 2) + '\n');
  await writeFile(layoutFile, JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      'scene-del': { x: 0, y: 0, w: 900, h: 700 },
      'sec-sub': { x: 20, y: 40, w: 400, h: 500 },
      'page-sub': { x: 450, y: 40 },
      'b-grand-sec': { x: 40, y: 80 },
      'b-grand-page': { x: 470, y: 80 },
      'scene-keep': { x: 1100, y: 0, w: 700, h: 700 },
      'b-keep': { x: 60, y: 80 },
    },
    view: { focus: 'b-grand-sec', zoom: 1.1 },
  }, null, 2) + '\n');

  const origRename = cjsFsPromises.rename;
  let hookMode = 'conflict-once';
  let conflictTriggered = false;
  cjsFsPromises.rename = async (src, dest) => {
    const destStr = String(dest);
    if (hookMode === 'fail-layout' && destStr === layoutFile) {
      throw Object.assign(new Error('模拟离线 layout 写失败'), { code: 'ENOSPC' });
    }
    const res = await origRename.call(cjsFsPromises, src, dest);
    if (hookMode === 'conflict-once' && !conflictTriggered && destStr === canvasFile) {
      conflictTriggered = true;
      const latestLayout = JSON.parse(await readFile(layoutFile, 'utf8'));
      latestLayout.nodes['b-keep'] = { x: 2222, y: 3333 };
      await writeFile(layoutFile, JSON.stringify(latestLayout, null, 2) + '\n', 'utf8');
    }
    return res;
  };
  syncBuiltinESMExports();

  t.after(async () => {
    cjsFsPromises.rename = origRename;
    syncBuiltinESMExports();
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
  });

  const call = createCanvasTools({ project, server: 'http://miyoo.localhost:49998', miyooHomeDir: miyooHome });
  const res = await call('miyoo_batch_mutate', {
    ops: [
      { tool: 'miyoo_remove', args: { id: 'scene-del', cascade: true } },
      { tool: 'miyoo_upsert_board', args: { boardId: 'b-offline-new', title: '离线新板', parent: 'scene-keep', x: 260, y: 360 } },
    ],
  });
  assert.equal(res.fastpath, false);
  assert.equal(conflictTriggered, true);
  assert.equal(res.warnings, undefined);

  const afterCanvas = JSON.parse(await readFile(canvasFile, 'utf8'));
  const afterLayout = JSON.parse(await readFile(layoutFile, 'utf8'));
  assert.deepEqual(afterCanvas.groups.map(g => g.id), ['scene-keep']);
  assert.deepEqual(afterCanvas.pages, []);
  assert.deepEqual(afterCanvas.scenes.map(s => s.id), ['b-keep', 'b-offline-new']);
  assert.deepEqual(afterCanvas.links, []);
  for (const rid of ['scene-del', 'sec-sub', 'page-sub', 'b-grand-sec', 'b-grand-page']) {
    assert.equal(Object.hasOwn(afterLayout.nodes, rid), false);
  }
  assert.equal(afterLayout.view.focus, undefined);
  assert.equal(afterLayout.view.zoom, 1.1);
  assert.deepEqual(afterLayout.nodes['b-keep'], { x: 2222, y: 3333 });
  assert.deepEqual(afterLayout.nodes['b-offline-new'], { x: 260, y: 360 });

  // 验证离线写 layout.json 失败时原子回滚已写入的 canvas.json
  const snapCanvas = JSON.parse(await readFile(canvasFile, 'utf8'));
  hookMode = 'fail-layout';
  await assert.rejects(
    () => call('miyoo_batch_mutate', {
      ops: [{ tool: 'miyoo_upsert_board', args: { boardId: 'b-off-rollback', parent: 'scene-keep', x: 10, y: 20 } }],
    }),
    /模拟离线 layout 写失败/,
  );
  assert.deepEqual(JSON.parse(await readFile(canvasFile, 'utf8')), snapCanvas);
});
