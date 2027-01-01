// @ts-check
import assert from 'node:assert/strict';
import { access, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { CHAT_ENABLED_PANE_IDS, PANE_THREAD_KEY_RE as SCHEMA_PANE_RE, buildPaneThreadKey } from '@miyoo/schema/surface-model';
import { PANE_THREAD_KEY_RE, buildPanePromptEnvelope, isAllowedPaneThreadKey } from '../src/domains/collab/pane-chat-api.mjs';
import { PANE_ENVELOPE_FORMATTERS } from '../src/domains/collab/pane-chat-envelope.mjs';
import { handleV14ProjectRoute } from '../src/domains/kernel/v14-routes.mjs';

const ORIGIN = 'http://127.0.0.1:4310';
const PAGE_TOKEN = 'test-runner-page-token';

test('[业务] pane-chat-api 正则与 pane-chat-envelope 查表与 @miyoo/schema 面板表严格同源', () => {
  assert.equal(PANE_THREAD_KEY_RE.source, SCHEMA_PANE_RE.source);
  assert.deepEqual(
    Object.keys(PANE_ENVELOPE_FORMATTERS).sort(),
    [...CHAT_ENABLED_PANE_IDS].sort(),
  );
  for (const paneId of CHAT_ENABLED_PANE_IDS) {
    assert.equal(isAllowedPaneThreadKey(buildPaneThreadKey(paneId)), true);
  }
});

test('isAllowedPaneThreadKey and buildPanePromptEnvelope support @pane:multi-device-runner full context', async () => {
  assert.equal(isAllowedPaneThreadKey('@pane:multi-device-runner'), true);
  assert.equal(isAllowedPaneThreadKey('__multi_device_runner__'), false);

  const prompt = await buildPanePromptEnvelope({
    threadKey: '@pane:multi-device-runner',
    displayText: '这个发布按钮点击没反应',
    contextEnvelope: {
      source: 'multi-device-runner',
      mode: 'h5',
      entryLabel: '微购商品发布页 H5 本地开发 (8083)',
      serviceId: 'goods-dev',
      route: '/goods/publish',
      startPath: '/static/index.html#/goods/publish',
      deviceLabel: 'iPhone 14',
      viewport: { width: 393, height: 852, orientation: 'portrait' },
      authState: 'logged-in',
    },
  });

  assert.match(prompt, /\[MiYoo 面板直连会话 · @pane:multi-device-runner\]/);
  assert.match(prompt, /当前体验端：H5/);
  assert.match(prompt, /当前应用环境：微购商品发布页 H5 本地开发 \(8083\) \(service: goods-dev\)/);
  assert.match(prompt, /当前页面路由：\/goods\/publish/);
  assert.match(prompt, /入口路径：\/static\/index\.html#\/goods\/publish/);
  assert.match(prompt, /当前机型与视口：iPhone 14 \(393×852 竖屏\)/);
  assert.match(prompt, /当前登录态：已登录/);
  assert.match(prompt, /用户请求：\n这个发布按钮点击没反应/);

  const nativePrompt = await buildPanePromptEnvelope({
    threadKey: '@pane:multi-device-runner',
    displayText: '首页闪退了',
    contextEnvelope: {
      mode: 'native',
      nativePlatform: 'ios',
      nativeApp: { bundleId: 'com.wego.album', entryRoute: '/home' },
    },
  });
  assert.match(nativePrompt, /当前体验端：端侧原生 \(ios\)/);
  assert.match(nativePrompt, /端侧原生目标：bundleId=com\.wego\.album · entryRoute=\/home/);
});

test('POST & GET /api/threads accept @pane:multi-device-runner without touching changes.json', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-runner-pane-'));
  const projectDir = path.join(root, 'project');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'profile');
  await Promise.all([mkdir(descDir, { recursive: true }), mkdir(profileDir, { recursive: true })]);
  t.after(() => rm(root, { recursive: true, force: true }));

  /** @type {string[]} */
  const sentPrompts = [];
  const agents = [{ agentId: 'agent-runner-1', sessionId: 'orca-runner-1', name: 'Runner Agent', connectionMode: 'orca-direct', status: 'idle' }];
  const rt = {
    descDir,
    verifyPageToken: (/** @type {string} */ token) => token === PAGE_TOKEN,
    events: {
      clientCount: () => 1,
      emitThreadStream: () => {},
      agents: {
        snapshot: () => ({ agents }),
        getByLeaseToken: () => null,
        getRoutingCandidate: (/** @type {string} */ id) => agents.find(a => a.agentId === id) ?? null,
      },
      sessionsBridge: {
        snapshot: () => ({ agents }),
        getSessionDoc: () => ({ sessions: {} }),
      },
    },
  };

  const makeReq = (/** @type {string} */ method, /** @type {string} */ url) => ({
    method,
    url,
    headers: { origin: ORIGIN, 'sec-fetch-site': 'same-origin', 'x-miyoo-page-token': PAGE_TOKEN },
  });

  const postRes = await handleV14ProjectRoute(makeReq('POST', '/api/threads'), '/api/threads', {
    origin: ORIGIN,
    meta: { projectDir, projectId: 'proj-runner' },
    rt,
    profileDir,
    isPublicReview: false,
    hostAdapter: {
      sendToTarget: async () => ({ ok: true, requestId: 'req-runner-1' }),
      waitForRequest: async () => ({ ok: true, state: 'done', summary: '已定位到按钮点击事件未绑定' }),
      readSession: async () => ({ ok: false }),
    },
    directManager: {
      captureSessionCursor: async () => ({ count: 0, lastId: null, lastFingerprint: null }),
      sendWithMode: async (/** @type {any} */ { text }) => {
        sentPrompts.push(text);
        return { ok: true, requestId: 'req-runner-1' };
      },
    },
    readJsonBody: async () => ({
      threadKey: '@pane:multi-device-runner',
      displayText: '帮我看下当前页面布局错位',
      targetAgentId: 'agent-runner-1',
      contextEnvelope: { mode: 'h5', serviceId: 'goods-dev', route: '/publish', deviceLabel: 'iPhone 14', viewport: { width: 393, height: 852, orientation: 'portrait' } },
    }),
  });

  assert.equal(postRes.status, 200);
  assert.equal(postRes.body.ok, true);
  assert.equal(sentPrompts.length, 1);
  assert.match(sentPrompts[0], /当前页面路由：\/publish/);
  assert.match(sentPrompts[0], /service: goods-dev/);

  const getRes = await handleV14ProjectRoute(
    makeReq('GET', '/api/threads?sceneGroupId=%40pane%3Amulti-device-runner'),
    '/api/threads',
    { origin: ORIGIN, meta: { projectDir, projectId: 'proj-runner' }, rt, profileDir, isPublicReview: false },
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.turns.length, 1);
  assert.deepEqual(getRes.body.turns[0].anchorIds, ['@pane:multi-device-runner']);
  await assert.rejects(access(path.join(descDir, 'changes.json')));
});
