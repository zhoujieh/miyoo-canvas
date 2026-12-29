// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { MiyooAvatar } from '../ui/miyoo-avatar';
import { CompanionCapsule } from './companion-capsule';
import { isSameLaunchConfig, resolveInitialPickerView } from './agent-launch-model.mjs';
import { buildPendingLaunchDisplayAgent, buildSelectedBotDisplayAgent, launchPendingConfigIfNeeded, resolveSubmitOutcome, useDefaultBotTarget } from './companion-inline-error';
import { COMPANION_ANCHOR_KINDS, shouldPromptAgentPickOnSubmit } from './companion-entry-model.mjs';
import { SLASH_ITEM_KINDS } from './slash-command-model.mjs';
import { companionStreamStore, useCompanionStreamStore } from './companion-stream-store.mjs';
import { matchesVoiceCapture, useInlineVoiceField } from '../review/use-inline-voice-field.mjs';
import '../ui/companion-entry.css';

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));

/**
 * 判断是否应在画布中央展示首次启动/空画布全局 Chat 入口：
 * - 公网评审或无协作权限（只读）时严禁渲染可写输入框；
 * - 0 场景（entries.length === 0）或当前场景无画板且无自由元素时展示；
 * - 一旦画布存在任意画板（含 building 占位板）或元素，自动退场交回正常画布随行入口。
 */
export function shouldShowEmptyCanvasChat(/** @type {any} */ {
  entries = EMPTY,
  scene = null,
  canCollaborateAgent = true,
  isPublicReview = false,
} = {}) {
  if (!canCollaborateAgent || isPublicReview) return false;
  if (!Array.isArray(entries) || entries.length === 0) return true;
  const boardCount = Array.isArray(scene?.boards) ? scene.boards.length : 0;
  const elementCount = Array.isArray(scene?.elements) ? scene.elements.length : 0;
  return boardCount === 0 && elementCount === 0;
}

/**
 * 空画布 / 新用户首次启动居中全局 Chat 入口（参考 Astryx ai-chat-landing 结构）：
 * - 直接复用 `CompanionCapsule` 与同一套 `onSubmitPrompt` / `AgentPickerPopover` / `SlashCommandMenu` / 语音 / 就地报错，零重复实现；
 * - 无边框、双主题对称、默认不堆花哨提示词卡片。
 */
