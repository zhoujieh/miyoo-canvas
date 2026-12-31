import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { askUserTools, handleAskUserTool } from '../src/tools/ask-user.mjs';
import { handleBoardTool } from '../src/tools/boards.mjs';
import { createCanvasTools } from '../src/server.mjs';
import { lockFilePath } from '@miyoo/server/project-location';
import http from 'node:http';

test('[MCP] P2-2③：miyoo_upsert_board 写 building 态时使用 ctx.registeredAgentId ?? args.agentId 写入 x-agent-owner', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-mcp-owner-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const descDir = path.join(root, 'canvas');
  await mkdir(descDir, { recursive: true });
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [{ id: 'orders', title: '订单', nav: true }],
    scenes: [],
  }));
  await writeFile(path.join(descDir, 'layout.json'), JSON.stringify({ schema: SCHEMA_VERSION, nodes: {} }));

  const ctx = {
    project: root,
    profile: null,
    miyooHomeDir: path.join(root, 'home'),
    registeredAgentId: 'orca-registered-owner',
    trustedCaller: null,
    getClientDisplayName: () => 'Claude',
    getClientType: () => 'claude',
    runSerializedWrite: fn => fn(),
    waitForPendingWrite: async () => {},
    enqueuePresence: () => Promise.resolve(),
    report: async () => {},
  };

  await handleBoardTool('miyoo_upsert_board', {
    boardId: 'order_new',
    title: '新订单页',
    parent: 'orders',
    'x-agent-status': 'building',
  }, ctx);

  const canvas = JSON.parse(await readFile(path.join(descDir, 'canvas.json'), 'utf8'));
  const board = canvas.scenes.find(s => s.id === 'order_new');
  assert.equal(board['x-agent-status'], 'building');
  assert.equal(board['x-agent-owner'], 'orca-registered-owner');
});

test('[MCP] #229 P0-3：miyoo_ask_user Schema 与处理器支持可选 itemId 与 sceneId 透传', async () => {
  const schemaProps = askUserTools[0].inputSchema.properties;
  assert.ok(schemaProps.itemId, 'miyoo_ask_user Schema 必须包含可选 itemId');
  assert.ok(schemaProps.sceneId, 'miyoo_ask_user Schema 必须包含可选 sceneId');

  let captured = null;
  const result = await handleAskUserTool('miyoo_ask_user', {
    question: '请选择方案',
    options: [{ id: 'a', label: '方案 A' }],
    boardId: 'order_list',
    sceneId: 'orders',
    itemId: 'prompt:abc123',
    anchorId: 'anc_1234567890abcdef',
    turnId: 'turn_123',
  }, {
    registeredAgentId: 'agent-mcp-1',
    async requestPreviews(pathname, options) {
      captured = { pathname, options };
      return { ok: true, status: 'answered', selectedIds: ['a'] };
    },
  });
  assert.equal(result.ok, true);
  assert.equal(captured.pathname, '/api/ask-user');
  assert.equal(captured.options.body.itemId, 'prompt:abc123');
  assert.equal(captured.options.body.sceneId, 'orders');
  assert.equal(captured.options.body.agentId, 'agent-mcp-1');
});

test('[MCP] #229 返修 P1：requestPreviews 无 leaseToken 时回退读取 server.<port>.lock 注入 X-Miyoo-Control-Token', async t => {
  const root = await realpath(await mkdtemp(path.join(os.tmpdir(), 'miyoo-mcp-ctrl-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'proj');
  const miyooHomeDir = path.join(root, 'home');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(path.join(miyooHomeDir, 'runtime'), { recursive: true });
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({ schema: SCHEMA_VERSION, groups: [], scenes: [] }));

  const receivedHeaders = [];
  const srv = http.createServer((req, res) => {
    if (req.url?.includes('/api/ask-user')) {
      receivedHeaders.push({ url: req.url, controlToken: req.headers['x-miyoo-control-token'] ?? null });
      if (req.headers['x-miyoo-control-token'] !== 'secret-ctrl-tok-229') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ code: 'AUTH_REQUIRED', message: '缺少控制令牌' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, status: 'answered', selectedIds: ['opt1'] }));
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ projects: [{ slug: 'proj', projectDir }] }));
  });
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => srv.close(resolve)));
  const { port } = srv.address();

  const lockFile = lockFilePath(port, miyooHomeDir);
  await mkdir(path.dirname(lockFile), { recursive: true });
  await writeFile(lockFile, JSON.stringify({ pid: process.pid, port, token: 'secret-ctrl-tok-229' }), { mode: 0o600 });

  const call = createCanvasTools({
    project: projectDir,
    server: `http://127.0.0.1:${port}`,
    miyooHomeDir,
    agentId: null,
    sessionId: null,
    getLeaseToken: () => null,
  });

  const out = await call('miyoo_ask_user', {
    question: '确认采用方案 A 吗？',
    options: [{ id: 'opt1', label: '确认' }],
    sceneId: ':overview',
  });
  assert.equal(out.ok, true);
  assert.equal(receivedHeaders.length, 1);
  assert.equal(receivedHeaders[0].controlToken, 'secret-ctrl-tok-229');
});

