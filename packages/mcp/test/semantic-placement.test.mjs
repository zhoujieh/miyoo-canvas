import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { SECTION_PADDING, SECTION_TOP_INSET, STANDARD_COL_GAP, STANDARD_ROW_GAP, BOARD_HEADING_HEIGHT } from '@miyoo/schema/layout';
import { createCanvasTools } from '../src/server.mjs';
import { boardTools } from '../src/tools/boards.mjs';
import { readJson } from './helpers/test-utils.mjs';

async function setupWorkspace(t, prefix = 'miyoo-semantic-place-') {
  const tmp = await mkdtemp(path.join(tmpdir(), prefix));
  const project = path.join(tmp, 'proj');
  const miyooHomeDir = path.join(tmp, 'miyoo-home');
  await mkdir(path.join(project, 'canvas'), { recursive: true });
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const call = createCanvasTools({
    project,
    server: 'http://miyoo.localhost:49996',
    miyooHomeDir,
  });
  return { tmp, project, miyooHomeDir, call };
}

test('[MCP] MCP 语义相对定位 after：自动继承父容器、紧跟右侧落位、遮挡向下避让并自动外扩显式 Section', async t => {
  const { project, call } = await setupWorkspace(t);
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'sec-auth', title: '认证流程', kind: 'section' }],
    pages: [],
    scenes: [
      { id: 'login', title: '登录', parent: 'sec-auth', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      'sec-auth': { x: 200, y: 100, w: 600, h: 1000 },
      login: { x: SECTION_PADDING, y: SECTION_TOP_INSET },
    },
  }, null, 2));

  // 1) 省略 parent，仅传 after: 'login' -> 自动继承 sec-auth 并紧跟 login 右侧，同时自动外扩 sec-auth 宽度
  const r1 = await call('miyoo_upsert_board', {
    boardId: 'register',
    title: '注册',
    after: 'login',
    device: 'phone',
  });
  assert.equal(r1.board.parent, 'sec-auth');
  assert.deepEqual(r1.position, {
    x: SECTION_PADDING + 390 + STANDARD_COL_GAP,
    y: SECTION_TOP_INSET,
  });
  const layout1 = await readJson(path.join(project, 'canvas/layout.json'));
  assert.ok(layout1.nodes['sec-auth'].w >= r1.position.x + 390 + SECTION_PADDING);

  // 2) 再次传 after: 'login'（其右侧已被 register 占用）-> 沿同列向下避让且自动外扩高度
  const r2 = await call('miyoo_upsert_board', {
    boardId: 'forgot-password',
    title: '找回密码',
    after: 'login',
    device: 'phone',
  });
  assert.deepEqual(r2.position, {
    x: SECTION_PADDING + 390 + STANDARD_COL_GAP,
    y: SECTION_TOP_INSET + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });
  const layout2 = await readJson(path.join(project, 'canvas/layout.json'));
  assert.ok(layout2.nodes['sec-auth'].h >= r2.position.y + 844 + SECTION_PADDING);
});

