// @ts-check
import assert from 'node:assert/strict';
import { access, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { mkdir } from 'node:fs/promises';
import { writeComponentLibraryState } from '../src/domains/collab/component-library-store.mjs';
import { handleV14ProjectRoute } from '../src/domains/kernel/v14-routes.mjs';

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

test('POST /api/threads (#292): 裸 Bot UUID / targetBotId / bot: 前缀经 listBots 路由至 Bot，捕获发前游标并推送无历史串台回复', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const BOT_ID = '36ca9738-6d26-4889-b010-55084598b9a2';
  const BOT_SESSION_ID = 'orca_session_id:bot-home-wego-1';
  const availableBots = [{
    id: BOT_ID,
    host: 'orca',
    name: 'WEGO',
    status: 'available',
    targetAddress: 'bot:WEGO',
  }];

  /** @type {Array<{ label: string, body: any }>} */
  const cases = [
    { label: '裸 Bot UUID 传在 targetAgentId', body: { targetAgentId: BOT_ID } },
    { label: '显式 targetBotId', body: { targetBotId: BOT_ID } },
    { label: 'bot:<id> 前缀', body: { targetAgentId: `bot:${BOT_ID}` } },
    { label: 'bot:orca:<id> 前缀', body: { targetAgentId: `bot:orca:${BOT_ID}` } },
  ];

  /** @type {string[]} */
  const allEnsureCalls = [];

  for (const tc of cases) {
    /** @type {any[]} */
    const streamedEvents = [];
    /** @type {string[]} */
    const cursorCalls = [];
    /** @type {any[]} */
    const sentToBotCalls = [];
    let sessionMessages = [
      { id: 'old-1', role: 'user', text: '昨天的旧问题' },
      { id: 'old-2', role: 'assistant', text: '昨天的旧回复' },
    ];
    let resolveWait;
    const waitPromise = new Promise(resolve => { resolveWait = resolve; });

    const rt = makeFakeRt(ws.descDir, {
      agents: [],
      onStream: ev => streamedEvents.push(ev),
    });

    const hostAdapter = {
      name: 'orca',
      defaultHost: 'orca',
      canListBots: true,
      canSendToBot: true,
      canEnsureBotTools: true,
      listBots: async () => ({ ok: true, bots: availableBots }),
      resolveBotHomeChatSession: async () => ({ ok: true, sessionId: BOT_SESSION_ID, selector: 'WEGO' }),
      ensureBotTools: async args => {
        allEnsureCalls.push(args?.bot?.id ?? args?.botId ?? '');
        return { ok: true, supported: true, ensured: true, added: false, alreadyPresent: true };
      },
      sendToBot: async args => {
        sentToBotCalls.push(args);
        sessionMessages = [
          ...sessionMessages,
          { id: 'new-u-1', role: 'user', text: args.text },
          { id: 'new-a-1', role: 'assistant', text: `WEGO 新回复 (${tc.label})` },
        ];
        resolveWait({ ok: true, state: 'done', summary: `WEGO 摘要 (${tc.label})` });
        return { ok: true, accepted: true, status: 'accepted', mode: 'enqueue', targetAddress: 'bot:WEGO', sessionId: BOT_SESSION_ID, requestId: `req-${BOT_ID.slice(0, 6)}` };
      },
      waitForRequest: async () => waitPromise,
      readSession: async () => ({ ok: true, raw: { messages: sessionMessages } }),
    };

    const directManager = {
      captureSessionCursor: async ({ sessionId }) => {
        cursorCalls.push(sessionId);
        return { count: sessionMessages.length, lastId: sessionMessages.at(-1)?.id ?? null, lastFingerprint: null };
      },
    };

    const postRes = await handleV14ProjectRoute(
      makeFakeRequest('POST', '/api/threads'),
      '/api/threads',
      {
        origin: ORIGIN,
        meta: { projectDir: ws.projectDir, projectId: 'proj-bot-1' },
        rt,
        profileDir: ws.profileDir,
        miyooHomeDir: ws.miyooHomeDir,
        isPublicReview: false,
        hostAdapter,
        directManager,
        readJsonBody: async () => ({
          threadKey: '@pane:component-library',
          displayText: `请检查按钮 (${tc.label})`,
          ...tc.body,
        }),
      },
    );

    assert.equal(postRes.status, 200, tc.label);
    assert.equal(postRes.body.ok, true, tc.label);
    assert.equal(postRes.body.requestId, `req-${BOT_ID.slice(0, 6)}`, tc.label);
    assert.equal(sentToBotCalls.length, 1, tc.label);
    assert.equal(sentToBotCalls[0].botId, BOT_ID, tc.label);
    assert.deepEqual(cursorCalls, [BOT_SESSION_ID], tc.label);
    assert.equal(allEnsureCalls.length, 1, `${tc.label}: ensureBotToolsOnce 应执行且按 Bot 去重`);

    await new Promise(resolve => setTimeout(resolve, 40));
    const repliedEvent = streamedEvents.find(ev => ev.status === 'replied');
    assert.ok(repliedEvent, `${tc.label}: 应推送 replied 终态`);
    assert.equal(repliedEvent.text, `WEGO 新回复 (${tc.label})`, `${tc.label}: 仅推送本次新回复，不混入旧历史`);
    assert.ok(!repliedEvent.text.includes('昨天的旧回复'), tc.label);

    await assert.rejects(access(path.join(ws.descDir, 'changes.json')));
  }
});

