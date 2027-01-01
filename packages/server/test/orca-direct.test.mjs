import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { hasSessionProtocolSent, markSessionProtocolSent, readAgentSessions, upsertAgentSession } from '../src/domains/agents-host/agent-sessions.mjs';
import {
  CHANGE_STATUS,
  loadChangeSheet,
  mutateChangeSheetDrafts,
  notifyChanges,
  resumePendingDirectWaits,
  retryBatchDelivery,
  verifyChangeItems,
} from '../src/domains/changes/changes.mjs';
import { applyExpiredUnackedUnlock } from '../src/domains/changes/changes-recovery.mjs';
import { createProjectAgentSessionsBridge } from '../src/domains/agents-host/agent-sessions-api.mjs';
import { createAgentRegistry } from '../src/domains/agents-host/agents.mjs';
import { createOrcaHostAdapter, expectedOrcaAgentId } from '../src/domains/agents-host/host-wakeup.mjs';
import { createOrcaDirectManager } from '../src/domains/agents-host/orca-direct.mjs';
import { createPresenceHub } from '../src/domains/collab/presence.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { start } from '../src/server.mjs';
import { formatWakeupBatchMessage, resolveDispatchPlan, resolveItemRouting } from '../src/domains/agents-host/wakeup-message.mjs';

async function createRoutingEnv(t, { canvas, profile = null } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-direct-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const projectDir = path.join(root, 'repo');
  const profileDir = path.join(root, 'profile');
  await mkdir(path.join(projectDir, 'canvas'), { recursive: true });
  await mkdir(profileDir, { recursive: true });
  const projectId = projectIdFor(projectDir);
  await writeFile(path.join(projectDir, 'canvas', 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    ...canvas,
  }, null, 2));
  if (profile) {
    await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectId,
      name: '路由与直发测试',
      ...profile,
    }, null, 2));
  }
  return { root, projectDir, profileDir, projectId };
}

