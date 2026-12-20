import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validate, validateDocument } from '../src/index.mjs';

test('[隔离] changes schema 校验项目修改单、可空日期与项目隔离', async () => {
  const valid = {
    schema: 'miyoo/0',
    projectId: 'shop-1234abcd',
    selectedItemId: null,
    items: [
      {
        id: 'style:home::.btn::color',
        kind: 'style',
        projectId: 'shop-1234abcd',
        sceneId: 'home',
        serviceId: 'web',
        prop: 'color',
        label: '文字颜色',
        before: '#111111',
        after: '#2563eb',
        token: null,
        note: '加深对比度',
        status: 'pending',
        revision: 1,
        deliveredRevision: 0,
        pendingDeliveredRevision: null,
        deliveredReplyCount: 0,
        hasUnverifiedFollowUp: false,
        activeBatchId: null,
        handledBy: null,
        agentSummary: '',
        createdAt: '2026-12-11T10:00:00.000Z',
        updatedAt: '2026-12-11T10:00:00.000Z',
        verifiedAt: null,
        verifiedBy: null,
      },
    ],
    batches: [
      {
        batchId: 'batch-1',
        projectId: 'shop-1234abcd',
        agentId: 'agent-web',
        serviceId: 'web',
        sceneIds: ['home'],
        status: 'notified',
        payloadHash: 'a'.repeat(64),
        deliveryState: 'notified',
        errorReason: null,
        errorMessage: null,
        hasHostReceipt: true,
        frozenAt: '2026-12-11T10:05:00.000Z',
        updatedAt: '2026-12-11T10:05:00.000Z',
        ackedAt: null,
        reportedAt: null,
        frozenItems: [
          {
            id: 'style:home::.btn::color',
            kind: 'style',
            revision: 1,
            sceneId: 'home',
            prop: 'color',
            before: '#111111',
            after: '#2563eb',
          },
        ],
      },
    ],
  };

  assert.deepEqual(validateDocument('changes', valid), []);
  const crossIssues = await validate({
    canvas: { schema: 'miyoo/0', scenes: [{ id: 'home', source: { kind: 'placeholder' } }] },
    changes: valid,
  });
  assert.deepEqual(crossIssues.filter(item => item.level === 'error'), []);

  const badProject = structuredClone(valid);
  badProject.items[0].projectId = 'other-9999abcd';
  const badIssues = await validate({
    canvas: { schema: 'miyoo/0', scenes: [{ id: 'home', source: { kind: 'placeholder' } }] },
    changes: badProject,
  });
  assert.ok(badIssues.some(item => item.code === 'PROJECT_ID_MISMATCH' && item.level === 'error'));
});

test('[业务] changes schema 校验 anchorState、removedFromSource、sending/superseded 状态与派发选项', () => {
  const doc = {
    schema: 'miyoo/0',
    projectId: 'shop-1234abcd',
    selectedItemId: null,
    items: [
      {
        id: 'comment:c1',
        kind: 'comment',
        projectId: 'shop-1234abcd',
        sceneId: 'home',
        serviceId: 'web',
        annotationId: 'c1',
        anchorState: 'orphaned',
        removedFromSource: false,
        textSnapshot: '原评论快照',
        note: '',
        status: 'pending',
        revision: 1,
        deliveredRevision: 0,
        pendingDeliveredRevision: null,
        deliveredReplyCount: 0,
        hasUnverifiedFollowUp: false,
        activeBatchId: null,
        handledBy: null,
        agentSummary: '',
        createdAt: '2026-12-11T10:00:00.000Z',
        updatedAt: '2026-12-11T10:00:00.000Z',
        verifiedAt: null,
        verifiedBy: null,
      },
      {
        id: 'style:home::.btn::color',
        kind: 'style',
        projectId: 'shop-1234abcd',
        sceneId: 'home',
        serviceId: 'web',
        prop: 'color',
        anchorState: 'removed',
        removedFromSource: true,
        status: 'verified',
        revision: 1,
        deliveredRevision: 1,
        pendingDeliveredRevision: 1,
        deliveredReplyCount: 0,
        hasUnverifiedFollowUp: false,
        activeBatchId: null,
        handledBy: 'agent-web',
        agentSummary: 'done',
        createdAt: '2026-12-11T10:00:00.000Z',
        updatedAt: '2026-12-11T10:10:00.000Z',
        verifiedAt: '2026-12-11T10:12:00.000Z',
        verifiedBy: 'reviewer',
      },
    ],
    batches: [
      {
        batchId: 'batch-sending',
        projectId: 'shop-1234abcd',
        agentId: 'agent-web',
        serviceId: 'web',
        sceneIds: ['home'],
        status: 'sending',
        payloadHash: 'a'.repeat(64),
        textHash: 'b'.repeat(64),
        deliveryState: 'sending',
        dispatchOptions: {
          host: 'orca',
          environment: 'local',
          now: false,
        },
        ownerInstanceId: 'srv-1234',
        ownerPid: 12345,
        leaseExpiresAt: '2026-12-11T10:06:00.000Z',
        sendingAt: '2026-12-11T10:05:00.000Z',
        hasHostReceipt: false,
        frozenAt: '2026-12-11T10:05:00.000Z',
        updatedAt: '2026-12-11T10:05:00.000Z',
        ackedAt: null,
        reportedAt: null,
        supersededAt: null,
        frozenItems: [
          {
            id: 'comment:c1',
            kind: 'comment',
            revision: 1,
            sceneId: 'home',
            annotationId: 'c1',
          },
        ],
      },
      {
        batchId: 'batch-superseded',
        projectId: 'shop-1234abcd',
        agentId: 'agent-web',
        serviceId: 'web',
        sceneIds: ['home'],
        status: 'superseded',
        payloadHash: 'c'.repeat(64),
        textHash: 'd'.repeat(64),
        deliveryState: 'superseded',
        hasHostReceipt: false,
        frozenAt: '2026-12-11T10:00:00.000Z',
        updatedAt: '2026-12-11T10:04:00.000Z',
        supersededAt: '2026-12-11T10:04:00.000Z',
        frozenItems: [
          {
            id: 'comment:c1',
            kind: 'comment',
            revision: 1,
            sceneId: 'home',
            annotationId: 'c1',
          },
        ],
      },
    ],
  };

  assert.deepEqual(validateDocument('changes', doc), []);

  const badAnchor = structuredClone(doc);
  badAnchor.items[0].anchorState = 'invalid_state';
  const anchorIssues = validateDocument('changes', badAnchor);
  assert.ok(anchorIssues.some(item => item.level === 'error' && item.path.includes('anchorState')));

  const badBatchStatus = structuredClone(doc);
  badBatchStatus.batches[0].status = 'unknown_batch_status';
  const statusIssues = validateDocument('changes', badBatchStatus);
  assert.ok(statusIssues.some(item => item.level === 'error' && item.path.includes('status')));

  const missingAnchorDoc = structuredClone(doc);
  missingAnchorDoc.items[0].anchorState = 'missing';
  assert.deepEqual(validateDocument('changes', missingAnchorDoc), []);
});

