import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import { setBotSelection } from '../src/domains/agents-host/agent-sessions.mjs';
import { createAskUserHub } from '../src/domains/collab/ask-user.mjs';
import {
  buildAutoFixPrompt,
  buildGenericCoordinatorRules,
  buildMergeConflictAskPayload,
  clearBotToolsMemo,
  createBotCheckpoint,
  ensureBotToolsOnce,
  handleAcceptanceVerified,
  readBotLifecycleState,
  resolveBotMcpCommand,
  rollbackBotCheckpoint,
  sanitizePreviewError,
} from '../src/domains/agents-host/bot-lifecycle.mjs';
import {
  agentAckChanges,
  agentReportChanges,
  loadChangeSheet,
  mutateChangeSheetDrafts,
  notifyChanges,
  recallChangeItems,
  verifyChangeItems,
} from '../src/domains/changes/changes.mjs';
import { extractOrcaBotToolNames } from '../src/domains/agents-host/host-bots.mjs';
import { createOrcaHostAdapter, resolveHostAdapter } from '../src/domains/agents-host/host-wakeup.mjs';
import { projectIdFor } from '../src/domains/kernel/project-location.mjs';
import { formatWakeupBatchMessage } from '../src/domains/agents-host/wakeup-message.mjs';

const execFileAsync = promisify(execFile);

async function createTempProject(t, { initGit = false } = {}) {
  const root = await mkdtemp(path.join(tmpdir(), 'miyoo-bot-lifecycle-'));
  const miyooHome = path.join(root, 'miyoo-home');
  const projectDir = path.join(root, 'project');
  const descDir = path.join(projectDir, 'canvas');
  const botsRoot = path.join(root, 'bots');
  await mkdir(descDir, { recursive: true });
  await mkdir(botsRoot, { recursive: true });
  const projectId = projectIdFor(await (await import('node:fs/promises')).realpath(projectDir));
  const profileDir = path.join(miyooHome, 'projects', projectId);
  await mkdir(profileDir, { recursive: true, mode: 0o700 });
  await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: projectId,
    name: 'Demo Canvas',
  }));
  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: 'miyoo/0',
    projectId,
    scenes: [{ id: 'scene-home', title: '首页', source: { path: '/' } }],
  }));
  await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
    schema: 'miyoo/0',
    projectId,
    items: [],
  }));
  await writeFile(path.join(projectDir, 'app.js'), 'export const greeting = "hello";\n');

  if (initGit) {
    await execFileAsync('git', ['init'], { cwd: projectDir });
    await execFileAsync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: projectDir });
    await execFileAsync('git', ['config', 'user.name', 'Test User'], { cwd: projectDir });
    await execFileAsync('git', ['add', '.'], { cwd: projectDir });
    await execFileAsync('git', ['commit', '-m', 'init'], { cwd: projectDir });
  }

  t.after(async () => {
    clearBotToolsMemo();
    await rm(root, { recursive: true, force: true });
  });
  return { root, miyooHome, projectDir, descDir, profileDir, botsRoot, projectId };
}

function createCustomAdapter({
  bots = [],
  ensureImpl = null,
  notifyAcceptanceImpl = null,
  sendToBotImpl = null,
  createCheckpointImpl = null,
  rollbackCheckpointImpl = null,
  cleanupCheckpointImpl = null,
} = {}) {
  const calls = {
    ensureBotTools: [],
    sendToBot: [],
    notifyAcceptance: [],
    createCheckpoint: [],
    rollbackCheckpoint: [],
    cleanupCheckpoint: [],
  };
  return {
    name: 'custom-adapter',
    defaultHost: 'custom-adapter',
    calls,
    supportsHost: host => host === 'custom-adapter',
    async listBots() {
      return { ok: true, bots };
    },
    async ensureBotTools(params) {
      calls.ensureBotTools.push(params);
      if (ensureImpl) return ensureImpl(params);
      return { ok: true, supported: true, ensured: true, added: true, alreadyPresent: false };
    },
    async sendToBot(params) {
      calls.sendToBot.push(params);
      if (sendToBotImpl) return sendToBotImpl(params);
      return { ok: true, accepted: true, status: 'accepted', mode: params.mode ?? 'enqueue', requestId: `req-${calls.sendToBot.length}` };
    },
    async notifyAcceptance(params) {
      calls.notifyAcceptance.push(params);
      if (notifyAcceptanceImpl) return notifyAcceptanceImpl(params);
      return { ok: true, supported: true, notified: true, conflict: false };
    },
    buildCoordinatorHint({ bot, projectName, previewId }) {
      return `【CustomHost 执行指引】${bot?.name ?? 'Bot'} / ${projectName ?? 'Project'} / preview=${previewId ?? 'default'}`;
    },
    ...(createCheckpointImpl ? {
      async createCheckpoint(params) {
        calls.createCheckpoint.push(params);
        return createCheckpointImpl(params);
      },
    } : {}),
    ...(rollbackCheckpointImpl ? {
      async rollbackCheckpoint(params) {
        calls.rollbackCheckpoint.push(params);
        return rollbackCheckpointImpl(params);
      },
    } : {}),
    ...(cleanupCheckpointImpl ? {
      async cleanupCheckpoint(params) {
        calls.cleanupCheckpoint.push(params);
        return cleanupCheckpointImpl(params);
      },
    } : {}),
  };
}

