import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { expectedOrcaAgentId as agentsExpectedOrcaAgentId } from '../src/agents.mjs';
import {
  agentAckChanges,
  agentGetChanges,
  agentReportChanges,
  derivePersistedBoardOwners,
  loadChangeSheet,
  markChangeItemsHandled,
  notifyChanges,
} from '../src/changes.mjs';
import { resolveDispatchRouting } from '../src/changes-delivery.mjs';
import {
  createOrcaHostAdapter,
  expectedOrcaAgentId,
  FORBIDDEN_HOST_REQUEST_KEYS,
  resolveHostAdapter,
} from '../src/host-wakeup.mjs';
import { createPresenceHub } from '../src/presence.mjs';
import { projectIdFor } from '../src/project-location.mjs';

async function setupIsolatedDeliveryEnv(t) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-delivery-boundary-')));
  const projectDir = path.join(root, 'repo');
  const canvasDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(root, 'miyoo-home');
  const projectId = projectIdFor(projectDir);
  const profileDir = path.join(miyooHome, 'projects', projectId);

  await mkdir(canvasDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  await writeFile(path.join(canvasDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: 'Delivery Boundary Test',
    scenes: [{ id: 'scene-main', title: 'Main', source: { kind: 'url', service: 'app-web', path: '/' } }],
  }, null, 2));

  await writeFile(path.join(canvasDir, 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [
      {
        id: 'ann-1',
        scene: 'scene-main',
        point: { x: 0.4, y: 0.5 },
        text: '调整按钮间距',
        author: 'Reviewer',
        createdAt: '2026-12-15T10:00:00.000Z',
        status: 'open',
      },
    ],
  }, null, 2));

  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: projectId,
    name: 'Delivery Boundary Test',
  }, null, 2));

  t.after(() => rm(root, { recursive: true, force: true }));
  return { projectDir, profileDir, projectId };
}

test('Orca 适配器收口身份推导、回执校验、调用方鉴权与旧简版 Mock 兼容性', async () => {
  const sessionId = 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  assert.equal(expectedOrcaAgentId(sessionId), agentsExpectedOrcaAgentId(sessionId));
  assert.ok(FORBIDDEN_HOST_REQUEST_KEYS.includes('sessionId'));
  assert.ok(FORBIDDEN_HOST_REQUEST_KEYS.includes('orcaSessionId'));

  const orcaAdapter = createOrcaHostAdapter();
  assert.equal(orcaAdapter.defaultHost, 'orca');
  assert.equal(orcaAdapter.supportsHost('orca'), true);
  assert.equal(orcaAdapter.supportsHost('custom-thread'), false);
  assert.equal(orcaAdapter.isWakeableAgent({ agentId: 'a1' }), false);
  assert.equal(orcaAdapter.isWakeableAgent({ agentId: 'a1', sessionId }), true);

  const unavailable = orcaAdapter.resolveConnectedTarget({ agentId: 'a1', name: 'Worker' });
  assert.equal(unavailable.ok, false);
  assert.equal(unavailable.reason, 'channel_unavailable');

  const resolved = orcaAdapter.resolveConnectedTarget({ agentId: 'a1', name: 'Worker', sessionId });
  assert.equal(resolved.ok, true);
  assert.equal(resolved.host, 'orca');
  assert.equal(resolved.targetAddress, sessionId);
  assert.equal(orcaAdapter.getTargetCacheKey(resolved), `${sessionId}:local`);

  // 旧简版适配器（仅提供 name/inspectSession/send）应无缝桥接到 inspectTarget/sendToTarget
  const inspectCalls = [];
  const sendCalls = [];
  const legacyWrapped = resolveHostAdapter({
    name: 'orca',
    async inspectSession(args) {
      inspectCalls.push(args);
      return { ok: true, verified: true };
    },
    async send(args) {
      sendCalls.push(args);
      return { ok: true, accepted: true, requestId: 'req-legacy-1' };
    },
  });
  assert.equal(legacyWrapped.canSend, true);
  assert.equal(legacyWrapped.canInspectTarget, true);
  assert.equal(legacyWrapped.supportsHost('orca'), true);
  assert.equal(legacyWrapped.supportsHost('other'), false);
  await legacyWrapped.inspectTarget(resolved);
  await legacyWrapped.sendToTarget(resolved, { text: 'hello', retryRequestId: 'retry-1' });
  assert.deepEqual(inspectCalls, [{ sessionId, environment: 'local' }]);
  assert.deepEqual(sendCalls, [{ sessionId, text: 'hello', environment: 'local', now: false, retryRequestId: 'retry-1' }]);

  const disabledWrapped = resolveHostAdapter(null);
  assert.equal(disabledWrapped.canSend, false);
  assert.equal(disabledWrapped.canInspectTarget, false);
  assert.equal(typeof disabledWrapped.deriveOwnerIdentity, 'function');
  assert.equal(typeof disabledWrapped.authorizeCaller, 'function');
});

