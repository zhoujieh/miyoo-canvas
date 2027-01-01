import assert from 'node:assert/strict';
import http from 'node:http';
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';
import { start } from '../../server/src/server.mjs';
import { closeAllLedgers, listOpLog } from '../../server/src/domains/storage/sqlite-ledger.mjs';
import { createCanvasTools } from '../src/server.mjs';
import { handleComponentLibraryTool } from '../src/tools/component-library.mjs';

const fixture = new URL('../../server/test/fixtures/schema-v0/', import.meta.url);

async function makeWorkspace(t) {
  const project = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-b2-proj-')));
  const miyooHome = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-b2-home-')));
  const profileDir = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-b2-prof-')));
  await cp(fixture, project, { recursive: true });
  await writeFile(
    path.join(profileDir, 'profile.json'),
    JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectIdFor(project),
      services: [{ id: 'web-main', origin: 'http://localhost:5173', proxy: true }],
    }, null, 2),
  );
  await writeFile(
    path.join(project, 'canvas/canvas.json'),
    JSON.stringify({
      schema: SCHEMA_VERSION,
      title: 'MCP 自愈与直通测试',
      groups: [{ id: 'scene-core', title: '核心流程', kind: 'free', nav: true }],
      pages: [],
      scenes: [],
      links: [],
    }, null, 2),
  );
  await writeFile(
    path.join(project, 'canvas/layout.json'),
    JSON.stringify({ schema: SCHEMA_VERSION, nodes: {} }, null, 2),
  );
  t.after(async () => {
    closeAllLedgers();
    await rm(project, { recursive: true, force: true });
    await rm(miyooHome, { recursive: true, force: true });
    await rm(profileDir, { recursive: true, force: true });
  });
  return { project, miyooHome, profileDir };
}

test('[MCP] miyoo_remove：存量含其他历史脏画板时自愈删除与局部修复 → 目标成功落盘且无关坏板降级为 warnings', { timeout: 15000 }, async t => {
  const { project, miyooHome, profileDir } = await makeWorkspace(t);
  const canvasPath = path.join(project, 'canvas/canvas.json');

  // 注入两块历史脏画板（source 缺少必填字段 / 含非法 context: null）与一块正常待删画板
  await writeFile(canvasPath, JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '历史脏画板自愈项目',
    groups: [{ id: 'scene-core', title: '核心流程', kind: 'free', nav: true }],
    pages: [],
    scenes: [
      { id: 'dirty-legacy-a', title: '遗留坏板A', parent: 'scene-core', source: { kind: 'url' } },
      { id: 'dirty-legacy-b', title: '遗留坏板B', parent: 'scene-core', source: { kind: 'placeholder' }, context: null },
      { id: 'clean-to-remove', title: '正常待删板', parent: 'scene-core', source: { kind: 'placeholder' } },
    ],
    links: [],
  }, null, 2));

  const app = await start({ project, profile: profileDir, port: 0, lock: true, miyooHome });
  t.after(() => app.close());

  const callTool = createCanvasTools({
    project,
    server: app.origin,
    profile: profileDir,
    miyooHomeDir: miyooHome,
    agentId: 'agent-selfheal',
  });

  // 1) 在存量含脏画板时可读 state，且删除正常板或更新另一块板均不被无关脏板阻塞
  const stateBefore = await callTool('miyoo_get_state', { scope: 'summary' });
  assert.equal(stateBefore.boardCount, 3);

  const removedClean = await callTool('miyoo_remove', { id: 'clean-to-remove' });
  assert.equal(removedClean.removed.id, 'clean-to-remove');
  assert.ok(Array.isArray(removedClean.warnings) && removedClean.warnings.length >= 1);

  // 2) 对 dirty-legacy-b 传入 context: null 自愈清除非法 null 键，同时 source.url 自动命中已登记服务规整
  const repairedB = await callTool('miyoo_upsert_board', {
    boardId: 'dirty-legacy-b',
    source: { kind: 'url', url: 'http://localhost:5173/checkout?from=cart' },
    context: null,
  });
  assert.equal(repairedB.board.context, undefined);
  assert.deepEqual(repairedB.board.source, { kind: 'url', service: 'web-main', path: '/checkout?from=cart' });

  // 3) 直接调用 miyoo_remove 删除剩余脏画板 dirty-legacy-a，画布彻底恢复全绿无告警
  const removedDirtyA = await callTool('miyoo_remove', { id: 'dirty-legacy-a' });
  assert.equal(removedDirtyA.removed.id, 'dirty-legacy-a');
  const savedCanvas = JSON.parse(await readFile(canvasPath, 'utf8'));
  assert.deepEqual(savedCanvas.scenes.map(s => s.id), ['dirty-legacy-b']);
});

