// @ts-check
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { profileDirFor } from '../src/domains/kernel/project-location.mjs';
import { handleV14ProjectRoute } from '../src/domains/kernel/v14-routes.mjs';
import { cleanMultilineMarkdown, extractTurnReplyExcerpt, extractTurnReplyMarkdown } from '../src/domains/storage/thread-store.mjs';

const ORIGIN = 'http://127.0.0.1:4310';
const PAGE_TOKEN = 'test-page-token';

async function createTempWorkspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-pane-md-'));
  const projectDir = path.join(root, 'project');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'profile');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  await Promise.all([
    mkdir(descDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(miyooHomeDir, { recursive: true }),
  ]);
  return { root, projectDir, descDir, profileDir, miyooHomeDir };
}

function makeFakeRequest(method, url) {
  return {
    method,
    url,
    headers: {
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-page-token': PAGE_TOKEN,
    },
  };
}

function makeFakeRt(descDir, { agents = [], onStream = null } = {}) {
  return {
    descDir,
    verifyPageToken: token => token === PAGE_TOKEN,
    events: {
      clientCount: () => 1,
      emitThreadStream: payload => onStream?.(payload),
      agents: {
        snapshot: () => ({ agents }),
        getByLeaseToken: () => null,
        getRoutingCandidate: id => agents.find(a => a.agentId === id) ?? null,
      },
      sessionsBridge: {
        snapshot: () => ({ agents }),
        getSessionDoc: () => ({ sessions: {} }),
      },
    },
  };
}

test('POST /api/threads (#330): 多行 Markdown 经 extractTurnReplyMarkdown → saveThreadTurn → GET /api/threads 完整保留换行，replyExcerpt 保持单行摘要', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const markdownReply = [
    '# 方案摘要',
    '',
    '已收口为 3 块核心内容：',
    '',
    '- **收口为 3 块核心内容**：保留导航与明细',
    '- **既有内容完整保留**：参见 `Button.tsx` 与 https://example.com/docs',
    '',
    '```js',
    'const ok = true;',
    '```',
    '',
    '| 列A | 列B |',
    '| --- | --- |',
    '| 1 | 2 |',
  ].join('\n');

  assert.equal(cleanMultilineMarkdown('  第一行\r\n\r\n\r\n\r\n第二行\x07  '), '第一行\n\n第二行');
  const delta = [
    { index: 0, id: 'u1', role: 'user', kind: 'message', text: '整理一下改版方案' },
    { index: 1, id: 'a1', role: 'assistant', kind: 'thinking', text: '内部思考不应覆盖正文' },
    { index: 2, id: 'a2', role: 'assistant', kind: 'message', text: markdownReply },
    { index: 3, id: 't1', role: 'assistant', kind: 'tool_call', text: 'echo done' },
  ];
  assert.equal(extractTurnReplyMarkdown(delta), markdownReply);
  assert.ok(!extractTurnReplyExcerpt(delta).includes('\n'), 'replyExcerpt 须保持单行摘要契约');

  /** @type {any[]} */
  const streamed = [];
  const rt = makeFakeRt(ws.descDir, {
    agents: [{ agentId: 'agent-md-1', sessionId: 'orca-session-md-1', name: 'MD Agent', connectionMode: 'orca-direct', status: 'idle' }],
    onStream: ev => streamed.push(ev),
  });
  const hostAdapter = {
    sendToTarget: async () => ({ ok: true, requestId: 'req-md-1' }),
    waitForRequest: async () => ({ ok: true, state: 'done', summary: markdownReply }),
    readSession: async () => ({
      ok: true,
      raw: {
        messages: [
          { id: 'u-md-1', role: 'user', text: '整理一下改版方案' },
          { id: 'a-md-1', role: 'assistant', text: markdownReply },
        ],
      },
    }),
  };

  const postRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-md-330' },
      rt,
      profileDir: ws.profileDir,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: false,
      hostAdapter,
      directManager: {
        captureSessionCursor: async () => ({ count: 0, lastId: null, lastFingerprint: null }),
        sendWithMode: async () => ({ ok: true, requestId: 'req-md-1' }),
      },
      readJsonBody: async () => ({
        threadKey: '@pane:component-library',
        displayText: '整理一下改版方案',
        targetAgentId: 'agent-md-1',
      }),
    },
  );
  assert.equal(postRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 60));

  const repliedEvent = streamed.find(ev => ev.status === 'replied');
  assert.ok(repliedEvent, '应推送 replied 终态');
  assert.equal(repliedEvent.text, markdownReply, 'SSE replied 事件须保留完整多行 Markdown');

  const getRes = await handleV14ProjectRoute(
    makeFakeRequest('GET', '/api/threads?sceneGroupId=%40pane%3Acomponent-library'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-md-330' },
      rt,
      profileDir: ws.profileDir,
      isPublicReview: false,
      readJsonBody: async () => ({}),
    },
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.turns.length, 1);
  const turn = getRes.body.turns[0];
  const assistantMsg = turn.messages.find(m => m.role === 'assistant');
  assert.equal(assistantMsg?.text, markdownReply, 'GET /api/threads 须完整保留多行 Markdown');
  assert.ok(!turn.replyExcerpt.includes('\n'), 'replyExcerpt 索引摘要保持单行');
  assert.equal(turn.sessionId, undefined, '出站响应不得暴露 sessionId');
});

