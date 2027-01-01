// @ts-check
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { setBotSelection } from '../src/domains/agents-host/agent-sessions.mjs';
import {
  clearBotToolsMemo,
  handleAcceptanceVerified,
  readBotLifecycleState,
} from '../src/domains/agents-host/bot-lifecycle.mjs';
import {
  evaluateBatchDeliveryPlan,
  resolveEffectiveDeliveryMode,
  validateNotifyRequestBody,
} from '../src/domains/changes/changes-delivery-planner.mjs';
import {
  agentAckChanges,
  agentReportChanges,
  loadChangeSheet,
  mutateChangeSheetDrafts,
  notifyChanges,
  verifyChangeItems,
} from '../src/domains/changes/changes.mjs';
import { normalizeBotDescriptor } from '../src/domains/agents-host/host-bots.mjs';
import { createOrcaHostAdapter, resolveHostAdapter } from '../src/domains/agents-host/host-wakeup.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';

const execFileAsync = promisify(execFile);

async function createTempProject(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-issue-301-'));
  const miyooHome = path.join(root, 'miyoo-home');
  const projectDir = path.join(root, 'project');
  const descDir = path.join(projectDir, 'canvas');
  await mkdir(descDir, { recursive: true });
  const projectId = projectIdFor(await realpath(projectDir));
  const profileDir = path.join(miyooHome, 'projects', projectId);
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({ schema: 'miyoo/0', id: projectId, name: 'Demo 301' }));
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    projectId,
    scenes: [
      { id: 'scene-main', title: '主画板', source: { path: '/', service: 'web' } },
      { id: 'scene-pv-a', title: '预览A', 'x-preview': 'pv-checkout', source: { path: '/a', service: 'web' } },
      { id: 'scene-pv-b', title: '预览B', 'x-preview': 'pv-checkout', source: { path: '/b', service: 'web' } },
    ],
  }));
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({ schema: 'miyoo/0', projectId, items: [] }));
  await writeFile(path.join(projectDir, 'app.js'), 'export const v = 1;\n');
  await execFileAsync('git', ['init'], { cwd: projectDir });
  await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: projectDir });
  await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: projectDir });
  await execFileAsync('git', ['add', '.'], { cwd: projectDir });
  await execFileAsync('git', ['commit', '-m', 'init'], { cwd: projectDir });
  t.after(async () => {
    clearBotToolsMemo();
    await rm(root, { recursive: true, force: true });
  });
  return { projectDir, descDir, profileDir, projectId };
}

function createCustomAdapter(bots) {
  const calls = { ensureBotTools: [], sendToBot: [], notifyAcceptance: [] };
  return {
    name: 'custom-adapter',
    defaultHost: 'custom-adapter',
    calls,
    supportsHost: host => host === 'custom-adapter',
    listBots: async () => ({ ok: true, bots }),
    ensureBotTools: async params => {
      calls.ensureBotTools.push(params);
      return { ok: true, supported: true, ensured: true, added: true, alreadyPresent: false };
    },
    sendToBot: async params => {
      calls.sendToBot.push(params);
      return { ok: true, accepted: true, status: 'accepted', mode: params.mode ?? 'enqueue', requestId: `req-${calls.sendToBot.length}` };
    },
    notifyAcceptance: async params => {
      calls.notifyAcceptance.push(params);
      return { ok: true, supported: true, notified: true, conflict: false };
    },
  };
}

