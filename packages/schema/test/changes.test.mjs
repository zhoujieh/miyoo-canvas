import assert from 'node:assert/strict';
import { test } from 'node:test';
import { validate, validateDocument } from '../src/index.mjs';

test('changes schema 校验项目修改单、可空日期与项目隔离', async () => {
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

test('changes schema 校验 anchorState、removedFromSource、sending/superseded 状态与派发选项', () => {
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