test('自定义非 Orca 宿主适配器无需 sessionId 即可完成投递、归属推导与接单回执全链路', async t => {
  const { projectDir, profileDir } = await setupIsolatedDeliveryEnv(t);
  const inspected = [];
  const delivered = [];

  const customAdapter = {
    name: 'custom-thread',
    defaultHost: 'custom-thread',
    supportsHost(host) {
      return host === 'custom-thread';
    },
    isWakeableAgent(agent) {
      return Boolean(agent?.threadId);
    },
    resolveConnectedTarget(agent) {
      if (!agent?.threadId) {
        return { ok: false, reason: 'channel_unavailable', message: '缺少 threadId' };
      }
      return {
        ok: true,
        agentId: agent.agentId,
        agentLabel: agent.name || agent.agentId,
        host: 'custom-thread',
        targetAddress: agent.threadId,
        environment: 'cloud',
        now: false,
      };
    },
    resolveBatchBinding() {
      return { ok: false, reason: 'unbound', message: '未静态绑定' };
    },
    hasTargetAddress(routing) {
      return Boolean(routing?.targetAddress);
    },
    getTargetCacheKey(routing) {
      return routing?.targetAddress ? `${routing.targetAddress}:${routing.environment ?? ''}` : null;
    },
    matchesDeliveryReceipt(receipt, routing) {
      return Boolean(receipt && receipt.targetAddress === routing?.targetAddress);
    },
    buildReceiptTarget(routing) {
      return {
        host: routing.host,
        targetAddress: routing.targetAddress,
        agentId: routing.agentId,
        environment: routing.environment ?? null,
        now: Boolean(routing.now),
      };
    },
    canReplayDelivery(receipt, { caller, routing, payloadHash, textHash } = {}) {
      return Boolean(
        receipt?.requestId
        && receipt.caller === caller
        && receipt.host === routing?.host
        && receipt.targetAddress === routing?.targetAddress
        && receipt.payloadHash === payloadHash
        && receipt.textHash === textHash,
      );
    },
    deriveOwnerIdentity({ batch, receipt } = {}) {
      const agentId = batch?.agentId ?? receipt?.agentId ?? null;
      return { agentId, extraFields: null };
    },
    extractOwnerAgentIds(owner) {
      return owner?.agentId ? [owner.agentId] : [];
    },
    canMatchBatchCandidate({ batch, trustedCaller } = {}) {
      return Boolean(batch?.agentId && trustedCaller?.agentId && batch.agentId === trustedCaller.agentId);
    },
    matchBatchIdentity({ batch, trustedCaller } = {}) {
      if (!batch?.agentId || batch.agentId !== trustedCaller?.agentId) return null;
      return {
        ok: true,
        agentId: batch.agentId,
        agentLabel: batch.agentLabel || batch.agentId,
        host: 'custom-thread',
        targetAddress: trustedCaller.threadId ?? null,
        environment: 'cloud',
        now: false,
      };
    },
    authorizeCaller({ trustedCaller, dynamicMatch } = {}) {
      if (!trustedCaller?.agentId) {
        return { ok: false, status: 403, code: 'CALLER_IDENTITY_REQUIRED', message: '缺少 agentId' };
      }
      if (dynamicMatch && dynamicMatch.agentId === trustedCaller.agentId) {
        return { ok: true, agent: dynamicMatch };
      }
      return { ok: false, status: 403, code: 'UNBOUND', message: '未匹配动态批次' };
    },
    async inspectTarget(routing) {
      inspected.push(routing.targetAddress);
      return { ok: true, verified: true };
    },
    async sendToTarget(routing, { text }) {
      delivered.push({ targetAddress: routing.targetAddress, text });
      return { ok: true, accepted: true, requestId: 'thread-req-001' };
    },
  };

  const connectedAgents = [
    { agentId: 'custom-agent-1', name: 'Thread Worker', threadId: 'thread://room-42' },
  ];
  const notifyRes = await notifyChanges({
    projectDir,
    profileDir,
    hostAdapter: customAdapter,
    connectedAgents,
  });

  assert.equal(notifyRes.ok, true);
  assert.equal(notifyRes.statusCode, 200);
  assert.equal(notifyRes.deliveryState, 'notified');
  assert.deepEqual(inspected, ['thread://room-42']);
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].targetAddress, 'thread://room-42');
  assert.equal(notifyRes.boardOwners?.['scene-main']?.agentId, 'custom-agent-1');

  const owners = derivePersistedBoardOwners({ doc: notifyRes.data, hostAdapter: customAdapter });
  assert.equal(owners['scene-main']?.agentId, 'custom-agent-1');

  const trustedCaller = { agentId: 'custom-agent-1', threadId: 'thread://room-42' };
  const got = await agentGetChanges({
    projectDir,
    profileDir,
    agentId: 'custom-agent-1',
    batchId: notifyRes.batchId,
    trustedCaller,
    hostAdapter: customAdapter,
  });
  assert.equal(got.batch.batchId, notifyRes.batchId);
  assert.equal(got.batch.items.length, 1);

  const acked = await agentAckChanges({
    projectDir,
    profileDir,
    agentId: 'custom-agent-1',
    batchId: notifyRes.batchId,
    payloadHash: notifyRes.batch.payloadHash,
    trustedCaller,
    hostAdapter: customAdapter,
  });
  assert.equal(acked.status, 'acked');

  const reported = await agentReportChanges({
    projectDir,
    profileDir,
    agentId: 'custom-agent-1',
    batchId: notifyRes.batchId,
    results: [{
      id: got.batch.items[0].id,
      revision: got.batch.items[0].revision,
      note: '已按线程适配器完成调整',
    }],
    trustedCaller,
    hostAdapter: customAdapter,
  });
  assert.equal(reported.ok, true);
  assert.equal(reported.nextStatus, 'done');
});

