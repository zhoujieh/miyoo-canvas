// @ts-check
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { readAgentSessions } from './agent-sessions.mjs';
import { DEFAULT_BOT_MCP_SERVER_NAME, ensureBotToolsOnce } from './bot-lifecycle.mjs';
import { collectPreferredBotSessionIds } from './bot-session-leases.mjs';
import { readComponentLibraryState, readLocalMount } from './component-library-store.mjs';
import { readAllDeliveryReceipts, resolveHostAdapter } from './host-wakeup.mjs';
import { defaultOrcaDirectManager, dispatchWithMode, normalizeDeliveryMode } from './orca-direct.mjs';
import { expectedOrcaAgentId } from './runtime-utils.mjs';
import { readPaneSessionDelta as readSessionDelta } from './pane-chat-slicer.mjs';
import { markPaneWatcherActive, markPaneWatcherInactive, reconcileStalePaneTurns } from './pane-chat-reconcile.mjs';
import { cleanMultilineMarkdown, extractTurnReplyMarkdown, saveThreadTurn } from './thread-store.mjs';
import { resolveDispatchRouting } from './wakeup-message.mjs';

export { reconcileStalePaneTurns };
export const PANE_THREAD_KEY_RE = /^@pane:(component-library|requirement-board)$/;
const MAX_DISPLAY_TEXT_CHARS = 4000, MAX_CONTEXT_TEXT_CHARS = 2400, MAX_WAIT_SEC = 600;
const OBSERVER_BACKOFF_MS = Object.freeze([2000, 4000, 8000, 15000]);

/** @param {unknown} raw */
export function isAllowedPaneThreadKey(raw) {
  return typeof raw === 'string' && PANE_THREAD_KEY_RE.test(raw.trim());
}

/** @param {string} scope @param {unknown} error */
function logPaneChatWarning(scope, error) {
  console.warn(`[miyoo-pane-chat] ${scope}: ${error instanceof Error ? error.message : String(error)}`);
}

/** @param {unknown} list */
function cleanStringIds(list, maxItems = 12) {
  if (!Array.isArray(list)) return [];
  /** @type {string[]} */
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= maxItems) break;
    const text = typeof item === 'string' ? item.trim().slice(0, 80) : '';
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
  }
  return out;
}

/** @param {string} raw @param {number} maxLen */
function clipText(raw, maxLen) {
  const text = String(raw ?? '').replace(/\u0000/g, '').trim();
  return text.length <= maxLen ? text : `${text.slice(0, maxLen - 1)}…`;
}

/**
 * 仅在服务端安全读取可选的本机 `repoPath` 与目标组件文件路径，绝不接受客户端传入宿主机路径。
 * @param {{
 *   threadKey: string,
 *   displayText: string,
 *   contextEnvelope?: any,
 *   selectedSkills?: string[],
 *   selectedMcps?: string[],
 *   descDir?: string | null,
 *   profileDir?: string | null,
 *   miyooHomeDir?: string,
 * }} input
 */