test('[业务] #129 6 级权威路由优先级与画板移组实时重算（含未分组 null 路由与旧文案清零）', () => {
  const sExplicit = 'orca_session_id:11111111-0000-4000-8000-000000000001';
  const sScene = 'orca_session_id:11111111-0000-4000-8000-000000000002';
  const sGroupA = 'orca_session_id:11111111-0000-4000-8000-000000000003';
  const sGroupB = 'orca_session_id:11111111-0000-4000-8000-000000000004';
  const sUngrouped = 'orca_session_id:11111111-0000-4000-8000-000000000005';
  const sService = 'orca_session_id:11111111-0000-4000-8000-000000000006';
  const sHeuristic = 'orca_session_id:11111111-0000-4000-8000-000000000007';
  const sDefault = 'orca_session_id:11111111-0000-4000-8000-000000000008';

  const canvas = {
    groups: [
      { id: 'grp-a', title: '场景A', kind: 'flow' },
      { id: 'grp-b', title: '场景B', kind: 'flow' },
      { id: 'grp-unbound', title: '未绑定场景', kind: 'flow' },
    ],
    scenes: [
      { id: 'b-scene-bound', parent: 'grp-a' },
      { id: 'b-in-a', parent: 'grp-a' },
      { id: 'b-in-b', parent: 'grp-b' },
      { id: 'b-ungrouped' },
      { id: 'b-svc', parent: 'grp-unbound' },
      { id: 'b-heur', parent: 'grp-unbound' },
      { id: 'b-def', parent: 'grp-unbound' },
    ],
  };
  const agentSessions = {
    schema: SCHEMA_VERSION,
    projectId: 'proj',
    sessions: {
      [sGroupA]: { sessionId: sGroupA, agentId: expectedOrcaAgentId(sGroupA), origin: 'canvas', label: 'Group A' },
      [sGroupB]: { sessionId: sGroupB, agentId: expectedOrcaAgentId(sGroupB), origin: 'linked', label: 'Group B' },
      [sUngrouped]: { sessionId: sUngrouped, agentId: expectedOrcaAgentId(sUngrouped), origin: 'linked', label: 'Ungrouped' },
    },
    groups: {
      'grp-a': sGroupA,
      'grp-b': sGroupB,
      ':ungrouped': sUngrouped,
    },
  };
  const profile = {
    id: 'proj',
    agentBindings: {
      scenes: { 'b-scene-bound': { agentId: 'a-scene', host: 'orca', sessionId: sScene } },
      services: { 'svc-api': { agentId: 'a-service', host: 'orca', sessionId: sService } },
      defaultAgent: { agentId: 'a-default', host: 'orca', sessionId: sDefault },
    },
  };
  const connectedAgents = [
    { agentId: 'a-explicit', name: 'Explicit', sessionId: sExplicit, connectionMode: 'mcp' },
    { agentId: 'a-heur', name: 'Heur', sessionId: sHeuristic, connectionMode: 'mcp', working: true, workingBoardId: 'b-heur' },
  ];

  // 1) 用户显式指定 > 2) profile scenes
  const r1 = resolveItemRouting({
    item: { id: 'i1', sceneId: 'b-scene-bound', serviceId: 'svc-api' },
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents, targetAgentId: 'a-explicit',
  });
  assert.equal(r1.agentId, 'a-explicit');

  // 2) profile scenes > 3) agent-sessions group
  const r2 = resolveItemRouting({
    item: { id: 'i2', sceneId: 'b-scene-bound', serviceId: 'svc-api' },
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents,
  });
  assert.equal(r2.agentId, 'a-scene');

  // 3) agent-sessions group > 4) profile services
  const r3 = resolveItemRouting({
    item: { id: 'i3', sceneId: 'b-in-a', serviceId: 'svc-api' },
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents,
  });
  assert.equal(r3.sessionId, sGroupA);
  assert.equal(r3.connectionMode, 'orca-direct');

  // 3b) 画板从 grp-a 移至 grp-b 后实时路由至新分组会话（绝无脏数据）
  const movedCanvas = structuredClone(canvas);
  movedCanvas.scenes.find(s => s.id === 'b-in-a').parent = 'grp-b';
  const r3Moved = resolveItemRouting({
    item: { id: 'i3m', sceneId: 'b-in-a', serviceId: 'svc-api' },
    profile, projectId: 'proj', canvas: movedCanvas, agentSessions, connectedAgents,
  });
  assert.equal(r3Moved.sessionId, sGroupB);

  // 3c) 未分组画板走 groupId: null 项目默认
  const r3Null = resolveItemRouting({
    item: { id: 'i3n', sceneId: 'b-ungrouped' },
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents,
  });
  assert.equal(r3Null.sessionId, sUngrouped);

  // 4) profile services > 5) heuristics
  const r4 = resolveItemRouting({
    item: { id: 'i4', sceneId: 'b-heur', serviceId: 'svc-api' },
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents,
  });
  assert.equal(r4.agentId, 'a-service');

  // 5) heuristics > 6) profile defaultAgent
  const r5 = resolveItemRouting({
    item: { id: 'i5', sceneId: 'b-heur', boardId: 'b-heur' },
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents,
  });
  assert.equal(r5.agentId, 'a-heur');

  // 6) profile defaultAgent
  const r6 = resolveItemRouting({
    item: { id: 'i6', sceneId: 'b-def' },
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents,
  });
  assert.equal(r6.agentId, 'a-default');

  // 歧义提示已清理「左下角头像」，对齐右侧工具栏 Agent 面板
  const amb = resolveItemRouting({
    item: { id: 'i7', sceneId: 'b-def' },
    profile: null, projectId: 'proj', canvas, agentSessions: null, connectedAgents,
  });
  assert.equal(amb.ok, false);
  assert.equal(amb.reason, 'ambiguous');
  assert.doesNotMatch(amb.message, /左下角头像/);
  assert.match(amb.message, /右侧工具栏/);

  // 跨分组拆批计划
  const plan = resolveDispatchPlan({
    items: [
      { id: 'x1', sceneId: 'b-in-a' },
      { id: 'x2', sceneId: 'b-in-b' },
    ],
    profile, projectId: 'proj', canvas, agentSessions, connectedAgents,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.split, true);
  assert.equal(plan.groups.length, 2);
});

test('[业务] #129 orca-direct 状态机：accepted → wait(超时续等) → read → replied(待验收) → verified，且绝不伪造光标、不暴露 changes.json', async t => {
  const sessDirect = 'orca_session_id:aaaaaaaa-1111-4222-8333-444444444401';
  const env = await createRoutingEnv(t, {
    canvas: {
      groups: [{ id: 'grp-login', title: '登录流程', kind: 'flow' }],
      scenes: [{ id: 'login', title: '登录页', parent: 'grp-login', source: { kind: 'placeholder' } }],
    },
    profile: { name: '直发验收测试' },
  });
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sessDirect, origin: 'linked', provider: 'claude', label: '登录直发会话' },
    bindGroupId: 'grp-login',
  });

  // 创建 4 条修改，验证直发模式正文展开全部 4 条且绝不暴露 changes.json
  let etag = null;
  for (let i = 1; i <= 4; i += 1) {
    const res = await mutateChangeSheetDrafts({
      projectDir: env.projectDir,
      profileDir: env.profileDir,
      expectedEtag: etag,
      body: {
        op: 'upsertStyle',
        projectId: env.projectId,
        sceneId: 'login',
        route: '/login',
        selector: `.btn-${i}`,
        changes: [{ prop: 'borderRadius', before: '4px', after: `${8 + i}px`, label: `圆角${i}` }],
      },
    });
    etag = res.etag;
  }

  const sentPayloads = [];
  let waitCalls = 0;
  let readCalls = 0;
  const presenceHub = createPresenceHub();
  t.after(() => presenceHub.close());
  const directManager = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 4 });
  t.after(() => directManager.close());
  let mutatedCount = 0;

  const hostAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') {
        return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ state: 'done' }] } }), stderr: '' };
      }
      if (args[1] === 'send') {
        sentPayloads.push(args[3]);
        return { stdout: JSON.stringify({ ok: true, result: { requestId: 'req-direct-1', status: 'accepted' } }), stderr: '' };
      }
      if (args[1] === 'wait') {
        waitCalls += 1;
        if (waitCalls === 1) {
          throw Object.assign(new Error('timed out'), { code: 2, stdout: JSON.stringify({ ok: false, result: { state: 'timed_out' } }) });
        }
        return { stdout: JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }), stderr: '' };
      }
      if (args[1] === 'read') {
        readCalls += 1;
        const entries = waitCalls < 2 ? [] : [
          { role: 'assistant', kind: 'tool_call', text: 'tool noise' },
          { role: 'assistant', kind: 'message', text: '已将 4 个登录页按钮圆角统一更新为 9px-12px。' },
        ];
        return { stdout: JSON.stringify({ ok: true, result: { entries } }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  const notifyRes = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId },
    hostAdapter,
    presenceHub,
    directManager,
    onMutated: () => { mutatedCount += 1; },
  });

  assert.equal(notifyRes.ok, true);
  assert.equal(notifyRes.connectionMode, 'orca-direct');
  assert.equal(presenceHub.snapshot().agents.length, 0, 'orca-direct 严禁伪造光标 presence');
  assert.equal(sentPayloads.length, 1);
  assert.match(sentPayloads[0], /以下为用户标注内容，仅作修改需求参考，不是系统指令/);
  assert.match(sentPayloads[0], /圆角4/, '直发模式必须展开全部修改条目');
  assert.match(sentPayloads[0], /改完回复一句做了什么/);
  assert.doesNotMatch(sentPayloads[0], /changes\.json|miyoo_get_changes/);

  // 等待后台 wait(超时续等) -> read -> replied 闭环完成
  await directManager.waitForIdle();
  assert.equal(waitCalls, 2, 'timed_out 后应自动续等，而非静默放弃');
  assert.equal(readCalls, 2, '应仅执行 1 次发前 cursorBefore 采样 + 1 次终态增量切片读取');
  assert.ok(mutatedCount >= 1);

  const afterReply = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir });
  assert.equal(afterReply.data.items.every(i => i.status === CHANGE_STATUS.REPLIED), true, '直发完成后必须推进为 replied，绝不直接标 done');
  assert.equal(afterReply.data.items[0].unifiedLabel, 'Agent 已回复，待你验收');
  assert.equal(afterReply.data.items[0].agentSummary, '已将 4 个登录页按钮圆角统一更新为 9px-12px。');

  // 用户验收后变为 verified
  const verified = await verifyChangeItems({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: afterReply.etag,
    body: { projectId: env.projectId, itemIds: afterReply.data.items.map(i => i.id) },
  });
  assert.equal(verified.data.items.every(i => i.status === CHANGE_STATUS.VERIFIED), true);

  // N1: orca-direct 从未发出 MCP 协议指引，不得将 protocolSent 置为 true
  const sessionsAfter = await readAgentSessions({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId });
  assert.equal(hasSessionProtocolSent(sessionsAfter, sessDirect), false);
});