test('POST /api/threads (#292): 发前游标缺失时仅截取本次 prompt 之后的新回复，且 sendToBot 无 sessionId 仍等待 waitForRequest', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const BOT_ID = '36ca9738-6d26-4889-b010-55084598b9a2';
  const BOT_SESSION_ID = 'orca_session_id:bot-home-fallback';
  /** @type {any[]} */
  const streamedEvents = [];
  const rt = makeFakeRt(ws.descDir, {
    agents: [],
    onStream: ev => streamedEvents.push(ev),
  });

  /** @type {any[]} */
  let sessionMessages = [];
  const hostAdapter = {
    name: 'orca',
    defaultHost: 'orca',
    canListBots: true,
    canSendToBot: true,
    listBots: async () => ({
      ok: true,
      bots: [{ id: BOT_ID, host: 'orca', name: 'WEGO', status: 'available', targetAddress: 'bot:WEGO' }],
    }),
    // 故意不提供 resolveBotHomeChatSession，模拟发前游标为 null
    sendToBot: async args => {
      sessionMessages = [
        { id: 'hist-1', role: 'user', text: '旧消息' },
        { id: 'hist-2', role: 'assistant', text: '历史旧回复绝不能串台' },
        { id: 'cur-u', role: 'user', text: args.text },
        { id: 'cur-a', role: 'assistant', text: '本次真实回复' },
      ];
      return { ok: true, accepted: true, status: 'accepted', mode: 'enqueue', targetAddress: 'bot:WEGO', sessionId: BOT_SESSION_ID, requestId: 'req-fallback-1' };
    },
    waitForRequest: async () => ({ ok: true, state: 'done', summary: '兜底摘要' }),
    readSession: async () => ({ ok: true, raw: { messages: sessionMessages } }),
  };

  const postRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-bot-2' },
      rt,
      profileDir: ws.profileDir,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: false,
      hostAdapter,
      directManager: { captureSessionCursor: async () => null },
      readJsonBody: async () => ({
        threadKey: '@pane:requirement-board',
        displayText: '帮我看下进度',
        targetBotId: BOT_ID,
      }),
    },
  );
  assert.equal(postRes.status, 200);
  await new Promise(resolve => setTimeout(resolve, 40));
  const replied = streamedEvents.find(ev => ev.status === 'replied');
  assert.ok(replied, '应推送 replied');
  assert.equal(replied.text, '本次真实回复');
  assert.ok(!replied.text.includes('历史旧回复绝不能串台'));
});