export async function buildPanePromptEnvelope({
  threadKey,
  displayText,
  contextEnvelope = null,
  selectedSkills = [],
  selectedMcps = [],
  descDir = null,
  profileDir = null,
  miyooHomeDir = undefined,
}) {
  const env = contextEnvelope && typeof contextEnvelope === 'object' && !Array.isArray(contextEnvelope)
    ? contextEnvelope
    : null;
  const headerLines = [
    `[MiYoo 面板直连会话 · ${threadKey}]`,
    '说明：本消息来自右侧功能面板底部对话，请直接回复用户（勿写入 canvas/changes.json 或画布大头针）',
  ];

  if (threadKey === '@pane:component-library') {
    const view = typeof env?.view === 'string' ? clipText(env.view, 40) : '';
    const componentId = typeof env?.componentId === 'string' ? clipText(env.componentId, 80) : '';
    const componentName = typeof env?.componentName === 'string' ? clipText(env.componentName, 120) : '';
    const category = typeof env?.category === 'string' ? clipText(env.category, 80) : '';
    if (view) headerLines.push(`当前视图：${view}`);
    if (category) headerLines.push(`当前分类：${category}`);
    if (componentId || componentName) {
      headerLines.push(`当前聚焦组件：${[componentName, componentId ? `(${componentId})` : ''].filter(Boolean).join(' ')}`);
    }

    const mount = profileDir ? await readLocalMount(profileDir).catch((/** @type {unknown} */ error) => { logPaneChatWarning('async-op', error); return null; }) : null;
    if (mount?.repoPath) {
      headerLines.push(`组件库源码仓路径：${mount.repoPath}`);
      if (descDir && componentId) {
        const state = await readComponentLibraryState({
          descDir,
          profileDir,
          miyooHomeDir,
          isPublicReview: false,
        }).catch((/** @type {unknown} */ error) => { logPaneChatWarning('async-op', error); return null; });
        const comp = state?.library?.components?.find((/** @type {any} */ c) => c?.id === componentId) ?? null;
        if (comp?.sourceFile) headerLines.push(`目标组件源码：${comp.sourceFile}`);
        if (comp?.docFile) headerLines.push(`目标组件文档：${comp.docFile}`);
      }
    }
  } else if (threadKey === '@pane:requirement-board') {
    const boardTitle = typeof env?.boardTitle === 'string' ? clipText(env.boardTitle, 120) : '';
    const tab = typeof env?.tab === 'string' ? clipText(env.tab, 40) : '';
    const sceneTitle = typeof env?.sceneTitle === 'string' ? clipText(env.sceneTitle, 120) : '';
    const sceneId = typeof env?.sceneId === 'string' ? clipText(env.sceneId, 80) : '';
    if (boardTitle) headerLines.push(`当前需求看板：${boardTitle}`);
    if (tab) headerLines.push(`当前页签：${tab}`);
    if (sceneTitle || sceneId) {
      headerLines.push(`当前画布场景：${[sceneTitle, sceneId ? `(${sceneId})` : ''].filter(Boolean).join(' ')}`);
    }
  }

  if (typeof env?.summary === 'string' && env.summary.trim()) {
    headerLines.push(`上下文摘要：${clipText(env.summary, MAX_CONTEXT_TEXT_CHARS)}`);
  }
  if (selectedSkills.length) headerLines.push(`用户指定技能：${selectedSkills.join(', ')}`);
  if (selectedMcps.length) headerLines.push(`用户指定 MCP：${selectedMcps.join(', ')}`);

  return `${headerLines.join('\n')}\n\n用户请求：\n${displayText}`;
}

/** @param {string} projectDir */
async function readSafeProfileJson(projectDir) {
  try {
    return JSON.parse(await readFile(path.join(projectDir, 'canvas', 'profile.json'), 'utf8'));
  } catch {
    return null;
  }
}

/** @param {any} rt */
function findConnectedAgents(rt) {
  const fromAgents = rt?.events?.agents?.snapshot?.()?.agents;
  const fromBridge = rt?.events?.sessionsBridge?.snapshot?.()?.agents;
  return Array.isArray(fromBridge) ? fromBridge : (Array.isArray(fromAgents) ? fromAgents : []);
}

/** @param {string | null} candidate @param {any[] | null} availableBots */
function matchBotInList(candidate, availableBots) {
  if (!candidate || !Array.isArray(availableBots)) return null;
  return availableBots.find(b => b && (
    b.id === candidate || b.name === candidate || b.targetAddress === candidate || b.targetAddress === `bot:${candidate}`
  )) ?? null;
}

/** @param {string} raw */
function stripBotPrefixFallback(raw) {
  const trimmed = raw.trim();
  if (!trimmed.startsWith('bot:')) return trimmed;
  const rest = trimmed.slice(4).trim();
  if (!rest) return '';
  const colonIdx = rest.indexOf(':');
  return colonIdx > 0 ? (rest.slice(colonIdx + 1).trim() || rest) : rest;
}

/**
 * 解析 Bot 标识（支持裸 UUID / Bot 名 / `bot:<id>` / `bot:<host>:<id>`）。
 * @param {string | null} raw
 * @param {any[] | null} availableBots
 * @param {{ allowBare?: boolean }} [opts]
 */