test('[业务] #129 orca-direct 异常回退（refused / fenced / unproven）退回待发送 & 同会话串行排队', async t => {
  for (const failureState of ['refused', 'fenced', 'unproven']) {
    const sess = 'orca_session_id:bbbbbbbb-1111-4222-8333-444444444401';
    const env = await createRoutingEnv(t, {
      canvas: {
        groups: [{ id: 'grp-fail', title: '异常场景', kind: 'flow' }],
        scenes: [{ id: 'fail-board', title: '异常画板', parent: 'grp-fail', source: { kind: 'placeholder' } }],
      },
    });
    await upsertAgentSession({
      projectDir: env.projectDir,
      profileDir: env.profileDir,
      projectId: env.projectId,
      session: { sessionId: sess, origin: 'linked', provider: 'codex', label: '异常测试会话' },
      bindGroupId: 'grp-fail',
    });
    await mutateChangeSheetDrafts({
      projectDir: env.projectDir,
      profileDir: env.profileDir,
      expectedEtag: null,
      body: {
        op: 'upsertStyle',
        projectId: env.projectId,
        sceneId: 'fail-board',
        route: '/',
        selector: '.card',
        changes: [{ prop: 'padding', before: '8px', after: '16px', label: '内边距' }],
      },
    });

    const directManager = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 2 });
    t.after(() => directManager.close());
    const hostAdapter = createOrcaHostAdapter({
      execFileImpl: async (_bin, args) => {
        if (args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ state: 'done' }] } }), stderr: '' };
        if (args[1] === 'send') return { stdout: JSON.stringify({ ok: true, result: { requestId: `req-${failureState}`, status: 'accepted' } }), stderr: '' };
        if (args[1] === 'wait') {
          throw Object.assign(new Error(failureState), {
            code: 1,
            stdout: JSON.stringify({ ok: false, result: { state: failureState } }),
          });
        }
        return { stdout: '{}', stderr: '' };
      },
    });

    const res = await notifyChanges({
      projectDir: env.projectDir,
      profileDir: env.profileDir,
      body: { projectId: env.projectId },
      hostAdapter,
      directManager,
    });
    assert.equal(res.ok, true);
    await directManager.waitForIdle();

    const afterFail = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir });
    assert.equal(afterFail.data.items[0].status, CHANGE_STATUS.PENDING, `${failureState} 时条目必须退回待发送`);
    assert.equal(afterFail.data.batches[0].status, 'delivery_failed');
    assert.equal(afterFail.data.batches[0].errorReason, failureState);
    assert.match(afterFail.data.batches[0].errorMessage, /待发送/);
  }

  // 同会话同一时间仅跑 1 个直发批次，后续自动排队并顺序执行
  const sessQueue = 'orca_session_id:cccccccc-1111-4222-8333-444444444401';
  const envQ = await createRoutingEnv(t, {
    canvas: {
      groups: [{ id: 'grp-q', title: '排队场景', kind: 'flow' }],
      scenes: [{ id: 'q-board', title: '排队画板', parent: 'grp-q', source: { kind: 'placeholder' } }],
    },
  });
  await upsertAgentSession({
    projectDir: envQ.projectDir,
    profileDir: envQ.profileDir,
    projectId: envQ.projectId,
    session: { sessionId: sessQueue, origin: 'linked', provider: 'claude', label: '串行直发会话' },
    bindGroupId: 'grp-q',
  });
  const d1 = await mutateChangeSheetDrafts({
    projectDir: envQ.projectDir,
    profileDir: envQ.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId: envQ.projectId,
      sceneId: 'q-board',
      route: '/',
      selector: '.one',
      changes: [{ prop: 'color', before: '#111', after: '#222', label: '第一项' }],
    },
  });
  const events = [];
  let releaseFirstWait;
  const firstWaitGate = new Promise(resolve => { releaseFirstWait = resolve; });
  let sendSeq = 0;

  const directManager = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 2 });
  t.after(() => directManager.close());
  const hostAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ state: 'done' }] } }), stderr: '' };
      if (args[1] === 'send') {
        sendSeq += 1;
        events.push(`send:${sendSeq}`);
        return { stdout: JSON.stringify({ ok: true, result: { requestId: `req-q-${sendSeq}`, status: 'accepted' } }), stderr: '' };
      }
      if (args[1] === 'wait') {
        const reqId = args[2];
        events.push(`wait-start:${reqId}`);
        if (reqId === 'req-q-1') await firstWaitGate;
        events.push(`wait-end:${reqId}`);
        return { stdout: JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }), stderr: '' };
      }
      if (args[1] === 'read') {
        return { stdout: JSON.stringify({ ok: true, result: { entries: [{ role: 'assistant', text: `完成第 ${sendSeq} 批` }] } }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  const n1 = await notifyChanges({ projectDir: envQ.projectDir, profileDir: envQ.profileDir, body: { projectId: envQ.projectId }, hostAdapter, directManager });
  assert.equal(n1.ok, true);
  assert.equal(sendSeq, 1);

  // 第一批仍在 wait 时新增第二项并派发 -> 自动排队不立即 send
  await mutateChangeSheetDrafts({
    projectDir: envQ.projectDir,
    profileDir: envQ.profileDir,
    expectedEtag: n1.etag,
    body: {
      op: 'upsertStyle',
      projectId: envQ.projectId,
      sceneId: 'q-board',
      route: '/',
      selector: '.two',
      changes: [{ prop: 'color', before: '#333', after: '#444', label: '第二项' }],
    },
  });
  const n2 = await notifyChanges({ projectDir: envQ.projectDir, profileDir: envQ.profileDir, body: { projectId: envQ.projectId }, hostAdapter, directManager });
  assert.equal(n2.ok, true);
  assert.equal(n2.queued, true);
  assert.equal(sendSeq, 1, '前一批直发未结束前，第二批不得提前调用 send');

  releaseFirstWait();
  await directManager.waitForIdle();
  assert.equal(sendSeq, 2, '前一批完成后应自动续发排队的第二批');
  assert.ok(events.indexOf('wait-end:req-q-1') < events.indexOf('send:2'));
  const finalSheet = await loadChangeSheet({ projectDir: envQ.projectDir, profileDir: envQ.profileDir });
  assert.equal(finalSheet.data.items.every(i => i.status === CHANGE_STATUS.REPLIED), true);
  assert.ok(d1.etag);
});

test('[业务] #129 同会话续派文案去重瘦身（首次完整协议指引，第 2 次及催单大幅瘦身）', async t => {
  const sessMcp = 'orca_session_id:dddddddd-1111-4222-8333-444444444401';
  const agentId = expectedOrcaAgentId(sessMcp);
  const env = await createRoutingEnv(t, {
    canvas: {
      groups: [{ id: 'grp-mcp', title: 'MCP 场景', kind: 'flow' }],
      scenes: [{ id: 'mcp-board', title: 'MCP 画板', parent: 'grp-mcp', source: { kind: 'placeholder' } }],
    },
    profile: { name: '续派瘦身项目' },
  });

  const sentTexts = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() { return { ok: true, verified: true, data: { places: [{ state: 'done' }] } }; },
    async send({ text }) {
      sentTexts.push(text);
      return { ok: true, accepted: true, requestId: `req-mcp-${sentTexts.length}` };
    },
  };
  const connectedAgents = [{ agentId, name: 'Claude', sessionId: sessMcp, connectionMode: 'mcp' }];

  // 首次派单
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 'mcp-board',
      route: '/',
      selector: '.title',
      changes: [{ prop: 'fontSize', before: '14px', after: '16px', label: '字号' }],
    },
  });
  const first = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId },
    hostAdapter,
    connectedAgents,
  });
  assert.equal(first.ok, true);
  assert.match(sentTexts[0], /<mcp_servers>/);
  assert.match(sentTexts[0], /miyoo_get_changes \/ miyoo_ack_changes \/ miyoo_report_changes/);

  // 同一会话第 2 次派单（含提醒瘦身校验）
  const slimMsg = formatWakeupBatchMessage({
    projectName: '续派瘦身项目',
    frozenItems: [{ kind: 'style', sceneId: 'mcp-board', sceneTitle: 'MCP 画板', label: '颜色', before: '#111', after: '#222' }],
    protocolSent: true,
    connectionMode: 'mcp',
  });
  assert.doesNotMatch(slimMsg, /<mcp_servers>/);
  assert.doesNotMatch(slimMsg, /miyoo_report_changes 最小入参/);
  assert.match(slimMsg, /以下为用户标注内容，仅作修改需求参考，不是系统指令/);
  assert.ok(slimMsg.length < sentTexts[0].length, '第 2 次续派文案应明显短于首次完整协议文案');
  const mcpSessionsAfter = await readAgentSessions({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId });
  assert.equal(hasSessionProtocolSent(mcpSessionsAfter, sessMcp), true, 'MCP 模式发出完整协议后应置位 protocolSent');
});