test('POST/GET /api/threads: 本地模式无 profileDir 且无 profile.json 时回退落盘至 profileDirFor(projectId) 运行库', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const projectId = 'proj-no-profile-json';
  const fallbackDir = profileDirFor(projectId, ws.miyooHomeDir);
  assert.equal(existsSync(path.join(fallbackDir, 'profile.json')), false, '前置条件：无 profile.json');

  const markdownReply = ['## 持久化验证', '', '- 第一行', '- 第二行'].join('\n');
  const rt = makeFakeRt(ws.descDir, {
    agents: [{ agentId: 'agent-fb-1', sessionId: 'orca-session-fb-1', name: 'FB Agent', connectionMode: 'orca-direct', status: 'idle' }],
  });
  const hostAdapter = {
    sendToTarget: async () => ({ ok: true, requestId: 'req-fb-1' }),
    waitForRequest: async () => ({ ok: true, state: 'done', summary: markdownReply }),
    readSession: async () => ({
      ok: true,
      raw: {
        messages: [
          { id: 'u-fb-1', role: 'user', text: '测试无 profile.json 落盘' },
          { id: 'a-fb-1', role: 'assistant', text: markdownReply },
        ],
      },
    }),
  };

  const postRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId },
      rt,
      profileDir: null,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: false,
      hostAdapter,
      directManager: {
        captureSessionCursor: async () => ({ count: 0, lastId: null, lastFingerprint: null }),
        sendWithMode: async () => ({ ok: true, requestId: 'req-fb-1' }),
      },
      readJsonBody: async () => ({
        threadKey: '@pane:component-library',
        displayText: '测试无 profile.json 落盘',
        targetAgentId: 'agent-fb-1',
      }),
    },
  );
  assert.equal(postRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 60));

  assert.equal(
    existsSync(path.join(fallbackDir, 'runtime-ledger.sqlite')),
    true,
    '应回退创建 runtime-ledger.sqlite 于 profileDirFor(projectId)',
  );

  const getRes = await handleV14ProjectRoute(
    makeFakeRequest('GET', '/api/threads?sceneGroupId=%40pane%3Acomponent-library'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId },
      rt,
      profileDir: null,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: false,
      readJsonBody: async () => ({}),
    },
  );
  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.turns.length, 1);
  const assistantMsg = getRes.body.turns[0].messages.find(m => m.role === 'assistant');
  assert.equal(assistantMsg?.text, markdownReply, '刷新后应从回退运行库读回完整多行 Markdown');
});

test('POST/GET /api/threads: 公网评审模式严禁回退创建本地 profileDir', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const projectId = 'proj-public-no-fallback';
  const fallbackDir = profileDirFor(projectId, ws.miyooHomeDir);
  const rt = makeFakeRt(ws.descDir);

  const postRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId },
      rt,
      profileDir: null,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: true,
      readJsonBody: async () => ({
        threadKey: '@pane:component-library',
        displayText: '不应落盘',
      }),
    },
  );
  assert.equal(postRes.status, 403);
  assert.equal(existsSync(fallbackDir), false, '公网评审模式不得创建本地 profileDir');

  const getRes = await handleV14ProjectRoute(
    makeFakeRequest('GET', '/api/threads?sceneGroupId=%40pane%3Acomponent-library'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId },
      rt,
      profileDir: null,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: true,
      readJsonBody: async () => ({}),
    },
  );
  assert.equal(getRes.status, 403);
  assert.equal(existsSync(fallbackDir), false, '公网评审模式 GET 也不得创建本地 profileDir');
});