function resolveBotIdCandidate(raw, availableBots, { allowBare = true } = {}) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith('bot:')) {
    const rest = trimmed.slice(4).trim();
    if (!rest) return null;
    const direct = matchBotInList(rest, availableBots) ?? matchBotInList(trimmed, availableBots);
    if (direct?.id) return direct.id;
    const colonIdx = rest.indexOf(':');
    if (colonIdx > 0) {
      const afterHost = rest.slice(colonIdx + 1).trim();
      const matchedAfterHost = matchBotInList(afterHost, availableBots);
      if (matchedAfterHost?.id) return matchedAfterHost.id;
      return afterHost || rest;
    }
    return rest;
  }
  if (!allowBare) return null;
  const matched = matchBotInList(trimmed, availableBots);
  return matched?.id ?? null;
}

/**
 * 解析面板直连的目标 Agent / Bot 路由。
 * @param {{ rt: any, meta: any, profileDir?: string | null, targetAgentId?: string | null, targetBotId?: string | null, deliveryMode?: string, hostAdapter?: any }} params
 */
export async function resolvePaneTargetRouting({ rt, meta, profileDir, targetAgentId = null, targetBotId = null, deliveryMode = 'enqueue', hostAdapter = null }) {
  const adapter = /** @type {any} */ (resolveHostAdapter(hostAdapter));
  const connectedAgents = findConnectedAgents(rt);
  const agentSessions = profileDir
    ? await readAgentSessions({ projectDir: meta?.projectDir, profileDir, projectId: meta?.projectId }).catch((/** @type {unknown} */ error) => { logPaneChatWarning('async-op', error); return null; })
    : (rt?.events?.sessionsBridge?.getSessionDoc?.() ?? null);
  const profile = meta?.projectDir ? await readSafeProfileJson(meta.projectDir) : null;
  const availableBots = adapter.canListBots && adapter.canSendToBot
    ? await adapter.listBots({ force: false })
        .then((/** @type {any} */ r) => (r?.ok && Array.isArray(r.bots) ? r.bots : null))
        .catch((/** @type {unknown} */ error) => { logPaneChatWarning('listBots', error); return null; })
    : null;
  const normalizedTarget = typeof targetAgentId === 'string' && targetAgentId.trim() ? targetAgentId.trim() : null;
  const normalizedBotTarget = typeof targetBotId === 'string' && targetBotId.trim() ? targetBotId.trim().slice(0, 160) : null;
  const resolvedBotId = normalizedBotTarget
    ? (resolveBotIdCandidate(normalizedBotTarget, availableBots, { allowBare: true }) ?? (stripBotPrefixFallback(normalizedBotTarget) || null))
    : (resolveBotIdCandidate(normalizedTarget, availableBots, { allowBare: false })
      ?? resolveBotIdCandidate(normalizedTarget, availableBots, { allowBare: true }));

  const routing = resolveDispatchRouting({
    profile,
    projectId: meta?.projectId ?? null,
    items: [{ id: 'pane-chat', sceneId: ':overview' }],
    agentSessions,
    targetAgentId: resolvedBotId ? null : normalizedTarget,
    targetBotId: resolvedBotId,
    availableBots,
    mode: deliveryMode,
    connectedAgents,
    hostAdapter: adapter,
  });
  if (routing?.ok) {
    if (routing.kind === 'bot') {
      const deliveries = profileDir && meta?.projectDir
        ? await readAllDeliveryReceipts({ projectDir: meta.projectDir, profileDir }).catch((/** @type {unknown} */ error) => { logPaneChatWarning('readAllDeliveryReceipts', error); return null; })
        : null;
      const preferredSessionIds = collectPreferredBotSessionIds({
        botAgentId: routing.agentId ?? null,
        botId: routing.botId ?? null,
        host: routing.host ?? 'orca',
        agentSessions,
        deliveries,
      });
      return {
        ...routing,
        ...(meta?.projectDir ? { projectDir: meta.projectDir } : {}),
        ...(profile?.name ?? meta?.name ? { projectName: profile?.name ?? meta?.name } : {}),
        preferredSessionIds,
      };
    }
    return routing;
  }

  if (normalizedTarget && !resolvedBotId && rt?.events?.agents?.getRoutingCandidate) {
    const candidate = rt.events.agents.getRoutingCandidate(normalizedTarget);
    if (candidate?.sessionId) {
      return {
        ok: true,
        kind: 'session',
        connectionMode: 'orca-direct',
        agentId: candidate.agentId ?? expectedOrcaAgentId(candidate.sessionId),
        sessionId: candidate.sessionId,
        mode: deliveryMode,
      };
    }
  }

  return {
    ok: false,
    reason: routing?.reason || 'no_target',
    message: routing?.message || '当前没有可用的 Agent 或 Bot，请先连接会话后再发送',
  };
}