test('#301: 主工作区零通知、重复/allowPending零通知、隔离预览全量栅栏与 settledScopes 幂等', async t => {
  const { projectDir, profileDir, projectId } = await createTempProject(t);
  const bot = { id: 'bot-301', host: 'custom-adapter', name: 'Lead Bot', avatarUrl: null, description: 'test', status: 'available', targetAddress: 'custom:room:301' };
  await setBotSelection({ projectDir, profileDir, projectId, selection: { host: 'custom-adapter', kind: 'bot', botId: bot.id, targetAddress: bot.targetAddress } });
  const adapter = createCustomAdapter([bot]);

  // 1) 主工作区批次包含 2 条修改项：验第 1 条不提前删 checkpoint，验完第 2 条静默回收 ref，全程 0 通知
  const md1 = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag: null, body: { op: 'upsertStyle', projectId, sceneId: 'scene-main', sceneTitle: '主画板', selector: '.a', changes: [{ prop: 'color', label: '色', before: '#000', after: '#111' }] } });
  const md2 = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag: md1.etag, body: { op: 'upsertStyle', projectId, sceneId: 'scene-main', sceneTitle: '主画板', selector: '.b', changes: [{ prop: 'color', label: '色', before: '#000', after: '#222' }] } });
  const mainIds = md2.data.items.map(i => i.id);
  const mn = await notifyChanges({ projectDir, profileDir, body: { projectId, itemIds: mainIds }, hostAdapter: adapter });
  await agentAckChanges({ projectDir, profileDir, agentId: mn.batch.agentId, trustedCaller: { agentId: mn.batch.agentId }, hostAdapter: adapter, batchId: mn.batchId, payloadHash: mn.batch.payloadHash });
  await agentReportChanges({ projectDir, profileDir, agentId: mn.batch.agentId, trustedCaller: { agentId: mn.batch.agentId }, hostAdapter: adapter, batchId: mn.batchId, results: mainIds.map(id => ({ id, revision: 1, summary: 'done' })) });
  const ms = await loadChangeSheet({ projectDir, profileDir, hostAdapter: adapter });
  const vm1 = await verifyChangeItems({ projectDir, profileDir, expectedEtag: ms.etag, body: { projectId, itemIds: [mainIds[0]] }, hostAdapter: adapter });
  assert.equal(adapter.calls.notifyAcceptance.length, 0);
  assert.ok((await readBotLifecycleState({ projectDir, profileDir, projectId })).checkpoints[mn.batchId]);
  const vm2 = await verifyChangeItems({ projectDir, profileDir, expectedEtag: vm1.etag, body: { projectId, itemIds: [mainIds[1]] }, hostAdapter: adapter });
  assert.equal(adapter.calls.notifyAcceptance.length, 0);
  assert.equal((await readBotLifecycleState({ projectDir, profileDir, projectId })).checkpoints[mn.batchId], undefined);

  // 2) 已 VERIFIED 条目重复验证 -> 0 通知
  const vRepeat = await verifyChangeItems({ projectDir, profileDir, expectedEtag: vm2.etag, body: { projectId, itemIds: [mainIds[0]] }, hostAdapter: adapter });
  assert.equal(adapter.calls.notifyAcceptance.length, 0);

  // 3) allowPending: true 手动跳过草稿 -> 0 通知
  const dSkip = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag: vRepeat.etag, body: { op: 'upsertStyle', projectId, sceneId: 'scene-pv-a', sceneTitle: '预览A', selector: '.skip', changes: [{ prop: 'margin', label: '间距', before: '0', after: '4px' }] } });
  const skipId = dSkip.data.items.find(i => i.selector === '.skip').id;
  const vSkip = await verifyChangeItems({ projectDir, profileDir, expectedEtag: dSkip.etag, body: { projectId, itemIds: [skipId], allowPending: true }, hostAdapter: adapter });
  assert.equal(adapter.calls.notifyAcceptance.length, 0);

  // 4) 跨画板同隔离预览 pv-checkout：未全量验完栅栏拦截且保留 checkpoint，全量验完仅发 1 次并落盘 settledScopes
  const pd1 = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag: vSkip.etag, body: { op: 'upsertStyle', projectId, sceneId: 'scene-pv-a', sceneTitle: '预览A', selector: '.p1', changes: [{ prop: 'color', label: '色', before: '#000', after: '#333' }] } });
  const pd2 = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag: pd1.etag, body: { op: 'upsertStyle', projectId, sceneId: 'scene-pv-b', sceneTitle: '预览B', selector: '.p2', changes: [{ prop: 'color', label: '色', before: '#000', after: '#444' }] } });
  const p1 = pd2.data.items.find(i => i.selector === '.p1').id;
  const p2 = pd2.data.items.find(i => i.selector === '.p2').id;
  const pn = await notifyChanges({ projectDir, profileDir, body: { projectId, itemIds: [p1, p2] }, hostAdapter: adapter });
  await agentAckChanges({ projectDir, profileDir, agentId: pn.batch.agentId, trustedCaller: { agentId: pn.batch.agentId }, hostAdapter: adapter, batchId: pn.batchId, payloadHash: pn.batch.payloadHash });
  await agentReportChanges({ projectDir, profileDir, agentId: pn.batch.agentId, trustedCaller: { agentId: pn.batch.agentId }, hostAdapter: adapter, batchId: pn.batchId, results: [{ id: p1, revision: 1, summary: 'p1' }, { id: p2, revision: 1, summary: 'p2' }] });
  const ps = await loadChangeSheet({ projectDir, profileDir, hostAdapter: adapter });
  const vp1 = await verifyChangeItems({ projectDir, profileDir, expectedEtag: ps.etag, body: { projectId, itemIds: [p1] }, hostAdapter: adapter });
  assert.equal(adapter.calls.notifyAcceptance.length, 0);
  assert.ok((await readBotLifecycleState({ projectDir, profileDir, projectId })).checkpoints[pn.batchId]);
  const vp2 = await verifyChangeItems({ projectDir, profileDir, expectedEtag: vp1.etag, body: { projectId, itemIds: [p2] }, hostAdapter: adapter });
  assert.equal(adapter.calls.notifyAcceptance.length, 1);
  assert.equal(adapter.calls.notifyAcceptance[0].previewId, 'pv-checkout');
  assert.deepEqual([...adapter.calls.notifyAcceptance[0].itemIds].sort(), [p1, p2].sort());
  const stSettled = await readBotLifecycleState({ projectDir, profileDir, projectId });
  assert.ok(stSettled.settledScopes[`custom-adapter:${bot.id}:pv-checkout`]);
  assert.equal(stSettled.checkpoints[pn.batchId], undefined);

  // 5) settledScopes 幂等：重复触发 handleAcceptanceVerified 0 次补发
  const dup = await handleAcceptanceVerified({
    projectDir, profileDir, projectId,
    verifiedItems: [{ id: p2, sceneId: 'scene-pv-b', previewId: 'pv-checkout', activeBatchId: pn.batchId }],
    allItems: vp2.data.items, batches: vp2.data.batches,
    deliveries: { [pn.batchId]: { kind: 'bot', host: 'custom-adapter', botId: bot.id, targetAddress: bot.targetAddress } },
    hostAdapter: adapter,
  });
  assert.equal(dup.notifications.length, 0);
  assert.equal(adapter.calls.notifyAcceptance.length, 1);

  // 6) workers 模式 Bot 在前一批未 ack 时再次派单：不被 queueOnly 静默吞单，以 steer 投递
  const workerBot = { ...bot, id: 'bot-worker-301', codeWork: 'workers', targetAddress: 'custom:room:w301' };
  const workerAdapter = createCustomAdapter([workerBot]);
  const wd1 = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag: vp2.etag, body: { op: 'upsertStyle', projectId, sceneId: 'scene-main', sceneTitle: '主画板', selector: '.w1', changes: [{ prop: 'color', label: '色', before: '#000', after: '#555' }] } });
  const wd2 = await mutateChangeSheetDrafts({ projectDir, profileDir, expectedEtag: wd1.etag, body: { op: 'upsertStyle', projectId, sceneId: 'scene-main', sceneTitle: '主画板', selector: '.w2', changes: [{ prop: 'color', label: '色', before: '#000', after: '#666' }] } });
  const w1 = wd2.data.items.find(i => i.selector === '.w1').id;
  const w2 = wd2.data.items.find(i => i.selector === '.w2').id;
  await notifyChanges({ projectDir, profileDir, body: { projectId, itemIds: [w1], targetBotId: workerBot.id }, hostAdapter: workerAdapter });
  const wn2 = await notifyChanges({ projectDir, profileDir, body: { projectId, itemIds: [w2], targetBotId: workerBot.id }, hostAdapter: workerAdapter });
  assert.equal(wn2.ok, true);
  assert.equal(wn2.queued, undefined);
  assert.equal(workerAdapter.calls.sendToBot.length, 2);
  assert.equal(workerAdapter.calls.sendToBot[0].mode, 'steer');
  assert.equal(workerAdapter.calls.sendToBot[1].mode, 'steer');
});