test('resolveDispatchRouting 按工作区、持久化归属、已拥有画板与最近画板顺序消歧', () => {
  const adapter = resolveHostAdapter({
    name: 'mock',
    isWakeableAgent: agent => Boolean(agent?.endpoint),
    resolveConnectedTarget: agent => ({ ok: true, agentId: agent.agentId, host: 'mock', targetAddress: agent.endpoint }),
    resolveBatchBinding: () => ({ ok: false, reason: 'unbound', message: '未绑定' }),
    extractOwnerAgentIds: owner => (owner?.agentId ? [owner.agentId] : []),
  });

  const a1 = { agentId: 'a1', endpoint: 'ep-1', working: true, workingBoardId: 'b-home', ownedBoardIds: ['b-other'] };
  const a2 = { agentId: 'a2', endpoint: 'ep-2', working: false, ownedBoardIds: ['b-detail'], lastBoardId: 'b-last' };

  const byWorking = resolveDispatchRouting({
    projectId: 'p1',
    items: [{ id: 'i1', sceneId: 'b-home', boardId: 'b-home' }],
    connectedAgents: [a1, a2],
    hostAdapter: adapter,
  });
  assert.equal(byWorking.ok, true);
  assert.equal(byWorking.agentId, 'a1');

  const byOwner = resolveDispatchRouting({
    projectId: 'p1',
    items: [{ id: 'i2', sceneId: 'b-persisted', boardId: 'b-persisted' }],
    connectedAgents: [a1, a2],
    boardOwners: { 'b-persisted': { agentId: 'a2' } },
    hostAdapter: adapter,
  });
  assert.equal(byOwner.ok, true);
  assert.equal(byOwner.agentId, 'a2');

  const byOwned = resolveDispatchRouting({
    projectId: 'p1',
    items: [{ id: 'i3', sceneId: 'b-detail', boardId: 'b-detail' }],
    connectedAgents: [a1, a2],
    hostAdapter: adapter,
  });
  assert.equal(byOwned.ok, true);
  assert.equal(byOwned.agentId, 'a2');

  const ambiguous = resolveDispatchRouting({
    projectId: 'p1',
    items: [{ id: 'i4', sceneId: 'b-unknown', boardId: 'b-unknown' }],
    connectedAgents: [a1, a2],
    hostAdapter: adapter,
  });
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, 'ambiguous');
});

