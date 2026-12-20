import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  EXTERNAL_DIRECT_TEXT,
  LOOPBACK_CONNECT_TEXT,
  buildDirectConnectPrompt,
  classifyUnbridgedDirectBoard,
  connectBoardProxy,
  consumeConnectProxyResume,
  directPromptToToast,
  formatLoopbackConnectText,
  parseDirectLoopbackHttpUrl,
  saveConnectProxyResume,
} from '../../src/board/direct-board-connect.mjs';

test('[代理] parseDirectLoopbackHttpUrl 仅允许显式端口且无凭据的 http 本机回环地址', () => {
  assert.equal(parseDirectLoopbackHttpUrl('http://127.0.0.1:3000/app?x=1#y')?.origin, 'http://127.0.0.1:3000');
  assert.equal(parseDirectLoopbackHttpUrl('http://localhost:8080')?.origin, 'http://localhost:8080');
  assert.equal(parseDirectLoopbackHttpUrl('http://[::1]:5173/path')?.origin, 'http://[::1]:5173');

  for (const rejected of [
    '',
    'https://127.0.0.1:3000',
    'http://127.0.0.1',
    'http://localhost/app',
    'http://0.0.0.0:3000',
    'http://192.168.1.10:3000',
    'http://example.com:3000',
    'http://user:pass@127.0.0.1:3000',
    'http://127.0.0.1:0',
    'http://127.0.0.1:70000',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'data:text/html,<h1>x</h1>',
  ]) {
    assert.equal(parseDirectLoopbackHttpUrl(rejected), null, `应拒绝 ${rejected}`);
  }
});

test('[代理] classifyUnbridgedDirectBoard 与 directPromptToToast 区分回环接入、外部直连与已桥接画板', () => {
  const services = new Map([
    ['web', { id: 'web', origin: 'http://127.0.0.1:4100', proxy: true, proxyOrigin: 'http://web.demo.127.0.0.1.nip.io:47632' }],
    ['ext', { id: 'ext', origin: 'https://example.com', proxy: false }],
  ]);

  const loopbackBoard = { id: 'b-loop', source: { kind: 'url', url: 'http://127.0.0.1:5173/login' } };
  assert.deepEqual(classifyUnbridgedDirectBoard(loopbackBoard, services), {
    unbridged: true,
    kind: 'loopback',
    origin: 'http://127.0.0.1:5173',
    url: 'http://127.0.0.1:5173/login',
  });
  const loopPrompt = buildDirectConnectPrompt(loopbackBoard, services, 'v-key');
  let connectedPrompt = null;
  let closedCount = 0;
  const loopToast = directPromptToToast(loopPrompt, {
    onConnect: prompt => { connectedPrompt = prompt; },
    onClose: () => { closedCount += 1; },
  });
  assert.equal(loopToast.kind, 'direct-loopback');
  assert.equal(loopToast.text, formatLoopbackConnectText('http://127.0.0.1:5173'));
  assert.match(loopToast.text, /http:\/\/127\.0\.0\.1:5173/);
  assert.equal(directPromptToToast({ ...loopPrompt, origin: null }).text, LOOPBACK_CONNECT_TEXT);
  assert.equal(loopToast.action.label, '一键接入代理');
  assert.equal(loopToast.action.disabled, false);
  loopToast.action.onClick();
  assert.equal(connectedPrompt, loopPrompt);
  loopToast.onClose();
  assert.equal(closedCount, 1);

  const busyToast = directPromptToToast({ ...loopPrompt, busy: true });
  assert.equal(busyToast.action.label, '接入中…');
  assert.equal(busyToast.action.disabled, true);

  const externalBoard = { id: 'b-ext', source: { kind: 'url', url: 'https://example.com/landing' } };
  const extToast = directPromptToToast(buildDirectConnectPrompt(externalBoard, services, 'edit'), {
    onClose: () => { closedCount += 1; },
  });
  assert.equal(extToast.kind, 'direct-external');
  assert.equal(extToast.text, EXTERNAL_DIRECT_TEXT);
  assert.equal(extToast.action, undefined);
  assert.equal(typeof extToast.onClose, 'function');

  const unproxiedServiceBoard = { id: 'b-noproxy', source: { kind: 'url', service: 'ext', path: '/' } };
  assert.equal(classifyUnbridgedDirectBoard(unproxiedServiceBoard, services)?.kind, 'external');

  const disabledBridgeBoard = { id: 'b-nobridge', source: { kind: 'url', service: 'web', path: '/' }, embed: { bridge: false } };
  assert.equal(classifyUnbridgedDirectBoard(disabledBridgeBoard, services)?.kind, 'external');

  const bridgedBoard = { id: 'b-ok', source: { kind: 'url', service: 'web', path: '/' } };
  assert.equal(classifyUnbridgedDirectBoard(bridgedBoard, services), null);
  assert.equal(buildDirectConnectPrompt(bridgedBoard, services), null);
});