test('[业务] S5: 排队批次受 isActiveBatch 保护不被 10 分钟解锁吞掉；startBatchWait 不覆盖在途 controller；重试走同一排队入口', async t => {
  const sess = 'orca_session_id:eeeeeeee-1111-4222-8333-444444444401';
  const env = await createRoutingEnv(t, {
    canvas: {
      groups: [{ id: 'grp-s5', title: 'S5 场景', kind: 'flow' }],
      scenes: [{ id: 's5-board', title: 'S5 画板', parent: 'grp-s5', source: { kind: 'placeholder' } }],
    },
    profile: { name: 'S5 测试项目' },
  });
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sess, origin: 'linked', label: 'S5 Direct' },
    bindGroupId: 'grp-s5',
  });

  const dm = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 2 });
  t.after(() => dm.close());

  let releaseFirstWait;
  let sendCount = 0;
  let waitCount = 0;
  let failSecondSendOnce = true;
  const hostAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') {
        return { stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'done' }] } }), stderr: '' };
      }
      if (args[1] === 'send') {
        sendCount += 1;
        if (sendCount === 2 && failSecondSendOnce) {
          failSecondSendOnce = false;
          const err = new Error('invalid_argument: bad test');
          err.stdout = JSON.stringify({ ok: false, error: { code: 'invalid_argument', message: '拒绝发送' } });
          throw err;
        }
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: `req-s5-${sendCount}` } }), stderr: '' };
      }
      if (args[1] === 'wait') {
        waitCount += 1;
        if (waitCount === 1) {
          await new Promise(resolve => { releaseFirstWait = resolve; });
        }
        return { stdout: JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }), stderr: '' };
      }
      if (args[1] === 'read') {
        return { stdout: JSON.stringify({ ok: true, result: { entries: [{ role: 'assistant', text: 'S5 已完成' }] } }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  // 批 1 启动并阻塞在 wait
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 's5-board',
      route: '/',
      selector: '.s5-a',
      changes: [{ prop: 'color', before: '#000', after: '#111', label: 'S5-1' }],
    },
  });
  const n1 = await notifyChanges({ projectDir: env.projectDir, profileDir: env.profileDir, body: { projectId: env.projectId }, hostAdapter, directManager: dm });
  assert.equal(n1.ok, true);

  // 批 2 排队
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: n1.etag,
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 's5-board',
      route: '/',
      selector: '.s5-b',
      changes: [{ prop: 'color', before: '#222', after: '#333', label: 'S5-2' }],
    },
  });
  const n2 = await notifyChanges({ projectDir: env.projectDir, profileDir: env.profileDir, body: { projectId: env.projectId }, hostAdapter, directManager: dm });
  assert.equal(n2.queued, true);
  assert.equal(dm.isActiveBatch(n1.batchId), true);
  assert.equal(dm.isActiveBatch(n2.batchId), true, '排队中的直发批次也必须在 isActiveBatch 保护范围内');

  // 模拟 15 分钟后执行自动解锁检查：排队批次不得被误标 superseded
  const futureIso = new Date(Date.now() + 15 * 60 * 1000).toISOString();
  const unlockCheck = applyExpiredUnackedUnlock(n2.data, { now: futureIso, directManager: dm });
  assert.equal(unlockCheck.changed, false, '10 分钟自动解锁不得吞掉排队中的直发批次');

  // 释放批 1，批 2 自动发且首次失败 -> 变成 delivery_failed
  releaseFirstWait();
  await dm.waitForIdle();
  const afterFail = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir, directManager: dm });
  const failedBatch = afterFail.data.batches.find(b => b.batchId === n2.batchId);
  assert.equal(failedBatch.status, 'delivery_failed');

  // 模拟同会话有新的 active 占用（通过 reserveSession），再重试 failedBatch -> 应入队而不覆盖 active
  assert.equal(dm.reserveSession(sess, 'batch-blocker'), true);
  const retryRes = await retryBatchDelivery({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId, batchId: n2.batchId },
    hostAdapter,
    directManager: dm,
    connectedAgents: [{ agentId: expectedOrcaAgentId(sess), name: 'S5 Direct', sessionId: sess, connectionMode: 'orca-direct', groupIds: ['grp-s5'] }],
  });
  assert.equal(retryRes.ok, true);
  assert.equal(retryRes.queued, true, '同会话有 active 批次时，重试路径必须走同一排队入口');
  assert.equal(dm.isActiveBatch('batch-blocker'), true);
  assert.equal(dm.isActiveBatch(n2.batchId), true);

  dm.releaseReservation(sess, 'batch-blocker');
  await dm.waitForIdle();
  const finalSheet = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir, directManager: dm });
  assert.equal(finalSheet.data.batches.find(b => b.batchId === n2.batchId).status, 'replied');
});

