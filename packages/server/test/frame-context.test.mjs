import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createFrameContexts } from '../src/frame-context.mjs';

const canvas = 'http://canvas.example';
const origin = 'http://proxy.example';
function bind(frames, nonce, boardId, extra = {}) {
  return frames.bind({
    method: 'POST',
    headers: {
      origin: canvas, 'sec-fetch-site': 'same-origin', 'x-miyoo-origin': origin,
      'x-miyoo-frame': nonce, 'x-miyoo-board': encodeURIComponent(boardId), ...extra,
    },
  }, canvas);
}

test('[鉴权] 不同文档可先预加载脚本或先到宿主确认，拒绝异源、重复和越权确认', async () => {
  const frames = createFrameContexts();
  const { nonce: phone } = frames.issue(origin);
  const { nonce: tablet } = frames.issue(origin);
  assert.notEqual(phone, tablet);
  assert.equal(await frames.take(phone, canvas, new EventEmitter()), null);
  const loading = frames.take(phone, origin, new EventEmitter());
  assert.equal(bind(frames, phone, 'wrong', { 'sec-fetch-site': 'cross-site' }), 403);
  assert.equal(bind(frames, phone, 'wrong', { 'x-miyoo-origin': canvas }), 404);
  assert.equal(bind(frames, tablet, '平板'), 204);
  assert.equal(await frames.take(tablet, origin, new EventEmitter()), '平板');
  assert.equal(await frames.take(phone, origin, new EventEmitter()), null);
  assert.equal(bind(frames, phone, '手机'), 204);
  assert.equal(await loading, '手机');
  assert.equal(bind(frames, phone, '迟到的回复'), 404);
});

test('[业务] 超时、关闭、取消或超过容量只放行无身份脚本，回收后不复用旧票据', async () => {
  const frames = createFrameContexts({ timeout: 20, lifetime: 40, limit: 1 });
  const { nonce } = frames.issue(origin);
  assert.equal(frames.issue(origin), null);
  const pending = frames.take(nonce, origin, new EventEmitter());
  await delay(50);
  assert.equal(await pending, null);
  assert.equal(bind(frames, nonce, 'expired'), 404);
  const { nonce: unused } = frames.issue(origin);
  await delay(60);
  assert.equal(bind(frames, unused, 'expired'), 404);
  const response = new EventEmitter();
  const { nonce: cancelled } = frames.issue(origin);
  const aborted = frames.take(cancelled, origin, response);
  response.emit('close');
  assert.equal(await aborted, null);
  assert.equal(bind(frames, cancelled, 'stale'), 404);
  const { nonce: next } = frames.issue(origin);
  assert.ok(next && next !== cancelled);
  const last = frames.take(next, origin, new EventEmitter());
  frames.close();
  assert.equal(await last, null);
});

test('[代理] 子页只可按自身代理来源放弃绑定，不能影响其他文档或覆盖已有确认', async () => {
  const frames = createFrameContexts();
  const { nonce: unbound, release: cancel } = frames.issue(origin);
  const { nonce: bound, release: late } = frames.issue(origin);
  const child = frames.take(unbound, origin, new EventEmitter());
  assert.equal(bind(frames, late, '', { 'x-miyoo-origin': canvas }), 404);
  assert.equal(bind(frames, bound, 'phone'), 204);
  assert.equal(bind(frames, late, ''), 404);
  assert.equal(bind(frames, cancel, ''), 204);
  assert.equal(await child, null);
  assert.equal(bind(frames, unbound, 'phone'), 404);
  assert.equal(await frames.take(bound, origin, new EventEmitter()), 'phone');
  frames.close();
});

test('[业务] 父桥转交的放行凭据仅能取消自己文档的等待，不绑定父画板或消费其他身份', async () => {
  const frames = createFrameContexts();
  const child = frames.issue(origin);
  const other = frames.issue(origin);
  assert.match(child.release, /^[a-f0-9]{36}$/);
  assert.doesNotMatch(child.nonce, /^[a-f0-9]{36}$/);
  assert.notEqual(child.release, other.release);
  assert.equal(await frames.take(child.release, origin, new EventEmitter()), null);
  const loading = frames.take(child.nonce, origin, new EventEmitter());
  assert.equal(bind(frames, child.release, 'parent', { origin: 'https://outside.example' }), 403);
  assert.equal(bind(frames, child.release, 'parent', { 'x-miyoo-origin': canvas }), 404);
  assert.equal(bind(frames, child.release, 'parent'), 204);
  assert.equal(await loading, null);
  assert.equal(bind(frames, child.release, 'parent'), 404);
  assert.equal(bind(frames, child.nonce, 'parent'), 404);
  assert.equal(bind(frames, other.nonce, 'tablet'), 204);
  assert.equal(bind(frames, other.release, 'parent'), 404);
  assert.equal(await frames.take(other.nonce, origin, new EventEmitter()), 'tablet');
  frames.close();
});

test('[业务] 子页放行早于预加载，或请求已取消时，不留下可重用的凭据', async () => {
  const frames = createFrameContexts({ limit: 1 });
  const early = frames.issue(origin);
  assert.equal(bind(frames, early.release, 'parent'), 204);
  assert.equal(await frames.take(early.nonce, origin, new EventEmitter()), null);
  const cancelled = frames.issue(origin);
  const response = new EventEmitter();
  const loading = frames.take(cancelled.nonce, origin, response);
  response.emit('close');
  assert.equal(await loading, null);
  assert.equal(bind(frames, cancelled.release, 'parent'), 404);
  assert.equal(bind(frames, cancelled.nonce, 'parent'), 404);
  assert.ok(frames.issue(origin));
  frames.close();
});
