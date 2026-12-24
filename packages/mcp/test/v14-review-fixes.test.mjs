import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { askUserTools, handleAskUserTool } from '../src/tools/ask-user.mjs';
import { handleBoardTool } from '../src/tools/boards.mjs';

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