test('createOrcaHostAdapter 非零退出携带 agent_unknown JSON 时归类为 definiteNotSent 且不泄露 Command failed', async t => {
  const { projectDir, profileDir } = await setupIsolatedDeliveryEnv(t);
  const sessionId = 'orca_session_id:99999999-aaaa-4bbb-8ccc-999999999999';
  const agentId = expectedOrcaAgentId(sessionId);
  let sendCalled = false;

  const hostAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') {
        throw Object.assign(
          new Error(`Command failed: orca agent show ${sessionId} --json`),
          {
            code: 1,
            stdout: JSON.stringify({
              ok: false,
              error: {
                code: 'agent_unknown',
                message: `No agent ${sessionId} on this Orca instance`,
              },
            }),
            stderr: '',
          },
        );
      }
      sendCalled = true;
      throw new Error('unexpected send');
    },
  });

  const preflight = await hostAdapter.inspectSession({ sessionId, environment: 'local' });
  assert.equal(preflight.ok, false);
  assert.equal(preflight.definiteNotSent, true);
  assert.equal(preflight.unconfirmed, false);
  assert.equal(preflight.reason, 'offline');
  assert.equal(preflight.message, '会话不在或已关闭，请重新选择 Agent');
  assert.equal(/Command failed/i.test(preflight.message), false);

  const notifyRes = await notifyChanges({
    projectDir,
    profileDir,
    hostAdapter,
    connectedAgents: [{ agentId, name: 'Missing Agent', sessionId, environment: 'local' }],
  });
  assert.equal(notifyRes.ok, false);
  assert.equal(notifyRes.deliveryState, 'failed_not_sent');
  assert.equal(notifyRes.reason, 'offline');
  assert.equal(notifyRes.message, '会话不在或已关闭，请重新选择 Agent');
  assert.equal(notifyRes.batch?.errorMessage, '会话不在或已关闭，请重新选择 Agent');
  assert.equal(sendCalled, false);
});