/** @param {Record<string, any>} ctx @param {{ status: string, text: string, delta?: any[], includeUser?: boolean }} update */
async function persistAndEmitPaneTurn(ctx, { status, text, delta = undefined, includeUser = false }) {
  const now = new Date().toISOString();
  await saveThreadTurn({
    projectDir: ctx.meta?.projectDir,
    profileDir: ctx.profileDir,
    projectId: ctx.meta?.projectId ?? null,
    turn: {
      turnId: ctx.turnId,
      sessionId: ctx.sessionId,
      agentId: ctx.agentId,
      anchorIds: [ctx.threadKey],
      replyExcerpt: text.slice(0, 600),
      status,
      source: 'pane-direct',
      ...(includeUser && text ? { messages: [...(ctx.userMessage ? [ctx.userMessage] : []), { index: ctx.userMessage ? 1 : 0, id: null, role: 'assistant', kind: 'message', text, ts: now }] } : {}),
    },
  }).catch(error => { logPaneChatWarning('persist-turn', error); return null; });
  ctx.emitStream({
    sceneGroupId: ctx.threadKey,
    anchorId: ctx.threadKey,
    turnId: ctx.turnId,
    agentId: ctx.agentId,
    sessionId: ctx.sessionId,
    text,
    status,
    updatedAt: now,
    ...(delta ? { delta } : {}),
  });
}

/**
 * 后台非阻塞等待直连回复并按游标增量推送 `event: thread-stream`，绝不写入 `changes.json`。
 * @param {Record<string, any>} params
 */
