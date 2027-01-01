import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import {
  AGENT_SESSIONS_FILENAME,
  autoBindSessionGroup,
  bindGroupSession,
  getGroupSessionId,
  getSessionGroupIds,
  mergeAgentsWithSessions,
  pruneOrphanGroupBindings,
  readAgentSessions,
  resolveBoardGroupId,
  unlinkAgentSession,
  upsertAgentSession,
} from '../src/domains/agents-host/agent-sessions.mjs';
import { createProjectAgentSessionsBridge } from '../src/domains/agents-host/agent-sessions-api.mjs';
import { createAgentRegistry } from '../src/domains/agents-host/agents.mjs';
import { createOrcaHostAdapter, expectedOrcaAgentId } from '../src/domains/agents-host/host-wakeup.mjs';
import { createPresenceHub } from '../src/domains/collab/presence.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { resolveItemRouting } from '../src/domains/agents-host/wakeup-message.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

const execFileAsync = promisify(execFile);
const agentSessionsModuleUrl = new URL('../src/domains/agents-host/agent-sessions.mjs', import.meta.url).href;

function httpJson(origin, pathname, { method = 'GET', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(origin);
    const basePath = parsed.pathname.replace(/\/$/, '');
    const req = http.request({
      host: '127.0.0.1',
      port: Number(parsed.port),
      path: basePath + pathname,
      method,
      headers: {
        Host: parsed.host,
        ...(method !== 'GET' ? { Origin: parsed.origin } : {}),
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...headers,
      },
    }, res => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(raw); } catch {}
        resolve({ status: res.statusCode, json, raw });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(JSON.stringify(body));
    req.end();
  });
}

test('[业务] #129 agent-sessions.json 双进程并发读写锁压测（模拟 47631 与 47632 同时写）且绝不触碰 profile.json', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-sessions-lock-')));
  t.after(() => rm(root, { recursive: true, force: true }));

  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  const profilePath = path.join(profileDir, 'profile.json');
  const originalProfileRaw = JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'Dual Process Lock Test',
    agentBindings: {
      scenes: {
        lockedBoard: {
          agentId: 'manual-agent',
          host: 'orca',
          sessionId: 'orca_session_id:99999999-9999-4999-8999-999999999999',
        },
      },
    },
  }, null, 2) + '\n';
  await writeFile(profilePath, originalProfileRaw);

  const workerCode = `
    import { upsertAgentSession } from ${JSON.stringify(agentSessionsModuleUrl)};
    const [projectDir, profileDir, projectId, workerTag, countStr] = process.argv.slice(1);
    const count = Number(countStr);
    for (let i = 0; i < count; i += 1) {
      const hex = String(i + 1).padStart(4, '0');
      const prefix = workerTag === '47631' ? 'aaaa' : 'bbbb';
      const sessionId = 'orca_session_id:' + prefix + hex + '-1111-4222-8333-444444444444';
      const groupId = 'grp-' + workerTag + '-' + i;
      await upsertAgentSession({
        projectDir,
        profileDir,
        projectId,
        session: {
          sessionId,
          origin: workerTag === '47631' ? 'canvas' : 'linked',
          provider: workerTag === '47631' ? 'claude' : 'codex',
          label: 'Worker-' + workerTag + '-' + i,
        },
        bindGroupId: groupId,
      });
    }
  `;

  // 两个独立子进程并发写入同一个 ~/.miyoo/projects/<id>/agent-sessions.json
  await Promise.all([
    execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode, projectDir, profileDir, projectId, '47631', '8']),
    execFileAsync(process.execPath, ['--input-type=module', '-e', workerCode, projectDir, profileDir, projectId, '47632', '8']),
  ]);

  const doc = await readAgentSessions({ projectDir, profileDir, projectId });
  assert.equal(Object.keys(doc.sessions).length, 16, '双进程并发写入不得丢失任何会话条目');
  assert.equal(Object.keys(doc.groups).length, 16, '双进程并发写入不得丢失任何分组绑定');
  for (let i = 0; i < 8; i += 1) {
    assert.ok(getGroupSessionId(doc, `grp-47631-${i}`), `缺少 47631 的第 ${i} 个分组绑定`);
    assert.ok(getGroupSessionId(doc, `grp-47632-${i}`), `缺少 47632 的第 ${i} 个分组绑定`);
  }

  // 严禁写入 profile.json，且 agent-sessions.json 不得出现在仓库 canvas/ 下
  assert.equal(await readFile(profilePath, 'utf8'), originalProfileRaw, 'profile.json 必须保持只读字节完全不变');
  const sessionsFile = path.join(profileDir, AGENT_SESSIONS_FILENAME);
  assert.ok(JSON.parse(await readFile(sessionsFile, 'utf8')).sessions);
  await assert.rejects(() => readFile(path.join(projectDir, 'canvas', AGENT_SESSIONS_FILENAME), 'utf8'));
});