test('createOrcaHostAdapter 结构化 ok:false JSON（其他 error.code / message）安全提取且不含 Command failed', async () => {
  const sessionId = 'orca_session_id:88888888-aaaa-4bbb-8ccc-888888888888';

  const nonZeroOtherAdapter = createOrcaHostAdapter({
    execFileImpl: async () => {
      throw Object.assign(
        new Error(`Command failed: orca agent show ${sessionId} --json`),
        {
          code: 1,
          stdout: '',
          stderr: JSON.stringify({
            ok: false,
            error: {
              code: 'rate_limited',
              message: '请求过于频繁，请稍后再试',
            },
          }),
        },
      );
    },
  });

  const nonZeroRes = await nonZeroOtherAdapter.inspectSession({ sessionId, environment: 'local' });
  assert.equal(nonZeroRes.ok, false);
  assert.equal(nonZeroRes.definiteNotSent, true);
  assert.equal(nonZeroRes.reason, 'rate_limited');
  assert.equal(nonZeroRes.message, '请求过于频繁，请稍后再试');
  assert.equal(/Command failed/i.test(nonZeroRes.message), false);

  const zeroExitOkFalseAdapter = createOrcaHostAdapter({
    execFileImpl: async () => ({
      stdout: JSON.stringify({
        ok: false,
        error: {
          code: 'permission_denied',
          message: '无权访问该 Orca 会话',
        },
      }),
      stderr: '',
    }),
  });

  const zeroExitRes = await zeroExitOkFalseAdapter.inspectSession({ sessionId, environment: 'local' });
  assert.equal(zeroExitRes.ok, false);
  assert.equal(zeroExitRes.definiteNotSent, true);
  assert.equal(zeroExitRes.reason, 'permission_denied');
  assert.equal(zeroExitRes.message, '无权访问该 Orca 会话');
  assert.equal(/Command failed/i.test(zeroExitRes.message), false);
});

test('createOrcaHostAdapter 非 JSON 未知错误收敛为中文兜底提示，绝不透传 Command failed 命令行', async () => {
  const sessionId = 'orca_session_id:77777777-aaaa-4bbb-8ccc-777777777777';

  const preflightErrAdapter = createOrcaHostAdapter({
    execFileImpl: async () => {
      throw Object.assign(
        new Error(`Command failed: orca agent show ${sessionId} --json --environment local`),
        {
          code: 1,
          stdout: '',
          stderr: `Command failed: orca agent show ${sessionId} --json --environment local`,
        },
      );
    },
  });

  const preflightRes = await preflightErrAdapter.inspectSession({ sessionId, environment: 'local' });
  assert.equal(preflightRes.ok, false);
  assert.equal(preflightRes.definiteNotSent, true);
  assert.equal(preflightRes.reason, 'preflight_failed');
  assert.equal(preflightRes.message, '宿主会话预检失败，消息尚未发出');
  assert.equal(/Command failed/i.test(preflightRes.message), false);
  assert.equal(preflightRes.message.includes('orca agent show'), false);

  const sendErrAdapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      if (args[1] === 'show') {
        return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ paneId: 'p1' }] } }), stderr: '' };
      }
      throw Object.assign(
        new Error(`Command failed: orca agent send ${sessionId} "hello" --json\nECONNREFUSED 127.0.0.1`),
        { code: 1, stdout: '', stderr: 'ECONNREFUSED 127.0.0.1' },
      );
    },
  });

  const sendRes = await sendErrAdapter.send({ sessionId, text: 'hello', environment: 'local' });
  assert.equal(sendRes.ok, false);
  assert.equal(sendRes.definiteNotSent, false);
  assert.equal(sendRes.unconfirmed, true);
  assert.equal(sendRes.reason, 'delivery_unconfirmed');
  assert.equal(sendRes.message, '发送过程出现异常，暂无法确认是否已送达');
  assert.equal(/Command failed/i.test(sendRes.message), false);
  assert.equal(sendRes.message.includes('orca agent send'), false);
});

