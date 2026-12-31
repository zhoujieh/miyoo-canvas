// @ts-check
import React, { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { requestJsonResponse } from '../lib/request-json.mjs';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  LazyCompanionSessionCard,
  getResolvedCompanionSessionCard,
  preloadCompanionSessionCard,
} from '../agents/companion-session-card-loader.mjs';
import { companionStreamStore, useCompanionStreamStore } from '../agents/companion-stream-store.mjs';
import { useDefaultBotTarget } from '../agents/companion-inline-error';
import { resolvePaneDockSubmitTarget } from '../agents/pane-companion-dock';
import { SLASH_ITEM_KINDS } from '../agents/slash-command-model.mjs';
import { NATIVE_PLATFORM_LABELS, RUNNER_MODE_LABELS } from './runner-model.mjs';

export const RUNNER_CHAT_THREAD_KEY = '__multi_device_runner__';

const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));

/**
 * 构建多端体验当前视图的上下文信封，随聊天消息发给 Agent 以便精准定位页面与端型。
 * @param {{
 *   mode?: string,
 *   nativePlatform?: string,
 *   entryLabel?: string,
 *   route?: string | null,
 *   shellW?: number,
 *   shellH?: number,
 *   orientation?: string,
 * }} params
 */
export function buildRunnerChatContextEnvelope({
  mode = 'h5',
  nativePlatform = '',
  entryLabel = '',
  route = null,
  shellW = 0,
  shellH = 0,
  orientation = 'portrait',
} = {}) {
  return {
    source: 'multi-device-runner',
    mode,
    ...(mode === 'native' && nativePlatform ? { nativePlatform } : {}),
    ...(entryLabel ? { entryLabel } : {}),
    ...(route ? { route } : {}),
    ...(shellW > 0 && shellH > 0 ? { viewport: { width: shellW, height: shellH, orientation } } : {}),
  };
}

/**
 * 生成右栏顶部的极简上下文摘要（如 `H5 · /home` 或 `iOS`）。
 * @param {{ mode?: string, nativePlatform?: string, entryLabel?: string, route?: string | null }} params
 */
export function formatRunnerContextSummary({ mode = 'h5', nativePlatform = '', entryLabel = '', route = null } = {}) {
  const modeLabel = mode === 'native' && nativePlatform
    ? (NATIVE_PLATFORM_LABELS[/** @type {keyof typeof NATIVE_PLATFORM_LABELS} */ (nativePlatform)] || nativePlatform)
    : (RUNNER_MODE_LABELS[/** @type {keyof typeof RUNNER_MODE_LABELS} */ (mode)] || mode);
  const detail = (typeof route === 'string' && route.trim()) || (typeof entryLabel === 'string' && entryLabel.trim()) || '';
  return detail ? `${modeLabel} · ${detail}` : modeLabel;
}

/**
 * 管理多端体验右侧聊天栏的线程预热、斜杠选择与 `/api/threads` 发送逻辑。
 * @param {{
 *   contextEnvelope: Record<string, any>,
 *   isPublicReview: boolean,
 *   canCollaborateAgent: boolean,
 *   collab: any,
 *   storage: any,
 *   store: any,
 * }} params
 */
