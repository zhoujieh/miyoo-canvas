import assert from 'node:assert/strict';
import test from 'node:test';
import { safeRandomUUID } from '../src/uuid.mjs';

const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function withMockCrypto(t, mockCrypto) {
  const desc = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  Object.defineProperty(globalThis, 'crypto', {
    configurable: true,
    enumerable: true,
    writable: true,
    value: mockCrypto,
  });
  t.after(() => {
    if (desc) Object.defineProperty(globalThis, 'crypto', desc);
    else delete globalThis.crypto;
  });
}

test('[鉴权] safeRandomUUID：优先调用 crypto.randomUUID', t => {
  const expected = '11111111-2222-4333-8444-555555555555';
  withMockCrypto(t, {
    randomUUID: () => expected,
    getRandomValues: () => { throw new Error('不应回退到 getRandomValues'); },
  });
  assert.equal(safeRandomUUID(), expected);
});

test('[鉴权] safeRandomUUID：缺少 randomUUID 时回退 getRandomValues 生成标准 v4 UUID', t => {
  let called = false;
  withMockCrypto(t, {
    getRandomValues(bytes) {
      called = true;
      bytes.fill(0xff);
      return bytes;
    },
  });
  const id = safeRandomUUID();
  assert.equal(called, true);
  assert.match(id, UUID_V4_RE);
  assert.equal(id, 'ffffffff-ffff-4fff-bfff-ffffffffffff');
});

test('[鉴权] safeRandomUUID：缺少全部安全随机源时抛错', t => {
  withMockCrypto(t, undefined);
  assert.throws(() => safeRandomUUID(), /安全随机数接口/);
});
