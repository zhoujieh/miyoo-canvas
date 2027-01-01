import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import {
  buildProxyErrorMetadata,
  classifyProxyErrorCode,
  renderProxyErrorHtml,
  sanitizeProxyErrorSummary,
} from '../src/domains/proxy-snapshot/proxy-error-page.mjs';
import { proxyRequest, proxyRuntime } from '../src/domains/proxy-snapshot/proxy.mjs';

test('[代理] buildProxyErrorMetadata 脱敏凭据并在公网模式下隐藏全部本机端口与内部路径', () => {
  const err = Object.assign(
    new Error('connect ECONNREFUSED 127.0.0.1:5173 Cookie: session=topsecret Authorization: Bearer jwt123'),
    { code: 'ECONNREFUSED' },
  );
  assert.equal(classifyProxyErrorCode(err), 'upstream-refused');
  const localMeta = buildProxyErrorMetadata({
    err,
    service: { id: 'web' },
    target: { protocol: 'http:', hostname: '127.0.0.1', port: '5173' },
    upstreamPath: '/orders?token=secret',
    isPublicReview: false,
  });
  assert.equal(localMeta.kind, 'upstream-down');
  assert.equal(localMeta.serviceId, 'web');
  assert.equal(localMeta.port, '5173');
  assert.equal(localMeta.route, '/orders');
  assert.doesNotMatch(localMeta.summary, /topsecret|jwt123/);
  assert.match(localMeta.summary, /\[REDACTED\]/);

  const publicMeta = buildProxyErrorMetadata({
    err,
    service: { id: 'web' },
    target: { protocol: 'http:', hostname: '127.0.0.1', port: '5173' },
    upstreamPath: '/orders?token=secret',
    isPublicReview: true,
  });
  assert.deepEqual(publicMeta, {
    kind: 'upstream-down',
    code: 'upstream-unavailable',
    statusCode: 502,
  });
  assert.doesNotMatch(
    sanitizeProxyErrorSummary(err, { isPublicReview: true }),
    /127\.0\.0\.1|5173|topsecret|jwt123/,
  );
});

test('[代理] renderProxyErrorHtml 输出纯人话无脚本兜底页，不暴露端口或堆栈', () => {
  const localHtml = renderProxyErrorHtml({ isPublicReview: false });
  assert.match(localHtml, /服务还没有启动/);
  assert.doesNotMatch(localHtml, /<script|502|ECONNREFUSED|stack/i);

  const publicHtml = renderProxyErrorHtml({ isPublicReview: true });
  assert.match(publicHtml, /服务暂时不可用/);
  assert.doesNotMatch(publicHtml, /本地|<script|502|127\.0\.0\.1|ECONNREFUSED/i);
});

test('[鉴权] proxyRequest 上游 502 在 iframe 响应中携带脱敏元数据，公网模式不泄露本机信息', async () => {
  const closed = createServer();
  closed.listen(0, '127.0.0.1');
  await once(closed, 'listening');
  const deadPort = closed.address().port;
  await new Promise(resolve => closed.close(resolve));

  const runtime = proxyRuntime(
    { id: 'demo', services: [{ id: 'web', origin: `http://127.0.0.1:${deadPort}` }] },
    'miyoo.localhost:47631',
  );
  const service = runtime.services.get('web.demo.miyoo.localhost:47631');

  let publicMode = false;
  const server = createServer((req, res) => proxyRequest(req, res, service, runtime, { isPublicReview: publicMode }));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const proxyPort = server.address().port;
  try {
    const localRes = await fetch(`http://127.0.0.1:${proxyPort}/home`, {
      headers: { 'sec-fetch-dest': 'iframe', accept: 'text/html' },
    });
    assert.equal(localRes.status, 502);
    const localBody = await localRes.text();
    assert.match(localBody, /data-miyoo-load-failed="true"/);
    assert.match(localBody, /data-miyoo-load-error=/);
    assert.match(localBody, new RegExp(String(deadPort)));
    assert.match(localBody, /服务还没有启动/);

    publicMode = true;
    const publicRes = await fetch(`http://127.0.0.1:${proxyPort}/home`, {
      headers: { 'sec-fetch-dest': 'iframe', accept: 'text/html' },
    });
    assert.equal(publicRes.status, 502);
    const publicBody = await publicRes.text();
    assert.match(publicBody, /data-miyoo-load-failed="true"/);
    assert.match(publicBody, /服务暂时不可用/);
    assert.doesNotMatch(publicBody, new RegExp(String(deadPort)));
    assert.doesNotMatch(publicBody, /127\.0\.0\.1|ECONNREFUSED|serviceId/);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});