test('createOrcaHostAdapter 兼容 Orca 1.4.311 嵌套回执格式与旧格式，且光效在投递受理后即生效', async t => {
  const sessionId = 'orca_session_id:88888888-aaaa-4bbb-8ccc-888888888888';

  const receiptAdapter = createOrcaHostAdapter({
    execFileImpl: async () => ({
      stdout: JSON.stringify({
        ok: true,
        result: {
          status: 'accepted',
          receipt: { requestId: 'req-nested-receipt-1' },
        },
      }),
      stderr: '',
    }),
  });
  const receiptRes = await receiptAdapter.send({ sessionId, text: 'hi' });
  assert.equal(receiptRes.ok, true);
  assert.equal(receiptRes.accepted, true);
  assert.equal(receiptRes.requestId, 'req-nested-receipt-1');

  const mutationAdapter = createOrcaHostAdapter({
    execFileImpl: async () => ({
      stdout: JSON.stringify({
        ok: true,
        result: {
          mutation: { requestId: 'req-nested-mutation-2' },
        },
      }),
      stderr: '',
    }),
  });
  const mutationRes = await mutationAdapter.send({ sessionId, text: 'hi' });
  assert.equal(mutationRes.ok, true);
  assert.equal(mutationRes.requestId, 'req-nested-mutation-2');

  const legacyAdapter = createOrcaHostAdapter({
    execFileImpl: async () => ({
      stdout: JSON.stringify({ ok: true, id: 'req-legacy-top-3' }),
      stderr: '',
    }),
  });
  const legacyRes = await legacyAdapter.send({ sessionId, text: 'hi' });
  assert.equal(legacyRes.ok, true);
  assert.equal(legacyRes.requestId, 'req-legacy-top-3');

  // 1) 嵌套回执端到端 notifyChanges -> notified + thinking 光效
  const env1 = await setupIsolatedDeliveryEnv(t);
  const presence1 = createPresenceHub();
  const agentId = expectedOrcaAgentId(sessionId);
  await writeFile(path.join(env1.profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: env1.projectId,
    name: 'Nested Receipt Test',
    agentBindings: {
      defaultAgent: { agentId, host: 'orca', sessionId, label: 'Poster Agent' },
    },
  }, null, 2));

  const delivered = await notifyChanges({
    projectDir: env1.projectDir,
    profileDir: env1.profileDir,
    presenceHub: presence1,
    hostAdapter: createOrcaHostAdapter({
      execFileImpl: async (_bin, args) => {
        if (args[1] === 'show') {
          return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ paneId: 'p1' }] } }), stderr: '' };
        }
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { status: 'accepted', receipt: { requestId: 'req-e2e-receipt-1' } },
          }),
          stderr: '',
        };
      },
    }),
  });
  assert.equal(delivered.ok, true);
  assert.equal(delivered.batch.status, 'notified');
  assert.equal(delivered.batch.hasHostReceipt, true);
  assert.equal(presence1.snapshot().agents[0]?.action, 'thinking');

  // 2) 仅返回 status: accepted 但缺失 requestId 时，仍先挂上 thinking 光效
  const env2 = await setupIsolatedDeliveryEnv(t);
  const presence2 = createPresenceHub();
  await writeFile(path.join(env2.profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: env2.projectId,
    name: 'Accepted Without Receipt Test',
    agentBindings: {
      defaultAgent: { agentId, host: 'orca', sessionId, label: 'Poster Agent' },
    },
  }, null, 2));

  const acceptedNoReceipt = await notifyChanges({
    projectDir: env2.projectDir,
    profileDir: env2.profileDir,
    presenceHub: presence2,
    hostAdapter: createOrcaHostAdapter({
      execFileImpl: async (_bin, args) => {
        if (args[1] === 'show') {
          return { stdout: JSON.stringify({ ok: true, result: { kind: 'chat', places: [{ paneId: 'p1' }] } }), stderr: '' };
        }
        return {
          stdout: JSON.stringify({ ok: true, result: { status: 'accepted' } }),
          stderr: '',
        };
      },
    }),
  });
  assert.equal(acceptedNoReceipt.batch.status, 'unconfirmed');
  assert.equal(presence2.snapshot().agents[0]?.action, 'thinking');
});

