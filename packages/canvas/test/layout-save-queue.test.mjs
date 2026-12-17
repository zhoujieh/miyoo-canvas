import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLayoutSaveQueue } from '../src/canvas/layout-save-queue.mjs';

// 模拟服务端：etag 为版本号，send 按 If-Match 校验，成功后合并节点并推进 etag 与「最新布局」。
function harness({ failOn = () => false } = {}) {
  const server = { etag: 'e0', nodes: { a: { x: 0, y: 0 }, b: { x: 0, y: 0 } }, calls: [] };
  const optimistic = new Map();
  const settled = [];
  let n = 0;
  const queue = createLayoutSaveQueue({
    send: async (body, etag) => {
      await new Promise(resolve => setTimeout(resolve, 5));
      server.calls.push({ etag, body });
      if (failOn(server.calls.length)) return { ok: false, status: 500 };
      if (etag !== server.etag) return { ok: false, status: 409 };
      for (const [id, value] of Object.entries(body.nodes)) server.nodes[id] = { ...server.nodes[id], ...value };
      server.etag = 'e' + (++n);
      return { ok: true, status: 200 };
    },
    getLatestEtag: () => server.etag,
    getLayoutNodes: () => server.nodes,
    onOptimistic: (entries, token) => { for (const [id, value] of entries) optimistic.set(id, { token, value }); },
    onSettled: (ids, token) => { settled.push([ids, token]); for (const id of ids) if (optimistic.get(id)?.token === token) optimistic.delete(id); },
  });
  return { server, queue, optimistic, settled };
}

test('本机上一次保存造成的 etag 变化：后续排队项改用最新 etag 并全部成功', async () => {
  const { server, queue, optimistic } = harness();
  const p1 = queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  const p2 = queue.enqueue({ nodes: { a: { x: 20, y: 0 } }, etag: 'e0', baseline: { a: { x: 10, y: 0 } } });
  assert.equal(optimistic.get('a').value.x, 20, '入队即乐观生效');
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.ok && r2.ok, true);
  assert.deepEqual(server.nodes.a, { x: 20, y: 0 });
  assert.equal(server.calls[1].etag, 'e1', '第二次使用最新 etag');
  assert.equal(optimistic.size, 0, '结算后释放乐观覆盖');
});

test('外部在保存之间修改同一节点：按冲突处理，不覆盖外部改动，且不发请求', async () => {
  const { server, queue, optimistic } = harness();
  const p1 = queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  const p2 = queue.enqueue({ nodes: { a: { x: 20, y: 0 } }, etag: 'e0', baseline: { a: { x: 10, y: 0 } } });
  await p1;
  // 保存 1 成功后、保存 2 发出前，外部改了同一节点
  server.nodes.a = { x: 999, y: 5 };
  server.etag = 'e_ext';
  const r2 = await p2;
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 409);
  assert.equal(server.calls.length, 1, '冲突时不发送第二次请求');
  assert.deepEqual(server.nodes.a, { x: 999, y: 5 });
  assert.equal(optimistic.size, 0, '冲突后乐观覆盖已回退');
});

test('外部修改的是其他节点：不影响本次保存', async () => {
  const { server, queue } = harness();
  const p1 = queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  const p2 = queue.enqueue({ nodes: { a: { x: 20, y: 0 } }, etag: 'e0', baseline: { a: { x: 10, y: 0 } } });
  await p1;
  server.nodes.b = { x: 7, y: 7 };
  server.etag = 'e_ext';
  assert.equal((await p2).ok, true);
  assert.deepEqual(server.nodes.a, { x: 20, y: 0 });
});

test('etag 过期且节点值已偏离基线（不依赖 etag 历史判断）：判冲突', async () => {
  const { server, queue } = harness();
  server.etag = 'e0';
  // 调用方持有 e0，但服务端已被外部改到 x=50 后又改回相同 etag（内容哈希复现）——节点值不等于基线则仍判冲突
  server.nodes.a = { x: 50, y: 0 };
  server.etag = 'e0-other';
  const result = await queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  assert.equal(result.status, 409);
  assert.equal(server.calls.length, 0);
});

test('失败后同节点后续排队项一并作废（before 不会指向未落盘位置），其他节点不受影响', async () => {
  const { server, queue, optimistic } = harness({ failOn: count => count === 1 });
  const p1 = queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  const p2 = queue.enqueue({ nodes: { a: { x: 20, y: 0 } }, etag: 'e0', baseline: { a: { x: 10, y: 0 } } });
  const p3 = queue.enqueue({ nodes: { b: { x: 5, y: 5 } }, etag: 'e0', baseline: { b: { x: 0, y: 0 } } });
  const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
  assert.equal(r1.ok, false);
  assert.equal(r2.ok, false);
  assert.equal(r2.status, 499, '同节点后续项被作废');
  assert.equal(r3.ok, true, '其他节点照常保存');
  assert.deepEqual(server.nodes.a, { x: 0, y: 0 }, '服务端真值保持不变');
  assert.deepEqual(server.nodes.b, { x: 5, y: 5 });
  assert.equal(optimistic.size, 0);
});

test('失败之后新入队的同节点操作不受影响（基于回退后的真值）', async () => {
  const { server, queue } = harness({ failOn: count => count === 1 });
  const r1 = await queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  assert.equal(r1.ok, false);
  const r2 = await queue.enqueue({ nodes: { a: { x: 30, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  assert.equal(r2.ok, true);
  assert.deepEqual(server.nodes.a, { x: 30, y: 0 });
});
