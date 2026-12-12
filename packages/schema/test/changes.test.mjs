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
