// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { CompanionCapsule as RawCompanionCapsule } from '../agents/companion-capsule';
import {
  buildPendingLaunchDisplayAgent,
  buildSelectedBotDisplayAgent,
  launchPendingConfigIfNeeded,
  resolveSubmitOutcome,
  useDefaultBotTarget,
} from '../agents/companion-inline-error';
import { COMPANION_ANCHOR_KINDS, shouldPromptAgentPickOnSubmit } from '../agents/companion-entry-model.mjs';
import { isSameLaunchConfig, resolveInitialPickerView } from '../agents/agent-launch-model.mjs';
import { SLASH_ITEM_KINDS } from '../agents/slash-command-model.mjs';
import { companionStreamStore, useCompanionStreamStore } from '../agents/companion-stream-store.mjs';
import { matchesVoiceCapture, useInlineVoiceField } from '../review/use-inline-voice-field.mjs';
import { Button as RawButton } from '../ui/controls';
import { MiyooStatusRing as RawMiyooStatusRing } from '../ui/miyoo-status-ring';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { REQUIREMENT_BOARD_PROMPTS } from './requirement-board-model.mjs';
import '../ui/companion-entry.css';

const CompanionCapsule = /** @type {import('react').ComponentType<any>} */ (RawCompanionCapsule);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const MiyooStatusRing = /** @type {import('react').ComponentType<any>} */ (RawMiyooStatusRing);

/** @type {readonly any[]} */
const EMPTY = Object.freeze([]);

/** @type {Readonly<Record<string, Readonly<{ title: string, subtitle: string }>>>} */
const GENERATING_COPY = Object.freeze({
  overview: Object.freeze({
    title: '正在生成需求看板',
    subtitle: '正在读取项目需求文档并整理概览…',
  }),
  metrics: Object.freeze({
    title: '正在拉取迭代数据',
    subtitle: '正在整理基线与对比指标…',
  }),
  custom: Object.freeze({
    title: '正在生成需求看板',
    subtitle: '正在根据你的说明整理内容…',
  }),
});

/** @param {string} text */
function resolveGeneratingSource(text) {
  if (text === REQUIREMENT_BOARD_PROMPTS.fetchMetrics) return 'metrics';
  if (text === REQUIREMENT_BOARD_PROMPTS.generateOverview) return 'overview';
  return 'custom';
}

/**
 * 需求看板空态引导：扁平无阴影大留白，标题下融合双快捷入口，远离下方输入框；提交后平滑切入「正在生成」状态。
 * @param {any} props
 */