test('[MCP] miyoo_upsert_board：服务在线时单步写板与连线走 HTTP fastpath → 写入 SQLite op_log 且 context 合并零漂移', { timeout: 15000 }, async t => {
  const { project, miyooHome, profileDir } = await makeWorkspace(t);
  const app = await start({ project, profile: profileDir, port: 0, lock: true, miyooHome });
  t.after(() => app.close());

  const callTool = createCanvasTools({
    project,
    server: app.origin,
    profile: profileDir,
    miyooHomeDir: miyooHome,
    agentId: 'agent-fastpath-single',
  });

  const up1 = await callTool('miyoo_upsert_board', {
    boardId: 'fp-home',
    title: '首页',
    parent: 'scene-core',
    source: { kind: 'url', url: 'http://localhost:5173/home' },
    context: {
      host: 'app-ios',
      tabBar: {
        active: 'home',
        items: [
          { id: 'home', label: '首页', icon: 'home', path: '/home' },
          { id: 'me', label: '我的', icon: 'user', path: '/me' },
        ],
      },
    },
  });
  assert.deepEqual(up1.board.source, { kind: 'url', service: 'web-main', path: '/home' });

  // 局部更新 context（通过 batch_mutate 与单步写板均保留未触碰的 tabBar，再传 null 可删除 context）
  await callTool('miyoo_batch_mutate', {
    boards: [{ boardId: 'fp-home', context: { statusBarColor: '#112233' } }],
  });
  const afterPartial = JSON.parse(await readFile(path.join(project, 'canvas/canvas.json'), 'utf8'));
  assert.equal(afterPartial.scenes[0].context.statusBarColor, '#112233');
  assert.equal(afterPartial.scenes[0].context.tabBar.items.length, 2);

  await callTool('miyoo_upsert_board', {
    boardId: 'fp-detail',
    title: '详情页',
    parent: 'scene-core',
    after: 'fp-home',
    source: { kind: 'placeholder' },
  });
  await callTool('miyoo_upsert_link', { from: 'fp-home', to: 'fp-detail', kind: 'navigate', label: '进入详情' });

  const opLogs = listOpLog({ projectDir: project, profileDir, actorKind: 'agent', limit: 20 });
  const opTypes = opLogs.map(entry => entry.opType);
  assert.ok(opTypes.includes('upsert_board'), `op_log 应记录单步 upsert_board，实际: ${opTypes.join(',')}`);
  assert.ok(opTypes.includes('upsert_link'), `op_log 应记录单步 upsert_link，实际: ${opTypes.join(',')}`);
  assert.ok(opLogs.some(entry => entry.opType === 'upsert_board' && entry.actorId === 'agent-fastpath-single'));
});

test('[鉴权] fastpath-client：按 HTTP 4xx 数值状态码精确重抛英文错误且 403 自动单次重注册重试', async t => {
  const { project, miyooHome, profileDir } = await makeWorkspace(t);
  let leaseVersion = 0;
  let putAttempts = 0;
  let responseMode = 'expire-once';

  const srv = http.createServer((req, res) => {
    if (req.url === '/api/projects') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ projects: [{ slug: 'demo-b2', projectDir: project }] }));
      return;
    }
    if (req.url === '/demo-b2/api/component-library' && req.method === 'PUT') {
      putAttempts += 1;
      if (responseMode === 'expire-once' && req.headers['x-miyoo-agent-token'] !== 'lease-v2') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'AGENT_TOKEN_INVALID', message: 'Expired agent lease token' }));
        return;
      }
      if (responseMode === 'english-422') {
        res.writeHead(422, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'INVALID_COMPONENT_SPEC', message: 'Schema validation rejected payload' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        repoMounted: false,
        mountStatus: 'unconfigured',
        library: { source: { name: 'UI', version: '1.0.0' }, categories: [], components: [] },
      }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));

  const ctx = {
    project,
    origin: new URL(`http://127.0.0.1:${srv.address().port}`),
    profile: profileDir,
    miyooHomeDir: miyooHome,
    registeredAgentId: 'agent-retry',
    getLeaseToken: () => (leaseVersion === 0 ? 'lease-v1' : `lease-v${leaseVersion}`),
    ensureRegistered: async force => {
      if (force) leaseVersion = 2;
      return true;
    },
    waitForPendingWrite: async () => {},
    runSerializedWrite: async fn => fn(),
  };

  // 1) 403 自动触发 ensureRegistered(true) 续租并单次重试成功，不降级写磁盘
  const retriedRes = await handleComponentLibraryTool('miyoo_upsert_component_library', {
    source: { name: 'UI', version: '1.0.0' },
  }, ctx);
  assert.equal(retriedRes.mode, 'server');
  assert.equal(putAttempts, 2);
  assert.equal(leaseVersion, 2);

  // 2) 纯英文 422 业务报错按数值状态码直接重抛，绝不因不匹配中文正则而静默降级写盘
  responseMode = 'english-422';
  await assert.rejects(
    () => handleComponentLibraryTool('miyoo_upsert_component_library', {
      source: { name: 'UI', version: '2.0.0' },
    }, ctx),
    err => err.status === 422 && /Schema validation rejected payload/.test(err.message),
  );
});
