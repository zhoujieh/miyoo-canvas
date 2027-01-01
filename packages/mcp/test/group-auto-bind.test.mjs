import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { createCanvasTools } from '../src/server.mjs';
import { getGroupSessionId, readAgentSessions } from '../../server/src/domains/agents-host/agent-sessions.mjs';
import { projectIdFor } from '../../server/src/domains/kernel/project-location.mjs';

test('[MCP] #129 MCP miyoo_upsert_board 创建新分组与首次落板自动绑定，绝不抢占已有绑定', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-mcp-autobind-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectDir = path.join(root, 'app');
  const profileDir = path.join(root, 'profile');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  await mkdir(miyooHomeDir, { recursive: true });
  const projectId = projectIdFor(projectDir);
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    groups: [],
    scenes: [],
  }, null, 2));

  const sessA = 'orca_session_id:aaaaaaaa-1111-4222-8333-444444444411';
  const sessB = 'orca_session_id:bbbbbbbb-1111-4222-8333-444444444422';

  const toolsA = createCanvasTools({
    project: projectDir,
    server: 'http://127.0.0.1:1',
    profile: profileDir,
    miyooHomeDir,
    sessionId: sessA,
    getClientDisplayName: () => 'Claude A',
    getClientType: () => 'claude',
  });
  const toolsB = createCanvasTools({
    project: projectDir,
    server: 'http://127.0.0.1:1',
    profile: profileDir,
    miyooHomeDir,
    sessionId: sessB,
    getClientDisplayName: () => 'Codex B',
    getClientType: () => 'codex',
  });

  // 会话 A 创建新分组 grp-order 与 grp-pay -> 合法多对一自动绑定到 A
  await toolsA('miyoo_upsert_board', {
    boardId: 'order-list',
    title: '订单列表',
    parent: 'grp-order',
    parentTitle: '订单流程',
    parentKind: 'flow',
  });
  await toolsA('miyoo_upsert_board', {
    boardId: 'pay-confirm',
    title: '确认支付',
    parent: 'grp-pay',
    parentTitle: '支付流程',
    parentKind: 'flow',
  });

  let doc = await readAgentSessions({ projectDir, profileDir, projectId });
  assert.equal(getGroupSessionId(doc, 'grp-order'), sessA);
  assert.equal(getGroupSessionId(doc, 'grp-pay'), sessA);

  // 会话 B 向已绑定给 A 的 grp-order 追加画板 -> 绝不抢占 A 的绑定
  await toolsB('miyoo_upsert_board', {
    boardId: 'order-detail',
    title: '订单详情',
    parent: 'grp-order',
  });
  doc = await readAgentSessions({ projectDir, profileDir, projectId });
  assert.equal(getGroupSessionId(doc, 'grp-order'), sessA, '已有分组绑定绝不可被其他会话抢占');

  // 会话 B 创建新分组 grp-settings -> 自动绑定到 B
  await toolsB('miyoo_upsert_board', {
    boardId: 'settings-main',
    title: '设置页',
    parent: 'grp-settings',
    parentTitle: '系统设置',
  });
  doc = await readAgentSessions({ projectDir, profileDir, projectId });
  assert.equal(getGroupSessionId(doc, 'grp-settings'), sessB);
});