test('[业务] #129 动态计算画板分组、多对一合法、非抢占自动绑定、孤儿清理与 /api/agents 合并去重', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-sessions-api-')));
  const prevHome = process.env.MIYOO_HOME;
  const miyooHome = path.join(root, 'miyoo-home');
  process.env.MIYOO_HOME = miyooHome;
  t.after(async () => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    await rm(root, { recursive: true, force: true });
  });

  const projectDir = path.join(root, 'shop');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  const canvasDoc = {
    schema: SCHEMA_VERSION,
    groups: [
      { id: 'grp-home', title: '首页流程', kind: 'flow' },
      { id: 'grp-checkout', title: '结账流程', kind: 'flow' },
    ],
    pages: [
      { id: 'page-pay', title: '支付页组', parent: 'grp-checkout' },
    ],
    scenes: [
      { id: 'home', title: '首页', parent: 'grp-home', source: { kind: 'placeholder' } },
      { id: 'pay', title: '支付页', parent: 'page-pay', source: { kind: 'placeholder' } },
      { id: 'orphan-board', title: '未分组板', source: { kind: 'placeholder' } },
    ],
  };
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify(canvasDoc, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({ schema: SCHEMA_VERSION, id: projectId, name: '测试店' }, null, 2));

  // 1) 按 parent 链动态解析画板分组（含 page 中间节点与未分组 -> null）
  assert.equal(resolveBoardGroupId(canvasDoc, 'home'), 'grp-home');
  assert.equal(resolveBoardGroupId(canvasDoc, 'pay'), 'grp-checkout');
  assert.equal(resolveBoardGroupId(canvasDoc, 'orphan-board'), null);

  // 2) 非抢占自动绑定 + 多对一合法 + 孤儿清理
  const sess1 = 'orca_session_id:11111111-2222-4333-8444-555555555501';
  const sess2 = 'orca_session_id:11111111-2222-4333-8444-555555555502';
  const sessUnrelated = 'orca_session_id:11111111-2222-4333-8444-555555555599';

  const ab1 = await autoBindSessionGroup({ projectDir, profileDir, projectId, sessionId: sess1, groupId: 'grp-home', provider: 'claude', label: '会话一' });
  assert.equal(ab1.bound, true);
  // 同一会话绑定第二个分组（多对一合法）
  const ab1b = await autoBindSessionGroup({ projectDir, profileDir, projectId, sessionId: sess1, groupId: 'grp-checkout', provider: 'claude', label: '会话一' });
  assert.equal(ab1b.bound, true);
  // 另一会话尝试自动绑定已有分组 -> 绝不抢占
  const ab2 = await autoBindSessionGroup({ projectDir, profileDir, projectId, sessionId: sess2, groupId: 'grp-home', provider: 'codex', label: '会话二' });
  assert.equal(ab2.bound, false);
  assert.equal(getGroupSessionId(ab2.doc, 'grp-home'), sess1);
  assert.deepEqual(getSessionGroupIds(ab2.doc, sess1).sort(), ['grp-checkout', 'grp-home']);

  // 手动写入一个已删除分组的孤儿绑定，启动/清理时自动移除
  await bindGroupSession({ projectDir, profileDir, projectId, groupId: 'grp-deleted', sessionId: sess1 });
  const pruned = await pruneOrphanGroupBindings({ projectDir, profileDir, projectId, canvas: canvasDoc });
  assert.deepEqual(pruned.pruned, ['grp-deleted']);
  assert.equal(getGroupSessionId(pruned.doc, 'grp-deleted'), null);

  // 3) 启动服务验证：/api/agents 仅合并 MCP 在线 + agent-sessions.json（按 sessionId 去重），绝不自动拉取 Orca 无关会话
  let orcaListCount = 0;
  const hostAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: `repo-shop::${projectDir}`, path: projectDir }] } }), stderr: '' };
      }
      if (args[0] === 'agent' && args[1] === 'list') {
        orcaListCount += 1;
        return {
          stdout: JSON.stringify({
            ok: true,
            result: {
              agents: [
                { orcaSessionId: sess1.slice('orca_session_id:'.length), kind: 'chat', agent: 'claude', state: 'done', worktreeId: `repo-shop::${projectDir}`, title: '会话一' },
                { orcaSessionId: sess2.slice('orca_session_id:'.length), kind: 'chat', agent: 'codex', state: 'done', worktreeId: `repo-shop::${projectDir}`, title: '会话二' },
                { orcaSessionId: sessUnrelated.slice('orca_session_id:'.length), kind: 'chat', agent: 'antigravity', state: 'done', worktreeId: `repo-shop::${projectDir}`, title: 'Orca 未关联聊天' },
              ],
            },
          }),
          stderr: '',
        };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  // 先解绑 sess2，确保只有 sess1 在登记表中
  await unlinkAgentSession({ projectDir, profileDir, projectId, sessionId: sess2 });

  const app = await start({ project: projectDir, profile: profileDir, port: 0, hostAdapter });
  t.after(() => app.close());

  const initial = await httpJson(app.origin + '/' + app.slug, '/api/agents');
  assert.equal(initial.status, 200);
  assert.equal(orcaListCount, 0, '加载 /api/agents 不得自动调用 orca agent list 拉取无关会话');
  assert.equal(initial.json.agents.length, 1);
  assert.equal(initial.json.agents[0].agentId, expectedOrcaAgentId(sess1));
  assert.equal(initial.json.agents[0].connectionMode, 'orca-direct');
  assert.deepEqual(initial.json.agents[0].groupIds.sort(), ['grp-checkout', 'grp-home']);
  assert.equal(Object.hasOwn(initial.json.agents[0], 'sessionId'), false, '绝不向前端暴露原始 sessionId');

  // sess1 建立实时 MCP 心跳后：按 sessionId 去重为 1 条，connectionMode 升级为 'mcp'
  const mcpReg = await httpJson(app.origin + '/' + app.slug, '/api/agents', {
    method: 'POST',
    headers: { 'X-Miyoo-Control-Token': app.controlToken },
    body: { agentId: expectedOrcaAgentId(sess1), agentType: 'claude', name: 'Claude', sessionId: sess1, projectId },
  });
  assert.equal(mcpReg.status, 200);
  const afterMcp = await httpJson(app.origin + '/' + app.slug, '/api/agents');
  assert.equal(afterMcp.json.agents.length, 1, '同 sessionId 应去重合并为 1 条');
  assert.equal(afterMcp.json.agents[0].connectionMode, 'mcp');
  assert.deepEqual(afterMcp.json.agents[0].groupIds.sort(), ['grp-checkout', 'grp-home']);

  // 4) 仅点击「关联已有会话…」才调 /api/agents/orca-candidates，手动勾选绑定 sess2 到 grp-checkout，随后解绑不删 Orca
  const pageToken = await fetchPageToken(app.origin, app.slug);
  const writeHeaders = { 'X-Miyoo-Page-Token': pageToken };

  const candRes = await httpJson(app.origin + '/' + app.slug, '/api/agents/orca-candidates');
  assert.equal(candRes.status, 200);
  assert.equal(candRes.json.candidates.length, 2, '已关联会话 sess1 应从候选中过滤');
  assert.equal(candRes.json.candidates.some(c => c.agentId === expectedOrcaAgentId(sess1)), false);
  assert.equal(candRes.json.candidates.every(c => !Object.hasOwn(c, 'sessionId') && c.alreadyLinked === false), true);

  // S4: 缺页面令牌 / 缺失 Origin / 带 x-miyoo-agent 均应被拒绝（403）
  const noTokenLink = await httpJson(app.origin + '/' + app.slug, '/api/agents/sessions/link', {
    method: 'POST',
    body: { agentIds: [expectedOrcaAgentId(sess2)], groupId: 'grp-checkout' },
  });
  assert.equal(noTokenLink.status, 403);
  assert.equal(noTokenLink.json.code, 'PAGE_TOKEN_REQUIRED');

  const noOriginLink = await fetch(`${app.origin}/${app.slug}/api/agents/sessions/link`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': pageToken },
    body: JSON.stringify({ agentIds: [expectedOrcaAgentId(sess2)], groupId: 'grp-checkout' }),
  });
  assert.equal(noOriginLink.status, 403);

  const agentHeaderBind = await httpJson(app.origin + '/' + app.slug, '/api/agents/sessions/bind', {
    method: 'POST',
    headers: { ...writeHeaders, 'X-Miyoo-Agent': 'agent-rogue' },
    body: { agentId: expectedOrcaAgentId(sess2), groupId: null },
  });
  assert.equal(agentHeaderBind.status, 403);
  assert.equal(agentHeaderBind.json.code, 'AGENT_HEADER_FORBIDDEN');

  const agentHeaderUnlink = await httpJson(app.origin + '/' + app.slug, '/api/agents/sessions/unlink', {
    method: 'POST',
    headers: { ...writeHeaders, 'X-Miyoo-Mcp': 'agent-rogue' },
    body: { agentId: expectedOrcaAgentId(sess2) },
  });
  assert.equal(agentHeaderUnlink.status, 403);
  assert.equal(agentHeaderUnlink.json.code, 'AGENT_HEADER_FORBIDDEN');

  const linkRes = await httpJson(app.origin + '/' + app.slug, '/api/agents/sessions/link', {
    method: 'POST',
    headers: writeHeaders,
    body: { agentIds: [expectedOrcaAgentId(sess2)], groupId: 'grp-checkout' },
  });
  assert.equal(linkRes.status, 200);
  assert.equal(linkRes.json.agents.length, 2);
  const linkedAgent2 = linkRes.json.agents.find(a => a.agentId === expectedOrcaAgentId(sess2));
  assert.equal(linkedAgent2.connectionMode, 'orca-direct');
  assert.deepEqual(linkedAgent2.groupIds, ['grp-checkout']);

  // 改绑未分组默认（groupId: null）
  const rebindRes = await httpJson(app.origin + '/' + app.slug, '/api/agents/sessions/bind', {
    method: 'POST',
    headers: writeHeaders,
    body: { agentId: expectedOrcaAgentId(sess2), groupId: null },
  });
  assert.equal(rebindRes.status, 200);
  assert.ok(rebindRes.json.agents.find(a => a.agentId === expectedOrcaAgentId(sess2)).groupIds.includes(null));

  // 断开（仅解绑，不删 Orca 会话）
  const unlinkRes = await httpJson(app.origin + '/' + app.slug, '/api/agents/sessions/unlink', {
    method: 'POST',
    headers: writeHeaders,
    body: { agentId: expectedOrcaAgentId(sess2) },
  });
  assert.equal(unlinkRes.status, 200);
  assert.equal(unlinkRes.json.removed, true);
  assert.equal(unlinkRes.json.agents.length, 1);

  const merged = mergeAgentsWithSessions({ liveCandidates: [], sessionDoc: null });
  assert.deepEqual(merged, []);
});

