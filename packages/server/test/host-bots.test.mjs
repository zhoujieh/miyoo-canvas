import assert from 'node:assert/strict';
import { chmod, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createOrcaAgentCatalogAdapter } from '../../canvas/src/agents/agent-catalog-adapter.mjs';
import { handleAgentsBotsRoute } from '../src/agents-bots-api.mjs';
import { getBotSelection, readAgentSessions, setBotSelection } from '../src/agent-sessions.mjs';
import {
  buildBotAgentId,
  extractSoulFirstParagraph,
  normalizeBotDescriptor,
  readSafeLocalBotAvatar,
  validateBotSelection,
} from '../src/host-bots.mjs';
import { createOrcaHostAdapter, hashDeliveryText, resolveHostAdapter } from '../src/host-wakeup.mjs';
import { createOrcaDirectManager, dispatchWithMode, normalizeDeliveryMode } from '../src/orca-direct.mjs';
import { checkPublicProjectRoute } from '../src/public-review-guard.mjs';
import { formatWakeupBatchMessage, resolveDispatchPlan, resolveItemRouting } from '../src/wakeup-message.mjs';

const TINY_PNG = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360f8cf0000000501010018dd8db40000000049454e44ae426082',
  'hex',
);

const PROJECT_ID = 'proj-bot-test';
const SESSION_ID = 'orca_session_id:11111111-2222-3333-4444-555555555555';

async function createTempEnv(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-host-bots-'));
  const miyooHome = path.join(root, 'miyoo-home');
  const projectDir = path.join(root, 'project');
  const profileDir = path.join(miyooHome, 'projects', PROJECT_ID);
  const botsRoot = path.join(root, 'bots');
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  await mkdir(projectDir, { recursive: true });
  await mkdir(botsRoot, { recursive: true });
  t.after(async () => {
    await rm(root, { recursive: true, force: true });
  });
  return { root, miyooHome, projectDir, profileDir, botsRoot };
}

function makeFakeRequest({ method = 'GET', url = '/api/agents/bots', headers = {}, body = null } = {}) {
  const payload = body !== null ? Buffer.from(typeof body === 'string' ? body : JSON.stringify(body), 'utf8') : null;
  const req = {
    method,
    url,
    headers: {
      ...(payload ? { 'content-type': 'application/json', 'content-length': String(payload.length) } : {}),
      ...headers,
    },
    iterator() {
      return (async function* gen() {
        if (payload) yield payload;
      })();
    },
  };
  return req;
}

function createCustomMockAdapter({
  bots = [],
  onSendToBot = null,
  onSend = null,
  avatarById = new Map(),
} = {}) {
  const sentCalls = [];
  return {
    name: 'custom-adapter',
    defaultHost: 'custom-adapter',
    sentCalls,
    supportsHost: host => host === 'custom-adapter',
    async listBots() {
      return { ok: true, bots };
    },
    async getBotAvatar({ host, id }) {
      if (host !== 'custom-adapter') return { ok: false, status: 404 };
      return avatarById.get(id) ?? { ok: false, status: 404 };
    },
    async sendToBot(params) {
      sentCalls.push({ channel: 'bot', ...params });
      if (onSendToBot) return onSendToBot(params);
      return { ok: true, accepted: true, status: 'accepted', mode: params.mode ?? 'enqueue', requestId: 'custom-req-1' };
    },
    async send(params) {
      sentCalls.push({ channel: 'session', ...params });
      if (onSend) return onSend(params);
      return { ok: true, accepted: true, status: 'accepted', mode: params.mode ?? 'enqueue', requestId: 'custom-sess-1' };
    },
    async ensureBotTools(params) {
      return { ok: true, supported: true, ensured: true, botId: params?.botId ?? null };
    },
    async notifyAcceptance(params) {
      return { ok: true, supported: true, notified: true, batchId: params?.batchId ?? null };
    },
    buildCoordinatorHint({ bot }) {
      return bot?.name ? `CUSTOM_HINT:${bot.name}` : '';
    },
  };
}