function useRunnerChatController({ contextEnvelope, isPublicReview, canCollaborateAgent, collab, storage, store }) {
  const [chatUi, setChatUi] = useState(/** @type {{
    selectedSkills: string[],
    selectedMcps: string[],
    submitError: string,
    submitErrorCode: string | null,
  }} */ ({
    selectedSkills: [], selectedMcps: [], submitError: '', submitErrorCode: null,
  }));
  const lastFailedRef = useRef(/** @type {{ text: string, options: any } | null} */ (null));

  const capabilities = useCompanionStreamStore((/** @type {any} */ s) => s.capabilities, store);
  const targetAgent = collab?.targetAgent ?? null;
  const launchState = collab?.launchState ?? null;
  const selectedBot = collab?.selectedBot;

  const isBotControlled = selectedBot !== undefined;
  const { defaultBot } = useDefaultBotTarget({
    launchState, storage, sceneId: RUNNER_CHAT_THREAD_KEY,
    enabled: !isBotControlled && !isPublicReview && canCollaborateAgent,
  });
  const activeSelectedBot = isBotControlled
    ? selectedBot
    : (targetAgent?.kind === 'bot' ? targetAgent : defaultBot);
  const effectiveTargetAgent = activeSelectedBot ?? targetAgent;

  useEffect(() => {
    if (isPublicReview || !canCollaborateAgent) return;
    void preloadCompanionSessionCard().catch((/** @type {unknown} */ err) => {
      console.debug?.('[runner-chat] 预热会话卡失败', err);
    });
    void store.loadSceneThreads({
      sceneId: RUNNER_CHAT_THREAD_KEY,
      sceneGroupId: RUNNER_CHAT_THREAD_KEY,
      anchorId: RUNNER_CHAT_THREAD_KEY,
      isPublicReview,
    });
  }, [isPublicReview, canCollaborateAgent, store]);

  const selectedSlashIds = useMemo(
    () => new Set([
      ...chatUi.selectedSkills.map(id => `${SLASH_ITEM_KINDS.SKILL}:${id}`),
      ...chatUi.selectedMcps.map(id => `${SLASH_ITEM_KINDS.MCP}:${id}`),
    ]),
    [chatUi.selectedSkills, chatUi.selectedMcps],
  );

  const handleSelectSlashItem = useCallback((/** @type {any} */ item) => {
    if (!item?.id) return;
    const key = item.kind === SLASH_ITEM_KINDS.MCP ? 'selectedMcps' : 'selectedSkills';
    setChatUi(prev => (prev[key].includes(item.id) ? prev : { ...prev, [key]: [...prev[key], item.id] }));
  }, []);

  const handleSendFollowUp = useCallback(async (/** @type {string} */ rawText, /** @type {any} */ options = null) => {
    const trimmed = String(rawText ?? '').trim();
    if (!trimmed || isPublicReview) return false;
    setChatUi(prev => (prev.submitError ? { ...prev, submitError: '', submitErrorCode: null } : prev));
    try {
      const { targetAgentId, targetBotId } = resolvePaneDockSubmitTarget({
        launchedAgentId: options?.targetAgentId ?? null, options, activeSelectedBot, effectiveTargetAgent,
      });
      const { ok, payload } = await requestJsonResponse('/api/threads', {
        method: 'POST', withPageToken: true,
        body: {
          threadKey: RUNNER_CHAT_THREAD_KEY, displayText: trimmed, contextEnvelope,
          deliveryMode: 'steer', targetAgentId, targetBotId,
          selectedSkills: chatUi.selectedSkills, selectedMcps: chatUi.selectedMcps,
        },
      });
      if (!ok) {
        lastFailedRef.current = { text: trimmed, options };
        setChatUi(prev => ({ ...prev, submitError: payload?.message || '发送失败，请重试', submitErrorCode: payload?.code ?? null }));
        return false;
      }
      lastFailedRef.current = null;
      if (payload?.turnId) {
        store.upsertSceneTurns(RUNNER_CHAT_THREAD_KEY, [{
          turnId: payload.turnId, agentId: payload.agentId ?? targetAgentId ?? targetBotId,
          anchorIds: [RUNNER_CHAT_THREAD_KEY],
          messages: [{ index: 0, id: null, role: 'user', kind: 'message', text: trimmed, ts: new Date().toISOString() }],
          replyExcerpt: '', status: 'running', source: 'runner-direct',
          createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
        }], { merge: true });
      }
      return true;
    } catch {
      lastFailedRef.current = { text: trimmed, options };
      setChatUi(prev => ({ ...prev, submitError: '发送失败，请检查服务连接', submitErrorCode: 'NETWORK_ERROR' }));
      return false;
    }
  }, [isPublicReview, activeSelectedBot, effectiveTargetAgent, contextEnvelope, chatUi.selectedSkills, chatUi.selectedMcps, store]);

  return {
    chatUi, setChatUi, lastFailedRef, capabilities,
    activeSelectedBot, effectiveTargetAgent, selectedSlashIds,
    handleSelectSlashItem, handleSendFollowUp,
  };
}