test('[鉴权] S7: autoBindSessionGroup 未真正绑定时不写入幽灵会话，且未绑定失效会话不污染第 5 级唯一启发式', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-s7-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  const sessOwner = 'orca_session_id:11111111-aaaa-4bbb-8ccc-000000000001';
  const sessIntrusive = 'orca_session_id:22222222-aaaa-4bbb-8ccc-000000000002';
  const sessGhost = 'orca_session_id:33333333-aaaa-4bbb-8ccc-000000000003';
  const sessLiveMcp = 'orca_session_id:44444444-aaaa-4bbb-8ccc-000000000004';

  const first = await autoBindSessionGroup({
    projectDir, profileDir, projectId, sessionId: sessOwner, groupId: 'grp-home', label: 'Owner',
  });
  assert.equal(first.bound, true);

  // 分组已被 sessOwner 绑定，sessIntrusive 调用 autoBind 不得抢占也不得写入 sessions 登记表
  const second = await autoBindSessionGroup({
    projectDir, profileDir, projectId, sessionId: sessIntrusive, groupId: 'grp-home', label: 'Intrusive',
  });
  assert.equal(second.bound, false);
  const doc = await readAgentSessions({ projectDir, profileDir, projectId });
  assert.deepEqual(doc.groups['grp-home'], { activeSessionId: sessOwner, sessionIds: [sessOwner] });
  assert.equal(doc.sessions[sessIntrusive], undefined, '未真正绑定时不得写入幽灵会话记录');

  // 写入一个未绑定分组且不在 Orca 列表中的历史会话，验证其不会污染第 5 级唯一启发式
  await upsertAgentSession({
    projectDir, profileDir, projectId,
    session: { sessionId: sessGhost, origin: 'linked', label: 'Ghost' },
  });
  const docWithGhost = await readAgentSessions({ projectDir, profileDir, projectId });
  const candidates = mergeAgentsWithSessions({
    liveCandidates: [{ agentId: expectedOrcaAgentId(sessLiveMcp), name: 'LiveMCP', sessionId: sessLiveMcp }],
    sessionDoc: docWithGhost,
    orcaSessionMeta: new Map([[sessLiveMcp, { title: 'LiveMCP', state: 'idle' }]]),
    includeSessionId: true,
  });
  // 移除 grp-home 绑定，只剩 sessLiveMcp（MCP 在线）与 sessGhost（未绑定且不在 Orca 列表）
  const routing = resolveItemRouting({
    item: { id: 'i-unbound', sceneId: 'board-unbound' },
    profile: { id: projectId },
    projectId,
    canvas: { groups: [], scenes: [{ id: 'board-unbound' }] },
    agentSessions: { ...docWithGhost, groups: {} },
    connectedAgents: candidates.filter(c => c.sessionId === sessLiveMcp || c.sessionId === sessGhost),
  });
  assert.equal(routing.ok, true, '未绑定且已失效的幽灵会话不得让唯一 MCP 会话误报 ambiguous');
  assert.equal(routing.agentId, expectedOrcaAgentId(sessLiveMcp));
});