test('[MCP] MCP 显式 Section 容器宽度换行左对齐与 after 参数边界保护', async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-section-wrap-');
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'sec-a', title: '容器 A', kind: 'section' },
      { id: 'sec-b', title: '容器 B', kind: 'section' },
    ],
    pages: [],
    scenes: [
      { id: 'b1', title: '一', parent: 'sec-a', source: { kind: 'placeholder' }, device: 'phone' },
      { id: 'b2', title: '二', parent: 'sec-a', source: { kind: 'placeholder' }, device: 'phone' },
    ],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {
      'sec-a': { x: 1000, y: 200, w: 1200, h: 1020 },
      b1: { x: SECTION_PADDING, y: SECTION_TOP_INSET },
      b2: { x: SECTION_PADDING + 390 + STANDARD_COL_GAP, y: SECTION_TOP_INSET },
      'sec-b': { x: 2400, y: 200, w: 600, h: 1020 },
    },
  }, null, 2));

  // 第 3 块超出 sec-a 宽度 (1200)，应换行到第二行且左缘对齐 SECTION_PADDING (48)
  const b3 = await call('miyoo_upsert_board', {
    boardId: 'b3',
    title: '三',
    parent: 'sec-a',
    device: 'phone',
  });
  assert.deepEqual(b3.position, {
    x: SECTION_PADDING,
    y: SECTION_TOP_INSET + 844 + BOARD_HEADING_HEIGHT + STANDARD_ROW_GAP,
  });

  // 同父容器已有画板传 after：原坐标不变并返回 POSITION_IGNORED warning
  const ignored = await call('miyoo_upsert_board', {
    boardId: 'b2',
    title: '二（改标题）',
    after: 'b3',
  });
  assert.ok(ignored.warnings?.some(w => w.code === 'POSITION_IGNORED'));
  const afterIgnored = await readJson(path.join(project, 'canvas/layout.json'));
  assert.deepEqual(afterIgnored.nodes.b2, { x: SECTION_PADDING + 390 + STANDARD_COL_GAP, y: SECTION_TOP_INSET });

  // 边界校验：after 与 x/y 互斥、after 跨父容器拒绝、after 不存在拒绝
  await assert.rejects(() => call('miyoo_upsert_board', { boardId: 'b4', after: 'b1', x: 10, y: 20 }), /互斥|不能同时传入/);
  await assert.rejects(() => call('miyoo_upsert_board', { boardId: 'b4', parent: 'sec-b', after: 'b1' }), /不在同一父容器/);
  await assert.rejects(() => call('miyoo_upsert_board', { boardId: 'b4', after: 'missing-board' }), /不存在/);

  // 确认 MCP 画板工具不含自动整理/整体重排工具（严格收归用户主动操作）
  assert.equal(boardTools.some(t => /arrange|tidy|relayout/i.test(t.name)), false);
});

test('[MCP] MCP 建板默认不自动创建 Section 分组：省略 parent 直接落入未分组画布', async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-no-default-section-');
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {},
  }, null, 2));

  const first = await call('miyoo_upsert_board', {
    boardId: 'home',
    title: '首页',
    device: 'phone',
  });
  const second = await call('miyoo_upsert_board', {
    boardId: 'detail',
    title: '详情',
    device: 'phone',
  });

  const canvas = await readJson(path.join(project, 'canvas/canvas.json'));
  assert.deepEqual(canvas.groups, []);
  assert.equal(first.board.parent, undefined);
  assert.equal(second.board.parent, undefined);
  assert.equal(second.position.x, first.position.x + 390 + STANDARD_COL_GAP);
});

test('[MCP] miyoo_get_state 区分左侧导航场景与 Section，自动新建场景带 nav: true（#170）', async t => {
  const { project, call } = await setupWorkspace(t, 'miyoo-nav-scene-mcp-');
  await writeFile(path.join(project, 'canvas/canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'scene-auth', title: '登录认证', kind: 'free', nav: true },
      { id: 'sec-oauth', title: '第三方登录', kind: 'section', nav: false, parent: 'scene-auth' },
    ],
    pages: [],
    scenes: [],
    links: [],
  }, null, 2));
  await writeFile(path.join(project, 'canvas/layout.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    nodes: {},
  }, null, 2));

  const state = await call('miyoo_get_state', {});
  const auth = state.groups.find(g => g.id === 'scene-auth');
  const oauth = state.groups.find(g => g.id === 'sec-oauth');
  assert.equal(auth.role, 'scene');
  assert.equal(auth.nav, true);
  assert.equal(oauth.role, 'section');
  assert.equal(oauth.nav, false);

  await call('miyoo_upsert_board', {
    boardId: 'cart',
    title: '购物车',
    parent: 'scene-shop',
    parentTitle: '商城购物',
  });
  const after = await readJson(path.join(project, 'canvas/canvas.json'));
  const shop = after.groups.find(g => g.id === 'scene-shop');
  assert.equal(shop.nav, true);
  assert.equal(shop.kind, 'free');

  const upsertTool = boardTools.find(item => item.name === 'miyoo_upsert_board');
  assert.match(upsertTool.description, /nav:\s*true/);
  assert.match(upsertTool.description, /role="scene"/);
});