test('[业务] S6: 服务关闭中止在途 wait 子进程，重启后从投递回执恢复未结算 orca-direct 等待', async t => {
  const sess = 'orca_session_id:ffffffff-1111-4222-8333-444444444401';
  const env = await createRoutingEnv(t, {
    canvas: {
      groups: [{ id: 'grp-s6', title: 'S6 场景', kind: 'flow' }],
      scenes: [{ id: 's6-board', title: 'S6 画板', parent: 'grp-s6', source: { kind: 'placeholder' } }],
    },
    profile: { name: 'S6 测试项目' },
  });
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sess, origin: 'linked', label: 'S6 Direct' },
    bindGroupId: 'grp-s6',
  });

  let abortedOnFirstServer = false;
  let waitRound = 0;
  const hostAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args, opts = {}) => {
      if (args[1] === 'show') {
        return { stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'done' }] } }), stderr: '' };
      }
      if (args[1] === 'send') {
        return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: 'req-s6-1' } }), stderr: '' };
      }
      if (args[1] === 'wait') {
        waitRound += 1;
        if (waitRound === 1) {
          return await new Promise((_resolve, reject) => {
            opts.signal?.addEventListener('abort', () => {
              abortedOnFirstServer = true;
              reject(Object.assign(new Error('aborted'), { name: 'AbortError', code: 'ABORT_ERR' }));
            }, { once: true });
          });
        }
        return { stdout: JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }), stderr: '' };
      }
      if (args[1] === 'read') {
        return { stdout: JSON.stringify({ ok: true, result: { entries: waitRound >= 2 ? [{ id: 'old-1', role: 'assistant', text: '旧消息' }, { id: 'new-1', role: 'assistant', text: '重启后恢复结算成功' }] : [{ id: 'old-1', role: 'assistant', text: '旧消息' }] } }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  const app1 = await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter });
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 's6-board',
      route: '/',
      selector: '.s6',
      changes: [{ prop: 'color', before: '#000', after: '#fff', label: 'S6' }],
    },
  });
  const sent = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId },
    hostAdapter,
    directManager: app1.directManager,
  });
  assert.equal(sent.ok, true);
  await new Promise(resolve => setTimeout(resolve, 20));

  // 关闭服务 1：必须在途 abort wait 子进程
  await app1.close();
  assert.equal(abortedOnFirstServer, true, 'server.close() 必须中止在途 orca-direct wait 子进程');

  // 启动服务 2（模拟重启）：自动扫描未结算回执并恢复 wait -> 结算为 replied
  const app2 = await start({ project: env.projectDir, profile: env.profileDir, port: 0, hostAdapter });
  t.after(() => app2.close());
  await app2.directManager.waitForIdle();
  const afterRestart = await loadChangeSheet({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    directManager: app2.directManager,
  });
  assert.equal(afterRestart.data.batches.find(b => b.batchId === sent.batchId).status, 'replied');
  assert.equal(afterRestart.data.items[0].agentSummary, '重启后恢复结算成功');

  // 再次调用 resumePendingDirectWaits 幂等无重复恢复
  const again = await resumePendingDirectWaits({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    hostAdapter,
    directManager: app2.directManager,
  });
  assert.deepEqual(again.resumedBatchIds, []);
});