function startPaneReplyWatcher(params) {
  const { adapter, routing, requestId, cursorBefore, rt } = params;
  if (!adapter || typeof adapter.waitForRequest !== 'function' || !requestId) return;
  const effectiveSessionId = params.sessionId ?? routing?.sessionId ?? null;
  const ctx = {
    ...params,
    sessionId: effectiveSessionId,
    agentId: routing?.agentId ?? null,
    cursorBefore,
    anchoredCursor: /** @type {any} */ (null),
    promptAnchored: false,
  };
  let stopped = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let observerTimer = null;
  let observerStep = 0;
  let lastText = '';
  /** @type {any[]} */
  let accMessages = [];

  const scheduleObserver = () => {
    if (stopped || !ctx.sessionId || typeof adapter.readSession !== 'function') return;
    if (typeof rt?.events?.clientCount === 'function' && rt.events.clientCount() <= 0) return;
    const delayMs = OBSERVER_BACKOFF_MS[Math.min(observerStep, OBSERVER_BACKOFF_MS.length - 1)];
    observerTimer = setTimeout(async () => {
      observerTimer = null;
      if (stopped) return;
      let gotSlice = false;
      try {
        const obs = await readSessionDelta(ctx, { isFinal: false });
        if (obs && obs.deltaMessages.length > 0) {
          gotSlice = true;
          ctx.anchoredCursor = obs.cursorAfter ?? ctx.anchoredCursor;
          accMessages = Array.isArray(obs.turnMessages) ? obs.turnMessages : [...accMessages, ...obs.deltaMessages];
          const text = extractTurnReplyMarkdown(accMessages, 16000);
          if (text !== lastText) {
            lastText = text;
            await persistAndEmitPaneTurn(ctx, { status: 'streaming', text, delta: obs.deltaMessages });
          }
        }
      } catch { /* 忽略瞬态观测失败 */ }
      observerStep = gotSlice ? 0 : Math.min(observerStep + 1, OBSERVER_BACKOFF_MS.length - 1);
      scheduleObserver();
    }, delayMs);
    observerTimer.unref?.();
  };

  const turnId = typeof params.turnId === 'string' && params.turnId ? params.turnId : null;
  markPaneWatcherActive(turnId);
  scheduleObserver();
  void Promise.resolve().then(async () => {
    try {
      const waitRes = await adapter.waitForRequest({ requestId, timeoutSec: MAX_WAIT_SEC });
      stopped = true;
      if (observerTimer) clearTimeout(observerTimer);
      const ok = Boolean(waitRes?.ok && (waitRes.state === 'done' || waitRes.state === 'shared'));
      const obs = (ok && ctx.sessionId) ? await readSessionDelta(ctx, { isFinal: true }).catch(error => { logPaneChatWarning('final-read', error); return null; }) : null;
      if (obs && Array.isArray(obs.turnMessages)) {
        accMessages = obs.turnMessages;
      } else if (obs?.deltaMessages?.length) {
        accMessages = [...accMessages, ...obs.deltaMessages];
      }
      const finalText = ok
        ? (extractTurnReplyMarkdown(accMessages, 16000) || lastText || cleanMultilineMarkdown(waitRes?.summary ?? '', 16000))
        : (String(waitRes?.message ?? '').trim() || '发送超时或执行失败，请重试');
      await persistAndEmitPaneTurn(ctx, { status: ok ? 'replied' : 'failed', text: finalText, includeUser: true });
    } catch (error) {
      stopped = true;
      if (observerTimer) clearTimeout(observerTimer);
      await persistAndEmitPaneTurn(ctx, { status: 'failed', text: error instanceof Error ? error.message : '面板会话等待异常' });
    } finally {
      markPaneWatcherInactive(turnId);
    }
  });
}

/** @param {any} request @param {any} readJsonBody */
async function parsePaneRequest(request, readJsonBody) {
  let body;
  try {
    body = await readJsonBody(request, 64 * 1024);
  } catch (error) {
    return { error: /** @type {any} */ (error)?.status === 413
      ? { status: 413, body: { code: 'PAYLOAD_TOO_LARGE', message: '请求体过大' } }
      : { status: 400, body: { code: 'INVALID_JSON', message: '请求体不是有效 JSON' } } };
  }
  const threadKey = typeof body?.threadKey === 'string' ? body.threadKey.trim() : '';
  if (!isAllowedPaneThreadKey(threadKey)) {
    return { error: { status: 400, body: { code: 'INVALID_THREAD_KEY', message: '仅支持面板直连会话键 @pane:component-library 或 @pane:requirement-board' } } };
  }
  const displayText = clipText(body?.displayText, MAX_DISPLAY_TEXT_CHARS);
  if (!displayText) return { error: { status: 400, body: { code: 'EMPTY_PROMPT', message: '请输入发送内容' } } };
  return {
    threadKey,
    displayText,
    contextEnvelope: body?.contextEnvelope ?? null,
    deliveryMode: body?.deliveryMode === undefined || body?.deliveryMode === null
      ? 'steer'
      : normalizeDeliveryMode(body.deliveryMode),
    selectedSkills: cleanStringIds(body?.selectedSkills),
    selectedMcps: cleanStringIds(body?.selectedMcps),
    targetAgentId: typeof body?.targetAgentId === 'string' && body.targetAgentId.trim() ? body.targetAgentId.trim() : null,
    targetBotId: typeof body?.targetBotId === 'string' && body.targetBotId.trim() ? body.targetBotId.trim().slice(0, 160) : null,
  };
}