/**
 * 多端体验右侧常驻 AI 聊天栏：
 * - 上方完整聊天记录（含流式回复、工具调用、AskUser 确认卡），下方固定输入框与标准 Agent/Bot 切换器；
 * - 消息走 `/api/threads` 专属线程，绝不污染画布修改单，并自动携带当前预览端型与路由上下文。
 * @param {{
 *   contextEnvelope: Record<string, any>,
 *   contextSummary: string,
 *   isPublicReview?: boolean,
 *   canCollaborateAgent?: boolean,
 *   collab?: any,
 *   storage?: any,
 *   store?: any,
 * }} props
 */
export function RunnerChatPane({
  contextEnvelope,
  contextSummary,
  isPublicReview = false,
  canCollaborateAgent = false,
  collab = null,
  storage = null,
  store = companionStreamStore,
}) {
  const {
    chatUi, setChatUi, lastFailedRef, capabilities,
    activeSelectedBot, effectiveTargetAgent, selectedSlashIds,
    handleSelectSlashItem, handleSendFollowUp,
  } = useRunnerChatController({
    contextEnvelope, isPublicReview, canCollaborateAgent, collab, storage, store,
  });

  if (isPublicReview || !canCollaborateAgent) return null;

  const SessionCard = getResolvedCompanionSessionCard() ?? LazyCompanionSessionCard;
  return (
    <aside className="runner-chat-pane" data-testid="runner-chat-pane" aria-label="多端体验 AI 聊天">
      <div className="runner-chat-head">
        <span className="runner-chat-title">
          <Glyph name="MessagesSquare" size={14} />
          <span>AI 协作</span>
        </span>
        {contextSummary && (
          <span className="runner-chat-context" title={contextSummary} data-testid="runner-chat-context">
            {contextSummary}
          </span>
        )}
      </div>
      <div className="runner-chat-body">
        <Suspense fallback={null}>
          <SessionCard
            sceneId={RUNNER_CHAT_THREAD_KEY}
            sceneTitle="多端体验"
            agents={collab?.agents ?? EMPTY}
            activeSession={effectiveTargetAgent}
            launchState={collab?.launchState ?? null}
            storage={storage}
            canCollaborateAgent={canCollaborateAgent}
            voice={collab?.voice ?? null}
            captureIdPrefix="runner:chat:"
            promptVoiceResult={collab?.promptVoiceResult ?? null}
            selectedBot={activeSelectedBot}
            onSelectBot={collab?.onSelectBot ?? null}
            onSelectSession={collab?.onSelectSession ?? null}
            onCreateSession={collab?.onConfirmLaunch ?? null}
            onSendFollowUp={handleSendFollowUp}
            skills={capabilities?.skills ?? EMPTY}
            mcps={capabilities?.mcps ?? EMPTY}
            slashCandidates={capabilities?.slashCandidates ?? null}
            selectedSkills={chatUi.selectedSkills}
            selectedMcps={chatUi.selectedMcps}
            selectedSlashIds={selectedSlashIds}
            onSelectSlashItem={handleSelectSlashItem}
            onRemoveSkill={(/** @type {string} */ id) => setChatUi(prev => ({ ...prev, selectedSkills: prev.selectedSkills.filter(x => x !== id) }))}
            onRemoveMcp={(/** @type {string} */ id) => setChatUi(prev => ({ ...prev, selectedMcps: prev.selectedMcps.filter(x => x !== id) }))}
            submitError={chatUi.submitError}
            submitErrorCode={chatUi.submitErrorCode}
            onRetrySubmit={() => {
              const failed = lastFailedRef.current;
              if (failed) void handleSendFollowUp(failed.text, failed.options);
            }}
            onClearSubmitError={() => setChatUi(prev => ({ ...prev, submitError: '', submitErrorCode: null }))}
            store={store}
          />
        </Suspense>
      </div>
    </aside>
  );
}