test('[业务] N2: markLaunching 到期时自动定时清理并触发广播，避免界面停留在启动中', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-n2-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  const broadcasts = [];
  const agents = createAgentRegistry(() => {}, { expectedProjectId: projectId });
  t.after(() => agents.close());
  const bridge = createProjectAgentSessionsBridge({
    projectDir,
    profileDir,
    projectId,
    agentRegistry: agents,
    hostAdapter: null,
    broadcastAgents: snap => broadcasts.push(snap),
  });
  t.after(() => bridge.close());

  const sid = 'orca_session_id:55555555-aaaa-4bbb-8ccc-000000000005';
  bridge.markLaunching(sid, {
    provider: 'claude',
    label: 'Claude',
    hasPrompt: true,
    expiresAt: Date.now() + 50,
  });
  assert.equal(bridge.snapshot().agents.length, 1);
  assert.equal(bridge.snapshot().agents[0].launching, true);

  await new Promise(resolve => setTimeout(resolve, 110));
  assert.ok(broadcasts.length >= 1, '到期后应自动触发一次广播');
  assert.equal(broadcasts.at(-1).agents.length, 0, '到期广播后占位应已清除');
});

test('[业务] clearLaunching 与 refreshFromOrca 在 done/idle 且无在跑直发批次时立即清除 launching 占位', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-clear-launching-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  const sid1 = 'orca_session_id:66666666-aaaa-4bbb-8ccc-000000000001';
  const sid2 = 'orca_session_id:66666666-aaaa-4bbb-8ccc-000000000002';
  let activeSessions = new Set();
  const directManager = {
    hasActiveForSession: sid => activeSessions.has(sid),
  };
  const hostAdapter = {
    async listSessions() {
      return {
        ok: true,
        agents: [
          { orcaSessionId: sid2, agent: 'claude', title: 'Done Session', state: 'done' },
        ],
      };
    },
  };
  const broadcasts = [];
  const agents = createAgentRegistry(() => {}, { expectedProjectId: projectId });
  t.after(() => agents.close());
  const bridge = createProjectAgentSessionsBridge({
    projectDir,
    profileDir,
    projectId,
    agentRegistry: agents,
    hostAdapter,
    directManager,
    broadcastAgents: snap => broadcasts.push(snap),
  });
  t.after(() => bridge.close());

  // 1) clearLaunching 立即删除并广播，重复调用返回 false 且不重复广播
  bridge.markLaunching(sid1, { provider: 'claude', label: 'S1', hasPrompt: true, expiresAt: Date.now() + 45_000 });
  assert.equal(bridge.snapshot().agents.length, 1);
  assert.equal(bridge.clearLaunching(sid1), true);
  assert.equal(bridge.snapshot().agents.length, 0);
  const countAfterFirstClear = broadcasts.length;
  assert.equal(countAfterFirstClear, 1);
  assert.equal(bridge.clearLaunching(sid1), false);
  assert.equal(broadcasts.length, countAfterFirstClear);

  // 2) refreshFromOrca 在会话为 done 但有在跑直发批次时保留 launching；无在跑批次时立即清除
  bridge.markLaunching(sid2, { provider: 'claude', label: 'S2', hasPrompt: true, expiresAt: Date.now() + 45_000 });
  activeSessions = new Set([sid2]);
  await bridge.refreshFromOrca({ force: true });
  assert.equal(bridge.snapshot().agents.length, 1);
  assert.equal(bridge.snapshot().agents[0].launching, true);

  activeSessions = new Set();
  await bridge.refreshFromOrca({ force: true });
  assert.equal(bridge.snapshot().agents.length, 0);
});