export function EmptyCanvasChatLanding(/** @type {any} */ {
  visible = false,
  sceneId = null,
  sceneTitle = '',
  canCollaborateAgent = true,
  isPublicReview = false,
  agents = EMPTY,
  targetAgent = null,
  launchState = null,
  storage = null,
  voice = null,
  promptVoiceResult = null,
  selectedBot: controlledSelectedBot = undefined,
  onSelectBot = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onSubmitPrompt = null,
  store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(/** @type {any} */ (null));
  const [selectedSkills, setSelectedSkills] = useState(/** @type {any[]} */ ([]));
  const [selectedMcps, setSelectedMcps] = useState(/** @type {any[]} */ ([]));
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [agentPickerView, setAgentPickerView] = useState('sessions');
  const [pendingLaunchConfig, setPendingLaunchConfig] = useState(/** @type {any} */ (null));
  const [selectedBot, setSelectedBot] = useState(/** @type {any} */ (null));
  const [preferSessionTarget, setPreferSessionTarget] = useState(false);
  const [hasPendingSubmit, setHasPendingSubmit] = useState(false);
  const pendingSubmitRef = useRef(/** @type {any} */ (null));
  const lastFailedSubmitRef = useRef(/** @type {any} */ (null));
  const lastVoiceNonceRef = useRef(0);

  const capabilities = useCompanionStreamStore(s => s.capabilities, store);
  const skills = capabilities?.skills ?? EMPTY;
  const mcps = capabilities?.mcps ?? EMPTY;
  const slashCandidates = capabilities?.slashCandidates ?? null;
  const EMPTY_CHAT_VOICE_PREFIX = 'empty-canvas-chat:';
  const handleChangeText = useCallback((/** @type {any} */ next) => { setText(next); if (submitError) setSubmitError(null); }, [submitError]);
  const voiceField = useInlineVoiceField({ voice, captureIdPrefix: EMPTY_CHAT_VOICE_PREFIX, targetKind: 'prompt', sceneTabId: sceneId, text, onChangeText: handleChangeText });
  const promptVoicePhase = voiceField.voicePhase;

  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'composer' || !promptVoiceResult.nonce || (promptVoiceResult.captureId && !matchesVoiceCapture(promptVoiceResult.captureId, EMPTY_CHAT_VOICE_PREFIX))) return;
    if (promptVoiceResult.nonce === lastVoiceNonceRef.current) return;
    lastVoiceNonceRef.current = promptVoiceResult.nonce;
    const incoming = String(promptVoiceResult.text ?? '').trim();
    if (!incoming) return;
    setText(prev => (prev.trim() ? `${prev.trim()} ${incoming}` : incoming));
  }, [promptVoiceResult]);

  const selectedSlashIds = useMemo(() => new Set([
    ...selectedSkills.map(id => `${SLASH_ITEM_KINDS.SKILL}:${id}`),
    ...selectedMcps.map(id => `${SLASH_ITEM_KINDS.MCP}:${id}`),
  ]), [selectedSkills, selectedMcps]);

  const sceneSessions = useMemo(() => {
    if (!sceneId || String(sceneId).startsWith(':')) return agents;
    const bound = agents.filter((/** @type {any} */ item) => Array.isArray(item?.groupIds) && item.groupIds.includes(sceneId));
    return bound.length ? bound : agents;
  }, [agents, sceneId]);

  const handleToggleSkill = useCallback((/** @type {any} */ id) => setSelectedSkills(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleToggleMcp = useCallback((/** @type {any} */ id) => setSelectedMcps(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleAddCapabilityItem = useCallback((/** @type {any} */ item) => {
    if (!item) return;
    const setter = item.kind === SLASH_ITEM_KINDS.MCP ? setSelectedMcps : setSelectedSkills;
    setter(prev => (prev.includes(item.id) ? prev : [...prev, item.id]));
  }, []);

  const isBotControlled = controlledSelectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({ launchState, storage, sceneId, enabled: !isBotControlled });
  const activeSelectedBot = pendingLaunchConfig?.agent
    ? null
    : (isBotControlled ? controlledSelectedBot : (preferSessionTarget ? null : (selectedBot ?? (targetAgent?.kind === 'bot' ? targetAgent : defaultBot))));
  const effectiveTargetAgent = pendingLaunchConfig?.agent
    ? buildPendingLaunchDisplayAgent(pendingLaunchConfig, launchState)
    : (activeSelectedBot ?? targetAgent);

  const handleAgentPickerOpenChange = useCallback((/** @type {any} */ nextOpen) => {
    const isOpen = Boolean(nextOpen);
    if (!isOpen) {
      pendingSubmitRef.current = null;
      setHasPendingSubmit(false);
    } else {
      setAgentPickerView(resolveInitialPickerView({
        agents,
        launchAvailable: Boolean(launchState?.available),
        pendingLaunchConfig,
        hasBots: onlineBotCount > 0,
      }));
    }
    setAgentPickerOpen(isOpen);
  }, [agents, launchState?.available, onlineBotCount, pendingLaunchConfig]);

  const handleAgentPickerViewChange = useCallback((/** @type {any} */ nextView) => {
    if (nextView === 'sessions') setPendingLaunchConfig(null);
    setAgentPickerView(nextView);
  }, []);

  const handleLaunchSelectionChange = useCallback((/** @type {any} */ cfg) => {
    if (!cfg?.agent) return;
    setPreferSessionTarget(true);
    setSelectedBot(null);
    setPendingLaunchConfig((/** @type {any} */ prev) => (isSameLaunchConfig(prev, cfg) ? prev : cfg));
  }, []);

  const handleToggleVoice = voiceField.toggleVoice;

  const handleSubmit = async (submittedValue = text, /** @type {any} */ options = null) => {
    let resolvedText = String(submittedValue ?? text ?? '').trim();
    if (submitting || (!resolvedText && !voiceField.isListening && !voiceField.hasContent) || !onSubmitPrompt) return;
    if (voiceField.isListening || voiceField.hasContent) {
      resolvedText = await voiceField.finalizeBeforeSubmit(resolvedText);
      if (!resolvedText) return;
    }
    let overrideAgentId = options?.targetAgentId ?? null;
    const effectiveTarget = overrideAgentId ? { agentId: overrideAgentId } : (activeSelectedBot ?? targetAgent);
    if (!overrideAgentId && pendingLaunchConfig?.agent && onConfirmLaunch) {
      setSubmitting(true);
      setSubmitError(null);
      try {
        const launched = await launchPendingConfigIfNeeded({ pendingLaunchConfig, onConfirmLaunch, groupId: sceneId, groupTitle: sceneTitle });
        if (!launched.ok) {
          lastFailedSubmitRef.current = { value: resolvedText, options };
          setSubmitError({ message: launched.message, code: launched.code });
          setSubmitting(false);
          return;
        }
        overrideAgentId = launched.agentId;
        setPendingLaunchConfig(null);
        setAgentPickerOpen(false);
      } catch (err) {
        const e = /** @type {any} */ (err);
        setSubmitError({ message: e?.message || '拉起新会话失败，请重试', code: e?.code ?? null });
        setSubmitting(false);
        return;
      }
    } else if (!overrideAgentId && shouldPromptAgentPickOnSubmit({ targetAgent: effectiveTarget, agents, launchState })) {
      pendingSubmitRef.current = resolvedText;
      setHasPendingSubmit(true);
      setAgentPickerView(Array.isArray(agents) && agents.some(a => Boolean(a?.canWake)) ? 'sessions' : 'create');
      setAgentPickerOpen(true);
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    let capturedError = null;
    try {
      const anchor = { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: sceneId ?? ':overview' };
      const result = await onSubmitPrompt({
        text: resolvedText,
        skills: selectedSkills,
        preferredMcps: selectedMcps,
        targetAgentId: overrideAgentId ?? effectiveTarget?.agentId ?? null,
        anchor,
        onError: (/** @type {any} */ err) => { capturedError = err; },
      });
      const outcome = resolveSubmitOutcome(result, capturedError);
      if (outcome.ok) {
        lastFailedSubmitRef.current = null;
        setSubmitError(null);
        setText('');
      } else {
        lastFailedSubmitRef.current = { value: resolvedText, options };
        setSubmitError({ message: outcome.message, code: outcome.code });
      }
    } catch (err) {
      const e = /** @type {any} */ (err);
      lastFailedSubmitRef.current = { value: resolvedText, options };
      setSubmitError({ message: e?.message || '发送失败，请稍后重试', code: e?.code ?? null });
    } finally {
      setSubmitting(false);
    }
  };

  if (!canCollaborateAgent || isPublicReview) return null;

  const enterTransition = reduced
    ? { duration: MOTION_DURATION.reduced, ease: MOTION_EASE.out }
    : { duration: MOTION_DURATION.base, ease: MOTION_EASE.out };
  const exitTransition = { duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit, ease: MOTION_EASE.in };

  return (
    <AnimatePresence>
      {visible && (
        <motion.div
          key="empty-canvas-chat-landing"
          className="empty-canvas-chat-layer"
          data-testid="empty-canvas-chat-landing"
          initial={reduced ? { opacity: 1 } : { opacity: 0, y: 10 }}
          animate={{ opacity: 1, y: 0, transition: enterTransition }}
          exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, y: 6, transition: exitTransition }}
        >
          <div className="empty-canvas-chat">
            <div className="empty-canvas-chat-header">
              <MiyooAvatar size={40} status="idle" breathing label="MiYoo AI" />
              <h2 className="empty-canvas-chat-title">想在画布里构建什么？</h2>
              <p className="empty-canvas-chat-subtitle">直接描述页面或修改需求，回车即可开始</p>
            </div>
            <div className="empty-canvas-chat-composer ui-glass" data-testid="empty-canvas-chat-composer">
              <CompanionCapsule
                text={text}
                onChangeText={handleChangeText}
                placeholder="描述想生成的页面，/ 选工具"
                submitting={submitting}
                canSubmit={!submitting && Boolean(text.trim() || voiceField.isListening || voiceField.hasContent)}
                selectedSkills={selectedSkills}
                selectedMcps={selectedMcps}
                selectedSlashIds={selectedSlashIds}
                skills={skills}
                mcps={mcps}
                slashCandidates={slashCandidates}
                agents={agents}
                sceneSessions={sceneSessions}
                targetAgent={effectiveTargetAgent}
                selectedBotId={activeSelectedBot?.botId ?? null}
                launchState={launchState}
                sceneId={sceneId}
                sceneTitle={sceneTitle}
                storage={storage}
                voice={voice}
                captureIdPrefix={EMPTY_CHAT_VOICE_PREFIX}
                promptVoicePhase={promptVoicePhase}
                activeDraftId="empty-canvas-chat"
                autoFocus={false}
                reduced={reduced}
                agentPickerOpen={agentPickerOpen}
                agentPickerView={agentPickerView}
                hasPendingSubmit={hasPendingSubmit}
                selectedLaunchConfig={pendingLaunchConfig}
                onAgentPickerViewChange={handleAgentPickerViewChange}
                onAgentPickerOpenChange={handleAgentPickerOpenChange}
                onSelectionChange={handleLaunchSelectionChange}
                onSelectBot={(/** @type {any} */ bot) => {
                  const normalizedBot = buildSelectedBotDisplayAgent(bot);
                  setPendingLaunchConfig(null);
                  setPreferSessionTarget(false);
                  setSelectedBot(normalizedBot);
                  onSelectBot?.(bot);
                  const pending = pendingSubmitRef.current;
                  pendingSubmitRef.current = null;
                  setHasPendingSubmit(false);
                  if (pending !== null && normalizedBot?.agentId) void handleSubmit(pending, { targetAgentId: normalizedBot.agentId });
                }}
                onSelectSession={(/** @type {any} */ agent) => {
                  setPendingLaunchConfig(null);
                  setPreferSessionTarget(true);
                  setSelectedBot(null);
                  onSelectSession?.(agent);
                  const pending = pendingSubmitRef.current;
                  pendingSubmitRef.current = null;
                  setHasPendingSubmit(false);
                  if (pending !== null) void handleSubmit(pending, { targetAgentId: agent?.agentId ?? null });
                }}
                onConfirmLaunch={onConfirmLaunch ? async (/** @type {any} */ cfg) => {
                  const pending = pendingSubmitRef.current;
                  const res = await onConfirmLaunch(cfg);
                  if (res?.ok) { setPreferSessionTarget(true); setSelectedBot(null); }
                  if (res?.ok && pending !== null) {
                    pendingSubmitRef.current = null;
                    setHasPendingSubmit(false);
                    const launchedId = res.agentId ?? res.agent?.agentId ?? res.session?.agentId ?? null;
                    void handleSubmit(pending, { targetAgentId: launchedId });
                  }
                  return res;
                } : null}
                onToggleSkill={handleToggleSkill}
                onToggleMcp={handleToggleMcp}
                onSelectSlashItem={handleAddCapabilityItem}
                onToggleVoice={handleToggleVoice}
                onSubmit={(/** @type {any} */ val) => { void handleSubmit(val); }}
                submitError={submitError?.message || ''}
                submitErrorCode={submitError?.code ?? null}
                onRetrySubmit={() => {
                  const last = lastFailedSubmitRef.current;
                  void handleSubmit(last?.value ?? text, last?.options ?? null);
                }}
                onClearSubmitError={() => { lastFailedSubmitRef.current = null; setSubmitError(null); }}
              />
            </div>
          </div>
        </motion.div>
      )}
    </AnimatePresence>
  );
}
