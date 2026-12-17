import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { expectedOrcaAgentId } from '../src/agents.mjs';
import { readAgentSessions } from '../src/agent-sessions.mjs';
import { createOrcaHostAdapter } from '../src/host-wakeup.mjs';
import {
  formatSceneChatTitle,
  parseAgentModelsPayload,
  parseInstalledAgentsPayload,
  parseLaunchSessionPayload,
} from '../src/orca-launch.mjs';
import { projectIdFor } from '../src/project-location.mjs';
import { start } from '../src/server.mjs';

test('#101 orca-launch 解析器：已安装 Agent、动态模型与思考深度、启动回执及场景标题格式化', () => {
  const installed = parseInstalledAgentsPayload({
    ok: true,
    result: {
      agents: [
        { id: 'claude', name: 'Claude', default: false },
        { id: 'antigravity', name: 'Antigravity', default: true },
        { id: 'bad id with space', name: 'Ignored' },
      ],
    },
  });
  assert.deepEqual(installed, [
    { id: 'claude', name: 'Claude', isDefault: false },
    { id: 'antigravity', name: 'Antigravity', isDefault: true },
  ]);

  const catalog = parseAgentModelsPayload({
    ok: true,
    result: {
      agent: 'antigravity',
      origin: 'live-session',
      fetchedAt: 1700000000000,
      models: [
        {
          id: 'gemini-4-neon',
          label: 'Gemini 4 Neon',
          isDefault: false,
          defaultEffort: 'high',
          efforts: [
            { value: 'low', label: 'Low' },
            { value: 'medium', label: 'Medium' },
            { value: 'high', label: 'High' },
            { value: 'xhigh', label: 'Extra' },
          ],
        },
        {
          id: 'fast-no-effort',
          label: 'Fast',
          isDefault: true,
        },
      ],
    },
  });
  assert.equal(catalog.agent, 'antigravity');
  assert.equal(catalog.models.length, 2);
  assert.equal(catalog.models[0].defaultEffort, 'high');
  assert.equal(catalog.models[0].efforts.length, 4);
  assert.deepEqual(catalog.models[1].efforts, []);
  assert.equal(catalog.models[1].defaultEffort, null);

  const launched = parseLaunchSessionPayload({
    ok: true,
    result: {
      orcaSessionId: '11111111-2222-4333-8444-555555555555',
      requestId: 'req-launch-1',
      operationId: 'op-1',
      outcome: { kind: 'chat' },
    },
  });
  assert.equal(launched.ok, true);
  assert.equal(launched.sessionId, 'orca_session_id:11111111-2222-4333-8444-555555555555');
  assert.equal(launched.requestId, 'req-launch-1');

  const failedWithOp = parseLaunchSessionPayload({
    ok: false,
    error: { message: 'reply lost', operationId: 'op-retry-9' },
  });
  assert.equal(failedWithOp.ok, false);
  assert.equal(failedWithOp.operationId, 'op-retry-9');

  assert.equal(formatSceneChatTitle('结账流程'), 'MiYoo · 结账流程');
  assert.equal(formatSceneChatTitle('   '), null);
});