test('HostAdapter bot contract works end-to-end with non-Orca custom-adapter', async t => {
  const { projectDir, profileDir } = await createTempEnv(t);
  const customBots = [
    {
      id: 'alpha-bot',
      host: 'custom-adapter',
      name: 'Alpha Coordinator',
      avatarUrl: 'https://example.com/alpha.png',
      description: 'Tracks layout polish',
      status: 'available',
      targetAddress: 'custom:room:alpha',
    },
    {
      id: 'beta-bot',
      host: 'custom-adapter',
      name: 'Beta Coordinator',
      avatarUrl: ['', 'Users', 'secret', 'private', 'beta.png'].join('/'),
      description: `Handles backend reviews at ${['', 'home', 'alice', 'secret'].join('/')}`,
      status: 'available',
      targetAddress: 'custom:room:beta',
    },
    {
      id: 'paused-bot',
      host: 'custom-adapter',
      name: 'Paused Bot',
      avatarUrl: null,
      description: 'Currently paused',
      status: 'paused',
      targetAddress: 'custom:room:paused',
    },
  ];
  const rawAdapter = createCustomMockAdapter({ bots: customBots });
  const resolved = resolveHostAdapter(rawAdapter);
  assert.equal(resolved.defaultHost, 'custom-adapter');
  assert.equal(resolved.canListBots, true);
  assert.equal(resolved.canSendToBot, true);
  assert.equal(resolved.canEnsureBotTools, true);
  assert.equal(resolved.canNotifyAcceptance, true);
  assert.equal(resolved.canBuildCoordinatorHint, true);

  const origin = 'http://127.0.0.1:48123';
  const pageToken = 'valid-token-123';
  const verifyPageToken = tok => tok === pageToken;

  // GET /api/agents/bots returns sanitized BotDescriptor list
  const listRes = await handleAgentsBotsRoute(
    makeFakeRequest({
      method: 'GET',
      url: '/api/agents/bots',
      headers: { referer: `${origin}/demo/`, 'sec-fetch-site': 'same-origin' },
    }),
    '/api/agents/bots',
    origin,
    { projectDir, profileDir, projectId: PROJECT_ID, hostAdapter: rawAdapter, verifyPageToken },
  );
  assert.equal(listRes.status, 200);
  assert.equal(listRes.body.ok, true);
  assert.equal(listRes.body.supported, true);
  assert.equal(listRes.body.host, 'custom-adapter');
  assert.equal(listRes.body.bots.length, 3);
  // Absolute path avatar stripped, description scrubbed
  assert.equal(listRes.body.bots[1].avatarUrl, null);
  assert.equal(listRes.body.bots[1].description.includes(['', 'home', 'alice'].join('/')), false);
  assert.deepEqual(Object.keys(listRes.body.bots[0]).sort(), [
    'avatarUrl', 'description', 'host', 'id', 'name', 'status', 'targetAddress',
  ]);

  // Public-review mode rejects all bot endpoints with 403
  assert.equal(checkPublicProjectRoute('GET', '/api/agents/bots').status, 403);
  assert.equal(checkPublicProjectRoute('POST', '/api/agents/bots/select').status, 403);
  assert.equal(checkPublicProjectRoute('GET', '/api/agents/bots/avatar').status, 403);
  const pubRes = await handleAgentsBotsRoute(
    makeFakeRequest({ method: 'GET', url: '/api/agents/bots' }),
    '/api/agents/bots',
    origin,
    { projectDir, profileDir, projectId: PROJECT_ID, hostAdapter: rawAdapter, isPublicReview: true },
  );
  assert.equal(pubRes.status, 403);

  // POST /api/agents/bots/select enforces CSRF/Origin/PageToken
  const noTokenRes = await handleAgentsBotsRoute(
    makeFakeRequest({
      method: 'POST',
      url: '/api/agents/bots/select',
      headers: { origin, referer: `${origin}/demo/`, 'sec-fetch-site': 'same-origin' },
      body: { host: 'custom-adapter', botId: 'beta-bot' },
    }),
    '/api/agents/bots/select',
    origin,
    { projectDir, profileDir, projectId: PROJECT_ID, hostAdapter: rawAdapter, verifyPageToken },
  );
  assert.equal(noTokenRes.status, 403);

  const crossSiteRes = await handleAgentsBotsRoute(
    makeFakeRequest({
      method: 'POST',
      url: '/api/agents/bots/select',
      headers: {
        origin: 'https://evil.example',
        referer: 'https://evil.example/',
        'sec-fetch-site': 'cross-site',
        'x-miyoo-page-token': pageToken,
      },
      body: { host: 'custom-adapter', botId: 'beta-bot' },
    }),
    '/api/agents/bots/select',
    origin,
    { projectDir, profileDir, projectId: PROJECT_ID, hostAdapter: rawAdapter, verifyPageToken },
  );
  assert.equal(crossSiteRes.status, 403);

  // Valid select persists { host, kind: 'bot', botId, targetAddress }
  const selectRes = await handleAgentsBotsRoute(
    makeFakeRequest({
      method: 'POST',
      url: '/api/agents/bots/select',
      headers: {
        origin,
        referer: `${origin}/demo/`,
        'sec-fetch-site': 'same-origin',
        'x-miyoo-page-token': pageToken,
      },
      body: { host: 'custom-adapter', botId: 'beta-bot' },
    }),
    '/api/agents/bots/select',
    origin,
    { projectDir, profileDir, projectId: PROJECT_ID, hostAdapter: rawAdapter, verifyPageToken },
  );
  assert.equal(selectRes.status, 200);
  assert.deepEqual(selectRes.body.selection, {
    host: 'custom-adapter',
    kind: 'bot',
    botId: 'beta-bot',
    targetAddress: 'custom:room:beta',
  });

  const savedDoc = await readAgentSessions({ projectDir, profileDir, projectId: PROJECT_ID });
  assert.deepEqual(getBotSelection(savedDoc), {
    host: 'custom-adapter',
    kind: 'bot',
    botId: 'beta-bot',
    targetAddress: 'custom:room:beta',
  });

  // Scene-level selection overrides project-level selection
  const sceneDoc = await setBotSelection({
    projectDir,
    profileDir,
    projectId: PROJECT_ID,
    sceneId: 'scene-home',
    selection: {
      host: 'custom-adapter',
      kind: 'bot',
      botId: 'alpha-bot',
      targetAddress: 'custom:room:alpha',
    },
  });
  assert.equal(getBotSelection(sceneDoc, { sceneId: 'scene-home' }).botId, 'alpha-bot');
  assert.equal(getBotSelection(sceneDoc, { sceneId: 'scene-other' }).botId, 'beta-bot');

  // Sending to bot uses custom-adapter sendToBot and forwards mode
  const sendRes = await resolved.sendToTarget(
    { kind: 'bot', host: 'custom-adapter', botId: 'beta-bot', targetAddress: 'custom:room:beta' },
    { text: 'Adjust spacing', mode: 'steer', subject: 'Polish' },
  );
  assert.equal(sendRes.ok, true);
  assert.equal(rawAdapter.sentCalls.at(-1).channel, 'bot');
  assert.equal(rawAdapter.sentCalls.at(-1).mode, 'steer');
  assert.equal(rawAdapter.sentCalls.at(-1).targetAddress, 'custom:room:beta');

  // Optional coordinator hint appended without Orca coupling
  const hint = resolved.buildCoordinatorHint({ bot: customBots[0] });
  const msg = formatWakeupBatchMessage({
    projectName: 'Demo',
    frozenItems: [{ kind: 'comment', sceneTitle: 'Home', text: 'Move button' }],
    coordinatorHint: hint,
  });
  assert.equal(msg.includes('CUSTOM_HINT:Alpha Coordinator'), true);

  // Bot delivery receipt replay works when sessionId is null and mode:'steer' sets now:true
  const botRouting = {
    kind: 'bot',
    host: 'custom-adapter',
    botId: 'beta-bot',
    agentId: buildBotAgentId('custom-adapter', 'beta-bot'),
    targetAddress: 'custom:room:beta',
    environment: 'local',
    mode: 'steer',
  };
  const messageText = 'Adjust spacing';
  const textHash = hashDeliveryText(messageText);
  const receipt = {
    ...resolved.buildReceiptTarget(botRouting),
    caller: 'miyoo-server',
    requestId: 'custom-req-1',
    state: 'unconfirmed',
    payloadHash: 'payload-hash-1',
    textHash,
    messageText,
  };
  assert.equal(receipt.sessionId, null);
  assert.equal(receipt.targetAddress, 'custom:room:beta');
  assert.equal(resolved.canReplayDelivery(receipt, {
    caller: 'miyoo-server',
    routing: botRouting,
    payloadHash: 'payload-hash-1',
    textHash,
  }), true);
  assert.equal(resolved.canReplayDelivery(receipt, {
    caller: 'miyoo-server',
    routing: { ...botRouting, mode: 'enqueue' },
    payloadHash: 'payload-hash-1',
    textHash,
  }), false);
  assert.equal(resolved.canReplayDelivery(receipt, {
    caller: 'miyoo-server',
    routing: { ...botRouting, targetAddress: 'custom:room:other' },
    payloadHash: 'payload-hash-1',
    textHash,
  }), false);
});