/** @param {{ adapter: any, routing: any, miyooHomeDir?: string }} params */
async function prepareBotPaneSend({ adapter, routing, miyooHomeDir }) {
  if (routing?.kind !== 'bot') return null;
  if (adapter.canEnsureBotTools) {
    const botInfo = {
      id: routing.botId ?? null,
      botId: routing.botId ?? null,
      host: routing.host ?? adapter.defaultHost,
      name: routing.agentLabel ?? routing.botId ?? null,
      targetAddress: routing.targetAddress ?? null,
      environment: routing.environment ?? null,
    };
    await ensureBotToolsOnce({ hostAdapter: adapter, bot: botInfo, serverName: DEFAULT_BOT_MCP_SERVER_NAME, miyooHomeDir })
      .catch((/** @type {unknown} */ error) => logPaneChatWarning('ensureBotToolsOnce', error));
  }
  const resolver = typeof adapter.resolveBotProjectChatSession === 'function'
    ? adapter.resolveBotProjectChatSession.bind(adapter)
    : (typeof adapter.resolveBotHomeChatSession === 'function' ? adapter.resolveBotHomeChatSession.bind(adapter) : null);
  if (!routing.sessionId && resolver) {
    const resolvedChat = await resolver({
      botId: routing.botId ?? null,
      targetAddress: routing.targetAddress ?? null,
      environment: routing.environment ?? null,
      projectDir: routing.projectDir ?? null,
      projectName: routing.projectName ?? null,
      preferredSessionIds: routing.preferredSessionIds ?? null,
    }).catch((/** @type {unknown} */ error) => { logPaneChatWarning('resolveBotProjectChatSession', error); return null; });
    if (resolvedChat?.ok && resolvedChat.sessionId) return resolvedChat.sessionId;
  }
  return null;
}

/** @param {Record<string, any>} ctx @param {string} errMsg */
async function markPaneTurnFailed(ctx, errMsg) {
  await saveThreadTurn({
    projectDir: ctx.meta?.projectDir,
    profileDir: ctx.profileDir,
    projectId: ctx.meta?.projectId ?? null,
    turn: { turnId: ctx.turnId, sessionId: ctx.sessionId, agentId: ctx.agentId, anchorIds: [ctx.threadKey], replyExcerpt: errMsg.slice(0, 600), status: 'failed', source: 'pane-direct' },
  }).catch((/** @type {unknown} */ error) => { logPaneChatWarning('async-op', error); return null; });
  ctx.emitStream({ sceneGroupId: ctx.threadKey, anchorId: ctx.threadKey, turnId: ctx.turnId, agentId: ctx.agentId, sessionId: ctx.sessionId, text: errMsg, status: 'failed', updatedAt: new Date().toISOString() });
}

/**
 * 处理 `POST /api/threads` 面板直连会话请求（零污染 `canvas/changes.json`）。
 * @param {{
 *   request: any,
 *   meta: any,
 *   rt: any,
 *   profileDir?: string | null,
 *   miyooHomeDir?: string,
 *   readJsonBody: (req: any, maxBytes?: number) => Promise<any>,
 *   hostAdapter?: any,
 *   directManager?: any,
 * }} options
 */