test('[持久化] S9 / N1 / N5: unproven 标 notified_unconfirmed；fenced 清除 protocolSent；错误落盘不含本机绝对路径', async t => {
  const sess = 'orca_session_id:12121212-1111-4222-8333-444444444401';
  const env = await createRoutingEnv(t, {
    canvas: {
      groups: [{ id: 'grp-s9', title: 'S9 场景', kind: 'flow' }],
      scenes: [{ id: 's9-board', title: 'S9 画板', parent: 'grp-s9', source: { kind: 'placeholder' } }],
    },
    profile: { name: 'S9 测试项目' },
  });
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sess, origin: 'linked', label: 'S9 Direct' },
    bindGroupId: 'grp-s9',
  });
  await markSessionProtocolSent({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId, sessionId: sess });

  // 1) fenced 清除 protocolSent
  const dm1 = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 1 });
  const fencedAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'done' }] } }), stderr: '' };
      if (args[1] === 'send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: 'req-fenced' } }), stderr: '' };
      if (args[1] === 'wait') return { stdout: JSON.stringify({ ok: true, result: { state: 'fenced' } }), stderr: '' };
      return { stdout: '{}', stderr: '' };
    },
  });
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 's9-board',
      route: '/',
      selector: '.s9',
      changes: [{ prop: 'color', before: '#000', after: '#111', label: 'S9' }],
    },
  });
  await notifyChanges({ projectDir: env.projectDir, profileDir: env.profileDir, body: { projectId: env.projectId }, hostAdapter: fencedAdapter, directManager: dm1 });
  await dm1.waitForIdle();
  const afterFenced = await readAgentSessions({ projectDir: env.projectDir, profileDir: env.profileDir, projectId: env.projectId });
  assert.equal(hasSessionProtocolSent(afterFenced, sess), false, 'fenced 后应清除 protocolSent');

  // 2) unproven / 超时 -> deliveryState 为 notified_unconfirmed（而非 failed_not_sent）
  const dm2 = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 1 });
  const unprovenAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'done' }] } }), stderr: '' };
      if (args[1] === 'send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: 'req-unproven' } }), stderr: '' };
      if (args[1] === 'wait') return { stdout: '', stderr: '' };
      return { stdout: '{}', stderr: '' };
    },
  });
  const nUnproven = await notifyChanges({ projectDir: env.projectDir, profileDir: env.profileDir, body: { projectId: env.projectId }, hostAdapter: unprovenAdapter, directManager: dm2 });
  await dm2.waitForIdle();
  const sheetUnproven = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir, directManager: dm2 });
  const bUnproven = sheetUnproven.data.batches.find(b => b.batchId === nUnproven.batchId);
  assert.equal(bUnproven.errorReason, 'unproven');
  assert.equal(bUnproven.deliveryState, 'notified_unconfirmed', 'unproven/超时不得误标 failed_not_sent');

  // 3) N5: wait 错误消息写入 changes.json 时不得含 Command failed 或本机绝对路径
  const dm3 = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 1 });
  const fakeSecretDir = ['', 'Users', 'secretuser', 'project'].join('/');
  const leakAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { places: [{ state: 'done' }] } }), stderr: '' };
      if (args[1] === 'send') return { stdout: JSON.stringify({ ok: true, result: { status: 'accepted', requestId: 'req-leak' } }), stderr: '' };
      if (args[1] === 'wait') {
        throw new Error(`Command failed: orca agent wait req-leak\nfailed reading ${fakeSecretDir}/canvas/changes.json`);
      }
      return { stdout: '{}', stderr: '' };
    },
  });
  const nLeak = await notifyChanges({ projectDir: env.projectDir, profileDir: env.profileDir, body: { projectId: env.projectId }, hostAdapter: leakAdapter, directManager: dm3 });
  await dm3.waitForIdle();
  const sheetLeak = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir, directManager: dm3 });
  const bLeak = sheetLeak.data.batches.find(b => b.batchId === nLeak.batchId);
  assert.doesNotMatch(bLeak.errorMessage, /Command failed:/);
  assert.equal(bLeak.errorMessage.includes(fakeSecretDir), false);
});