test('routing priority: explicit > remembered bot > first available bot > single-session fallback', async t => {
  const { projectDir, profileDir } = await createTempEnv(t);
  const bots = [
    {
      id: 'paused-0',
      host: 'custom-adapter',
      name: 'Paused',
      avatarUrl: null,
      description: '',
      status: 'paused',
      targetAddress: 'custom:0',
    },
    {
      id: 'bot-1',
      host: 'custom-adapter',
      name: 'First Available',
      avatarUrl: null,
      description: '',
      status: 'available',
      targetAddress: 'custom:1',
    },
    {
      id: 'bot-2',
      host: 'custom-adapter',
      name: 'Second Available',
      avatarUrl: null,
      description: '',
      status: 'available',
      targetAddress: 'custom:2',
    },
  ];
  const adapter = createCustomMockAdapter({ bots });
  const connectedAgents = [
    { agentId: 'sess-agent-1', name: 'Coding Session', sessionId: SESSION_ID, connectionMode: 'mcp' },
  ];
  const profile = {
    id: PROJECT_ID,
    agentBindings: {
      defaultAgent: { agentId: 'sess-agent-1', host: 'custom-adapter', sessionId: SESSION_ID },
    },
  };

  // 1) Explicit coding session overrides available bots
  const explicitSess = resolveItemRouting({
    item: { id: 'i1', sceneId: 'scene-1' },
    profile,
    projectId: PROJECT_ID,
    targetAgentId: 'sess-agent-1',
    availableBots: bots,
    connectedAgents,
    hostAdapter: adapter,
  });
  assert.equal(explicitSess.ok, true);
  assert.equal(explicitSess.agentId, 'sess-agent-1');
  assert.notEqual(explicitSess.kind, 'bot');

  // 2) Explicit bot overrides remembered bot
  const sessDoc = await setBotSelection({
    projectDir,
    profileDir,
    projectId: PROJECT_ID,
    selection: { host: 'custom-adapter', kind: 'bot', botId: 'bot-2', targetAddress: 'custom:2' },
  });
  const explicitBot = resolveItemRouting({
    item: { id: 'i1', sceneId: 'scene-1' },
    profile,
    projectId: PROJECT_ID,
    agentSessions: sessDoc,
    targetBotId: 'bot-1',
    availableBots: bots,
    connectedAgents,
    hostAdapter: adapter,
  });
  assert.equal(explicitBot.ok, true);
  assert.equal(explicitBot.kind, 'bot');
  assert.equal(explicitBot.botId, 'bot-1');

  // 3) Remembered project bot wins over first available bot
  const remembered = resolveItemRouting({
    item: { id: 'i1', sceneId: 'scene-1' },
    profile,
    projectId: PROJECT_ID,
    agentSessions: sessDoc,
    availableBots: bots,
    connectedAgents,
    hostAdapter: adapter,
  });
  assert.equal(remembered.ok, true);
  assert.equal(remembered.kind, 'bot');
  assert.equal(remembered.botId, 'bot-2');

  // 4) Default first available bot (skipping paused bot) when nothing remembered
  const firstAvail = resolveItemRouting({
    item: { id: 'i1', sceneId: 'scene-1' },
    profile,
    projectId: PROJECT_ID,
    agentSessions: null,
    availableBots: bots,
    connectedAgents,
    hostAdapter: adapter,
  });
  assert.equal(firstAvail.ok, true);
  assert.equal(firstAvail.kind, 'bot');
  assert.equal(firstAvail.botId, 'bot-1');

  // 5) Fallback to existing single-session routing when no bots are available or unsupported
  const emptyFallback = resolveItemRouting({
    item: { id: 'i1', sceneId: 'scene-1' },
    profile,
    projectId: PROJECT_ID,
    agentSessions: sessDoc,
    availableBots: [],
    connectedAgents,
    hostAdapter: adapter,
  });
  assert.equal(emptyFallback.ok, true);
  assert.equal(emptyFallback.agentId, 'sess-agent-1');
  assert.notEqual(emptyFallback.kind, 'bot');

  const unsupportedAdapter = { name: 'legacy-host', defaultHost: 'legacy-host', supportsHost: () => true, send: async () => ({ ok: true }) };
  const unsupportedFallback = resolveItemRouting({
    item: { id: 'i1', sceneId: 'scene-1' },
    profile,
    projectId: PROJECT_ID,
    agentSessions: sessDoc,
    availableBots: bots,
    connectedAgents,
    hostAdapter: unsupportedAdapter,
  });
  assert.equal(unsupportedFallback.ok, true);
  assert.equal(unsupportedFallback.agentId, 'sess-agent-1');

  // Dispatch plan splits cleanly when two scenes have different remembered bots
  const splitDoc = await setBotSelection({
    projectDir,
    profileDir,
    projectId: PROJECT_ID,
    sceneId: 'scene-a',
    selection: { host: 'custom-adapter', kind: 'bot', botId: 'bot-1', targetAddress: 'custom:1' },
  });
  const plan = resolveDispatchPlan({
    profile,
    projectId: PROJECT_ID,
    items: [
      { id: 'i1', sceneId: 'scene-a' },
      { id: 'i2', sceneId: 'scene-b' },
    ],
    agentSessions: splitDoc,
    availableBots: bots,
    connectedAgents,
    hostAdapter: adapter,
  });
  assert.equal(plan.ok, true);
  assert.equal(plan.split, true);
  assert.equal(plan.groups.length, 2);
});