test('#105 阶段2：连续多批派单只发 1 条唤醒、空闲且仍有队列时补发 1 条合并人话提醒', async t => {
  const sessionId = 'orca_session_id:99999999-aaaa-4bbb-8ccc-999999999999';
  const agentId = expectedOrcaAgentId(sessionId);
  const env = await setupIsolatedDeliveryEnv(t);
  await writeFile(path.join(env.projectDir, 'canvas', 'annotations.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    items: [
      { id: 'a1', scene: 'scene-main', point: { x: 0.1, y: 0.1 }, text: '把主按钮改成圆角', author: 'R', createdAt: '2026-12-16T01:00:00.000Z', status: 'open' },
      { id: 'a2', scene: 'scene-main', point: { x: 0.2, y: 0.2 }, text: '把副标题字号调小', author: 'R', createdAt: '2026-12-16T01:01:00.000Z', status: 'open' },
      { id: 'a3', scene: 'scene-main', point: { x: 0.3, y: 0.3 }, text: '卡片阴影再柔和一点', author: 'R', createdAt: '2026-12-16T01:02:00.000Z', status: 'open' },
      { id: 'a4', scene: 'scene-main', point: { x: 0.4, y: 0.4 }, text: '底部留白增加 16px', author: 'R', createdAt: '2026-12-16T01:03:00.000Z', status: 'open' },
    ],
  }, null, 2));
  await writeFile(path.join(env.profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: env.projectId,
    name: '队列合并测试商城',
    agentBindings: {
      defaultAgent: { agentId, host: 'orca', sessionId, label: 'Poster Agent' },
    },
  }, null, 2));

  let agentStatus = 'running';
  const sends = [];
  const hostAdapter = {
    name: 'orca',
    async inspectSession() {
      return { ok: true, verified: true, data: { kind: 'chat', status: agentStatus, places: [{ paneId: 'p1' }] } };
    },
    async send({ text }) {
      sends.push(text);
      return { ok: true, accepted: true, requestId: `req-q-${sends.length}` };
    },
  };

  // 1) 发出第 1 批 -> 发送第 1 条唤醒，且为自然中文人话（不含 batchId/agentId/payloadHash/changes.json）
  const r1 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { itemIds: ['comment:a1'] },
    hostAdapter,
  });
  assert.equal(r1.ok, true);
  assert.equal(sends.length, 1);
  assert.match(sends[0], /把主按钮改成圆角/);
  assert.match(sends[0], /miyoo_get_changes/);
  assert.equal(sends[0].includes(r1.batchId), false);
  assert.equal(sends[0].includes(agentId), false);
  assert.equal(sends[0].includes('payloadHash'), false);
  assert.equal(sends[0].includes('canvas/changes.json'), false);

  // 模拟 Agent 已读走第 1 批但未 ack
  await agentGetChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    trustedCaller: { agentId, sessionId },
    batchId: r1.batchId,
  });

  // 2) 连续发出第 2 批、第 3 批（Agent 仍处于 running，未接单）-> 只入队列不重复唤醒
  const r2 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { itemIds: ['comment:a2'] },
    hostAdapter,
  });
  assert.equal(r2.queued, true);
  assert.equal(r2.wakeupSkipped, true);
  assert.equal(sends.length, 1);

  const r3 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { itemIds: ['comment:a3'] },
    hostAdapter,
  });
  assert.equal(r3.merged, true);
  assert.equal(r3.wakeupSkipped, true);
  assert.equal(sends.length, 1, '连续多批派单只应发送 1 条唤醒');

  // 3) 当目标 Agent 空闲（status: done）且仍有待领取队列时，再派第 4 批应补发 1 条合并提醒，且最多列 3 条 + 「等 4 处」
  agentStatus = 'done';
  const r4 = await notifyChanges({
    projectDir: env.projectDir,
    profileDir: env.profileDir,
    body: { itemIds: ['comment:a4'] },
    hostAdapter,
  });
  assert.equal(r4.ok, true);
  assert.equal(sends.length, 2, 'Agent 空闲且有队列时应补发 1 条合并提醒');
  assert.match(sends[1], /等 4 处修改/);
});