export async function handlePostPaneThread({
  request, meta, rt, profileDir = null, miyooHomeDir = undefined, readJsonBody, hostAdapter = null, directManager = null,
}) {
  const parsed = await parsePaneRequest(request, readJsonBody);
  if (parsed.error) return parsed.error;
  const { threadKey, displayText, contextEnvelope, deliveryMode, selectedSkills, selectedMcps, targetAgentId, targetBotId } = parsed;

  const adapter = /** @type {any} */ (resolveHostAdapter(hostAdapter));
  const manager = directManager ?? defaultOrcaDirectManager;
  const routing = await resolvePaneTargetRouting({ rt, meta, profileDir, targetAgentId, targetBotId, deliveryMode, hostAdapter: adapter });
  if (!routing?.ok) {
    return {
      status: 409,
      body: { code: 'TARGET_UNAVAILABLE', reason: routing?.reason || 'no_target', message: routing?.message || '当前没有可用的 Agent 或 Bot' },
    };
  }

  const promptText = await buildPanePromptEnvelope({
    threadKey,
    displayText,
    contextEnvelope,
    selectedSkills,
    selectedMcps,
    descDir: rt?.descDir ?? (meta?.projectDir ? path.join(meta.projectDir, 'canvas') : null),
    profileDir,
    miyooHomeDir,
  });

  const preResolvedSessionId = await prepareBotPaneSend({ adapter, routing, miyooHomeDir });

  const turnId = `turn_pane_${randomUUID().slice(0, 10)}`;
  const now = new Date().toISOString();
  const agentId = routing.agentId ?? null;
  const sessionId = routing.sessionId ?? preResolvedSessionId ?? null;
  const emitStream = (/** @type {any} */ payload) => rt?.events?.emitThreadStream?.(payload);

  const cursorBefore = (sessionId && typeof manager?.captureSessionCursor === 'function')
    ? await manager.captureSessionCursor({ adapter, sessionId }).catch((/** @type {unknown} */ error) => { logPaneChatWarning('async-op', error); return null; })
    : null;

  const userMessage = { index: 0, id: null, role: 'user', kind: 'message', text: displayText, ts: now };
  await saveThreadTurn({
    projectDir: meta?.projectDir,
    profileDir,
    projectId: meta?.projectId ?? null,
    turn: {
      turnId,
      sessionId,
      agentId,
      anchorIds: [threadKey],
      cursorBefore,
      messages: [userMessage],
      replyExcerpt: '',
      status: 'running',
      source: 'pane-direct',
      createdAt: now,
    },
  });

  emitStream({
    sceneGroupId: threadKey,
    anchorId: threadKey,
    turnId,
    agentId,
    sessionId,
    text: '',
    status: 'running',
    updatedAt: now,
  });

  const routingForSend = (preResolvedSessionId && !routing.sessionId)
    ? { ...routing, sessionId: preResolvedSessionId }
    : routing;
  const sendFn = typeof manager?.sendWithMode === 'function'
    ? () => manager.sendWithMode({ adapter, routing: routingForSend, text: promptText, mode: deliveryMode })
    : () => dispatchWithMode({ adapter, routing: routingForSend, text: promptText, mode: deliveryMode });

  let sendRes;
  try {
    sendRes = await sendFn();
  } catch (error) {
    const errMsg = error instanceof Error ? error.message : '发送至 Agent 失败';
    await markPaneTurnFailed({ meta, profileDir, turnId, sessionId, agentId, threadKey, emitStream }, errMsg);
    return { status: 502, body: { code: 'DISPATCH_FAILED', message: errMsg, turnId } };
  }

  if (!sendRes?.ok) {
    const errMsg = sendRes?.message || 'Agent 未接收本次请求，请重试';
    await markPaneTurnFailed({ meta, profileDir, turnId, sessionId, agentId, threadKey, emitStream }, errMsg);
    return { status: 502, body: { code: 'DISPATCH_REJECTED', reason: sendRes?.reason || 'rejected', message: errMsg, turnId } };
  }

  const effectiveSessionId = routing.sessionId ?? preResolvedSessionId ?? sendRes.sessionId ?? null;
  if (effectiveSessionId && effectiveSessionId !== sessionId) {
    await saveThreadTurn({
      projectDir: meta?.projectDir,
      profileDir,
      projectId: meta?.projectId ?? null,
      turn: { turnId, sessionId: effectiveSessionId, agentId, anchorIds: [threadKey], cursorBefore, status: 'running', source: 'pane-direct' },
    }).catch((/** @type {unknown} */ error) => { logPaneChatWarning('async-op', error); return null; });
  }

  startPaneReplyWatcher({
    adapter,
    routing: routingForSend,
    sessionId: effectiveSessionId,
    turnId,
    threadKey,
    requestId: sendRes.requestId ?? null,
    cursorBefore,
    userMessage,
    promptText,
    meta,
    profileDir,
    rt,
    emitStream,
  });

  return {
    status: 200,
    body: {
      ok: true,
      turnId,
      threadKey,
      agentId,
      requestId: sendRes.requestId ?? null,
      status: 'running',
    },
  };
}