test('Orca default adapter lists bots, serves safe local avatars, reads non-symlink SOUL.md, and sends with steer mode', async t => {
  const { projectDir, profileDir, botsRoot, root } = await createTempEnv(t);

  // Regular bot dir with valid PNG avatar + regular SOUL.md
  const designerDir = path.join(botsRoot, 'designer');
  await mkdir(designerDir, { recursive: true });
  await writeFile(path.join(designerDir, 'bot.json'), JSON.stringify({ id: 'bot-id-1', name: 'Designer' }));
  await writeFile(path.join(designerDir, 'avatar.png'), TINY_PNG);
  await writeFile(path.join(designerDir, 'SOUL.md'), '# Designer\n\nI review **visual polish** and spacing.\n\n## More\nignored');

  // Symlink avatar attack vector
  const secretFile = path.join(root, 'secret.png');
  await writeFile(secretFile, TINY_PNG);
  const symBotDir = path.join(botsRoot, 'dup-a');
  await mkdir(symBotDir, { recursive: true });
  await writeFile(path.join(symBotDir, 'bot.json'), JSON.stringify({ id: 'bot-id-2', name: 'Reviewer' }));
  await symlink(secretFile, path.join(symBotDir, 'avatar.png'));

  // Symlink SOUL.md attack vector + fake PNG magic bytes
  const secretSoul = path.join(root, 'secret-soul.md');
  await writeFile(secretSoul, 'SECRET_SOUL_SHOULD_NOT_BE_READ');
  const fakeBotDir = path.join(botsRoot, 'dup-b');
  await mkdir(fakeBotDir, { recursive: true });
  await writeFile(path.join(fakeBotDir, 'bot.json'), JSON.stringify({ id: 'bot-id-3', name: 'Reviewer' }));
  await writeFile(path.join(fakeBotDir, 'avatar.png'), Buffer.from('not a real png image at all'));
  await symlink(secretSoul, path.join(fakeBotDir, 'SOUL.md'));

  // Oversized avatar rejected
  const bigBotDir = path.join(botsRoot, 'big-avatar');
  await mkdir(bigBotDir, { recursive: true });
  await writeFile(path.join(bigBotDir, 'bot.json'), JSON.stringify({ id: 'bot-id-4', name: 'PausedHelper' }));
  const bigBuf = Buffer.concat([TINY_PNG, Buffer.alloc(1024)]);
  await writeFile(path.join(bigBotDir, 'avatar.png'), bigBuf);

  const calls = [];
  const execFileImpl = async (bin, args) => {
    calls.push({ bin, args });
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        stdout: JSON.stringify({
          ok: true,
          result: {
            bots: [
              { id: 'bot-id-4', name: 'PausedHelper', paused: true, specialty: 'Paused helper' },
              { id: 'bot-id-1', name: 'Designer', paused: false, specialty: '' },
              { id: 'bot-id-2', name: 'Reviewer', paused: false, specialty: 'Reviews PRs' },
              { id: 'bot-id-3', name: 'Reviewer', paused: false, specialty: '' },
            ],
          },
        }),
      };
    }
    if (args[0] === 'orchestration' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: true, result: { requestId: 'orch-req-1', status: 'accepted' } }) };
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return { stdout: JSON.stringify({ ok: true, result: { requestId: 'agent-req-1', status: 'accepted' } }) };
    }
    return { stdout: JSON.stringify({ ok: true }) };
  };

  let now = 1_000;
  const adapter = createOrcaHostAdapter({
    execFileImpl,
    botsRoot,
    maxAvatarBytes: 512,
    listCacheTtlMs: 10_000,
    nowFn: () => now,
  });

  const listed1 = await adapter.listBots();
  assert.equal(listed1.ok, true);
  assert.equal(listed1.bots.length, 4);
  // Cached call should not spawn another CLI process
  const listed2 = await adapter.listBots();
  assert.equal(listed2.ok, true);
  assert.equal(calls.filter(c => c.args[0] === 'bot').length, 1);

  const byId = new Map(listed1.bots.map(b => [b.id, b]));
  // Unique bot name uses bot:<name>
  assert.equal(byId.get('bot-id-1').targetAddress, 'bot:Designer');
  assert.equal(byId.get('bot-id-1').description, 'I review visual polish and spacing.');
  assert.equal(byId.get('bot-id-1').avatarUrl, '/api/agents/bots/avatar?host=orca&id=bot-id-1');
  // Duplicate bot names disambiguate with bot:<id>
  assert.equal(byId.get('bot-id-2').targetAddress, 'bot:bot-id-2');
  assert.equal(byId.get('bot-id-3').targetAddress, 'bot:bot-id-3');
  // Symlink avatar, fake magic bytes, and oversized avatar all return null
  assert.equal(byId.get('bot-id-2').avatarUrl, null);
  assert.equal(byId.get('bot-id-3').avatarUrl, null);
  assert.equal(byId.get('bot-id-4').avatarUrl, null);
  // Symlink SOUL.md never read
  assert.equal(byId.get('bot-id-3').description, '');
  // Paused bot sorted last and status='paused'
  assert.equal(listed1.bots.at(-1).id, 'bot-id-4');
  assert.equal(listed1.bots.at(-1).status, 'paused');
  // No absolute filesystem path leaks anywhere in serialized descriptors
  assert.equal(JSON.stringify(listed1.bots).includes(root), false);

  // Avatar HTTP route serves safe PNG with nosniff and rejects traversal
  const origin = 'http://127.0.0.1:48124';
  const okAvatar = await handleAgentsBotsRoute(
    makeFakeRequest({
      method: 'GET',
      url: '/api/agents/bots/avatar?host=orca&id=bot-id-1',
      headers: { referer: `${origin}/demo/`, 'sec-fetch-site': 'same-origin' },
    }),
    '/api/agents/bots/avatar',
    origin,
    { projectDir, profileDir, projectId: PROJECT_ID, hostAdapter: adapter },
  );
  assert.equal(okAvatar.status, 200);
  assert.equal(okAvatar.raw, true);
  assert.equal(okAvatar.headers['Content-Type'], 'image/png');
  assert.equal(okAvatar.headers['X-Content-Type-Options'], 'nosniff');
  assert.deepEqual(okAvatar.body, TINY_PNG);

  const traversalAvatar = await handleAgentsBotsRoute(
    makeFakeRequest({
      method: 'GET',
      url: '/api/agents/bots/avatar?host=orca&id=..%2Fsecret',
      headers: { referer: `${origin}/demo/`, 'sec-fetch-site': 'same-origin' },
    }),
    '/api/agents/bots/avatar',
    origin,
    { projectDir, profileDir, projectId: PROJECT_ID, hostAdapter: adapter },
  );
  assert.equal(traversalAvatar.status, 400);

  // Direct readSafeLocalBotAvatar rejects symlink
  const symRead = await readSafeLocalBotAvatar({ botsRoot, botId: 'bot-id-2', botName: 'Reviewer', maxBytes: 512 });
  assert.equal(symRead, null);

  // sendToBot maps enqueue vs steer (--interrupt)
  const botEnqueue = await adapter.sendToBot({ targetAddress: 'bot:Designer', subject: 'Design', text: 'Check padding', mode: 'enqueue' });
  assert.equal(botEnqueue.ok, true);
  assert.equal(botEnqueue.mode, 'enqueue');
  assert.equal(calls.at(-1).args.includes('--interrupt'), false);
  assert.deepEqual(calls.at(-1).args.slice(0, 4), ['orchestration', 'send', '--to', 'bot:Designer']);

  const botSteer = await adapter.sendToBot({ targetAddress: 'bot:Designer', subject: 'Design', text: 'Pivot now', mode: 'steer' });
  assert.equal(botSteer.ok, true);
  assert.equal(botSteer.mode, 'steer');
  assert.equal(calls.at(-1).args.includes('--interrupt'), true);

  // send maps mode:'steer' to --now for chat sessions
  await adapter.send({ sessionId: SESSION_ID, text: 'Queued turn', mode: 'enqueue' });
  assert.equal(calls.at(-1).args.includes('--now'), false);
  await adapter.send({ sessionId: SESSION_ID, text: 'Steer turn', mode: 'steer' });
  assert.equal(calls.at(-1).args.includes('--now'), true);

  // Ensure file permissions weren't altered or needed
  await chmod(secretFile, 0o600);
});

