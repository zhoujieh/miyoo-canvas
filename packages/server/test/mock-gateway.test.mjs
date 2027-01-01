import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createMockGateway } from '../src/domains/surfaces/mock-gateway.mjs';

const profile = {
  id: 'shop-edge',
  rules: [
    {
      id: 'orders-replace',
      match: { method: 'GET', path: '/api/orders', pathMatch: 'exact' },
      mode: 'replace',
      status: 200,
      body: { items: [{ id: 1, status: 'pending' }] },
    },
    {
      id: 'profile-patch',
      match: { method: 'GET', path: '/api/profile', pathMatch: 'exact' },
      mode: 'patch',
      patch: { user: { vip: true } },
      unset: ['user.legacyFlag'],
    },
    {
      id: 'checkout-fault',
      match: { method: 'POST', path: '/api/checkout', pathMatch: 'exact' },
      mode: 'fault',
      fault: 'business-error',
      body: { code: 'OUT_OF_STOCK', message: '库存不足' },
      skipFirst: 1,
      times: 1,
    },
    {
      id: 'upload-drop',
      match: { method: 'POST', path: '/api/upload', pathMatch: 'exact' },
      mode: 'fault',
      fault: 'disconnect',
      delayMs: 25,
    },
  ],
};

test('[代理] mock-gateway：Web/小程序/原生共用同一 Mock 规则完成 replace、patch 与 fault 匹配', async () => {
  const waits = [];
  const gateway = createMockGateway({
    resolveProfile: ({ mockId }) => (mockId === 'shop-edge' ? profile : null),
    wait: async ms => { waits.push(ms); },
  });

  // 1) Web replace
  const webRes = await gateway.evaluatePreUpstream(
    { method: 'GET', url: '/api/orders?__miyoo_board=b1' },
    { surface: 'web', boardId: 'b1', mockId: 'shop-edge' },
  );
  assert.equal(webRes.handled, true);
  assert.equal(webRes.action, 'respond');
  assert.equal(webRes.status, 200);
  assert.equal(webRes.headers['x-miyoo-mock'], 'shop-edge:orders-replace');
  assert.equal(webRes.headers['x-miyoo-surface'], 'web');
  assert.deepEqual(JSON.parse(webRes.payload.toString('utf8')), { items: [{ id: 1, status: 'pending' }] });

  // 2) 小程序 patch（放行上游，响应阶段深度覆盖并 unset 字段）
  const prePatch = await gateway.evaluatePreUpstream(
    { method: 'GET', url: '/api/profile' },
    { surface: 'miniapp', boardId: 'mini-1', mockId: 'shop-edge' },
  );
  assert.equal(prePatch.handled, false);
  assert.equal(prePatch.action, 'pass');
  const patched = gateway.applyPostUpstream(
    {
      status: 200,
      headers: { 'content-type': 'application/json', etag: '"orig"' },
      payload: Buffer.from(JSON.stringify({ user: { name: 'Ada', vip: false, legacyFlag: 1 } })),
    },
    prePatch,
  );
  assert.equal(patched.patched, true);
  assert.equal(patched.headers.etag, undefined);
  assert.equal(patched.headers['x-miyoo-surface'], 'miniapp');
  assert.deepEqual(patched.json, { user: { name: 'Ada', vip: true } });

  // 3) 原生 skipFirst + times 故障注入
  const firstCheckout = await gateway.evaluatePreUpstream(
    { method: 'POST', url: '/api/checkout' },
    { surface: 'native-app', boardId: 'ios-1', mockId: 'shop-edge' },
  );
  assert.equal(firstCheckout.handled, false);
  const secondCheckout = await gateway.evaluatePreUpstream(
    { method: 'POST', url: '/api/checkout' },
    { surface: 'native-app', boardId: 'ios-1', mockId: 'shop-edge' },
  );
  assert.equal(secondCheckout.handled, true);
  assert.equal(secondCheckout.fault, 'business-error');
  assert.equal(secondCheckout.headers['x-miyoo-surface'], 'native-app');
  const thirdCheckout = await gateway.evaluatePreUpstream(
    { method: 'POST', url: '/api/checkout' },
    { surface: 'native-app', boardId: 'ios-1', mockId: 'shop-edge' },
  );
  assert.equal(thirdCheckout.handled, false);

  // resetBoard 后恢复命中计数
  gateway.resetBoard('ios-1');
  const afterReset = await gateway.evaluatePreUpstream(
    { method: 'POST', url: '/api/checkout' },
    { surface: 'native-app', boardId: 'ios-1', mockId: 'shop-edge' },
  );
  assert.equal(afterReset.handled, false);

  // 4) disconnect 故障与延迟
  const drop = await gateway.evaluatePreUpstream(
    { method: 'POST', url: '/api/upload' },
    { surface: 'web', boardId: 'b1', mockId: 'shop-edge' },
  );
  assert.equal(drop.handled, true);
  assert.equal(drop.action, 'disconnect');
  assert.deepEqual(waits, [25]);
});

test('[代理] mock-gateway：patch 遇到非法 JSON 时安全透传原文不抛异常', () => {
  const gateway = createMockGateway();
  const raw = Buffer.from('not-json');
  const result = gateway.applyPostUpstream(
    { status: 200, headers: { 'content-type': 'text/plain' }, payload: raw },
    { rule: profile.rules[1], mockTag: 'shop-edge:profile-patch', surface: 'web' },
  );
  assert.equal(result.patched, false);
  assert.equal(result.reason, 'invalid-json');
  assert.deepEqual(result.payload, raw);
});
