import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildJsonHeaders,
  readJsonResponse,
  requestJson,
  requestJsonResponse,
} from '../../src/lib/request-json.mjs';

const tokenDoc = token => ({
  querySelector: selector => (selector === 'meta[name="miyoo-page-token"]'
    ? { getAttribute: name => (name === 'content' ? token : null) }
    : null),
});

test('[业务] request-json：buildJsonHeaders 按需注入 Content-Type、If-Match 与页面令牌', () => {
  assert.deepEqual(
    buildJsonHeaders({ hasJsonBody: true, etag: 'e1', withPageToken: true, doc: tokenDoc('tok-1') }),
    {
      'Content-Type': 'application/json',
      'If-Match': '"e1"',
      'X-Miyoo-Page-Token': 'tok-1',
    },
  );
  assert.deepEqual(
    buildJsonHeaders({ hasJsonBody: true, etag: null, withPageToken: false, doc: tokenDoc('tok-1') }),
    {
      'Content-Type': 'application/json',
      'If-Match': '"missing"',
    },
  );
  assert.deepEqual(
    buildJsonHeaders({ headers: { 'content-type': 'text/plain' }, hasJsonBody: true }),
    { 'content-type': 'text/plain' },
  );
});

test('[业务] request-json：readJsonResponse 正常返回载荷，非 2xx 携带 status/code/payload 抛错', async () => {
  const okPayload = await readJsonResponse({ ok: true, status: 200, json: async () => ({ value: 42 }) });
  assert.deepEqual(okPayload, { value: 42 });

  await assert.rejects(
    () => readJsonResponse({
      ok: false,
      status: 409,
      json: async () => ({ code: 'ETAG_CONFLICT', message: '版本冲突' }),
    }),
    err => err.status === 409 && err.code === 'ETAG_CONFLICT' && err.message === '版本冲突' && err.payload?.code === 'ETAG_CONFLICT',
  );

  await assert.rejects(
    () => readJsonResponse({
      ok: false,
      status: 500,
      json: async () => { throw new Error('bad json'); },
    }),
    err => err.status === 500 && err.message === '请求失败（HTTP 500）' && Object.keys(err.payload).length === 0,
  );
});

test('[鉴权] request-json：requestJson 与 requestJsonResponse 正确拼装项目路径、方法、载荷与令牌头', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return {
      ok: true,
      status: 200,
      json: async () => ({ ok: true }),
    };
  };

  const payload = await requestJson('/api/changes', {
    method: 'PATCH',
    pathname: '/shop-a/',
    etag: 'v2',
    withPageToken: true,
    doc: tokenDoc('secret-token'),
    body: { op: 'select', selectedItemId: 'i-1' },
    fetchImpl,
  });
  assert.deepEqual(payload, { ok: true });
  assert.equal(calls[0].url, '/shop-a/api/changes');
  assert.equal(calls[0].init.method, 'PATCH');
  assert.deepEqual(calls[0].init.headers, {
    'Content-Type': 'application/json',
    'If-Match': '"v2"',
    'X-Miyoo-Page-Token': 'secret-token',
  });
  assert.equal(calls[0].init.body, JSON.stringify({ op: 'select', selectedItemId: 'i-1' }));

  const getCalls = [];
  const result = await requestJsonResponse('/api/changes', {
    method: 'GET',
    pathname: '/',
    fetchImpl: async (...args) => {
      getCalls.push(args);
      return { ok: false, status: 400, json: async () => ({ diagnostics: [{ message: '无效请求' }] }) };
    },
  });
  assert.equal(getCalls[0].length, 1);
  assert.equal(result.ok, false);
  assert.equal(result.status, 400);
  assert.equal(result.payload.diagnostics[0].message, '无效请求');

  await assert.rejects(
    () => requestJson('/api/changes', {
      method: 'POST',
      pathname: '/',
      fetchImpl: async () => ({ ok: false, status: 422, json: async () => ({ diagnostics: [{ message: '字段缺失' }] }) }),
    }),
    err => err.status === 422 && err.message === '字段缺失',
  );
});