test('[业务] v0.5.0 Orca 离线自动隐藏与删场景/顶替自动清理孤儿会话', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-orphan-sessions-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  const sidOnline = 'orca_session_id:77777777-aaaa-4bbb-8ccc-000000000001';
  const sidOffline = 'orca_session_id:77777777-aaaa-4bbb-8ccc-000000000002';
  const sidLaunching = 'orca_session_id:77777777-aaaa-4bbb-8ccc-000000000003';
  const sidUngrouped = 'orca_session_id:77777777-aaaa-4bbb-8ccc-000000000004';
  const sidReplacement = 'orca_session_id:77777777-aaaa-4bbb-8ccc-000000000005';

  // 1) Orca 离线自动隐藏：hasOrcaSnapshot 为真且无实时 MCP 心跳、不在 Orca 快照、不在 launching 窗口内时自动隐藏
  const nowMs = Date.now();
  const merged = mergeAgentsWithSessions({
    liveCandidates: [],
    sessionDoc: {
      sessions: {
        [sidOnline]: { sessionId: sidOnline, agentId: expectedOrcaAgentId(sidOnline), provider: 'claude', label: 'Online' },
        [sidOffline]: { sessionId: sidOffline, agentId: expectedOrcaAgentId(sidOffline), provider: 'codex', label: 'Offline' },
        [sidLaunching]: { sessionId: sidLaunching, agentId: expectedOrcaAgentId(sidLaunching), provider: 'claude', label: 'Launching' },
      },
      groups: {},
    },
    orcaSessionMeta: new Map([
      [sidOnline, { title: 'Online', state: 'idle', provider: 'claude' }],
    ]),
    launchingSessions: new Map([
      [sidLaunching, { provider: 'claude', label: 'Launching', hasPrompt: true, expiresAt: nowMs + 30_000 }],
    ]),
    nowMs,
  });
  assert.deepEqual(
    merged.map(a => a.agentId).sort(),
    [expectedOrcaAgentId(sidOnline), expectedOrcaAgentId(sidLaunching)].sort(),
    '离线的 Orca 会话应自动隐藏，在线和启动保护期会话保留',
  );

  // 2) 删场景后 pruneOrphanGroupBindings 自动清理不再绑定任何有效分组的孤儿会话，但保留手动未分组会话与仍绑定其他分组的会话
  await autoBindSessionGroup({ projectDir, profileDir, projectId, sessionId: sidOffline, groupId: 'grp-temp', provider: 'codex', label: 'TempOnly' });
  await autoBindSessionGroup({ projectDir, profileDir, projectId, sessionId: sidOnline, groupId: 'grp-keep', provider: 'claude', label: 'Keep' });
  await autoBindSessionGroup({ projectDir, profileDir, projectId, sessionId: sidOnline, groupId: 'grp-temp-2', provider: 'claude', label: 'Keep' });
  await upsertAgentSession({ projectDir, profileDir, projectId, session: { sessionId: sidUngrouped, origin: 'linked', provider: 'claude', label: 'Ungrouped' } });

  const pruned = await pruneOrphanGroupBindings({
    projectDir,
    profileDir,
    projectId,
    canvas: { groups: [{ id: 'grp-keep', title: '保留场景' }] },
  });
  assert.deepEqual(pruned.pruned.sort(), ['grp-temp', 'grp-temp-2']);
  assert.equal(pruned.doc.sessions[sidOffline], undefined, '仅绑定已删场景的孤儿会话应自动移除');
  assert.ok(pruned.doc.sessions[sidOnline], '仍绑定其他有效场景的会话必须保留');
  assert.ok(pruned.doc.sessions[sidUngrouped], '手动未分组关联的会话不受误伤');

  // 3) bindGroupSession 新会话顶替旧会话时，若旧会话不再绑定其他分组则自动移除孤儿记录
  const replaced = await bindGroupSession({
    projectDir,
    profileDir,
    projectId,
    groupId: 'grp-keep',
    sessionId: sidReplacement,
    sessionMeta: { provider: 'claude', label: 'NewOwner', origin: 'canvas' },
  });
  assert.deepEqual(replaced.groups['grp-keep'], { activeSessionId: sidReplacement, sessionIds: [sidReplacement] });
  assert.ok(replaced.sessions[sidReplacement]);
  assert.equal(replaced.sessions[sidOnline], undefined, '被顶替且不再绑定其他分组的旧会话应自动清理');
  assert.ok(replaced.sessions[sidUngrouped], '未分组关联会话仍保留');
});