test('[代理] saveConnectProxyResume 与 consumeConnectProxyResume 仅一次消费且限制有效期', () => {
  const store = new Map();
  const mockStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, String(value)); },
    removeItem: key => { store.delete(key); },
  };

  assert.equal(saveConnectProxyResume(mockStorage, 'demo-slug', { boardId: 'b-loop', mode: 'edit', now: 1000 }), true);
  assert.deepEqual(consumeConnectProxyResume(mockStorage, 'demo-slug', 5000), { boardId: 'b-loop', mode: 'edit' });
  assert.equal(consumeConnectProxyResume(mockStorage, 'demo-slug', 5000), null);

  saveConnectProxyResume(mockStorage, 'demo-slug', { boardId: 'b-loop', mode: 'edit', now: 1000 });
  assert.equal(consumeConnectProxyResume(mockStorage, 'demo-slug', 20000), null);
});

test('[鉴权] connectBoardProxy 携带页面 CSRF 令牌请求服务端接口', async () => {
  const prevWindow = globalThis.window;
  globalThis.window = { location: { pathname: '/proj-a/' } };
  try {
    let captured = null;
    const result = await connectBoardProxy({
      boardId: 'board/1',
      origin: 'http://127.0.0.1:5173',
      pageToken: 'tok-xyz',
      fetchImpl: async (url, init) => {
        captured = { url, init };
        return new Response(JSON.stringify({ ok: true, service: { id: 'local-5173', proxyOrigin: 'http://local-5173.proj-a.127.0.0.1.nip.io:47632' } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      },
    });
    assert.equal(result.ok, true);
    assert.equal(result.status, 200);
    assert.equal(captured.url, '/proj-a/api/boards/board%2F1/connect-proxy');
    assert.equal(captured.init.method, 'POST');
    assert.equal(captured.init.headers['X-Miyoo-Page-Token'], 'tok-xyz');
    assert.deepEqual(JSON.parse(captured.init.body), { origin: 'http://127.0.0.1:5173' });
  } finally {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  }
});

test('[代理] StatusBar 按需渲染回环接入提示条与外部不可编辑提示条且默认不留常驻说明', async () => {
  const { StatusBar } = await loadBundledModule('src/workspace/status-bar.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { createSlotRegistry } = await loadBundledModule('src/workspace/workspace-registry.mjs');
  const registry = createSlotRegistry();

  const idleHtml = renderToStaticMarkup(
    React.createElement(StatusBar, { connected: true, hasAgents: false, registry, controlsRef: null, message: null }),
  );
  assert.doesNotMatch(idleHtml, /data-testid="workspace-toast"/);

  const loopbackToast = directPromptToToast(
    buildDirectConnectPrompt({ id: 'b1', source: { kind: 'url', url: 'http://127.0.0.1:5173' } }, new Map()),
    { onConnect: () => {}, onClose: () => {} },
  );
  const loopbackHtml = renderToStaticMarkup(
    React.createElement(StatusBar, { connected: true, hasAgents: false, registry, controlsRef: null, message: loopbackToast }),
  );
  assert.match(loopbackHtml, /data-toast-kind="direct-loopback"/);
  assert.match(loopbackHtml, /本机直连画板（http:\/\/127\.0\.0\.1:5173）未接入画布代理，无法编辑元素属性/);
  assert.match(loopbackHtml, /一键接入代理/);
  assert.match(loopbackHtml, /data-testid="workspace-toast-action"/);
  assert.match(loopbackHtml, /data-testid="workspace-toast-close"/);

  const externalToast = directPromptToToast(
    buildDirectConnectPrompt({ id: 'b2', source: { kind: 'url', url: 'https://example.com' } }, new Map()),
    { onClose: () => {} },
  );
  const externalHtml = renderToStaticMarkup(
    React.createElement(StatusBar, { connected: true, hasAgents: false, registry, controlsRef: null, message: externalToast }),
  );
  assert.match(externalHtml, /data-toast-kind="direct-external"/);
  assert.match(externalHtml, /外部直连页面未接入画布代理，无法编辑元素属性/);
  assert.doesNotMatch(externalHtml, /data-testid="workspace-toast-action"/);
  assert.match(externalHtml, /data-testid="workspace-toast-close"/);
});