export function RequirementBoardEmpty({
  isPublicReview = false,
  canCollaborateAgent = false,
  agents = EMPTY,
  targetAgent = null,
  launchState = null,
  sceneId = null,
  sceneTitle = '',
  storage = null,
  voice = null,
  promptVoiceResult = null,
  selectedBot: controlledSelectedBot = undefined,
  onSelectBot = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onSubmitPrompt = null,
  onGeneratingChange = null,
  onNotify = null,
  store = companionStreamStore,
}) {
  const reduced = Boolean(useReducedMotion());
  const [text, setText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState(/** @type {{ message: string, code: any } | null} */ (null));
  const [generatingMeta, setGeneratingMeta] = useState(/** @type {{ source: string } | null} */ (null));
  const [selectedSkills, setSelectedSkills] = useState(/** @type {string[]} */ ([]));
  const [selectedMcps, setSelectedMcps] = useState(/** @type {string[]} */ ([]));
  const [agentPickerOpen, setAgentPickerOpen] = useState(false);
  const [agentPickerView, setAgentPickerView] = useState('sessions');
  const [pendingLaunchConfig, setPendingLaunchConfig] = useState(/** @type {any} */ (null));
  const [selectedBot, setSelectedBot] = useState(/** @type {any} */ (null));
  const [preferSessionTarget, setPreferSessionTarget] = useState(false);
  const [hasPendingSubmit, setHasPendingSubmit] = useState(false);
  /** @type {import('react').MutableRefObject<string | null>} */
  const pendingSubmitRef = useRef(null);
  /** @type {import('react').MutableRefObject<{ value: string, options: any } | null>} */
  const lastFailedSubmitRef = useRef(null);
  const lastVoiceNonceRef = useRef(0);

  const capabilities = useCompanionStreamStore((/** @type {any} */ s) => s.capabilities, store);
  const skills = capabilities?.skills ?? EMPTY;
  const mcps = capabilities?.mcps ?? EMPTY;
  const slashCandidates = capabilities?.slashCandidates ?? null;
  const REQ_EMPTY_VOICE_PREFIX = 'requirement-board-empty:';
  const handleChangeText = useCallback((/** @type {string} */ next) => { setText(next); if (submitError) setSubmitError(null); }, [submitError]);
  const voiceField = useInlineVoiceField({ voice, captureIdPrefix: REQ_EMPTY_VOICE_PREFIX, targetKind: 'prompt', sceneTabId: sceneId, text, onChangeText: handleChangeText });
  const promptVoicePhase = voiceField.voicePhase;

  useEffect(() => {
    if (!promptVoiceResult || promptVoiceResult.target !== 'composer' || !promptVoiceResult.nonce) return;
    if (promptVoiceResult.captureId && !matchesVoiceCapture(promptVoiceResult.captureId, REQ_EMPTY_VOICE_PREFIX)) return;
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

  const handleToggleSkill = useCallback((/** @type {string} */ id) => setSelectedSkills(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleToggleMcp = useCallback((/** @type {string} */ id) => setSelectedMcps(p => (p.includes(id) ? p.filter(x => x !== id) : [...p, id])), []);
  const handleAddCapabilityItem = useCallback((/** @type {any} */ item) => {
    if (!item) return;
    const setter = item.kind === SLASH_ITEM_KINDS.MCP ? setSelectedMcps : setSelectedSkills;
    setter(prev => (prev.includes(item.id) ? prev : [...prev, item.id]));
  }, []);

  const handleToggleVoice = voiceField.toggleVoice;

  const isBotControlled = controlledSelectedBot !== undefined;
  const { defaultBot, onlineBotCount } = useDefaultBotTarget({
    launchState,
    storage,
    sceneId,
    enabled: !isBotControlled,
  });
  const activeSelectedBot = pendingLaunchConfig?.agent
    ? null
    : (isBotControlled ? controlledSelectedBot : (preferSessionTarget ? null : (selectedBot ?? (targetAgent?.kind === 'bot' ? targetAgent : defaultBot))));
  const effectiveTargetAgent = pendingLaunchConfig?.agent
    ? buildPendingLaunchDisplayAgent(pendingLaunchConfig, launchState)
    : (activeSelectedBot ?? targetAgent);

  const sceneSessions = useMemo(() => {
    if (!sceneId || String(sceneId).startsWith(':')) return agents;
    const bound = agents.filter((/** @type {any} */ item) => Array.isArray(item?.groupIds) && item.groupIds.includes(sceneId));
    return bound.length ? bound : agents;
  }, [agents, sceneId]);

  const handleAgentPickerOpenChange = useCallback((/** @type {boolean} */ nextOpen) => {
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

  const handleAgentPickerViewChange = useCallback((/** @type {string} */ nextView) => {
    if (nextView === 'sessions') setPendingLaunchConfig(null);
    setAgentPickerView(nextView);
  }, []);

  const handleLaunchSelectionChange = useCallback((/** @type {any} */ cfg) => {
    if (!cfg?.agent) return;
    setPreferSessionTarget(true);
    setSelectedBot(null);
    setPendingLaunchConfig((/** @type {any} */ prev) => (isSameLaunchConfig(prev, cfg) ? prev : cfg));
  }, []);

  /** @param {string} [submittedValue] @param {any} [options] */
  const handleSubmit = async (submittedValue = text, options = null) => {
    let resolvedText = String(submittedValue ?? text ?? '').trim();
    if (submitting || (!resolvedText && !voiceField.isListening && !voiceField.hasContent) || !canCollaborateAgent || !onSubmitPrompt) return;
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
        const launched = await launchPendingConfigIfNeeded(/** @type {any} */ ({
          pendingLaunchConfig,
          onConfirmLaunch,
          groupId: sceneId,
          groupTitle: sceneTitle,
        }));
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
        const errorObj = /** @type {any} */ (err);
        setSubmitError({ message: errorObj?.message || '拉起新会话失败，请重试', code: errorObj?.code ?? null });
        setSubmitting(false);
        return;
      }
    } else if (!overrideAgentId && shouldPromptAgentPickOnSubmit(/** @type {any} */ ({ targetAgent: effectiveTarget, agents, launchState }))) {
      pendingSubmitRef.current = resolvedText;
      setHasPendingSubmit(true);
      setAgentPickerView(resolveInitialPickerView({
        agents,
        launchAvailable: Boolean(launchState?.available),
        pendingLaunchConfig,
        hasBots: onlineBotCount > 0,
      }));
      setAgentPickerOpen(true);
      return;
    }
    setSubmitting(true);
    setSubmitError(null);
    /** @type {any} */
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
        const nextMeta = { source: options?.source ?? resolveGeneratingSource(resolvedText) };
        setGeneratingMeta(nextMeta);
        onGeneratingChange?.(nextMeta);
        onNotify?.('已发送给 AI，正在生成需求看板…');
      } else {
        lastFailedSubmitRef.current = { value: resolvedText, options };
        setGeneratingMeta(null);
        onGeneratingChange?.(null);
        setSubmitError({ message: outcome.message, code: outcome.code });
      }
    } catch (err) {
      const errorObj = /** @type {any} */ (err);
      lastFailedSubmitRef.current = { value: resolvedText, options };
      setGeneratingMeta(null);
      onGeneratingChange?.(null);
      setSubmitError({ message: errorObj?.message || '发送失败，请稍后重试', code: errorObj?.code ?? null });
    } finally {
      setSubmitting(false);
    }
  };

  const handleCancelGenerating = () => {
    setGeneratingMeta(null);
    onGeneratingChange?.(null);
  };

  const activeCopy = generatingMeta
    ? (GENERATING_COPY[generatingMeta.source] ?? GENERATING_COPY.custom)
    : null;
  const stageDuration = reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base;
  const exitDuration = reduced ? MOTION_DURATION.reduced : MOTION_DURATION.exit;
  const enterTransition = /** @type {any} */ ({ duration: stageDuration, ease: MOTION_EASE.out });
  const exitTransition = /** @type {any} */ ({ duration: exitDuration, ease: MOTION_EASE.in });

  return (
    <div className="req-board-empty" data-testid="req-board-empty">
      <AnimatePresence mode="wait" initial={false}>
        {generatingMeta && activeCopy ? (
          <motion.div
            key="req-empty-generating"
            className="req-board-generating"
            data-testid="req-board-generating"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0, transition: enterTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, y: -6, transition: exitTransition }}
          >
            <div className="req-board-generating-ring" aria-hidden="true">
              <MiyooStatusRing status="working" variant="pin" reduced={reduced} />
              <span className="req-board-generating-ring-core" />
            </div>
            <div className="req-board-empty-head">
              <h3 className="req-board-empty-title">{activeCopy.title}</h3>
              <p className="req-board-generating-subtitle">{activeCopy.subtitle}</p>
            </div>
            <div className="req-board-generating-skeleton" aria-hidden="true">
              <span className="req-board-skeleton-bar" data-width="full" />
              <span className="req-board-skeleton-bar" data-width="mid" />
              <span className="req-board-skeleton-bar" data-width="short" />
            </div>
            <Button
              size="sm"
              variant="ghost"
              className="req-board-generating-cancel"
              data-testid="req-generating-cancel"
              label="返回输入"
              onClick={handleCancelGenerating}
            />
          </motion.div>
        ) : (
          <motion.div
            key="req-empty-idle"
            className="req-board-empty-stage"
            initial={reduced ? { opacity: 0 } : { opacity: 0, y: 8 }}
            animate={{ opacity: 1, y: 0, transition: enterTransition }}
            exit={reduced ? { opacity: 0, transition: exitTransition } : { opacity: 0, y: -6, transition: exitTransition }}
          >
            <div className="req-empty-illustration" data-testid="req-empty-illustration" aria-hidden="true">
              <div className="req-empty-illu-back">
                <span className="req-empty-illu-back-line" />
              </div>
              <div className="req-empty-illu-card">
                <div className="req-empty-illu-top">
                  <span className="req-empty-illu-dot" />
                  <span className="req-empty-illu-line req-empty-illu-line--title" />
                  <span className="req-empty-illu-tag" />
                </div>
                <div className="req-empty-illu-body">
                  <div className="req-empty-illu-lines">
                    <span className="req-empty-illu-row">
                      <span className="req-empty-illu-bullet" />
                      <span className="req-empty-illu-line req-empty-illu-line--body" />
                    </span>
                    <span className="req-empty-illu-row">
                      <span className="req-empty-illu-bullet" />
                      <span className="req-empty-illu-line req-empty-illu-line--mid" />
                    </span>
                    <span className="req-empty-illu-row">
                      <span className="req-empty-illu-bullet req-empty-illu-bullet--muted" />
                      <span className="req-empty-illu-line req-empty-illu-line--short" />
                    </span>
                  </div>
                  <div className="req-empty-illu-bars">
                    <span className="req-empty-illu-bar" data-h="1" />
                    <span className="req-empty-illu-bar" data-h="2" />
                    <span className="req-empty-illu-bar" data-h="3" />
                    <span className="req-empty-illu-bar" data-h="4" />
                  </div>
                </div>
              </div>
              <div className="req-empty-illu-chip">
                <span className="req-empty-illu-chip-dot" />
                <span className="req-empty-illu-chip-bar" />
              </div>
            </div>

            <div className="req-board-empty-head">
              <h3 className="req-board-empty-title">
                {isPublicReview ? '暂未发布需求看板' : '暂无需求看板'}
              </h3>
              {!isPublicReview && canCollaborateAgent && (
                <p className="req-board-empty-guide" data-testid="req-board-empty-guide">
                  <span>可直接</span>
                  <button
                    type="button"
                    className="req-board-empty-action"
                    disabled={submitting}
                    data-testid="req-empty-chip-overview"
                    onClick={() => void handleSubmit(REQUIREMENT_BOARD_PROMPTS.generateOverview, { source: 'overview' })}
                  >
                    生成需求概览
                  </button>
                  <span>或</span>
                  <button
                    type="button"
                    className="req-board-empty-action"
                    disabled={submitting}
                    data-testid="req-empty-chip-metrics"
                    onClick={() => void handleSubmit(REQUIREMENT_BOARD_PROMPTS.fetchMetrics, { source: 'metrics' })}
                  >
                    拉取迭代数据对比
                  </button>
                </p>
              )}
            </div>

            {!isPublicReview && canCollaborateAgent && (
              <div className="empty-canvas-chat-composer req-board-empty-composer" data-testid="req-board-empty-composer">
                  <CompanionCapsule
                    text={text}
                    onChangeText={handleChangeText}
                    placeholder="输入需求文档或说明，/ 选工具"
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
                    captureIdPrefix={REQ_EMPTY_VOICE_PREFIX}
                    promptVoicePhase={promptVoicePhase}
                    activeDraftId="requirement-board-empty"
                    autoFocus={false} alwaysMultiline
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
                    onSubmit={(/** @type {string} */ val) => { void handleSubmit(val); }}
                    submitError={submitError?.message || ''}
                    submitErrorCode={submitError?.code ?? null}
                    onRetrySubmit={() => {
                      const last = lastFailedSubmitRef.current;
                      void handleSubmit(last?.value ?? text, last?.options ?? null);
                    }}
                    onClearSubmitError={() => { lastFailedSubmitRef.current = null; setSubmitError(null); }}
                  />
              </div>
            )}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
}