test('[业务] agent-sessions：working→done 平滑转为 2.5s done 并解除带 batchId 僵尸悬留（#197 / #302）', async t => {
  const sidFree = 'orca_session_id:11111111-1111-4111-8111-111111111111';
  const sidBatch = 'orca_session_id:22222222-2222-4222-8222-222222222222';
  const idFree = expectedOrcaAgentId(sidFree);
  const idBatch = expectedOrcaAgentId(sidBatch);

  const hub = createPresenceHub();
  t.after(() => hub.close());
  const registry = createAgentRegistry(() => {}, { expectedProjectId: 'proj-197' });
  t.after(() => registry.close());
  registry.register({ agentId: idFree, name: 'FreeAgent', sessionId: sidFree, agentType: 'claude' });
  registry.register({ agentId: idBatch, name: 'BatchAgent', sessionId: sidBatch, agentType: 'claude' });

  hub.upsert({ agentId: idFree, name: 'FreeAgent', boardId: 'b1', action: 'editing', ttlMs: 30_000 });
  hub.upsert({ agentId: idBatch, name: 'BatchAgent', boardId: 'b2', batchId: 'batch-1', itemId: 'item-1', action: 'editing', ttlMs: 30_000 });

  let currentState = 'working';
  const listSessionsCalls = [];
  const bridge = createProjectAgentSessionsBridge({
    projectDir: '/tmp/proj-197',
    profileDir: null,
    projectId: 'proj-197',
    agentRegistry: registry,
    presenceHub: hub,
    hasActiveClients: () => false,
    hostAdapter: {
      name: 'orca',
      async listSessions() {
        listSessionsCalls.push(currentState);
        return {
          ok: true,
          agents: [
            { sessionId: sidFree, agent: 'claude', state: currentState },
            { sessionId: sidBatch, agent: 'claude', state: currentState },
          ],
        };
      },
    },
  });
  t.after(() => bridge.close());

  // 初始同步记录 working
  await bridge.refreshFromOrca({ force: true });
  assert.equal(hub.snapshot().agents.find(a => a.agentId === idFree)?.action, 'editing');
  assert.equal(hub.snapshot().agents.find(a => a.agentId === idBatch)?.action, 'editing');

  // 切为 done 后：关联会话全部终态且无 directManager 等待时，非修改单与带 batchId/itemId 的僵尸 presence 均平滑转为 done (2.5s)（#302）
  currentState = 'done';
  const beforeSettle = Date.now();
  await bridge.refreshFromOrca({ force: true });

  const freeAfter = hub.snapshot().agents.find(a => a.agentId === idFree);
  const batchAfter = hub.snapshot().agents.find(a => a.agentId === idBatch);
  assert.equal(freeAfter?.action, 'done');
  assert.ok(freeAfter.expiresAt - beforeSettle <= 3_500);
  assert.equal(batchAfter?.action, 'done');
  assert.ok(batchAfter.expiresAt - beforeSettle <= 3_500);
});

