import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { expectedOrcaAgentId } from '../src/domains/agents-host/agents.mjs';
import { buildBudgetedLaunchChangePrompt } from '../src/domains/agents-host/agent-launch-api.mjs';
import { AGENT_SESSIONS_FILENAME, readAgentSessions } from '../src/domains/agents-host/agent-sessions.mjs';
import { createOrcaHostAdapter } from '../src/domains/agents-host/host-wakeup.mjs';
import {
  formatSceneChatTitle,
  parseAgentModelsPayload,
  parseInstalledAgentsPayload,
  parseLaunchSessionPayload,
  VALID_ORCA_EFFORT_RE,
  VALID_ORCA_MODEL_RE,
  VALID_ORCA_OPERATION_RE,
} from '../src/domains/agents-host/orca-launch.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { fetchPageToken } from './helpers/fetch-page-token.mjs';

test('[业务] #101 orca-launch 解析器：已安装 Agent、动态模型与思考深度、启动回执及场景标题格式化', () => {
  const installed = parseInstalledAgentsPayload({
    ok: true,
    result: {
      agents: [
        { id: 'claude', name: 'Claude', default: false },
        { id: 'claude-agent-teams', name: 'Claude Agent Teams', default: false },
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

test('[业务] #101 createOrcaHostAdapter 动态发现、缓存去重、软链接 realpath 匹配、后台无 focus 拉起与异步重命名', async () => {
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

test('[业务] #101 HTTP API：新建会话写 agent-sessions.json（不写 profile.json）、启动中占位与 MCP 平滑合并、幂等防重及非 Orca 降级', async () => {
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
  const sendCalls = [];
  const renameCalls = [];
  let failNextWithOp = false;

  const mockAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true }; },
    async send(payload) {
      sendCalls.push(payload);
      return { ok: true, accepted: true, requestId: 'req-direct-1' };
    },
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

    // 3. 拒绝非法字段（带合法同源 Origin + 页面令牌）
    const pageToken = await fetchPageToken(app.origin, app.slug);
    const authHeaders = {
      'Content-Type': 'application/json',
      Origin: app.origin,
      'X-Miyoo-Page-Token': pageToken,
    };

    // S4: 缺 Origin / 带 x-miyoo-agent / 缺页面令牌均应被拒（403）
    const noOriginRes = await fetch(`${base}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Miyoo-Page-Token': pageToken },
      body: JSON.stringify({ agent: 'antigravity' }),
    });
    assert.equal(noOriginRes.status, 403);

    const agentHeaderRes = await fetch(`${base}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: { ...authHeaders, 'X-Miyoo-Agent': 'rogue-agent' },
      body: JSON.stringify({ agent: 'antigravity' }),
    });
    assert.equal(agentHeaderRes.status, 403);

    const noTokenRes = await fetch(`${base}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: app.origin },
      body: JSON.stringify({ agent: 'antigravity' }),
    });
    assert.equal(noTokenRes.status, 403);

    const badRes = await fetch(`${base}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ agent: 'antigravity', sessionId: 'forged' }),
    });
    assert.equal(badRes.status, 422);

    // 4. 失败带 operationId 时透出可重试标记
    failNextWithOp = true;
    const retryErrRes = await fetch(`${base}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: authHeaders,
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
      fetch(`${base}/api/agents/sessions/launch`, { method: 'POST', headers: authHeaders, body: launchReqBody }),
      fetch(`${base}/api/agents/sessions/launch`, { method: 'POST', headers: authHeaders, body: launchReqBody }),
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
    assert.equal(launchCalls[1].prompt, null, '新建会话不再通过 --prompt 发送首单');
    assert.equal(launchCalls[1].retryLaunch, 'op-lost-42');
    assert.equal(sendCalls.length, 1, '首单应经真实 hostAdapter.send 发送');
    assert.equal(sendCalls[0].sessionId, newSessionId);
    assert.match(sendCalls[0].text, /把结算按钮改成品牌蓝/);
    assert.doesNotMatch(sendCalls[0].text, /changes\.json|batchId=/);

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
    assert.deepEqual(sessionsDoc.groups['grp-checkout'], { activeSessionId: newSessionId, sessionIds: [newSessionId] });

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
      headers: { 'Content-Type': 'application/json', 'X-Miyoo-Control-Token': app.controlToken },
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
    const nonOrcaToken = await fetchPageToken(nonOrcaApp.origin, nonOrcaApp.slug);
    const nonOrcaLaunch = await fetch(`${nonOrcaApp.origin}/${nonOrcaApp.slug}/api/agents/sessions/launch`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: nonOrcaApp.origin,
        'X-Miyoo-Page-Token': nonOrcaToken,
      },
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

test('[业务] S3 & N5: launch 拒绝 - 开头参数注入并剥离错误消息中的 Command failed 与本机绝对路径', async t => {
  assert.equal(VALID_ORCA_MODEL_RE.test('-foo'), false);
  assert.equal(VALID_ORCA_MODEL_RE.test('--worktree'), false);
  assert.equal(VALID_ORCA_EFFORT_RE.test('-high'), false);
  assert.equal(VALID_ORCA_EFFORT_RE.test('--worktree'), false);
  assert.equal(VALID_ORCA_OPERATION_RE.test('-op'), false);
  assert.equal(VALID_ORCA_OPERATION_RE.test('--worktree'), false);

  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-s3-n5-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  await mkdir(projectDir, { recursive: true });

  let execCalls = 0;
  const adapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      execCalls += 1;
      if (args[0] === 'worktree' && args[1] === 'list') {
        return { stdout: JSON.stringify({ ok: true, result: { worktrees: [{ id: `id:repo::${projectDir}`, path: projectDir }] } }), stderr: '' };
      }
      const err = new Error(`Command failed: orca agent launch --worktree id:repo::${projectDir}\nLaunch failed at ${projectDir}/canvas/changes.json`);
      err.stderr = `Launch failed at ${projectDir}/canvas/changes.json`;
      throw err;
    },
  });

  assert.equal((await adapter.launchSession({ projectDir, agent: 'claude', model: '--worktree' })).code, 'INVALID_MODEL');
  assert.equal((await adapter.launchSession({ projectDir, agent: 'claude', model: 'sonnet', effort: '-foo' })).code, 'INVALID_EFFORT');
  assert.equal((await adapter.launchSession({ projectDir, agent: 'claude', retryLaunch: '--worktree' })).code, 'INVALID_RETRY_LAUNCH');
  assert.equal(execCalls, 0, '非法 - 开头参数不得触发 Orca CLI 子进程');

  const failed = await adapter.launchSession({ projectDir, agent: 'claude' });
  assert.equal(failed.ok, false);
  assert.doesNotMatch(failed.message, /Command failed:/);
  assert.doesNotMatch(failed.message, new RegExp(projectDir.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('[业务] S2 & S8: 登记表损坏时 launch 仍返回 200+registered:false 且按 clientLaunchId 防重复建废会话；首轮 prompt 超预算不截断条目', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-s2-s8-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);

  // S8: 预算内逐条累加，超出预算的条目不进入 prompt 也不进入本次批次
  const items = [
    { id: 'c1', kind: 'comment', sceneId: 'b1', sceneTitle: '首页', text: 'A'.repeat(240) },
    { id: 'c2', kind: 'comment', sceneId: 'b1', sceneTitle: '首页', text: 'B'.repeat(240) },
    { id: 'c3', kind: 'comment', sceneId: 'b1', sceneTitle: '首页', text: 'C'.repeat(240) },
  ];
  const singlePrompt = buildBudgetedLaunchChangePrompt({ projectName: '测试', items: [items[0]] });
  const budgetForOne = [...singlePrompt.prompt].length + 10;
  const budgeted = buildBudgetedLaunchChangePrompt({ projectName: '测试', items, maxChars: budgetForOne });
  assert.equal(budgeted.includedItems.length, 1);
  assert.equal(budgeted.omittedItems.length, 2);
  assert.match(budgeted.prompt, /A{10,}/);
  assert.doesNotMatch(budgeted.prompt, /B{10,}/);

  // S2: 破坏 agent-sessions.json（缺少 schema 导致 upsertAgentSession 抛错），验证不重复建废会话
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'S2 测试',
    scenes: [{ id: 'cart', title: '购物车', source: { kind: 'placeholder' } }],
  }, null, 2));
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'S2 测试',
  }, null, 2));
  await writeFile(path.join(profileDir, AGENT_SESSIONS_FILENAME), JSON.stringify({ broken: true }), 'utf8');

  let launchCount = 0;
  const createdSid = 'orca_session_id:99999999-1111-4222-8333-444444444499';
  const app = await start({
    project: projectDir,
    profile: profileDir,
    port: 0,
    hostAdapter: {
      name: 'orca',
      async getLaunchCapability() { return { available: true, reason: null, agents: [{ id: 'claude', name: 'Claude', isDefault: true }] }; },
      async launchSession() {
        launchCount += 1;
        return { ok: true, available: true, sessionId: createdSid, requestId: 'req-s2' };
      },
    },
  });
  t.after(() => app.close());

  const pageToken = await fetchPageToken(app.origin, app.slug);
  const headers = {
    'Content-Type': 'application/json',
    Origin: app.origin,
    'X-Miyoo-Page-Token': pageToken,
  };
  const body = JSON.stringify({ agent: 'claude', clientLaunchId: 's2-dedup-key-1' });

  const first = await fetch(`${app.origin}/${app.slug}/api/agents/sessions/launch`, { method: 'POST', headers, body });
  assert.equal(first.status, 200);
  const firstJson = await first.json();
  assert.equal(firstJson.ok, true);
  assert.equal(firstJson.launched, true);
  assert.equal(firstJson.registered, false);
  assert.equal(firstJson.agent?.launching, true, '登记失败时会话仍保留在内存占位中');
  assert.equal(launchCount, 1);

  // 用同一 clientLaunchId 重试 -> 命中缓存，不得再次调用 launchSession
  const second = await fetch(`${app.origin}/${app.slug}/api/agents/sessions/launch`, { method: 'POST', headers, body });
  assert.equal(second.status, 200);
  const secondJson = await second.json();
  assert.equal(secondJson.registered, false);
  assert.equal(launchCount, 1, '重试不得重复创建废会话');
});

test('[业务] #101 #129 新建会话顺发首单走真实 send -> waitForRequest -> replied，未就绪短退避重试、unconfirmed 不重试，且同步 inOrcaSessions/orcaState', async t => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-launch-direct-cb-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  const canvasDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'profile');
  const projectId = projectIdFor(projectDir);
  await Promise.all([
    mkdir(canvasDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
  ]);
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: '首单回调测试',
  }, null, 2));
  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '回调画布',
    scenes: [{ id: 'home', title: '首页', device: 'mobile', w: 390, h: 640, source: { kind: 'placeholder' } }],
  }, null, 2));
  await writeFile(path.join(canvasDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [
      {
        id: 'ann-cb-1',
        scene: 'home',
        text: '把标题字号加大到 24px',
        author: '阿杰',
        createdAt: '2026-12-17T00:00:00.000Z',
        status: 'open',
        'x-anchor': { x: 0.5, y: 0.2, route: '/', selector: 'h1' },
      },
      {
        id: 'ann-cb-2',
        scene: 'home',
        text: '把副标题颜色改浅灰',
        author: '阿杰',
        createdAt: '2026-12-17T00:01:00.000Z',
        status: 'open',
        'x-anchor': { x: 0.5, y: 0.3, route: '/', selector: 'p' },
      },
    ],
  }, null, 2));

  const sid1 = 'orca_session_id:11111111-aaaa-4bbb-8ccc-111111111111';
  const sid2 = 'orca_session_id:22222222-aaaa-4bbb-8ccc-222222222222';
  let launchIndex = 0;
  const launchCalls = [];
  const sendCalls = [];
  const waitCalls = [];
  const readCalls = [];
  let listSessionCalls = 0;
  let sendMode = 'retry_then_accept';

  const mockAdapter = {
    name: 'orca',
    async getLaunchCapability() {
      return { ok: true, available: true, agents: [{ id: 'claude', name: 'Claude', isDefault: true }], defaultAgentId: 'claude' };
    },
    async launchSession(payload) {
      launchCalls.push(payload);
      launchIndex += 1;
      return { ok: true, available: true, sessionId: launchIndex === 1 ? sid1 : sid2, requestId: null };
    },
    async inspectSession() {
      return { ok: true, verified: true };
    },
    async send(payload) {
      sendCalls.push(payload);
      if (sendMode === 'retry_then_accept') {
        if (sendCalls.length === 1) {
          return { ok: false, definiteNotSent: true, unconfirmed: false, reason: 'offline', message: '新会话尚未就绪' };
        }
        return { ok: true, accepted: true, status: 'accepted', requestId: 'req-real-launch-1' };
      }
      return { ok: false, definiteNotSent: false, unconfirmed: true, reason: 'timeout', message: '发送超时，暂未确认' };
    },
    async waitForRequest(payload) {
      waitCalls.push(payload);
      return { ok: true, state: 'done', outcome: 'success', message: 'completed' };
    },
    async readSession(payload) {
      readCalls.push(payload);
      return { ok: true, reply: '已将首页标题字号调整为 24px。' };
    },
    async listSessions() {
      listSessionCalls += 1;
      return {
        ok: true,
        agents: [
          { orcaSessionId: sid1, kind: 'chat', agent: 'claude', state: 'done', title: '首页修改会话' },
          ...(launchIndex >= 2 ? [{ orcaSessionId: sid2, kind: 'chat', agent: 'claude', state: 'working', title: '二号会话' }] : []),
        ],
      };
    },
  };

  const app = await start({ project: projectDir, profile: profileDir, port: 0, hostAdapter: mockAdapter });
  t.after(() => app.close());

  const base = `${app.origin}/${app.slug}`;
  const pageToken = await fetchPageToken(app.origin, app.slug);
  const headers = {
    'Content-Type': 'application/json',
    Origin: app.origin,
    'X-Miyoo-Page-Token': pageToken,
  };

  // 1. 新建会话 + 顺发首单：首次 send 返回 definiteNotSent，自动退避重试成功并拿到真 requestId -> wait -> read -> replied
  const res1 = await fetch(`${base}/api/agents/sessions/launch`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      agent: 'claude',
      boardId: 'home',
      itemIds: ['comment:ann-cb-1'],
      dispatchChanges: true,
      clientLaunchId: 'cb-launch-1',
    }),
  });
  assert.equal(res1.status, 200);
  const body1 = await res1.json();
  assert.equal(body1.ok, true);
  assert.equal(body1.dispatched, true);
  assert.equal(launchCalls.length, 1);
  assert.equal(launchCalls[0].prompt, null, 'launchSession 必须无 prompt 启动');
  assert.equal(sendCalls.length, 2, '首次 definiteNotSent 应自动重试 1 次后成功');
  assert.equal(sendCalls[0].sessionId, sid1);
  assert.equal(sendCalls[1].sessionId, sid1);

  // 等待后台 waitForRequest + readSession 推进修改单到 replied，以及异步 refreshFromOrca 同步真实状态
  let item1 = null;
  let agent1 = null;
  for (let i = 0; i < 40; i += 1) {
    const [changesBody, agentsBody] = await Promise.all([
      (await fetch(`${base}/api/changes`)).json(),
      (await fetch(`${base}/api/agents`)).json(),
    ]);
    item1 = changesBody.data?.items?.find(it => it.id === 'comment:ann-cb-1') ?? null;
    agent1 = agentsBody.agents?.find(a => a.agentId === expectedOrcaAgentId(sid1)) ?? null;
    if (item1?.status === 'replied' && agent1?.inOrcaSessions === true && agent1?.orcaState === 'done') {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  assert.equal(waitCalls.length, 1, '应使用真实 requestId 调用 waitForRequest');
  assert.equal(waitCalls[0].requestId, 'req-real-launch-1');
  assert.ok(readCalls.length >= 1 && readCalls.length <= 3, '包含发前游标采样与终态切片读取');
  assert.equal(item1?.status, 'replied', '首单完成后应自动推进为 replied（待验证）而非卡死在处理中');
  assert.match(item1?.agentSummary ?? '', /24px/);
  assert.ok(listSessionCalls >= 1, '新建会话后应触发异步 refreshFromOrca');
  assert.equal(agent1?.inOrcaSessions, true, '/api/agents 应同步真实 inOrcaSessions=true');
  assert.equal(agent1?.orcaState, 'done', '/api/agents 应同步真实 orcaState=done');
  assert.equal(agent1?.launching, false, 'Orca 已返回 settled 状态 done 时 launching 占位应自动结束');

  // 2. unconfirmed（不确定是否发出）绝不重试，避免重复发送
  sendMode = 'unconfirmed';
  const sendCountBefore = sendCalls.length;
  const res2 = await fetch(`${base}/api/agents/sessions/launch`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      agent: 'claude',
      boardId: 'home',
      itemIds: ['comment:ann-cb-2'],
      dispatchChanges: true,
      clientLaunchId: 'cb-launch-2',
    }),
  });
  assert.equal(res2.status, 200);
  const body2 = await res2.json();
  assert.equal(body2.ok, true);
  assert.equal(body2.dispatched, false);
  assert.equal(sendCalls.length - sendCountBefore, 1, 'unconfirmed 后绝不重复发送');
});

test('[业务] #144 getLaunchCapability 过滤 claude-agent-teams 与不支持 --model 的不可用 Agent（如 hermes）并回退默认项', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-orca-filter-')));
  const repoDir = path.join(root, 'repo');
  await mkdir(repoDir, { recursive: true });

  const execFileImpl = async (_bin, args) => {
    if (args[0] === 'worktree' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: { worktrees: [{ id: 'wt-1', path: repoDir, selector: `id:repo-1::${repoDir}` }] },
        }),
      };
    }
    if (args[0] === 'agent' && args[1] === 'installed') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agents: [
              { id: 'claude', name: 'Claude', default: false },
              { id: 'claude-agent-teams', name: 'Claude Agent Teams', default: false },
              { id: 'hermes', name: 'Hermes', default: true },
              { id: 'codex', name: 'Codex', default: false },
              { id: 'empty-agent', name: 'Empty', default: false },
            ],
          },
        }),
      };
    }
    if (args[0] === 'agent' && args[1] === 'models') {
      const agentId = args[args.indexOf('--agent') + 1];
      if (agentId === 'hermes') {
        const err = new Error('Command failed: orca agent models --agent hermes --json');
        err.stdout = JSON.stringify({
          ok: false,
          error: { code: 'capability_unsupported', message: 'Agent hermes does not support --model at launch.' },
        });
        throw err;
      }
      if (agentId === 'empty-agent') {
        return { stdout: JSON.stringify({ ok: true, result: { agent: agentId, models: [] } }) };
      }
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            agent: agentId,
            models: [{ id: `${agentId}-default`, label: `${agentId} Default`, isDefault: true, efforts: [] }],
          },
        }),
      };
    }
    throw new Error(`unexpected cli call: ${args.join(' ')}`);
  };

  try {
    const adapter = createOrcaHostAdapter({ execFileImpl });
    const cap = await adapter.getLaunchCapability({ projectDir: repoDir });
    assert.equal(cap.available, true);
    assert.deepEqual(cap.agents.map(a => a.id), ['claude', 'codex']);
    assert.equal(cap.defaultAgentId, 'claude', '原默认项被过滤后应稳健回退到首个可用 Agent');

    const hermesModels = await adapter.listAgentModels({ agentId: 'hermes', projectDir: repoDir });
    assert.equal(hermesModels.ok, false);
    assert.equal(hermesModels.unsupported, true);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