test('POST /api/threads (#301): 默认走 steer、显式 enqueue 仍尊重，且忙时旧任务输出位于 cursorBefore 之后绝不串台', async t => {
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const BOT_ID = '36ca9738-6d26-4889-b010-55084598b9a2';
  const BOT_SESSION_ID = 'orca_session_id:bot-home-busy';
  const availableBots = [{ id: BOT_ID, host: 'orca', name: 'WEGO', status: 'available', targetAddress: 'bot:WEGO' }];

  // 1) 未传 deliveryMode 默认 steer；显式传 enqueue 尊重 enqueue
  const modes = [];
  for (const reqMode of [undefined, 'enqueue']) {
    const streamed = [];
    let sessionMessages = [
      { id: 'old-u', role: 'user', text: '旧画板修改单' },
      { id: 'old-a-1', role: 'assistant', text: '正在改旧画板...' },
    ];
    let resolveWait;
    const waitPromise = new Promise(resolve => { resolveWait = resolve; });
    const rt = makeFakeRt(ws.descDir, { agents: [], onStream: ev => streamed.push(ev) });
    let capturedPrompt = '';

    const hostAdapter = {
      name: 'orca',
      defaultHost: 'orca',
      canListBots: true,
      canSendToBot: true,
      listBots: async () => ({ ok: true, bots: availableBots }),
      resolveBotHomeChatSession: async () => ({ ok: true, sessionId: BOT_SESSION_ID, selector: 'WEGO' }),
      sendToBot: async args => {
        modes.push(args.mode);
        capturedPrompt = args.text;
        // 模拟：Bot 正忙于旧任务，在 cursorBefore 之后先输出旧任务总结（此时我们的 user prompt 尚未落盘）
        sessionMessages = [
          ...sessionMessages,
          { id: 'old-a-2', role: 'assistant', text: '旧任务最终总结绝不能串台' },
        ];
        return { ok: true, accepted: true, status: 'accepted', mode: args.mode, targetAddress: 'bot:WEGO', sessionId: BOT_SESSION_ID, requestId: `req-301-${modes.length}` };
      },
      waitForRequest: async () => waitPromise,
      readSession: async () => ({ ok: true, raw: { messages: sessionMessages } }),
    };

    const postRes = await handleV14ProjectRoute(
      makeFakeRequest('POST', '/api/threads'),
      '/api/threads',
      {
        origin: ORIGIN,
        meta: { projectDir: ws.projectDir, projectId: 'proj-301' },
        rt,
        profileDir: ws.profileDir,
        miyooHomeDir: ws.miyooHomeDir,
        isPublicReview: false,
        hostAdapter,
        directManager: {
          captureSessionCursor: async () => ({ count: sessionMessages.length, lastId: 'old-a-1', lastFingerprint: null }),
        },
        readJsonBody: async () => ({
          threadKey: '@pane:requirement-board',
          displayText: '帮我看下需求状态',
          targetBotId: BOT_ID,
          ...(reqMode !== undefined ? { deliveryMode: reqMode } : {}),
        }),
      },
    );
    assert.equal(postRes.status, 200);

    // 等待超过一次 streaming observer 轮询（2s+）前不出现旧任务总结串台
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(streamed.some(ev => String(ev.text ?? '').includes('旧任务最终总结绝不能串台')), false);

    // 现在模拟我们的 user prompt + 助手真实回复落盘，随后 waitForRequest 完成
    sessionMessages = [
      ...sessionMessages,
      { id: 'new-u', role: 'user', text: capturedPrompt },
      { id: 'new-a', role: 'assistant', text: `纯净面板回复-${modes.length}` },
    ];
    resolveWait({ ok: true, state: 'done', summary: '兜底' });
    await new Promise(resolve => setTimeout(resolve, 40));

    const replied = streamed.find(ev => ev.status === 'replied');
    assert.ok(replied);
    assert.equal(replied.text, `纯净面板回复-${modes.length}`);
    assert.equal(replied.text.includes('旧任务最终总结绝不能串台'), false);
  }
  assert.deepEqual(modes, ['steer', 'enqueue']);
});