test('ensureBotTools is idempotent per host+bot, handles Orca add-if-missing, and never touches SOUL.md', async t => {
  const { botsRoot, miyooHome } = await createTempProject(t);
  clearBotToolsMemo();

  // Create a bot directory with custom SOUL.md that MUST remain untouched
  const botDir = path.join(botsRoot, 'coordinator');
  await mkdir(botDir, { recursive: true });
  const originalSoul = '# My Custom Persona\n\nI am a calm, detail-oriented reviewer.\n';
  await writeFile(path.join(botDir, 'bot.json'), JSON.stringify({ id: 'bot-alpha', name: 'Coordinator' }));
  await writeFile(path.join(botDir, 'SOUL.md'), originalSoul);

  // Runtime MCP command resolution without hardcoded paths
  const runtimeDir = path.join(miyooHome, 'runtime');
  await mkdir(runtimeDir, { recursive: true });
  const mcpEntry = path.join(runtimeDir, 'mcp-stdio.mjs');
  await writeFile(mcpEntry, '// stub mcp\n');
  const botTarget = { id: 'bot-alpha', botId: 'bot-alpha', host: 'orca', name: 'Coordinator', targetAddress: 'bot:Coordinator' };
  const resolvedCmd = resolveBotMcpCommand({ miyooHomeDir: miyooHome });
  assert.equal(resolvedCmd, `"${process.execPath}" "${mcpEntry}"`);
  const resolvedBotCmd = resolveBotMcpCommand({ miyooHomeDir: miyooHome, bot: botTarget });
  assert.equal(resolvedBotCmd, `"${process.execPath}" "${mcpEntry}" --agent-id "bot:orca:bot-alpha"`);

  // Case 1: Orca bot already has miyoo-canvas in `own` -> NO `tools add` call
  const existingCalls = [];
  const orcaWithTool = createOrcaHostAdapter({
    botsRoot,
    execFileImpl: async (_bin, args) => {
      existingCalls.push(args);
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] !== 'add') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { own: [{ name: 'miyoo-canvas' }], inherited: [{ name: 'github' }] },
          }),
        };
      }
      return { stdout: JSON.stringify({ ok: true }) };
    },
  });
  const check1 = await ensureBotToolsOnce({ hostAdapter: orcaWithTool, bot: botTarget, miyooHomeDir: miyooHome });
  assert.equal(check1.ok, true);
  assert.equal(check1.alreadyPresent, true);
  assert.equal(check1.added, false);
  assert.equal(existingCalls.length, 1);
  assert.deepEqual(existingCalls[0], ['bot', 'tools', '--bot', 'Coordinator', '--json']);

  // Second call is memoized (no extra CLI exec)
  const check2 = await ensureBotToolsOnce({ hostAdapter: orcaWithTool, bot: botTarget, miyooHomeDir: miyooHome });
  assert.equal(check2.cached, true);
  assert.equal(existingCalls.length, 1);

  // Case 2: Orca bot missing miyoo-canvas -> runs `bot tools add`, never mutates SOUL.md
  clearBotToolsMemo();
  const missingCalls = [];
  const orcaMissingTool = createOrcaHostAdapter({
    botsRoot,
    execFileImpl: async (_bin, args) => {
      missingCalls.push(args);
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] !== 'add') {
        return { stdout: JSON.stringify({ ok: true, result: { tools: ['other-mcp'] } }) };
      }
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] === 'add') {
        return { stdout: JSON.stringify({ ok: true, result: { added: true } }) };
      }
      return { stdout: JSON.stringify({ ok: true }) };
    },
  });
  const [concurrentA, concurrentB] = await Promise.all([
    ensureBotToolsOnce({ hostAdapter: orcaMissingTool, bot: botTarget, miyooHomeDir: miyooHome }),
    ensureBotToolsOnce({ hostAdapter: orcaMissingTool, bot: botTarget, miyooHomeDir: miyooHome }),
  ]);
  assert.equal(concurrentA.added, true);
  assert.equal(concurrentB.added, true);
  assert.equal(missingCalls.length, 2);
  assert.deepEqual(missingCalls[1], [
    'bot', 'tools', 'add', resolvedBotCmd, '--name', 'miyoo-canvas', '--bot', 'Coordinator', '--json',
  ]);
  // SOUL.md byte-for-byte unchanged
  const soulAfter = await readFile(path.join(botDir, 'SOUL.md'), 'utf8');
  assert.equal(soulAfter, originalSoul);

  // Case 2b: `inherited`-only miyoo-canvas (no --agent-id) MUST NOT be treated as mounted on a blank Bot
  clearBotToolsMemo();
  const inheritedCalls = [];
  const orcaInheritedOnly = createOrcaHostAdapter({
    botsRoot,
    execFileImpl: async (_bin, args) => {
      inheritedCalls.push(args);
      if (args[0] === 'bot' && args[1] === 'tools' && args[2] !== 'add') {
        return {
          stdout: JSON.stringify({
            ok: true,
            result: { own: [], inherited: [{ name: 'miyoo-canvas' }] },
          }),
        };
      }
      return { stdout: JSON.stringify({ ok: true, result: { added: true } }) };
    },
  });
  const inheritedRes = await ensureBotToolsOnce({ hostAdapter: orcaInheritedOnly, bot: botTarget, miyooHomeDir: miyooHome });
  assert.equal(inheritedRes.ok, true);
  assert.equal(inheritedRes.alreadyPresent, false);
  assert.equal(inheritedRes.added, true);
  assert.equal(inheritedCalls.length, 2);
  assert.deepEqual(inheritedCalls[1], [
    'bot', 'tools', 'add', resolvedBotCmd, '--name', 'miyoo-canvas', '--bot', 'Coordinator', '--json',
  ]);
  assert.deepEqual(extractOrcaBotToolNames({ own: [], inherited: ['miyoo-canvas'] }), []);
  assert.deepEqual(extractOrcaBotToolNames({ own: ['a'], inheritedTools: ['miyoo-canvas'] }), ['a']);

  // Case 3: missing mcpCommand does not crash or call `tools add`
  clearBotToolsMemo();
  const noCmdCalls = [];
  const orcaNoCmd = createOrcaHostAdapter({
    botsRoot,
    execFileImpl: async (_bin, args) => {
      noCmdCalls.push(args);
      return { stdout: JSON.stringify({ ok: true, result: { tools: [] } }) };
    },
  });
  const noCmdRes = await ensureBotToolsOnce({ hostAdapter: orcaNoCmd, bot: botTarget, mcpCommand: null });
  assert.equal(noCmdRes.ok, true);
  assert.equal(noCmdRes.ensured, false);
  assert.equal(noCmdRes.reason, 'mcp_command_missing');
  assert.equal(noCmdCalls.length, 1);

  // Tool parser supports multiple response shapes
  assert.deepEqual(extractOrcaBotToolNames({ mcpServers: { 'miyoo-canvas_1': {}, github: {} } }).sort(), ['github', 'miyoo-canvas_1']);
  assert.deepEqual(extractOrcaBotToolNames(['alpha', { serverName: 'miyoo-canvas' }]), ['alpha', 'miyoo-canvas']);

  // Case 4: Custom adapter transient error is NOT memoized so next attempt retries
  let attempt = 0;
  const flakyCustom = createCustomAdapter({
    ensureImpl: async () => {
      attempt += 1;
      if (attempt === 1) return { ok: false, supported: true, ensured: false, reason: 'temp_error' };
      return { ok: true, supported: true, ensured: true, added: true };
    },
  });
  const customBot = { id: 'c1', host: 'custom-adapter', name: 'CustomBot', targetAddress: 'custom:c1' };
  const fail1 = await ensureBotToolsOnce({ hostAdapter: flakyCustom, bot: customBot });
  assert.equal(fail1.ok, false);
  const ok2 = await ensureBotToolsOnce({ hostAdapter: flakyCustom, bot: customBot });
  assert.equal(ok2.ok, true);
  assert.equal(ok2.added, true);
  assert.equal(attempt, 2);
});