test('#101 createOrcaHostAdapter 动态发现、缓存去重、软链接 realpath 匹配、后台无 focus 拉起与异步重命名', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-orca-launch-')));
  const realRepo = path.join(root, 'real-repo');
  const linkRepo = path.join(root, 'link-repo');
  await mkdir(realRepo, { recursive: true });
  await symlink(realRepo, linkRepo);

  const calls = [];
  const execFileImpl = async (_bin, args) => {
    calls.push(args);
    if (args[0] === 'worktree' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            worktrees: [
              { id: `repo-1::${realRepo}`, path: realRepo, repoId: 'repo-1' },
            ],
          },
        }),
      };
    }
    if (args[0] === 'agent' && args[1] === 'installed') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              { id: 'antigravity', name: 'Antigravity', default: true },
              { id: 'claude', name: 'Claude', default: false },
            ],
          },
        }),
      };
    }
    if (args[0] === 'agent' && args[1] === 'models') {
      const agentIdx = args.indexOf('--agent');
      const agentId = args[agentIdx + 1];
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agent: agentId,
            origin: 'probe',
            models: agentId === 'claude'
              ? [{ id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', isDefault: true, efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }] }]
              : [{ id: 'gemini-4-neon', label: 'Gemini 4 Neon', isDefault: true, efforts: [{ value: 'low', label: 'Low' }, { value: 'medium', label: 'Medium' }, { value: 'high', label: 'High' }] }],
          },
        }),
      };
    }
    if (args[0] === 'agent' && args[1] === 'launch') {
      assert.equal(args.includes('--focus'), false, '后台新建会话绝不能传 --focus');
      assert.ok(args.includes('--surface') && args[args.indexOf('--surface') + 1] === 'chat');
      const wtVal = args[args.indexOf('--worktree') + 1];
      assert.equal(wtVal, `id:repo-1::${realRepo}`, '软链接目录应通过 realpath 精确匹配 worktreeId');
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            orcaSessionId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
            requestId: 'req-first-turn',
          },
        }),
      };
    }
    if (args[0] === 'chat' && args[1] === 'rename') {
      return { stdout: JSON.stringify({ ok: true }) };
    }
    throw new Error(`unexpected cli call: ${args.join(' ')}`);
  };

  try {
    const adapter = createOrcaHostAdapter({ execFileImpl });

    // 并发查 capability 复用缓存 + 后台预热默认模型
    const [cap1, cap2] = await Promise.all([
      adapter.getLaunchCapability({ projectDir: linkRepo }),
      adapter.getLaunchCapability({ projectDir: linkRepo }),
    ]);
    assert.equal(cap1.available, true);
    assert.equal(cap2.available, true);
    assert.equal(cap1.defaultAgentId, 'antigravity');
    assert.equal(cap1.agents.length, 2);

    // 并发查 claude 模型仅触发 1 次 CLI 调用（并发去重 + 内存缓存）
    const [m1, m2] = await Promise.all([
      adapter.listAgentModels({ agentId: 'claude', projectDir: linkRepo }),
      adapter.listAgentModels({ agentId: 'claude', projectDir: linkRepo }),
    ]);
    assert.equal(m1.ok, true);
    assert.equal(m2.ok, true);
    const claudeModelCalls = calls.filter(c => c[0] === 'agent' && c[1] === 'models' && c.includes('claude'));
    assert.equal(claudeModelCalls.length, 1);

    // 启动会话：携带 model / effort / prompt / retry-launch，不传 --focus
    const launchRes = await adapter.launchSession({
      projectDir: linkRepo,
      agent: 'claude',
      model: 'claude-sonnet-4-6',
      effort: 'high',
      prompt: '请优化主按钮圆角',
      retryLaunch: 'op-idemp-1',
    });
    assert.equal(launchRes.ok, true);
    assert.equal(launchRes.sessionId, 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
    const launchArgs = calls.find(c => c[0] === 'agent' && c[1] === 'launch');
    assert.ok(launchArgs.includes('--model') && launchArgs.includes('claude-sonnet-4-6'));
    assert.ok(launchArgs.includes('--effort') && launchArgs.includes('high'));
    assert.ok(launchArgs.includes('--prompt'));
    assert.ok(launchArgs.includes('--retry-launch') && launchArgs.includes('op-idemp-1'));

    // 重命名使用裸 sessionId
    const renameRes = await adapter.renameChatSession({
      sessionId: launchRes.sessionId,
      name: 'MiYoo · 结账流程',
    });
    assert.equal(renameRes.ok, true);
    const renameArgs = calls.find(c => c[0] === 'chat' && c[1] === 'rename');
    assert.deepEqual(renameArgs, ['chat', 'rename', '--session', 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', '--name', 'MiYoo · 结账流程', '--json']);

    // 非 Orca 工作区目录优雅返回不可用
    const otherDir = path.join(root, 'outside');
    await mkdir(otherDir, { recursive: true });
    const outsideCap = await adapter.getLaunchCapability({ projectDir: otherDir });
    assert.equal(outsideCap.available, false);
    assert.equal(outsideCap.reason, 'not_in_orca_workspace');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('#101 HTTP API：新建会话写 agent-sessions.json（不写 profile.json）、启动中占位与 MCP 平滑合并、幂等防重及非 Orca 降级', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-launch-api-')));
  const projectDir = path.join(root, 'project');
  const canvasDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'profile');
  const projectId = projectIdFor(projectDir);
  await Promise.all([
    mkdir(canvasDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
  ]);

  const initialProfile = JSON.stringify({ schema: SCHEMA_VERSION, id: projectId, name: '反向建会话测试' }, null, 2);
  const profileFile = path.join(profileDir, 'profile.json');
  await writeFile(profileFile, initialProfile);
  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '测试画布',
    groups: [{ id: 'grp-checkout', title: '结账流程', x: 0, y: 0, w: 600, h: 600 }],
    scenes: [{ id: 'cart', parent: 'grp-checkout', title: '购物车', device: 'mobile', w: 390, h: 640, source: { kind: 'static', path: 'cart.html' } }],
  }, null, 2));
  await writeFile(path.join(canvasDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [{
      id: 'ann-1',
      scene: 'cart',
      text: '把结算按钮改成品牌蓝',
      author: '阿杰',
      createdAt: '2026-12-17T00:00:00.000Z',
      status: 'open',
      'x-anchor': { x: 0.5, y: 0.5, route: '/cart', selector: '#buy-btn' },
    }],
  }, null, 2));

  const newSessionId = 'orca_session_id:12345678-1234-4123-8123-123456789abc';
  const expectedAgentId = expectedOrcaAgentId(newSessionId);
  const launchCalls = [];
  const renameCalls = [];
  let failNextWithOp = false;

  const mockAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send() { return { ok: true, accepted: true, requestId: 'req-direct-unused' }; },
    async getLaunchCapability() {
      return {
        ok: true,
        available: true,
        worktreeId: 'id:repo::/secret/worktree',
        defaultAgentId: 'antigravity',
        agents: [
          { id: 'antigravity', name: 'Antigravity', isDefault: true },
          { id: 'claude', name: 'Claude', isDefault: false },
        ],
      };
    },
    async listAgentModels({ agentId }) {
      return {
        ok: true,
        available: true,
        agent: agentId,
        origin: 'mock',
        models: [
          {
            id: 'gemini-4-neon',
            label: 'Gemini 4 Neon',
            isDefault: true,
            defaultEffort: 'high',
            efforts: [{ value: 'low', label: 'Low' }, { value: 'high', label: 'High' }],
          },
        ],
      };
    },
    async launchSession(payload) {
      launchCalls.push(payload);
      if (failNextWithOp) {
        failNextWithOp = false;
        return { ok: false, available: true, code: 'LAUNCH_UNCONFIRMED', operationId: 'op-lost-42', message: '启动回执丢失' };
      }
      return { ok: true, available: true, sessionId: newSessionId, requestId: null };
    },
    async renameChatSession(payload) {
      renameCalls.push(payload);
      return { ok: true };
    },
  };

  let app;
  let nonOrcaApp;
  try {
    app = await start({ project: projectDir, profile: profileDir, port: 0, hostAdapter: mockAdapter });
    const base = `${app.origin}/${app.slug}`;

    // 1. 查询目录：不泄漏 worktreeId
    const catRes = await fetch(`${base}/api/agents/orca-catalog`);
    assert.equal(catRes.status, 200);
    const catBody = await catRes.json();
    assert.equal(catBody.available, true);
    assert.equal(catBody.worktreeId, undefined);
    assert.equal(catBody.agents.length, 2);

    // 2. 查询动态模型
    const modRes = await fetch(`${base}/api/agents/orca-models?agent=antigravity`);
    assert.equal(modRes.status, 200);
    const modBody = await modRes.json();
    assert.equal(modBody.ok, true);
    assert.equal(modBody.models[0].id, 'gemini-4-neon');

    // 3. 拒绝非法字段
    const badRes = await fetch(`${base}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'antigravity', sessionId: 'forged' }),
    });
    assert.equal(badRes.status, 422);

    // 4. 失败带 operationId 时透出可重试标记
    failNextWithOp = true;
    const retryErrRes = await fetch(`${base}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'antigravity', model: 'gemini-4-neon', effort: 'high' }),
    });
    assert.equal(retryErrRes.status, 502);
    const retryErrBody = await retryErrRes.json();
    assert.equal(retryErrBody.retryable, true);
    assert.equal(retryErrBody.operationId, 'op-lost-42');

    // 5. 并发幂等防重：相同 clientLaunchId 两次同时发起仅调用 1 次 launchSession，且携带修改单 prompt
    const launchReqBody = JSON.stringify({
      agent: 'antigravity',
      model: 'gemini-4-neon',
      effort: 'high',
      groupId: 'grp-checkout',
      groupTitle: '结账流程',
      boardId: 'cart',
      itemIds: ['comment:ann-1'],
      dispatchChanges: true,
      retryLaunch: 'op-lost-42',
      clientLaunchId: 'client-launch-key-001',
    });
    const [r1, r2] = await Promise.all([
      fetch(`${base}/api/agents/sessions/launch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: launchReqBody }),
      fetch(`${base}/api/agents/sessions/launch`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: launchReqBody }),
    ]);
    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const b1 = await r1.json();
    const b2 = await r2.json();
    assert.equal(b1.ok, true);
    assert.equal(b1.dispatched, true);
    assert.equal(b2.agent.agentId, expectedAgentId);
    // 1 次失败 + 1 次成功，并发第二次复用结果，不会多建废会话
    assert.equal(launchCalls.length, 2);
    assert.match(launchCalls[1].prompt, /把结算按钮改成品牌蓝/);
    assert.doesNotMatch(launchCalls[1].prompt, /changes\.json|batchId=/);
    assert.equal(launchCalls[1].retryLaunch, 'op-lost-42');

    // 异步重命名为 MiYoo · 结账流程
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(renameCalls.length, 1);
    assert.equal(renameCalls[0].name, 'MiYoo · 结账流程');

    // 写入 agent-sessions.json，且绝不触碰 profile.json
    assert.equal(await readFile(profileFile, 'utf8'), initialProfile);
    const sessionsDoc = await readAgentSessions({ projectDir, profileDir, projectId });
    assert.equal(sessionsDoc.sessions[newSessionId]?.origin, 'canvas');
    assert.equal(sessionsDoc.sessions[newSessionId]?.model, 'gemini-4-neon');
    assert.equal(sessionsDoc.sessions[newSessionId]?.effort, 'high');
    assert.equal(sessionsDoc.groups['grp-checkout'], newSessionId);

    // 6. /api/agents 立即展示「启动中/思考中」占位，且不暴露原始 sessionId
    const agentsBeforeMcp = await (await fetch(`${base}/api/agents`)).json();
    assert.equal(agentsBeforeMcp.agents.length, 1);
    assert.equal(agentsBeforeMcp.agents[0].agentId, expectedAgentId);
    assert.equal(agentsBeforeMcp.agents[0].launching, true);
    assert.equal(agentsBeforeMcp.agents[0].working, true);
    assert.equal(agentsBeforeMcp.agents[0].sessionId, undefined);

    // 7. MCP 连上后按 sessionId 平滑合并为同一正式 Agent 记录（无重复头像、launching 清除）
    const regRes = await fetch(`${base}/api/agents`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        agentId: expectedAgentId,
        agentType: 'antigravity',
        name: 'Antigravity',
        sessionId: newSessionId,
        projectId,
      }),
    });
    assert.equal(regRes.status, 200);
    const agentsAfterMcp = await (await fetch(`${base}/api/agents`)).json();
    assert.equal(agentsAfterMcp.agents.length, 1, 'MCP 连上后应与占位合并为单条记录，绝不重复头像');
    assert.equal(agentsAfterMcp.agents[0].agentId, expectedAgentId);
    assert.equal(agentsAfterMcp.agents[0].connectionMode, 'mcp');
    assert.equal(agentsAfterMcp.agents[0].launching, false);
    assert.deepEqual(agentsAfterMcp.agents[0].groupIds, ['grp-checkout']);

    // 8. 非 Orca 宿主优雅降级
    nonOrcaApp = await start({
      project: projectDir,
      profile: profileDir,
      port: 0,
      hostAdapter: { name: 'custom-adapter', inspectSession: async () => ({ ok: true }), send: async () => ({ ok: true, requestId: 'r' }) },
    });
    const nonOrcaCat = await (await fetch(`${nonOrcaApp.origin}/${nonOrcaApp.slug}/api/agents/orca-catalog`)).json();
    assert.equal(nonOrcaCat.available, false);
    const nonOrcaLaunch = await fetch(`${nonOrcaApp.origin}/${nonOrcaApp.slug}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ agent: 'claude' }),
    });
    assert.equal(nonOrcaLaunch.status, 422);
    const nonOrcaLaunchBody = await nonOrcaLaunch.json();
    assert.equal(nonOrcaLaunchBody.available, false);
  } finally {
    await app?.close();
    await nonOrcaApp?.close();
    await rm(root, { recursive: true, force: true });
  }
});