test('POST /api/threads (#320): sendToBot 提取嵌套 receipt/mutation requestId 并正常启动回复监听推送 replied', async t => {
  const { createOrcaHostAdapter } = await import('../src/domains/agents-host/host-wakeup.mjs');
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const BOT_ID = '36ca9738-6d26-4889-b010-55084598b9a2';
  const BOT_SESSION_ID = 'orca_session_id:bot-home-nested-320';
  const cases = [
    { label: 'receipt.requestId', requestId: 'req-bot-nested-1', result: { status: 'accepted', receipt: { requestId: 'req-bot-nested-1' } } },
    { label: 'mutation.requestId', requestId: 'req-bot-nested-2', result: { status: 'accepted', mutation: { requestId: 'req-bot-nested-2' } } },
  ];

  for (const tc of cases) {
    /** @type {any[]} */
    const streamed = [];
    let sentPrompt = '';
    const waitedRequestIds = [];
    const sessionMessages = [];

    const execFileImpl = async (_bin, args) => {
      if (args[0] === 'bot' && args[1] === 'list') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { bots: [{ id: BOT_ID, name: 'WEGO', status: 'available' }] },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'chats') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { chats: [{ id: BOT_SESSION_ID, home: true, homeOf: 'owner' }] },
          }),
          stderr: '',
        };
      }
      if (args[0] === 'bot' && args[1] === 'tools') {
        return {
          stdout: JSON.stringify({ ok: true, result: { tools: [{ name: 'miyoo-canvas' }] } }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'send') {
        sentPrompt = args[3];
        sessionMessages.push({ id: `u-${tc.requestId}`, role: 'user', text: sentPrompt });
        sessionMessages.push({ id: `a-${tc.requestId}`, role: 'assistant', text: `嵌套回执回复 (${tc.label})` });
        return {
          stdout: JSON.stringify({ ok: true, result: tc.result }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'wait') {
        waitedRequestIds.push(args[2]);
        return {
          stdout: JSON.stringify({ ok: true, result: { state: 'done', summary: `摘要 (${tc.label})` } }),
          stderr: '',
        };
      }
      if (args[0] === 'agent' && args[1] === 'read') {
        return {
          stdout: JSON.stringify({ ok: true, result: { messages: sessionMessages } }),
          stderr: '',
        };
      }
      throw new Error(`unexpected cli args: ${args.join(' ')}`);
    };

    const hostAdapter = createOrcaHostAdapter({ execFileImpl });
    const directRes = await hostAdapter.sendToBot({ botId: BOT_ID, sessionId: BOT_SESSION_ID, text: 'hi' });
    assert.equal(directRes.ok, true, tc.label);
    assert.equal(directRes.requestId, tc.requestId, `${tc.label}: sendToBot 必须提取嵌套 requestId`);

    // 清理上一轮直连消息，重新走完整的 POST /api/threads 链路
    sessionMessages.length = 0;
    waitedRequestIds.length = 0;
    const rt = makeFakeRt(ws.descDir, { agents: [], onStream: ev => streamed.push(ev) });
    const postRes = await handleV14ProjectRoute(
      makeFakeRequest('POST', '/api/threads'),
      '/api/threads',
      {
        origin: ORIGIN,
        meta: { projectDir: ws.projectDir, projectId: 'proj-320' },
        rt,
        profileDir: ws.profileDir,
        miyooHomeDir: ws.miyooHomeDir,
        isPublicReview: false,
        hostAdapter,
        directManager: {
          captureSessionCursor: async () => ({ count: 0, lastId: null, lastFingerprint: null }),
        },
        readJsonBody: async () => ({
          threadKey: '@pane:component-library',
          displayText: `绑定并接入组件库 (${tc.label})`,
          targetBotId: BOT_ID,
        }),
      },
    );

    assert.equal(postRes.status, 200, tc.label);
    assert.equal(postRes.body.requestId, tc.requestId, tc.label);
    await new Promise(resolve => setTimeout(resolve, 60));

    assert.deepEqual(waitedRequestIds, [tc.requestId], `${tc.label}: startPaneReplyWatcher 应启动 waitForRequest`);
    const replied = streamed.find(ev => ev.status === 'replied');
    assert.ok(replied, `${tc.label}: 应推送 replied 终态`);
    assert.equal(replied.text, `嵌套回执回复 (${tc.label})`, tc.label);
  }
});

