import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createLayoutSaveQueue } from '../../src/canvas/layout-save-queue.mjs';

// 模拟服务端：etag 为版本号，send 按 If-Match 校验，成功后合并节点并推进 etag 与「最新布局」。
function harness({ failOn = () => false, staleLatest = false } = {}) {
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
    getLatestEtag: () => (staleLatest ? 'e0' : server.etag),
    getLayoutNodes: () => server.nodes,
    onOptimistic: (entries, token) => { for (const [id, value] of entries) optimistic.set(id, { token, value }); },
    onSettled: (ids, token) => { settled.push([ids, token]); for (const id of ids) if (optimistic.get(id)?.token === token) optimistic.delete(id); },
  });
  return { server, queue, optimistic, settled };
}

test('[持久化] 本机上一次保存造成的 etag 变化：后续排队项改用最新 etag 并全部成功', async () => {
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

test('[持久化] 外部在保存之间修改同一节点：按冲突处理，不覆盖外部改动，且不发请求', async () => {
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

test('[持久化] 外部修改的是其他节点：不影响本次保存', async () => {
  const { server, queue } = harness();
  const p1 = queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  const p2 = queue.enqueue({ nodes: { a: { x: 20, y: 0 } }, etag: 'e0', baseline: { a: { x: 10, y: 0 } } });
  await p1;
  server.nodes.b = { x: 7, y: 7 };
  server.etag = 'e_ext';
  assert.equal((await p2).ok, true);
  assert.deepEqual(server.nodes.a, { x: 20, y: 0 });
});

test('[持久化] etag 过期且节点值已偏离基线（不依赖 etag 历史判断）：判冲突', async () => {
  const { server, queue } = harness();
  server.etag = 'e0';
  // 调用方持有 e0，但服务端已被外部改到 x=50 后又改回相同 etag（内容哈希复现）——节点值不等于基线则仍判冲突
  server.nodes.a = { x: 50, y: 0 };
  server.etag = 'e0-other';
  const result = await queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  assert.equal(result.status, 409);
  assert.equal(server.calls.length, 0);
});

test('[持久化] 失败后同节点后续排队项一并作废（before 不会指向未落盘位置），其他节点不受影响', async () => {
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

test('[持久化] 失败之后新入队的同节点操作不受影响（基于回退后的真值）', async () => {
  const { server, queue } = harness({ failOn: count => count === 1 });
  const r1 = await queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  assert.equal(r1.ok, false);
  const r2 = await queue.enqueue({ nodes: { a: { x: 30, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  assert.equal(r2.ok, true);
  assert.deepEqual(server.nodes.a, { x: 30, y: 0 });
});

test('[持久化] null 基线（节点不存在，如自动排布画板首次拖动）：外部已建出该节点 → 409，不覆盖', async () => {
  const { server, queue } = harness();
  server.nodes.auto = { x: 500, y: 500 };
  server.etag = 'e1';
  const result = await queue.enqueue({ nodes: { auto: { x: 10, y: 10 } }, etag: 'e0', baseline: { auto: null } });
  assert.equal(result.status, 409);
  assert.equal(server.calls.length, 0);
  assert.deepEqual(server.nodes.auto, { x: 500, y: 500 });
});

test('[持久化] null 基线：节点仍不存在（仅别的节点变化导致 etag 不同）→ 放行并用最新 etag', async () => {
  const { server, queue } = harness();
  server.nodes.b = { x: 3, y: 3 };
  server.etag = 'e1';
  const result = await queue.enqueue({ nodes: { auto: { x: 10, y: 10 } }, etag: 'e0', baseline: { auto: null } });
  assert.equal(result.ok, true);
  assert.equal(server.calls[0].etag, 'e1');
  assert.deepEqual(server.nodes.auto, { x: 10, y: 10 });
});

test('[持久化] 未知基线（不传）仍放行；批量含 null 基线节点时整体判定，任一冲突整体回退', async () => {
  const { server, queue, optimistic } = harness();
  server.etag = 'e1';
  const ok = await queue.enqueue({ nodes: { a: { x: 1, y: 1 } }, etag: 'e0' });
  assert.equal(ok.ok, true, '未知基线放行');
  server.nodes.auto = { x: 9, y: 9 };
  server.etag = 'e5';
  const batch = await queue.enqueue({
    nodes: { a: { x: 2, y: 2 }, b: { x: 4, y: 4 }, auto: { x: 8, y: 8 } },
    etag: 'e1',
    baseline: { a: { x: 1, y: 1 }, b: { x: 0, y: 0 }, auto: null },
  });
  assert.equal(batch.status, 409);
  assert.deepEqual(server.nodes.a, { x: 1, y: 1 }, '批量整体回退，其他节点也未写入');
  assert.deepEqual(server.nodes.b, { x: 0, y: 0 });
  assert.equal(optimistic.size, 0);
});

test('[持久化] 批量里部分节点被外部修改：整体 409 不发请求', async () => {
  const { server, queue } = harness();
  server.nodes.b = { x: 77, y: 0 };
  server.etag = 'e1';
  const result = await queue.enqueue({
    nodes: { a: { x: 5, y: 5 }, b: { x: 6, y: 6 } },
    etag: 'e0',
    baseline: { a: { x: 0, y: 0 }, b: { x: 0, y: 0 } },
  });
  assert.equal(result.status, 409);
  assert.equal(server.calls.length, 0);
  assert.deepEqual(server.nodes.a, { x: 0, y: 0 });
});

test('[持久化] send 自身返回 409（etag 与最新一致但服务端拒绝）：回退并作废同节点后续项', async () => {
  const { server, queue, optimistic } = harness({ staleLatest: true });
  server.etag = 'e_srv';
  const p1 = queue.enqueue({ nodes: { a: { x: 10, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } });
  const p2 = queue.enqueue({ nodes: { a: { x: 20, y: 0 } }, etag: 'e0', baseline: { a: { x: 10, y: 0 } } });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.status, 409);
  assert.equal(r2.status, 499);
  assert.equal(optimistic.size, 0);
});

test('[持久化] voided 级联：A 失败 → B（同节点）作废 → C（同节点）也作废；D（其他节点）不受影响', async () => {
  const { server, queue } = harness({ failOn: count => count === 1 });
  const results = await Promise.all([
    queue.enqueue({ nodes: { a: { x: 1, y: 0 } }, etag: 'e0', baseline: { a: { x: 0, y: 0 } } }),
    queue.enqueue({ nodes: { a: { x: 2, y: 0 } }, etag: 'e0', baseline: { a: { x: 1, y: 0 } } }),
    queue.enqueue({ nodes: { a: { x: 3, y: 0 } }, etag: 'e0', baseline: { a: { x: 2, y: 0 } } }),
    queue.enqueue({ nodes: { b: { x: 4, y: 0 } }, etag: 'e0', baseline: { b: { x: 0, y: 0 } } }),
  ]);
  assert.deepEqual(results.map(r => r.status), [500, 499, 499, 200]);
  assert.deepEqual(server.nodes.a, { x: 0, y: 0 });
  assert.deepEqual(server.nodes.b, { x: 4, y: 0 });
});