test('#105 阶段3：卡单双出口（手动标记已处理 + 无人接单超时自动解锁）与 MCP 能力检查', async t => {
  const sessionId = 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const agentId = expectedOrcaAgentId(sessionId);

  // 1) 能力检查：目标会话未挂载 miyoo MCP 时拒绝发送，不盲目发出导致卡死
  const envCap = await setupIsolatedDeliveryEnv(t);
  await writeFile(path.join(envCap.profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: envCap.projectId,
    name: 'Capability Check Test',
    agentBindings: {
      defaultAgent: { agentId, host: 'orca', sessionId, label: 'No-MCP Agent' },
    },
  }, null, 2));
  let sendCount = 0;
  const capRes = await notifyChanges({
    projectDir: envCap.projectDir,
    profileDir: envCap.profileDir,
    hostAdapter: createOrcaHostAdapter({
      execFileImpl: async (_bin, args) => {
        if (args[1] === 'show') {
          return {
            stdout: JSON.stringify({ ok: true, result: { kind: 'chat', hasMiyooMcp: false, places: [{ paneId: 'p1' }] } }),
            stderr: '',
          };
        }
        sendCount += 1;
        return { stdout: '{}', stderr: '' };
      },
    }),
  });
  assert.equal(capRes.ok, false);
  assert.equal(capRes.statusCode, 422);
  assert.equal(capRes.batch.errorReason, 'mcp_unavailable');
  assert.match(capRes.batch.errorMessage, /MiYoo 画板工具/);
  assert.equal(sendCount, 0, 'MCP 不可用时不得调用 send');

  // 2) 手动「标记已处理」：notified 条目直接转入 done（待验收）并完结对应批次
  const envManual = await setupIsolatedDeliveryEnv(t);
  const presenceManual = createPresenceHub();
  await writeFile(path.join(envManual.profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: envManual.projectId,
    name: 'Manual Mark Handled Test',
    agentBindings: {
      defaultAgent: { agentId, host: 'orca', sessionId, label: 'Poster Agent' },
    },
  }, null, 2));
  const delivered = await notifyChanges({
    projectDir: envManual.projectDir,
    profileDir: envManual.profileDir,
    presenceHub: presenceManual,
    hostAdapter: {
      name: 'orca',
      async inspectSession() { return { ok: true, verified: true }; },
      async send() { return { ok: true, accepted: true, requestId: 'req-manual-1' }; },
    },
  });
  assert.equal(delivered.batch.status, 'notified');
  const marked = await markChangeItemsHandled({
    projectDir: envManual.projectDir,
    profileDir: envManual.profileDir,
    body: { itemIds: ['comment:ann-1'] },
    presenceHub: presenceManual,
  });
  assert.deepEqual(marked.markedIds, ['comment:ann-1']);
  assert.equal(marked.data.items[0].status, 'done');
  assert.equal(marked.data.batches[0].status, 'done');
  assert.equal(presenceManual.snapshot().agents.length, 0);

  // 3) 无人接单超时自动解锁：超过 unackedTimeoutMs 自动将 notified 恢复为 pending 并返回中文提示
  const envTimeout = await setupIsolatedDeliveryEnv(t);
  await writeFile(path.join(envTimeout.profileDir, 'profile.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    id: envTimeout.projectId,
    name: 'Timeout Unlock Test',
    agentBindings: {
      defaultAgent: { agentId, host: 'orca', sessionId, label: 'Poster Agent' },
    },
  }, null, 2));
  const tSent = '2026-12-16T01:00:00.000Z';
  const tExpired = '2026-12-16T01:15:00.000Z';
  await notifyChanges({
    projectDir: envTimeout.projectDir,
    profileDir: envTimeout.profileDir,
    now: tSent,
    hostAdapter: {
      name: 'orca',
      async inspectSession() { return { ok: true, verified: true }; },
      async send() { return { ok: true, accepted: true, requestId: 'req-timeout-1' }; },
    },
  });
  const loaded = await loadChangeSheet({
    projectDir: envTimeout.projectDir,
    profileDir: envTimeout.profileDir,
    now: tExpired,
    unackedTimeoutMs: 10 * 60 * 1000,
  });
  assert.ok(loaded.autoUnlockedNotice);
  assert.match(loaded.autoUnlockedNotice, /超时无人接单，已自动解锁/);
  assert.equal(loaded.data.items[0].status, 'pending');
  assert.equal(loaded.data.items[0].activeBatchId, null);
  assert.equal(loaded.data.batches[0].status, 'superseded');
  assert.equal(loaded.data.batches[0].errorReason, 'unacked_timeout');
});