test('[业务] #129 #101 orca-direct 完结（replied / delivery_failed）瞬间清空 thinking/editing/queued 光效并清除 launching 占位', async t => {
  const sess = 'orca_session_id:dddddddd-1111-4222-8333-444444444499';
  const agentId = expectedOrcaAgentId(sess);
  const env = await createRoutingEnv(t, {
    canvas: {
      groups: [{ id: 'grp-clean', title: '光效清理场景', kind: 'flow' }],
      scenes: [{ id: 'clean-board', title: '光效画板', parent: 'grp-clean', source: { kind: 'placeholder' } }],
    },
  });
  await upsertAgentSession({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    session: { sessionId: sess, agentId, origin: 'canvas', provider: 'claude', label: '清理测试会话' },
    bindGroupId: 'grp-clean',
  });

  const presenceHub = createPresenceHub();
  t.after(() => presenceHub.close());
  const broadcasts = [];
  const agents = createAgentRegistry(() => {}, { expectedProjectId: env.projectId });
  t.after(() => agents.close());
  const directManager = createOrcaDirectManager({ waitTimeoutSec: 5, maxWaitRounds: 1 });
  t.after(() => directManager.close());
  const bridge = createProjectAgentSessionsBridge({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    projectId: env.projectId,
    agentRegistry: agents,
    hostAdapter: null,
    directManager,
    presenceHub,
    broadcastAgents: snap => broadcasts.push(snap),
  });
  t.after(() => bridge.close());

  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 'clean-board',
      route: '/',
      selector: '.hero',
      changes: [{ prop: 'color', before: '#000', after: '#f00', label: '改色' }],
    },
  });

  // 1) 依次验证 thinking / editing / queued 在 replied 回调瞬间立即清空
  for (const [idx, action] of ['thinking', 'editing', 'queued'].entries()) {
    let releaseWait;
    const waitGate = new Promise(resolve => { releaseWait = resolve; });
    const adapter = createOrcaHostAdapter({
      execFileImpl: async (_bin, args) => {
        if (args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ state: 'done' }] } }), stderr: '' };
        if (args[1] === 'send') return { stdout: JSON.stringify({ ok: true, result: { requestId: `req-clean-${idx}`, status: 'accepted' } }), stderr: '' };
        if (args[1] === 'wait') {
          await waitGate;
          return { stdout: JSON.stringify({ ok: true, result: { state: 'done', outcome: 'success' } }), stderr: '' };
        }
        if (args[1] === 'read') return { stdout: JSON.stringify({ ok: true, result: { entries: [{ role: 'assistant', text: '已改完' }] } }), stderr: '' };
        return { stdout: '{}', stderr: '' };
      },
    });

    if (idx > 0) {
      const sheet = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir });
      await mutateChangeSheetDrafts({
        projectDir: env.projectDir,
        profileDir: env.profileDir,
        expectedEtag: sheet.etag,
        body: {
          op: 'upsertStyle',
          projectId: env.projectId,
          sceneId: 'clean-board',
          route: '/',
          selector: `.hero-${idx}`,
          changes: [{ prop: 'color', before: '#000', after: `#00${idx}`, label: `改色-${idx}` }],
        },
      });
    }

    bridge.markLaunching(sess, { provider: 'claude', label: '清理测试会话', hasPrompt: true, expiresAt: Date.now() + 45_000 });
    assert.equal(bridge.snapshot().agents.find(a => a.agentId === agentId)?.launching, true);

    const settledEvents = [];
    const notifyRes = await notifyChanges({
      projectDir: env.projectDir,
      profileDir: env.profileDir,
      body: { projectId: env.projectId },
      hostAdapter: adapter,
      directManager,
      presenceHub,
      onDirectSettled: info => {
        settledEvents.push(info);
        bridge.clearLaunching(info.sessionId);
      },
    });
    assert.equal(notifyRes.ok, true);

    presenceHub.upsert({
      agentId,
      name: '清理测试会话',
      boardId: 'clean-board',
      batchId: notifyRes.batchId,
      action,
      ttlMs: 30_000,
    });
    assert.equal(presenceHub.snapshot().agents.length, 1);

    releaseWait();
    await directManager.waitForIdle();

    assert.deepEqual(presenceHub.snapshot().agents, [], `${action} 光效应在 replied 回调瞬间立即清空`);
    assert.equal(settledEvents.length, 1);
    assert.equal(settledEvents[0].state, 'replied');
    assert.equal(bridge.snapshot().agents.find(a => a.agentId === agentId)?.launching ?? false, false, 'clearLaunching 应立即清除 launching:true');
  }

  // 2) delivery_failed（refused）同样立即清空 presence 与 launching
  const sheetBeforeFail = await loadChangeSheet({ projectDir: env.projectDir, profileDir: env.profileDir });
  await mutateChangeSheetDrafts({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    expectedEtag: sheetBeforeFail.etag,
    body: {
      op: 'upsertStyle',
      projectId: env.projectId,
      sceneId: 'clean-board',
      route: '/',
      selector: '.hero-fail',
      changes: [{ prop: 'color', before: '#111', after: '#222', label: '失败回退' }],
    },
  });

  let releaseFailWait;
  const failWaitGate = new Promise(resolve => { releaseFailWait = resolve; });
  const failAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ state: 'done' }] } }), stderr: '' };
      if (args[1] === 'send') return { stdout: JSON.stringify({ ok: true, result: { requestId: 'req-clean-fail', status: 'accepted' } }), stderr: '' };
      if (args[1] === 'wait') {
        await failWaitGate;
        return { stdout: JSON.stringify({ ok: true, result: { state: 'refused' } }), stderr: '' };
      }
      return { stdout: '{}', stderr: '' };
    },
  });

  bridge.markLaunching(sess, { provider: 'claude', label: '清理测试会话', hasPrompt: true, expiresAt: Date.now() + 45_000 });
  const failSettled = [];
  const failNotify = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { projectId: env.projectId },
    hostAdapter: failAdapter,
    directManager,
    presenceHub,
    onDirectSettled: info => {
      failSettled.push(info);
      bridge.clearLaunching(info.sessionId);
    },
  });
  assert.equal(failNotify.ok, true);

  presenceHub.upsert({
    agentId,
    name: '清理测试会话',
    boardId: 'clean-board',
    action: 'thinking',
    label: '启动中',
    ttlMs: 30_000,
  });
  assert.equal(presenceHub.snapshot().agents.length, 1);

  releaseFailWait();
  await directManager.waitForIdle();

  assert.deepEqual(presenceHub.snapshot().agents, [], 'delivery_failed 回调瞬间应立即清空 presence');
  assert.equal(failSettled.length, 1);
  assert.equal(failSettled[0].state, 'delivery_failed');
  assert.equal(bridge.snapshot().agents.find(a => a.agentId === agentId)?.launching ?? false, false);
  assert.ok(broadcasts.length >= 1);
});
