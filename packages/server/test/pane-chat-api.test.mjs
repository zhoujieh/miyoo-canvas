// @ts-check
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { writeComponentLibraryState } from '../src/component-library-store.mjs';
import { handleV14ProjectRoute } from '../src/v14-routes.mjs';

const ORIGIN = 'http://127.0.0.1:4310';
const PAGE_TOKEN = 'test-page-token';

async function createTempWorkspace() {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-pane-chat-'));
  const projectDir = path.join(root, 'project');
  const descDir = path.join(projectDir, 'canvas');
  const profileDir = path.join(root, 'profile');
  const miyooHomeDir = path.join(root, 'miyoo-home');
  const repoDir = path.join(root, 'design-repo');
  await Promise.all([
    mkdir(descDir, { recursive: true }),
    mkdir(profileDir, { recursive: true }),
    mkdir(miyooHomeDir, { recursive: true }),
    mkdir(path.join(repoDir, 'src'), { recursive: true }),
  ]);
  await writeFile(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'design-repo' }), 'utf8');
  await writeFile(path.join(repoDir, 'src', 'Button.tsx'), 'export const Button = () => null;\n', 'utf8');
  await writeFile(path.join(repoDir, 'src', 'Button.md'), '# Button\n用于主操作按钮\n', 'utf8');
  return { root, projectDir, descDir, profileDir, miyooHomeDir, repoDir };
}

function makeFakeRequest(method, url, headers = {}) {
  return {
    method,
    url,
    headers: {
      origin: ORIGIN,
      'sec-fetch-site': 'same-origin',
      'x-miyoo-page-token': PAGE_TOKEN,
      ...headers,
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

test('POST /api/threads: 面板直连不写 changes.json、服务端安全注入 repoPath/sourceFile/docFile 并支持 sceneGroupId 过滤查询', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  await writeComponentLibraryState({
    descDir: ws.descDir,
    profileDir: ws.profileDir,
    miyooHomeDir: ws.miyooHomeDir,
    localMount: { repoPath: ws.repoDir },
    library: {
      source: { name: '基准组件库', version: '1.0.0' },
      categories: [{ id: 'base', label: '基础' }],
      components: [{
        id: 'button',
        name: 'Button',
        zhName: '按钮',
        category: 'base',
        summary: '触发操作',
        sourceFile: 'src/Button.tsx',
        docFile: 'src/Button.md',
        whenToUse: ['提交表单'],
        whenNotToUse: ['导航跳转'],
      }],
    },
  });

  /** @type {Array<{ routing: any, text: string }>} */
  const sentMessages = [];
  /** @type {any[]} */
  const streamedEvents = [];
  const sessionId = 'orca-session-pane-1';
  const agentId = 'agent-pane-1';
  const rt = makeFakeRt(ws.descDir, {
    agents: [{ agentId, sessionId, name: 'Test Agent', connectionMode: 'orca-direct', status: 'idle' }],
    onStream: ev => streamedEvents.push(ev),
  });

  const directManager = {
    captureSessionCursor: async () => ({ count: 0, lastId: null, lastFingerprint: null }),
    sendWithMode: async ({ routing, text }) => {
      sentMessages.push({ routing, text });
      return { ok: true, requestId: 'req-pane-1' };
    },
  };

  const hostAdapter = {
    sendToTarget: async () => ({ ok: true, requestId: 'req-pane-1' }),
    waitForRequest: async () => ({ ok: true, state: 'done', summary: '推荐使用 `Button`' }),
    readSession: async () => ({ ok: false }),
  };

  // 1) POST 发送面板直连消息（故意携带伪造 repoPath 验证被忽略）
  const postRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-1' },
      rt,
      profileDir: ws.profileDir,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: false,
      hostAdapter,
      directManager,
      readJsonBody: async () => ({
        threadKey: '@pane:component-library',
        displayText: '帮我看下按钮规范',
        contextEnvelope: {
          view: 'detail',
          componentId: 'button',
          componentName: '按钮',
          repoPath: '/evil/injected/path',
        },
        targetAgentId: agentId,
        selectedSkills: ['astryx'],
      }),
    },
  );

  assert.equal(postRes.status, 200);
  assert.equal(postRes.body.ok, true);
  assert.equal(postRes.body.threadKey, '@pane:component-library');
  assert.ok(postRes.body.turnId.startsWith('turn_pane_'));
  assert.equal(postRes.body.sessionId, undefined, '出站响应不得暴露 sessionId');

  // 确认未写入 canvas/changes.json
  await assert.rejects(access(path.join(ws.descDir, 'changes.json')));

  // 确认服务端注入了真实 repoPath / sourceFile / docFile，且未采用客户端伪造路径
  assert.equal(sentMessages.length, 1);
  assert.match(sentMessages[0].text, /src\/Button\.tsx/);
  assert.match(sentMessages[0].text, /src\/Button\.md/);
  assert.ok(sentMessages[0].text.includes('组件库源码仓路径：'));
  assert.ok(!sentMessages[0].text.includes('/evil/injected/path'));
  assert.match(sentMessages[0].text, /用户指定技能：astryx/);

  // 确认 SSE 推送了 sceneGroupId 与 anchorId 为 @pane:component-library 的事件
  assert.ok(streamedEvents.some(ev => ev.sceneGroupId === '@pane:component-library' && ev.anchorId === '@pane:component-library'));

  // 2) GET /api/threads?sceneGroupId=@pane:component-library 可恢复干净的 displayText（不含宿主机路径）
  const getRes = await handleV14ProjectRoute(
    makeFakeRequest('GET', '/api/threads?sceneGroupId=%40pane%3Acomponent-library'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-1' },
      rt,
      profileDir: ws.profileDir,
      isPublicReview: false,
      readJsonBody: async () => ({}),
    },
  );

  assert.equal(getRes.status, 200);
  assert.equal(getRes.body.ok, true);
  assert.equal(getRes.body.turns.length, 1);
  const turn = getRes.body.turns[0];
  assert.equal(turn.messages[0].text, '帮我看下按钮规范');
  assert.ok(!JSON.stringify(turn).includes(ws.repoDir), '持久化轮次不得包含宿主机 repoPath');
});

test('POST /api/threads: 拒绝非白名单 threadKey、公网 403 与无可用 Agent 清晰报错', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));
  const rt = makeFakeRt(ws.descDir, { agents: [] });

  // 公网模式拒绝 403
  const pubRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-1' },
      rt,
      profileDir: ws.profileDir,
      isPublicReview: true,
      readJsonBody: async () => ({ threadKey: '@pane:component-library', displayText: 'hi' }),
    },
  );
  assert.equal(pubRes.status, 403);

  // 非白名单 threadKey 拒绝 400
  const badKeyRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-1' },
      rt,
      profileDir: ws.profileDir,
      isPublicReview: false,
      readJsonBody: async () => ({ threadKey: 'scene:evil', displayText: 'hi' }),
    },
  );
  assert.equal(badKeyRes.status, 400);
  assert.equal(badKeyRes.body.code, 'INVALID_THREAD_KEY');

  // 无可用 Agent 返回清晰 409 错误码，不静默吞错
  const noAgentRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-1' },
      rt,
      profileDir: ws.profileDir,
      isPublicReview: false,
      readJsonBody: async () => ({ threadKey: '@pane:requirement-board', displayText: '帮我看下看板' }),
    },
  );
  assert.equal(noAgentRes.status, 409);
  assert.equal(noAgentRes.body.code, 'TARGET_UNAVAILABLE');
});