test('layered coordinator rules inject generic rules + host slot on first Bot dispatch only', () => {
  const customAdapter = createCustomAdapter();
  const customBot = { id: 'alpha', host: 'custom-adapter', name: 'Alpha', targetAddress: 'custom:alpha' };
  const items = [{ kind: 'comment', sceneTitle: '首页', text: '把按钮改大一点' }];

  // First dispatch to custom non-Orca Bot
  const firstCustom = formatWakeupBatchMessage({
    projectName: 'Demo',
    frozenItems: items,
    protocolSent: false,
    isBotTarget: true,
    bot: customBot,
    previewId: 'prev-home-1',
    hostAdapter: customAdapter,
  });
  assert.equal(firstCustom.includes('【画布总管通用守则】'), true);
  assert.equal(firstCustom.includes('previewId'), true);
  assert.equal(firstCustom.includes('prev-home-1'), true);
  assert.equal(firstCustom.includes('真实应用路由'), true);
  assert.equal(firstCustom.includes('已验证'), true);
  assert.equal(firstCustom.includes('【CustomHost 执行指引】Alpha / Demo / preview=prev-home-1'), true);
  // Zero Orca leakage in custom adapter prompt
  assert.equal(firstCustom.includes('Orca'), false);
  assert.equal(firstCustom.includes('child worktree'), false);

  // Subsequent dispatch (protocolSent: true) stays lean
  const secondCustom = formatWakeupBatchMessage({
    projectName: 'Demo',
    frozenItems: items,
    protocolSent: true,
    isBotTarget: true,
    bot: customBot,
    previewId: 'prev-home-1',
    hostAdapter: customAdapter,
  });
  assert.equal(secondCustom.includes('【画布总管通用守则】'), false);
  assert.equal(secondCustom.includes('【CustomHost 执行指引】'), false);

  // Orca default adapter prefers main workspace direct edit and only isolates when explicitly needed
  const orcaAdapter = createOrcaHostAdapter({ execFileImpl: async () => ({ stdout: '{}' }) });
  const firstOrca = formatWakeupBatchMessage({
    projectName: 'Demo',
    frozenItems: items,
    protocolSent: false,
    isBotTarget: true,
    bot: { id: 'o1', host: 'orca', name: 'OrcaBot', targetAddress: 'bot:OrcaBot' },
    previewId: 'prev-cart-2',
    hostAdapter: orcaAdapter,
  });
  assert.equal(firstOrca.includes('【画布总管通用守则】'), true);
  assert.equal(firstOrca.includes('【Orca 宿主执行指引】'), true);
  assert.equal(firstOrca.includes('默认在当前项目主工作区顺改'), true);
  assert.equal(firstOrca.includes('child worktree'), false);
  assert.equal(firstOrca.includes('prev-cart-2'), true);

  // Non-bot coding session message stays unaffected
  const normalSession = formatWakeupBatchMessage({
    projectName: 'Demo',
    frozenItems: items,
    protocolSent: false,
    isBotTarget: false,
    hostAdapter: orcaAdapter,
  });
  assert.equal(normalSession.includes('【画布总管通用守则】'), false);
  assert.equal(normalSession.includes('【Orca 宿主执行指引】'), false);

  // Generic helper is standalone and host-agnostic
  const genericOnly = buildGenericCoordinatorRules({ previewId: 'pv-9' });
  assert.equal(genericOnly.includes('SOUL.md'), true);
  assert.equal(genericOnly.includes('pv-9'), true);
});

