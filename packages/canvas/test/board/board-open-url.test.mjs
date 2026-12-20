import assert from 'node:assert/strict';
import { test } from 'node:test';
import { openBoardInNewTab, resolveBoardOpenUrl } from '../../src/board/board-open-url.mjs';

const proxyOrigin = 'http://web--demo.miyoo.localhost:47631';
const proxySource = {
  url: proxyOrigin + '/home',
  bridgeOrigin: proxyOrigin,
};

test('[鉴权] 代理画板优先使用桥上报的当前同源路由，未就绪或异常时退回入口代理地址', () => {
  assert.equal(
    resolveBoardOpenUrl(proxySource, { state: { route: '/login?code=oauth#step2', url: proxyOrigin + '/login?code=oauth#step2', sandboxed: false } }),
    proxyOrigin + '/login?code=oauth#step2',
  );
  assert.equal(resolveBoardOpenUrl(proxySource, undefined), proxyOrigin + '/home');
  assert.equal(resolveBoardOpenUrl(proxySource, { state: undefined }), proxyOrigin + '/home');
  assert.equal(resolveBoardOpenUrl(proxySource, { state: { route: '/sub', sandboxed: true } }), proxyOrigin + '/home');
  assert.equal(resolveBoardOpenUrl(proxySource, { state: { route: '/sub', loadFailed: true } }), proxyOrigin + '/home');
  assert.equal(resolveBoardOpenUrl(proxySource, { state: { route: '//evil.invalid/steal' } }), proxyOrigin + '/home');
  assert.equal(resolveBoardOpenUrl(proxySource, { state: { route: 'https://evil.invalid/steal' } }), proxyOrigin + '/home');
  assert.equal(
    resolveBoardOpenUrl(proxySource, { state: { route: '/sub', url: 'http://127.0.0.1:3000/sub' } }),
    proxyOrigin + '/home',
  );
});

test('[代理] 代理画板绝不回退为上游裸端口', () => {
  assert.equal(
    resolveBoardOpenUrl({ url: 'http://127.0.0.1:3000/home', bridgeOrigin: proxyOrigin }, undefined),
    null,
  );
});

test('[鉴权] 直连画板、禁用态与协议白名单校验', () => {
  assert.equal(resolveBoardOpenUrl({ url: 'https://example.com/login' }, undefined), 'https://example.com/login');
  assert.equal(resolveBoardOpenUrl(null, undefined), null);
  assert.equal(resolveBoardOpenUrl(undefined, undefined), null);
  assert.equal(resolveBoardOpenUrl({ offline: true, previewId: 'prev-1' }, undefined), null);
  for (const bad of ['javascript:alert(1)', 'data:text/html,<script>', 'file:///etc/passwd', 'http://user:pass@example.com/', '/relative']) {
    assert.equal(resolveBoardOpenUrl({ url: bad }, undefined), null, bad);
  }
});

test('[业务] openBoardInNewTab 仅放行 http/https 并携带 noopener 打开', () => {
  const calls = [];
  const fakeWindow = { opener: { secret: true } };
  const opener = (url, target, features) => {
    calls.push({ url, target, features });
    return fakeWindow;
  };
  const opened = openBoardInNewTab(proxyOrigin + '/sub', opener);
  assert.equal(opened, fakeWindow);
  assert.equal(fakeWindow.opener, null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, proxyOrigin + '/sub');
  assert.equal(calls[0].target, '_blank');
  assert.ok(calls[0].features.split(',').includes('noopener'));

  assert.equal(openBoardInNewTab('javascript:alert(1)', opener), null);
  assert.equal(calls.length, 1);
});
