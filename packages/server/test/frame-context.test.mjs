import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createFrameContexts } from '../frame-context.mjs';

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

test('不同文档可先预加载脚本或先到宿主确认，拒绝异源、重复和越权确认', async () => {
  const frames = createFrameContexts();
  const phone = frames.issue(origin);
  const tablet = frames.issue(origin);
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

test('超时、关闭、取消或超过容量只放行无身份脚本，回收后不复用旧票据', async () => {
  const frames = createFrameContexts({ timeout: 20, lifetime: 40, limit: 1 });
  const nonce = frames.issue(origin);
  assert.equal(frames.issue(origin), null);
  const pending = frames.take(nonce, origin, new EventEmitter());
  await delay(50);
  assert.equal(await pending, null);
  assert.equal(bind(frames, nonce, 'expired'), 404);
  const unused = frames.issue(origin);
  await delay(60);
  assert.equal(bind(frames, unused, 'expired'), 404);
  const response = new EventEmitter();
  const cancelled = frames.issue(origin);
  const aborted = frames.take(cancelled, origin, response);
  response.emit('close');
  assert.equal(await aborted, null);
  assert.equal(bind(frames, cancelled, 'stale'), 404);
  const next = frames.issue(origin);
  assert.ok(next && next !== cancelled);
  const last = frames.take(next, origin, new EventEmitter());
  frames.close();
  assert.equal(await last, null);
});

test('子页只可按自身代理来源放弃绑定，不能影响其他文档或覆盖已有确认', async () => {
  const frames = createFrameContexts();
  const unbound = frames.issue(origin);
  const bound = frames.issue(origin);
  const child = frames.take(unbound, origin, new EventEmitter());
  frames.skip(bound, canvas);
  assert.equal(bind(frames, bound, 'phone'), 204);
  frames.skip(bound, origin);
  frames.skip(unbound, origin);
  assert.equal(await child, null);
  assert.equal(bind(frames, unbound, 'phone'), 404);
  assert.equal(await frames.take(bound, origin, new EventEmitter()), 'phone');
  frames.close();
});