test('direct manager supports mode enqueue vs steer and catalog client fetches/selects bots cleanly', async t => {
  assert.equal(normalizeDeliveryMode('steer'), 'steer');
  assert.equal(normalizeDeliveryMode('enqueue'), 'enqueue');
  assert.equal(normalizeDeliveryMode('other'), 'enqueue');

  const manager = createOrcaDirectManager();
  t.after(() => manager.close());
  const events = [];
  let releaseFirst;
  const firstGate = new Promise(resolve => { releaseFirst = resolve; });

  manager.enqueueSessionTask({
    sessionId: SESSION_ID,
    batchId: 'b1',
    mode: 'enqueue',
    run: async () => {
      events.push('b1-start');
      await firstGate;
      events.push('b1-end');
    },
  });
  manager.enqueueSessionTask({
    sessionId: SESSION_ID,
    batchId: 'b2',
    mode: 'enqueue',
    run: async () => {
      events.push('b2-run');
    },
  });
  // Steer bypasses queue immediately while b1 is active
  manager.enqueueSessionTask({
    sessionId: SESSION_ID,
    batchId: 'b-steer',
    mode: 'steer',
    run: async () => {
      events.push('steer-run');
    },
  });
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.deepEqual(events, ['b1-start', 'steer-run']);
  releaseFirst();
  await manager.waitForIdle();
  assert.deepEqual(events, ['b1-start', 'steer-run', 'b1-end', 'b2-run']);

  // dispatchWithMode forwards mode and now flag
  const mockAdapter = createCustomMockAdapter();
  await dispatchWithMode({
    adapter: mockAdapter,
    routing: { kind: 'bot', host: 'custom-adapter', botId: 'a', targetAddress: 'custom:a' },
    text: 'Steer msg',
    mode: 'steer',
  });
  assert.equal(mockAdapter.sentCalls[0].mode, 'steer');

  // Frontend catalog adapter fetchBots / selectBot using temp HTTP server (isolated ephemeral port)
  const requests = [];
  const server = http.createServer((req, res) => {
    requests.push({ method: req.method, url: req.url, token: req.headers['x-miyoo-page-token'] ?? null });
    res.setHeader('Content-Type', 'application/json');
    if (req.method === 'GET' && req.url?.startsWith('/demo/api/agents/bots')) {
      res.end(JSON.stringify({
        ok: true,
        supported: true,
        host: 'custom-adapter',
        bots: [{
          id: 'a',
          host: 'custom-adapter',
          name: 'Alpha',
          avatarUrl: '/api/agents/bots/avatar?host=custom-adapter&id=a',
          description: '',
          status: 'available',
          targetAddress: 'custom:a',
        }],
        selectedBot: null,
        sceneBots: {},
      }));
      return;
    }
    if (req.method === 'POST' && req.url === '/demo/api/agents/bots/select') {
      res.end(JSON.stringify({
        ok: true,
        selection: { host: 'custom-adapter', kind: 'bot', botId: 'a', targetAddress: 'custom:a' },
        selectedBot: { host: 'custom-adapter', kind: 'bot', botId: 'a', targetAddress: 'custom:a' },
        sceneBots: {},
      }));
      return;
    }
    res.statusCode = 404;
    res.end(JSON.stringify({ ok: false }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const port = server.address().port;

  const client = createOrcaAgentCatalogAdapter({
    resolveUrl: p => `http://127.0.0.1:${port}/demo${p}`,
    getHeaders: extra => ({ ...extra, 'x-miyoo-page-token': 'tok' }),
  });
  const fetched = await client.fetchBots({ force: true });
  assert.equal(fetched.ok, true);
  assert.equal(fetched.supported, true);
  assert.equal(fetched.host, 'custom-adapter');
  assert.equal(fetched.bots.length, 1);
  assert.equal(
    fetched.bots[0].avatarUrl,
    `http://127.0.0.1:${port}/demo/api/agents/bots/avatar?host=custom-adapter&id=a`,
  );

  const selected = await client.selectBot({ host: 'custom-adapter', botId: 'a' });
  assert.equal(selected.ok, true);
  assert.equal(selected.selection.kind, 'bot');
  assert.deepEqual(requests, [
    { method: 'GET', url: '/demo/api/agents/bots?force=1', token: 'tok' },
    { method: 'POST', url: '/demo/api/agents/bots/select', token: 'tok' },
  ]);

  // Unit assertions for pure helpers
  assert.equal(extractSoulFirstParagraph('# Title\n\nFirst **para** here.\n\nSecond'), 'First para here.');
  assert.equal(validateBotSelection({ host: 'custom-adapter', kind: 'bot', botId: 'b1', targetAddress: ['', 'Users', 'x', 'y'].join('/') }), null);
  assert.equal(normalizeBotDescriptor({ id: 'b1', host: 'custom-adapter', name: 'B', avatarUrl: 'file:///etc/passwd', targetAddress: 't:1' }).avatarUrl, null);
  assert.equal(buildBotAgentId('custom-adapter', 'very-long-id-'.repeat(10)).length <= 64, true);
});