test('[业务] agent-sessions：noteClientActivity 驱动定时同步并在客户端归零后停表（#197）', async t => {
  const sid = 'orca_session_id:33333333-3333-4333-8333-333333333333';
  const agentId = expectedOrcaAgentId(sid);
  const hub = createPresenceHub();
  t.after(() => hub.close());
  const registry = createAgentRegistry(() => {}, { expectedProjectId: 'proj-197-sse' });
  t.after(() => registry.close());
  registry.register({ agentId, name: 'SseAgent', sessionId: sid, agentType: 'claude' });
  hub.upsert({ agentId, name: 'SseAgent', boardId: 'b1', action: 'editing', ttlMs: 30_000 });

  let active = true;
  let calls = 0;
  const states = ['working', 'done'];
  const bridge = createProjectAgentSessionsBridge({
    projectDir: '/tmp/proj-197-sse',
    profileDir: null,
    projectId: 'proj-197-sse',
    agentRegistry: registry,
    presenceHub: hub,
    hasActiveClients: () => active,
    syncIntervalMs: 30,
    hostAdapter: {
      name: 'orca',
      async listSessions() {
        const state = states[Math.min(calls, states.length - 1)];
        calls += 1;
        return { ok: true, agents: [{ sessionId: sid, agent: 'claude', state }] };
      },
    },
  });
  t.after(() => bridge.close());

  bridge.noteClientActivity();
  const started = Date.now();
  while (Date.now() - started < 500) {
    const live = hub.snapshot().agents.find(a => a.agentId === agentId);
    if (calls >= 2 && live?.action === 'done') break;
    await new Promise(resolve => setTimeout(resolve, 15));
  }
  const doneLive = hub.snapshot().agents.find(a => a.agentId === agentId);
  assert.ok(calls >= 2, '活跃客户端应持续驱动定时同步');
  assert.equal(doneLive?.action, 'done', 'working→done 应平滑转为 2.5s done');
  assert.ok(doneLive.expiresAt - Date.now() <= 3_500);

  // 客户端归零后调用 noteClientActivity 应立即停止定时器，不再轮询 listSessions
  active = false;
  bridge.noteClientActivity();
  const callsAfterDisconnect = calls;
  await new Promise(resolve => setTimeout(resolve, 100));
  assert.equal(calls, callsAfterDisconnect, '客户端归零后应停止同步定时器');
});