test('GET /api/threads (#327): 孤儿 running 轮次自动自愈（补齐回复/超时收敛/保护活跃 watcher）', async t => {
  const { saveThreadTurn, listThreadTurns } = await import('../src/domains/storage/thread-store.mjs');
  const ws = await createTempWorkspace();
  t.after(() => rm(ws.root, { recursive: true, force: true }));

  const oldTs = new Date(Date.now() - 60_000).toISOString();
  const threadKey = '@pane:component-library';
  const orphanMarkdownReply = 'Button 用于主操作触发，同一区域最多一个主按钮：\n\n- **主要操作**：提交与确认\n- **次要操作**：取消与返回';

  // 场景 A：重启后无活跃 watcher，readSession 返回该轮之后的真实助手回复 → 自动补齐并收敛为 replied
  await saveThreadTurn({
    projectDir: ws.projectDir,
    profileDir: ws.profileDir,
    projectId: 'proj-327',
    turn: {
      turnId: 'turn_pane_orphan_reply',
      sessionId: 'orca_session_id:orphan-reply',
      agentId: 'agent-327',
      anchorIds: [threadKey],
      cursorBefore: { count: 1, lastId: 'm0', lastFingerprint: null },
      messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: '请说明 Button 用法', ts: oldTs }],
      replyExcerpt: '',
      status: 'running',
      source: 'pane-direct',
      createdAt: oldTs,
    },
  });

  // 场景 B：重启后无活跃 watcher，readSession 无新回复 → 自动收敛为 timeout
  await saveThreadTurn({
    projectDir: ws.projectDir,
    profileDir: ws.profileDir,
    projectId: 'proj-327',
    turn: {
      turnId: 'turn_pane_orphan_timeout',
      sessionId: 'orca_session_id:orphan-timeout',
      agentId: 'agent-327',
      anchorIds: [threadKey],
      cursorBefore: { count: 1, lastId: 't0', lastFingerprint: null },
      messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: '不会回复的问题', ts: oldTs }],
      replyExcerpt: '',
      status: 'running',
      source: 'pane-direct',
      createdAt: oldTs,
    },
  });

  const hostAdapter = {
    readSession: async ({ sessionId }) => {
      if (sessionId === 'orca_session_id:orphan-reply') {
        return {
          ok: true,
          raw: {
            messages: [
              { id: 'm0', role: 'user', text: '旧消息' },
              { id: 'm1', role: 'user', text: `[MiYoo 面板直连会话 · ${threadKey}]\n\n用户请求：\n请说明 Button 用法` },
              { id: 'm2', role: 'assistant', text: orphanMarkdownReply },
            ],
          },
        };
      }
      return { ok: true, raw: { messages: [{ id: 't0', role: 'user', text: '不会回复的问题' }] } };
    },
  };

  const rt = makeFakeRt(ws.descDir, { agents: [] });
  const getRes = await handleV14ProjectRoute(
    makeFakeRequest('GET', `/api/threads?anchorId=${encodeURIComponent(threadKey)}`),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-327' },
      rt,
      profileDir: ws.profileDir,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: false,
      hostAdapter,
    },
  );

  assert.equal(getRes.status, 200);
  const byId = new Map(getRes.body.turns.map(item => [item.turnId, item]));
  const turnA = byId.get('turn_pane_orphan_reply');
  const turnB = byId.get('turn_pane_orphan_timeout');
  assert.equal(turnA.status, 'replied');
  assert.match(turnA.replyExcerpt, /Button 用于主操作触发/);
  assert.ok(!turnA.replyExcerpt.includes('\n'), '孤儿自愈 replyExcerpt 须保持单行摘要');
  const turnAAssistant = turnA.messages.find(m => m.role === 'assistant');
  assert.equal(turnAAssistant?.text, orphanMarkdownReply, '孤儿自愈 messages 须完整保留多行 Markdown 换行');
  assert.equal(turnB.status, 'timeout');
  assert.equal(turnB.replyExcerpt, '连接已中断或等待超时，未收到回复');

  // 确认持久化已落盘
  const persisted = await listThreadTurns({ projectDir: ws.projectDir, profileDir: ws.profileDir, anchorId: threadKey });
  const persistedById = new Map(persisted.map(item => [item.turnId, item]));
  assert.equal(persistedById.get('turn_pane_orphan_reply').status, 'replied');
  assert.equal(persistedById.get('turn_pane_orphan_timeout').status, 'timeout');

  // 场景 C：存在本进程活跃 watcher 时绝不误收敛
  /** @type {(v: any) => void} */
  let resolveWait = () => {};
  const activeWatcherAdapter = {
    sendToTarget: async () => ({ ok: true, requestId: 'req-active-327' }),
    waitForRequest: () => new Promise(resolve => { resolveWait = resolve; }),
    readSession: async () => ({ ok: true, raw: { messages: [] } }),
  };
  const activeRt = makeFakeRt(ws.descDir, {
    agents: [{ agentId: 'agent-active-327', sessionId: 'orca_session_id:active-327', name: 'Active', connectionMode: 'orca-direct', status: 'idle' }],
  });
  const postRes = await handleV14ProjectRoute(
    makeFakeRequest('POST', '/api/threads'),
    '/api/threads',
    {
      origin: ORIGIN,
      meta: { projectDir: ws.projectDir, projectId: 'proj-327' },
      rt: activeRt,
      profileDir: ws.profileDir,
      miyooHomeDir: ws.miyooHomeDir,
      isPublicReview: false,
      hostAdapter: activeWatcherAdapter,
      directManager: {
        captureSessionCursor: async () => ({ count: 0, lastId: null, lastFingerprint: null }),
        sendWithMode: async () => ({ ok: true, requestId: 'req-active-327' }),
      },
      readJsonBody: async () => ({
        threadKey,
        displayText: '正在等待中的问题',
        targetAgentId: 'agent-active-327',
      }),
    },
  );
  assert.equal(postRes.status, 200);
  const activeTurnId = postRes.body.turnId;
  // 人工把 createdAt 改老，验证仅靠 activePaneWatchers 即可保护不被误收敛
  const { reconcileStalePaneTurns } = await import('../src/domains/collab/pane-chat-api.mjs');
  const activeTurnList = await listThreadTurns({ projectDir: ws.projectDir, profileDir: ws.profileDir, anchorId: threadKey });
  const activeTurn = activeTurnList.find(item => item.turnId === activeTurnId);
  assert.ok(activeTurn);
  const reconciled = await reconcileStalePaneTurns({
    turns: [{ ...activeTurn, createdAt: oldTs }],
    meta: { projectDir: ws.projectDir, projectId: 'proj-327' },
    profileDir: ws.profileDir,
    hostAdapter: activeWatcherAdapter,
  });
  assert.equal(reconciled.find(item => item.turnId === activeTurnId).status, 'running', '活跃 watcher 轮次绝不得被误收敛');
  resolveWait({ ok: true, state: 'done', summary: '正常完成' });
  await new Promise(resolve => setTimeout(resolve, 40));
});