test('git checkpoint creates lightweight snapshot and rollback restores clean code without wiping canvas/', async t => {
  const { projectDir, descDir, profileDir, projectId } = await createTempProject(t, { initGit: true });

  const ckpt = await createBotCheckpoint({
    projectDir,
    profileDir,
    projectId,
    batchId: 'batch-git-1',
    bot: { id: 'b1', host: 'custom-adapter' },
    previewId: 'prev-1',
  });
  assert.equal(ckpt.ok, true);
  assert.equal(ckpt.checkpoint.kind, 'git');
  assert.equal(ckpt.checkpoint.dirtyBefore, false);

  // Simulate dirty in-flight edits + new untracked source file + canvas/ change that MUST be preserved
  await writeFile(path.join(projectDir, 'app.js'), 'export const greeting = "broken half-edit";\n');
  await writeFile(path.join(projectDir, 'temp-widget.js'), 'export const tmp = 1;\n');
  const canvasMarker = JSON.stringify({ schema: 'miyoo/0', projectId, items: [{ id: 'keep-me' }] });
  await writeFile(path.join(descDir, 'annotations.json'), canvasMarker);

  const rolled = await rollbackBotCheckpoint({
    projectDir,
    profileDir,
    projectId,
    batchId: 'batch-git-1',
    reason: 'cancelled_by_user',
  });
  assert.equal(rolled.ok, true);
  assert.equal(rolled.rolledBack, true);
  // Friendly Chinese message with zero raw git commands/refs/paths
  assert.equal(/git\s|refs\/|\//.test(rolled.message), false);

  // Tracked code reverted & new untracked code removed
  assert.equal(await readFile(path.join(projectDir, 'app.js'), 'utf8'), 'export const greeting = "hello";\n');
  await assert.rejects(() => readFile(path.join(projectDir, 'temp-widget.js'), 'utf8'));
  // canvas/ metadata preserved untouched
  assert.equal(await readFile(path.join(descDir, 'annotations.json'), 'utf8'), canvasMarker);

  // Temporary git ref removed and lifecycle record cleared
  const refs = await execFileAsync('git', ['for-each-ref', 'refs/miyoo-checkpoints/'], { cwd: projectDir });
  assert.equal(refs.stdout.trim(), '');
  const state = await readBotLifecycleState({ projectDir, profileDir, projectId });
  assert.equal(state.checkpoints['batch-git-1'], undefined);

  // Custom adapter checkpoint/rollback hooks work without git
  let adapterRolled = false;
  const customAdapter = createCustomAdapter({
    createCheckpointImpl: async ({ checkpointId }) => ({ ok: true, checkpointId, metadata: { snap: 's-1' } }),
    rollbackCheckpointImpl: async ({ metadata }) => {
      adapterRolled = metadata?.snap === 's-1';
      return { ok: true, rolledBack: true };
    },
  });
  const aCkpt = await createBotCheckpoint({
    projectDir,
    profileDir,
    projectId,
    batchId: 'batch-custom-ckpt',
    hostAdapter: customAdapter,
  });
  assert.equal(aCkpt.ok, true);
  assert.equal(aCkpt.checkpoint.kind, 'adapter');
  const aRoll = await rollbackBotCheckpoint({
    projectDir,
    profileDir,
    projectId,
    batchId: 'batch-custom-ckpt',
    hostAdapter: customAdapter,
  });
  assert.equal(aRoll.ok, true);
  assert.equal(aRoll.rolledBack, true);
  assert.equal(adapterRolled, true);
});

test('error-shielding sanitizes raw stack traces/paths/git markers and drives 1-2 auto-fix retries', () => {
  const secretPath = ['', 'Users', 'alice', 'repo', 'src', 'Page.jsx'].join('/');
  const rawBuildError = [
    '\x1b[31mSyntaxError: Unexpected token\x1b[0m',
    `  at ${secretPath}:42:9`,
    `Command failed: git merge feature-x`,
    '<<<<<<< HEAD',
  ].join('\n');

  const round1 = sanitizePreviewError({
    rawError: rawBuildError,
    phase: 'build',
    retryCount: 0,
    maxRetries: 2,
    hasPreviousSnapshot: true,
    previewId: 'prev-1',
    boardId: 'scene-home',
  });
  assert.equal(round1.shielded, true);
  assert.equal(round1.displayMode, 'keep_snapshot');
  assert.equal(round1.canAutoFix, true);
  assert.equal(round1.recommendedAction, 'auto_fix');
  assert.equal(round1.errorCategory, 'syntax');
  assert.equal(round1.summary.includes('第 1/2 轮'), true);
  const serialized = JSON.stringify(round1);
  assert.equal(serialized.includes(secretPath), false);
  assert.equal(serialized.includes('Command failed'), false);
  assert.equal(serialized.includes('git merge'), false);
  assert.equal(serialized.includes('<<<<<<<'), false);
  assert.equal(serialized.includes('\x1b['), false);

  const fixPrompt = buildAutoFixPrompt({ previewId: 'prev-1', errorInfo: round1, attempt: 1, maxAttempts: 2 });
  assert.equal(fixPrompt.includes('后台自修第 1/2 轮'), true);
  assert.equal(fixPrompt.includes('prev-1'), true);

  // Exhausted retries switch to ask_user + skeleton when no snapshot exists
  const exhausted = sanitizePreviewError({
    rawError: 'Cannot find module "./missing"',
    phase: 'build',
    retryCount: 2,
    maxRetries: 2,
    hasPreviousSnapshot: false,
  });
  assert.equal(exhausted.displayMode, 'skeleton');
  assert.equal(exhausted.canAutoFix, false);
  assert.equal(exhausted.recommendedAction, 'ask_user');
  assert.equal(exhausted.errorCategory, 'module');

  // Merge conflict never auto-fixes blindly and produces clean ask_user payload
  const conflictErr = sanitizePreviewError({ rawError: 'CONFLICT (content): Merge conflict in app.js', phase: 'merge' });
  assert.equal(conflictErr.canAutoFix, false);
  assert.equal(conflictErr.recommendedAction, 'ask_user');
  const askPayload = buildMergeConflictAskPayload({
    boardId: 'scene-home',
    previewId: 'prev-1',
    itemIds: ['item-1'],
    conflictSummary: '<<<<<<< HEAD git merge failed',
  });
  assert.equal(askPayload.options.length, 3);
  assert.equal(askPayload.question.includes('<<<<<<<'), false);
  assert.equal(askPayload.question.includes('git merge'), false);
});

test('end-to-end Bot dispatch -> recall rollback -> report -> verify acceptance & conflict ask_user fallback', async t => {
  const { projectDir, profileDir, projectId } = await createTempProject(t, { initGit: true });
  clearBotToolsMemo();

  const customBot = {
    id: 'bot-e2e',
    host: 'custom-adapter',
    name: 'Canvas Lead',
    avatarUrl: null,
    description: 'Coordinates board changes',
    status: 'available',
    targetAddress: 'custom:room:lead',
  };
  await setBotSelection({
    projectDir,
    profileDir,
    projectId,
    selection: {
      host: 'custom-adapter',
      kind: 'bot',
      botId: customBot.id,
      targetAddress: customBot.targetAddress,
    },
  });

  const adapter = createCustomAdapter({ bots: [customBot] });
  const resolved = resolveHostAdapter(adapter);
  assert.equal(resolved.canEnsureBotTools, true);
  assert.equal(resolved.canNotifyAcceptance, true);

  // Add item 1 -> notify (first dispatch: ensures tools, injects rules, creates checkpoint)
  const draft1 = await mutateChangeSheetDrafts({
    projectDir,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'scene-home',
      sceneTitle: '首页',
      selector: '.btn',
      changes: [{ prop: 'color', label: '文字色', before: '#000', after: '#111' }],
    },
  });
  const item1Id = draft1.data.items[0].id;
  const notify1 = await notifyChanges({
    projectDir,
    profileDir,
    body: { projectId, itemIds: [item1Id] },
    hostAdapter: adapter,
  });
  assert.equal(notify1.ok, true);
  assert.equal(adapter.calls.ensureBotTools.length, 1);
  assert.equal(adapter.calls.sendToBot.length, 1);
  assert.equal(adapter.calls.sendToBot[0].text.includes('【画布总管通用守则】'), true);
  assert.equal(adapter.calls.sendToBot[0].text.includes('【CustomHost 执行指引】'), true);

  // Simulate dirty edit then recall -> rolls back cleanly to checkpoint
  await writeFile(path.join(projectDir, 'app.js'), 'export const greeting = "dirty";\n');
  const recallRes = await recallChangeItems({
    projectDir,
    profileDir,
    expectedEtag: notify1.etag,
    body: { projectId, itemIds: [item1Id] },
    hostAdapter: adapter,
  });
  assert.equal(recallRes.ok, true);
  assert.equal(recallRes.rollbackResults?.length, 1);
  assert.equal(recallRes.rollbackResults[0].rolledBack, true);
  assert.equal(await readFile(path.join(projectDir, 'app.js'), 'utf8'), 'export const greeting = "hello";\n');

  // Re-dispatch item 1 -> protocolSent already recorded, ensureBotTools memoized (NOT called again!)
  const notify2 = await notifyChanges({
    projectDir,
    profileDir,
    body: { projectId, itemIds: [item1Id] },
    hostAdapter: adapter,
  });
  assert.equal(notify2.ok, true);
  assert.equal(adapter.calls.ensureBotTools.length, 1);
  assert.equal(adapter.calls.sendToBot.length, 2);
  assert.equal(adapter.calls.sendToBot[1].text.includes('【画布总管通用守则】'), false);

  // Ack & report done, then verify -> triggers notifyAcceptance & cleans checkpoint
  const agentId = notify2.batch.agentId;
  const trustedCaller = { agentId };
  const ackRes = await agentAckChanges({
    projectDir,
    profileDir,
    agentId,
    trustedCaller,
    hostAdapter: adapter,
    batchId: notify2.batchId,
    payloadHash: notify2.batch.payloadHash,
  });
  assert.equal(ackRes.ok, true);
  const reportRes = await agentReportChanges({
    projectDir,
    profileDir,
    agentId,
    trustedCaller,
    hostAdapter: adapter,
    batchId: notify2.batchId,
    results: [{ id: item1Id, revision: 1, summary: '已更新按钮颜色' }],
  });
  assert.equal(reportRes.ok, true);

  const latest = await loadChangeSheet({ projectDir, profileDir, hostAdapter: adapter });
  const verifyOk = await verifyChangeItems({
    projectDir,
    profileDir,
    expectedEtag: latest.etag,
    body: { projectId, itemIds: [item1Id] },
    hostAdapter: adapter,
  });
  assert.equal(verifyOk.verifiedIds.length, 1);
  // Main workspace direct edit: 0 merge notifications, local git checkpoint cleaned silently
  assert.equal(adapter.calls.notifyAcceptance.length, 0);
  assert.equal(verifyOk.acceptanceNotifications, undefined);

  // Checkpoint cleaned silently after all batch items verified
  const lifecycleAfterVerify = await readBotLifecycleState({ projectDir, profileDir, projectId });
  assert.equal(lifecycleAfterVerify.checkpoints[notify2.batchId], undefined);

  // Conflict fallback -> triggers askUserHub non-blockingly with sanitized structured decision prompt (explicit isolated preview)
  const askEvents = [];
  const askUserHub = createAskUserHub({ broadcast: ev => askEvents.push(ev), defaultTimeoutMs: 2_000 });
  t.after(() => askUserHub.close());

  const conflictAdapter = createCustomAdapter({
    bots: [customBot],
    notifyAcceptanceImpl: async () => ({
      ok: false,
      supported: true,
      notified: false,
      conflict: true,
      reason: 'merge_conflict',
      message: 'CONFLICT (content) <<<<<<< HEAD in app.js',
    }),
  });
  const conflictRes = await handleAcceptanceVerified({
    projectDir,
    profileDir,
    projectId,
    verifiedItems: [{ id: 'c-conflict', sceneId: 'scene-home', boardId: 'scene-home', previewId: 'prev-conflict', activeBatchId: 'batch-c' }],
    batches: [{ batchId: 'batch-c', agentId, agentLabel: 'Canvas Lead', dispatchOptions: { host: 'custom-adapter' }, frozenItems: [{ id: 'c-conflict', sceneId: 'scene-home' }] }],
    deliveries: { 'batch-c': { kind: 'bot', host: 'custom-adapter', botId: customBot.id, targetAddress: customBot.targetAddress } },
    hostAdapter: conflictAdapter,
    askUserHub,
  });
  assert.equal(conflictRes.ok, true);
  assert.equal(conflictRes.notifications.length, 1);
  assert.equal(conflictRes.notifications[0].conflict, true);
  assert.equal(conflictRes.notifications[0].fallbackAction, 'ask_user');
  const pending = askUserHub.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].options.length, 3);
  assert.equal(pending[0].question.includes('<<<<<<<'), false);
  assert.equal(askEvents.some(e => e.type === 'created'), true);

  // Orca default adapter notifyAcceptance resolves bot home chat then calls agent send
  const orcaCalls = [];
  const orcaAccept = createOrcaHostAdapter({
    execFileImpl: async (_bin, args) => {
      orcaCalls.push(args);
      if (args[0] === 'bot' && args[1] === 'chats') {
        return { stdout: JSON.stringify({ ok: true, result: { bot: { id: 'o1' }, chats: [{ id: 'home-chat-1', home: true, homeOf: 'owner', closed: false }] } }) };
      }
      return { stdout: JSON.stringify({ ok: true, result: { requestId: 'acc-1', status: 'accepted' } }) };
    },
  });
  const orcaAcceptRes = await orcaAccept.notifyAcceptance({
    bot: { id: 'o1', name: 'OrcaBot', targetAddress: 'bot:OrcaBot' },
    projectId, boardId: 'scene-home', previewId: 'prev-home', itemIds: ['item-1'], fallbackConflictAction: 'ask_user',
  });
  assert.equal(orcaAcceptRes.ok, true);
  assert.equal(orcaAcceptRes.notified, true);
  assert.deepEqual(orcaCalls[0].slice(0, 4), ['bot', 'chats', '--bot', 'OrcaBot']);
  assert.deepEqual(orcaCalls[1].slice(0, 3), ['agent', 'send', 'orca_session_id:home-chat-1']);
  assert.equal(orcaCalls[1].some(arg => String(arg).includes('miyoo_ask_user')), true);
});