test('[业务] profile schema 校验正式 agentBindings 字段、禁止并存冲突及命令/地址/凭证字段', async () => {
  const validProfile = {
    schema: 'miyoo/0',
    id: 'shop-1234abcd',
    services: [{ id: 'web', origin: 'http://127.0.0.1:4173' }],
    agentBindings: {
      projectId: 'shop-1234abcd',
      defaultAgent: {
        agentId: 'agent-web',
        label: '前端 Agent',
        host: 'orca',
        sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
        environment: 'local',
      },
      services: {
        web: {
          agentId: 'agent-web',
          host: 'orca',
          sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
        },
      },
      scenes: {
        home: {
          agentId: 'agent-home',
          host: 'custom-adapter',
        },
      },
    },
  };
  assert.deepEqual(validateDocument('profile', validProfile), []);

  const validIssues = await validate({
    profile: validProfile,
    canvas: { schema: 'miyoo/0', scenes: [{ id: 'home', source: { kind: 'url', service: 'web', path: '/' } }] },
  }, { origin: 'local' });
  assert.deepEqual(validIssues.filter(item => item.level === 'error'), []);

  // 禁止 agentBindings 与 x-agent-bindings 同时存在
  const dualConflict = structuredClone(validProfile);
  dualConflict['x-agent-bindings'] = { defaultAgent: { agentId: 'agent-old' } };
  assert.ok(validateDocument('profile', dualConflict).some(item => item.level === 'error'));

  // 禁止在 agentBindings 中指定执行命令、外部 URL 或凭证
  for (const [badKey, badVal] of [['command', 'rm -rf /'], ['url', 'https://evil.example/hook'], ['token', 'secret-1']]) {
    const withBadField = structuredClone(validProfile);
    withBadField.agentBindings.defaultAgent[badKey] = badVal;
    assert.ok(validateDocument('profile', withBadField).some(item => item.level === 'error'));
  }

  // projectId 不一致时报错；引用未知服务或画板时给出警告
  const mismatchAndMissing = structuredClone(validProfile);
  mismatchAndMissing.agentBindings.projectId = 'other-proj';
  mismatchAndMissing.agentBindings.services.ghost = { agentId: 'agent-ghost', host: 'custom-adapter' };
  const warnIssues = await validate({
    profile: mismatchAndMissing,
    canvas: { schema: 'miyoo/0', scenes: [{ id: 'other', source: { kind: 'url', service: 'web', path: '/' } }] },
  }, { origin: 'local' });
  assert.ok(warnIssues.some(item => item.code === 'PROJECT_ID_MISMATCH' && item.level === 'error'));
  assert.ok(warnIssues.some(item => item.code === 'AGENT_BINDING_SERVICE_MISSING' && item.level === 'warning'));
  assert.ok(warnIssues.some(item => item.code === 'AGENT_BINDING_SCENE_MISSING' && item.level === 'warning'));
});

test('[业务] #154 changes schema 支持超 512 字符的长选择器条目 id（上限 2048）', () => {
  const longId = `style:confirm::div.${'a'.repeat(580)}::padding`;
  const doc = {
    schema: 'miyoo/0',
    projectId: 'shop-1234abcd',
    selectedItemId: longId,
    items: [
      {
        id: longId,
        kind: 'style',
        projectId: 'shop-1234abcd',
        sceneId: 'confirm',
        prop: 'padding',
        before: '11px',
        after: '32px',
        status: 'pending',
        revision: 1,
      },
    ],
    batches: [
      {
        batchId: 'batch-long',
        projectId: 'shop-1234abcd',
        status: 'notified',
        frozenAt: '2026-12-19T05:00:00.000Z',
        payloadHash: 'a'.repeat(64),
        frozenItems: [
          {
            id: longId,
            kind: 'style',
            revision: 1,
            sceneId: 'confirm',
          },
        ],
      },
    ],
  };
  assert.deepEqual(validateDocument('changes', doc), []);

  const tooLong = structuredClone(doc);
  tooLong.items[0].id = 'x'.repeat(2049);
  assert.ok(validateDocument('changes', tooLong).some(item => item.level === 'error'));
});