test('[业务] server：仅建立 SSE /api/events 连接即可触发 orcaState 同步（#197）', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-sse-197-')));
  const prevHome = process.env.MIYOO_HOME;
  process.env.MIYOO_HOME = path.join(root, 'home');
  t.after(() => {
    if (prevHome === undefined) delete process.env.MIYOO_HOME;
    else process.env.MIYOO_HOME = prevHome;
    return rm(root, { recursive: true, force: true });
  });

  const projectDir = path.join(root, 'repo');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await writeFile(
    path.join(projectDir, 'canvas', 'canvas.json'),
    JSON.stringify({ schema: SCHEMA_VERSION, name: 'SSE197', groups: [], scenes: [] }),
  );
  await writeFile(
    path.join(projectDir, 'canvas', 'layout.json'),
    JSON.stringify({ schema: SCHEMA_VERSION, nodes: {} }),
  );

  const sid = 'orca_session_id:44444444-4444-4444-8444-444444444444';
  let listCalls = 0;
  let notified;
  const synced = new Promise(resolve => { notified = resolve; });
  const app = await start({
    project: projectDir,
    miyooHome: process.env.MIYOO_HOME,
    port: 0,
    lock: false,
    hostAdapter: {
      name: 'orca',
      async listSessions() {
        listCalls += 1;
        notified();
        return { ok: true, agents: [{ sessionId: sid, agent: 'claude', state: 'working' }] };
      },
    },
  });
  t.after(() => app.close());

  // 不调用 GET /api/agents，仅打开 SSE /api/events
  const abort = new AbortController();
  const sseRes = await fetch(`${app.origin}/${app.slug}/api/events`, {
    headers: { Accept: 'text/event-stream' },
    signal: abort.signal,
  });
  assert.equal(sseRes.status, 200);
  await Promise.race([
    synced,
    new Promise((_, reject) => setTimeout(() => reject(new Error('SSE 建连后未触发 listSessions')), 1500)),
  ]);
  assert.ok(listCalls >= 1, '仅靠 SSE 建连即应启动 Orca 状态同步');
  abort.abort();
  await sseRes.body?.cancel().catch(() => {});
});