test('notifyChanges discovers availableBots for zero-config first dispatch and falls back when remembered bot is paused', async t => {
  const { projectDir, profileDir, miyooHome, projectId } = await createTempProject(t);
  clearBotToolsMemo();
  const runtimeDir = path.join(miyooHome, 'runtime');
  await mkdir(runtimeDir, { recursive: true });
  await writeFile(path.join(runtimeDir, 'mcp-stdio.mjs'), '// stub mcp\n');

  // Zero-config: NO setBotSelection called, adapter lists one fresh available Bot
  const freshBot = {
    id: 'zero-cfg-bot',
    host: 'custom-adapter',
    name: 'ZeroConfig Bot',
    avatarUrl: null,
    description: 'Auto-discovered coordinator',
    status: 'available',
    targetAddress: 'custom:room:zero',
  };
  const zeroAdapter = createCustomAdapter({ bots: [freshBot] });
  const draft1 = await mutateChangeSheetDrafts({
    projectDir,
    profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId,
      sceneId: 'scene-home',
      sceneTitle: '首页',
      selector: '.title',
      changes: [{ prop: 'fontSize', label: '字号', before: '14px', after: '16px' }],
    },
  });
  const itemId = draft1.data.items[0].id;
  const zeroNotify = await notifyChanges({
    projectDir,
    profileDir,
    body: { projectId, itemIds: [itemId] },
    hostAdapter: zeroAdapter,
    miyooHomeDir: miyooHome,
  });
  assert.equal(zeroNotify.ok, true);
  assert.equal(zeroNotify.batch.agentId, 'bot:custom-adapter:zero-cfg-bot');
  assert.equal(zeroAdapter.calls.ensureBotTools.length, 1);
  assert.equal(zeroAdapter.calls.ensureBotTools[0].mcpCommand.includes('--agent-id "bot:custom-adapter:zero-cfg-bot"'), true);
  assert.equal(zeroAdapter.calls.sendToBot[0].text.includes('【画布总管通用守则】'), true);

  // Paused remembered bot falls back cleanly to single-session routing
  const env2 = await createTempProject(t);
  const pausedBot = {
    id: 'paused-bot',
    host: 'custom-adapter',
    name: 'Paused Bot',
    avatarUrl: null,
    description: 'Paused',
    status: 'paused',
    targetAddress: 'custom:room:paused',
  };
  await setBotSelection({
    projectDir: env2.projectDir,
    profileDir: env2.profileDir,
    projectId: env2.projectId,
    selection: {
      host: 'custom-adapter',
      kind: 'bot',
      botId: pausedBot.id,
      targetAddress: pausedBot.targetAddress,
    },
  });
  const fallbackSessionId = 'orca_session_id:aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const sessionSent = [];
  const fallbackAdapter = {
    ...createCustomAdapter({ bots: [pausedBot] }),
    supportsHost: host => host === 'custom-adapter' || host === 'orca',
    async send(params) {
      sessionSent.push(params);
      return { ok: true, accepted: true, status: 'accepted', requestId: 'sess-fb-1' };
    },
  };
  await writeFile(path.join(env2.profileDir, 'profile.json'), JSON.stringify({
    schema: 'miyoo/0',
    id: env2.projectId,
    name: 'Fallback Demo',
    agentBindings: {
      defaultAgent: { agentId: 'sess-fallback-1', host: 'custom-adapter', sessionId: fallbackSessionId },
    },
  }));
  const draft2 = await mutateChangeSheetDrafts({
    projectDir: env2.projectDir,
    profileDir: env2.profileDir,
    expectedEtag: null,
    body: {
      op: 'upsertStyle',
      projectId: env2.projectId,
      sceneId: 'scene-home',
      sceneTitle: '首页',
      selector: '.btn',
      changes: [{ prop: 'padding', label: '内边距', before: '4px', after: '8px' }],
    },
  });
  const fbNotify = await notifyChanges({
    projectDir: env2.projectDir,
    profileDir: env2.profileDir,
    body: { projectId: env2.projectId, itemIds: [draft2.data.items[0].id] },
    hostAdapter: fallbackAdapter,
    connectedAgents: [{ agentId: 'sess-fallback-1', name: 'Coding Session', sessionId: fallbackSessionId, connectionMode: 'mcp' }],
  });
  assert.equal(fbNotify.ok, true);
  assert.equal(fbNotify.batch.agentId, 'sess-fallback-1');
  assert.equal(fallbackAdapter.calls.sendToBot.length, 0);
  assert.equal(sessionSent.length, 1);
});