test('#301: codeWork 透出、inspectTarget Bot 真预检(含短缓存/离线失效)与 deliveryMode 四通道策略', async () => {
  assert.equal(normalizeBotDescriptor({ id: 'b1', host: 'orca', name: 'W', choices: { codeWork: 'workers' }, targetAddress: 'bot:W' }).codeWork, 'workers');
  assert.equal(normalizeBotDescriptor({ id: 'b2', host: 'orca', name: 'I', choices: { codeWork: ['', 'Users', 'evil', 'x'].join('/') }, targetAddress: 'bot:I' }).codeWork, 'inline');
  assert.equal(normalizeBotDescriptor({ id: 'b3', host: 'orca', name: 'D', targetAddress: 'bot:D' }).codeWork, 'inline');

  const cliCalls = [];
  let chatSeq = 1;
  let showStatus = 'idle';
  let sendFailOffline = false;
  const adapter = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      cliCalls.push(args);
      if (args[0] === 'bot' && args[1] === 'list') return { stdout: JSON.stringify({ ok: true, result: { bots: [{ id: 'w1', name: 'WorkerLead', choices: { codeWork: 'workers' } }] } }) };
      if (args[0] === 'bot' && args[1] === 'chats') return { stdout: JSON.stringify({ ok: true, result: { chats: [{ id: `home-${chatSeq}`, home: true, homeOf: 'owner', closed: false }] } }) };
      if (args[0] === 'agent' && args[1] === 'show') return { stdout: JSON.stringify({ ok: true, result: { id: args[2], status: showStatus } }) };
      if (args[0] === 'agent' && args[1] === 'send') {
        if (sendFailOffline) throw Object.assign(new Error('offline'), { code: 1, stdout: JSON.stringify({ ok: false, error: { code: 'agent_not_found', message: 'not found' } }) });
        return { stdout: JSON.stringify({ ok: true, result: { requestId: 'req-1', status: 'accepted' } }) };
      }
      return { stdout: JSON.stringify({ ok: true }) };
    },
  });

  assert.equal((await adapter.listBots()).bots[0].codeWork, 'workers');
  const botRouting = { kind: 'bot', host: 'orca', botId: 'w1', targetAddress: 'bot:WorkerLead', environment: 'local' };
  const insp1 = await adapter.inspectTarget(botRouting);
  assert.equal(insp1.ok, true);
  assert.equal(insp1.verified, true);
  assert.equal(insp1.sessionId, 'orca_session_id:home-1');
  assert.equal(insp1.data.status, 'idle');

  showStatus = 'working';
  assert.equal((await adapter.inspectTarget(botRouting)).data.status, 'working');
  assert.equal(cliCalls.filter(c => c[0] === 'bot' && c[1] === 'chats').length, 1);

  sendFailOffline = true;
  chatSeq = 2;
  assert.equal((await adapter.sendToBot({ botId: 'w1', targetAddress: 'bot:WorkerLead', text: 'hi' })).ok, false);
  assert.equal((await adapter.inspectTarget(botRouting)).sessionId, 'orca_session_id:home-2');
  assert.equal(cliCalls.filter(c => c[0] === 'bot' && c[1] === 'chats').length, 2);

  sendFailOffline = false;
  await adapter.notifyAcceptance({ bot: { id: 'w1', name: 'WorkerLead', targetAddress: 'bot:WorkerLead' }, projectId: 'p1', isolatedWorktree: 'feat/wt-1', itemIds: ['i1'] });
  assert.equal(cliCalls.at(-1).includes('--now'), false);
  assert.equal(cliCalls.at(-1).some(a => String(a).includes('feat/wt-1')), true);

  const reject = (_s, code, msg) => { throw Object.assign(new Error(msg), { code }); };
  validateNotifyRequestBody({ itemIds: ['i1'], deliveryMode: 'steer', targetBotId: 'w1' }, { assertNoForbiddenCanvasFields: () => {}, projectIdPattern: /^[a-z0-9-]+$/, sceneIdPattern: /^[a-z0-9-]+$/, reject });
  assert.throws(() => validateNotifyRequestBody({ itemIds: ['i1'], deliveryMode: 'urgent' }, { assertNoForbiddenCanvasFields: () => {}, projectIdPattern: /^[a-z0-9-]+$/, sceneIdPattern: /^[a-z0-9-]+$/, reject }));

  assert.equal(resolveEffectiveDeliveryMode({ explicitDeliveryMode: 'enqueue', routing: { kind: 'bot', codeWork: 'workers' } }).mode, 'enqueue');
  assert.equal(resolveEffectiveDeliveryMode({ explicitDeliveryMode: 'steer', routing: { kind: 'session' } }).mode, 'steer');
  assert.equal(resolveEffectiveDeliveryMode({ deliverable: [{ status: 'notified' }], routing: { kind: 'session' } }).mode, 'steer');
  assert.equal(resolveEffectiveDeliveryMode({ deliverable: [{ status: 'acked' }], routing: { kind: 'bot', codeWork: 'inline' } }).mode, 'steer');
  assert.equal(resolveEffectiveDeliveryMode({ deliverable: [{ status: 'done', hasUnverifiedFollowUp: true, activeBatchId: 'b1' }], batches: [{ batchId: 'b1', status: 'acked' }], routing: { kind: 'session' } }).mode, 'steer');
  assert.equal(resolveEffectiveDeliveryMode({ deliverable: [{ status: 'pending' }], routing: { kind: 'bot', codeWork: 'workers' } }).mode, 'steer');
  assert.equal(resolveEffectiveDeliveryMode({ deliverable: [{ status: 'pending' }], routing: { kind: 'bot', codeWork: 'inline' } }).mode, 'enqueue');
  assert.equal(resolveEffectiveDeliveryMode({ deliverable: [{ status: 'pending' }], routing: { kind: 'session' } }).mode, 'enqueue');

  const planSteer = evaluateBatchDeliveryPlan({
    synced: { batches: [{ batchId: 'b-active', agentId: 'bot:orca:w1', status: 'acked', hasHostReceipt: true, dispatchOptions: { host: 'orca' } }] },
    routing: { agentId: 'bot:orca:w1', host: 'orca', kind: 'bot', mode: 'steer', now: true, targetAddress: 'bot:WorkerLead' },
    adapter: resolveHostAdapter(adapter), isDirect: false, serviceId: null, profileDir: null, latestDeliveries: {}, projectId: 'p1',
    readBatchTimestamps: new Set(), readBatchKey: (p, b) => `${p}:${b}`,
    preflightCache: new Map([['bot:WorkerLead:', { ok: true, data: { status: 'working' } }]]),
    nowMs: 1000, mergeMaxAgeMs: 60_000, reminderThrottleMs: 60_000, BATCH_STATUS: { ACKED: 'acked', NOTIFIED: 'notified' },
  });
  assert.equal(planSteer.routing.now, true);
  assert.equal(planSteer.mergeCandidate, null);
});
