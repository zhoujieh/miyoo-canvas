// @ts-check
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { COMPANION_ANCHOR_KINDS } from '../agents/companion-entry-model.mjs';
import { resolveSubmitOutcome } from '../agents/companion-inline-error';
import { PaneCompanionDock as RawPaneCompanionDock } from '../agents/pane-companion-dock';
import { Badge as RawBadge, DropdownMenu, IconButton as RawIconButton, StatusDot as RawStatusDot, Tab, TabList, Tooltip } from '../ui/controls';
import { Glyph as RawGlyph, MorphGlyph as RawMorphGlyph } from '../ui/icons';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { RequirementBoardEditor } from './requirement-board-editor';
import { RequirementBoardEmpty } from './requirement-board-empty';
import { RequirementBoardMetrics } from './requirement-board-metrics';
import {
  REQUIREMENT_BOARD_PROMPTS,
  REQUIREMENT_BOARD_TITLE,
  STAGE_LABELS,
  formatShortTime,
  hasRequirementBoardContent,
  resolveActiveBoardTab,
  resolveRequirementBoardTabs,
  toDotVariant,
} from './requirement-board-model.mjs';
import { RequirementBoardOverview } from './requirement-board-overview';
import { RequirementBoardTracking } from './requirement-board-tracking';
import '../ui/requirement-board.css';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const IconButton = /** @type {import('react').ComponentType<any>} */ (RawIconButton);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const MorphGlyph = /** @type {import('react').ComponentType<any>} */ (RawMorphGlyph);
const PaneCompanionDock = /** @type {import('react').ComponentType<any>} */ (RawPaneCompanionDock);
const REQUIREMENT_BOARD_THREAD_KEY = '@pane:requirement-board';

/** @param {any} props */
function RequirementBoardDock({ boardTitle, activeTab, ...rest }) {
  const dockContext = useMemo(() => ({
    boardTitle: boardTitle || REQUIREMENT_BOARD_TITLE,
    tab: activeTab,
    ...(rest.sceneId ? { sceneId: rest.sceneId } : null),
    ...(rest.sceneTitle ? { sceneTitle: rest.sceneTitle } : null),
  }), [boardTitle, activeTab, rest.sceneId, rest.sceneTitle]);
  return (
    <PaneCompanionDock
      threadKey={REQUIREMENT_BOARD_THREAD_KEY}
      title="需求看板助手"
      placeholder="问需求或改看板，/ 选工具"
      contextEnvelope={dockContext}
      {...rest}
    />
  );
}

/**
 * 需求看板主面板：有数直看、空态引导、模块快捷切换（概览 / 数据看板 / 埋点与资料）、AI 更新与轻量编辑。
 * @param {any} props
 */
export function RequirementBoardPane({
  board = null,
  metrics = null,
  loading = false,
  saving = false,
  error = '',
  projectTitle = '',
  isPublicReview = false,
  canCollaborateAgent = false,
  canUseDocsBrowser = false,
  agents = [],
  targetAgent = null,
  launchState = null,
  sceneId = null,
  sceneTitle = '',
  storage = null,
  voice = null,
  promptVoiceResult = null,
  selectedBot = undefined,
  commandBus = null,
  onSelectBot = null,
  onSelectSession = null,
  onConfirmLaunch = null,
  onSubmitPrompt = null,
  onSaveBoard = null,
  onLocateBoard = null,
  onOpenReference = null,
  onNotify = null,
}) {
  const reduced = Boolean(useReducedMotion());
  const [requestedTab, setRequestedTab] = useState('overview');
  const [editing, setEditing] = useState(false);
  const [aiWorkingMeta, setAiWorkingMeta] = useState(/** @type {{ source: string, startedBoardAt: any, startedMetricsAt: any } | null} */ (null));

  const boardUpdatedAt = board?.updatedAt ?? null;
  const metricsUpdatedAt = metrics?.updatedAt ?? null;
  const aiWorking = Boolean(aiWorkingMeta);

  // SSE 回写导致 updatedAt 变化时，自动结束 AI 工作态并熄灭四周光效
  useEffect(() => {
    if (!aiWorkingMeta) return;
    if (
      boardUpdatedAt !== aiWorkingMeta.startedBoardAt ||
      metricsUpdatedAt !== aiWorkingMeta.startedMetricsAt
    ) {
      setAiWorkingMeta(null);
    }
  }, [aiWorkingMeta, boardUpdatedAt, metricsUpdatedAt]);

  const handleEmptyGeneratingChange = useCallback((/** @type {any} */ meta) => {
    if (!meta) {
      setAiWorkingMeta(null);
      return;
    }
    setAiWorkingMeta({
      source: meta.source ?? 'custom',
      startedBoardAt: boardUpdatedAt,
      startedMetricsAt: metricsUpdatedAt,
    });
  }, [boardUpdatedAt, metricsUpdatedAt]);

  const hasContent = hasRequirementBoardContent(board, metrics);
  const tabs = useMemo(() => resolveRequirementBoardTabs(board, metrics), [board, metrics]);
  const activeTab = resolveActiveBoardTab(requestedTab, tabs);
  const stageInfo = board?.stage ? STAGE_LABELS[board.stage] : null;
  const updatedText = formatShortTime(board?.updatedAt || metrics?.updatedAt);
  const hasMetaRow = Boolean(board?.iteration || stageInfo || updatedText);
  const isWideTab = !editing && activeTab === 'metrics';

  /** @param {string} prompt @param {string} successText @param {string} [source] */
  const triggerAgentAction = async (prompt, successText, source = 'custom') => {
    if (!canCollaborateAgent || typeof onSubmitPrompt !== 'function') {
      onNotify?.('当前未启用 Agent 协作');
      return;
    }
    const effectiveTargetId = (selectedBot?.agentId ?? targetAgent?.agentId) || null;
    /** @type {any} */
    let capturedError = null;
    let result = false;
    try {
      const anchor = { kind: COMPANION_ANCHOR_KINDS.EMPTY_SCENE, sceneId: sceneId ?? ':overview' };
      result = await onSubmitPrompt({
        text: prompt,
        targetAgentId: effectiveTargetId,
        anchor,
        onError: (/** @type {any} */ err) => { capturedError = err; },
      });
    } catch (err) {
      capturedError = err;
      result = false;
    }
    const outcome = resolveSubmitOutcome(result, capturedError);
    if (outcome.ok) {
      setAiWorkingMeta({
        source,
        startedBoardAt: boardUpdatedAt,
        startedMetricsAt: metricsUpdatedAt,
      });
      onNotify?.(successText);
    } else {
      setAiWorkingMeta(null);
      onNotify?.(outcome.message || '发送失败，请稍后重试');
    }
  };

  const aiMenuItems = [
    {
      id: 'sync-doc',
      label: '同步需求文档',
      icon: <Glyph name="FileText" size={14} />,
      onClick: () => void triggerAgentAction(REQUIREMENT_BOARD_PROMPTS.syncDoc, '已发送需求文档同步指令', 'overview'),
    },
    {
      id: 'sync-metrics',
      label: '更新数据快照',
      icon: <Glyph name="BarChart3" size={14} />,
      onClick: () => void triggerAgentAction(REQUIREMENT_BOARD_PROMPTS.syncMetrics, '已发送指标快照更新指令', 'metrics'),
    },
  ];

  /** @param {any} payload */
  const handleSave = async payload => {
    const res = await onSaveBoard?.(payload, { merge: false });
    if (res?.ok) {
      setEditing(false);
      onNotify?.('需求看板已保存');
    }
    return res;
  };

  const glowEnterDuration = reduced ? MOTION_DURATION.reduced : 0.34; const glowExitDuration = reduced ? MOTION_DURATION.reduced : 0.22;
  const stageTransition = /** @type {any} */ ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out });
  const glowEnterTransition = /** @type {any} */ ({ duration: glowEnterDuration, ease: MOTION_EASE.out }); const glowExitTransition = /** @type {any} */ ({ duration: glowExitDuration, ease: MOTION_EASE.in });
  const paneKey = (loading && !hasContent) ? 'loading' : (!hasContent && !editing) ? 'empty' : 'content';

  const hasDock = paneKey === 'content' && !isPublicReview && canCollaborateAgent;
  return (
    <div
      className={['req-board-shell', hasDock && 'req-board-shell--with-dock'].filter(Boolean).join(' ')}
      data-testid="requirement-board-shell"
      data-ai-working={aiWorking ? 'true' : undefined}
    >
      <AnimatePresence mode="wait">
        {paneKey === 'loading' ? (
          <motion.div
            key="loading"
            className="req-board-pane"
            data-testid="requirement-board-pane"
            initial={false}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={stageTransition}
          >
            <div className="req-board-empty">
              <span className="req-board-meta">正在读取需求看板…</span>
            </div>
          </motion.div>
        ) : paneKey === 'empty' ? (
          <motion.div
            key="empty"
            className="req-board-pane"
            data-testid="requirement-board-pane"
            initial={false}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={stageTransition}
          >
            <RequirementBoardEmpty
              isPublicReview={isPublicReview}
              canCollaborateAgent={canCollaborateAgent}
              agents={agents}
              targetAgent={targetAgent}
              launchState={launchState}
              sceneId={sceneId}
              sceneTitle={sceneTitle}
              storage={storage}
              voice={voice}
              promptVoiceResult={promptVoiceResult}
              selectedBot={selectedBot}
              onSelectBot={onSelectBot}
              onSelectSession={onSelectSession}
              onConfirmLaunch={onConfirmLaunch}
              onSubmitPrompt={onSubmitPrompt}
              onGeneratingChange={handleEmptyGeneratingChange}
              onNotify={onNotify}
            />
          </motion.div>
        ) : (
          <motion.div
            key="content"
            className="req-board-pane"
            data-testid="requirement-board-pane"
            data-layout={isWideTab ? 'wide' : 'reading'}
            initial={false}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={stageTransition}
          >
            <header className="req-board-header">
              <div className="req-board-header-inner">
                <div className="req-board-header-top">
                  <h2 className="req-board-title">{board?.title || REQUIREMENT_BOARD_TITLE}</h2>
                  {!isPublicReview && (
                    <div className="req-board-actions">
                      {aiWorking && (
                        <span className="req-board-ai-status" data-testid="req-board-ai-status" role="status">
                          <span className="req-board-ai-status-dot" aria-hidden="true" />
                          <span>AI 更新中…</span>
                        </span>
                      )}
                      {canCollaborateAgent && (
                        <DropdownMenu
                          placement="below"
                          alignment="end"
                          presentation="popover"
                          hasChevron={false}
                          menuWidth={164}
                          items={aiMenuItems}
                          renderTrigger={props => (
                            <Tooltip content="AI 更新" placement="below" alignment="end" hasHoverIndication={false}>
                              <IconButton
                                {...props}
                                size="sm"
                                variant="ghost"
                                data-testid="req-board-ai-update-btn"
                                label="AI 更新"
                                icon={<Glyph name="Sparkles" size={15} />}
                              />
                            </Tooltip>
                          )}
                        />
                      )}
                      <Tooltip content={editing ? '退出编辑' : '编辑'} placement="below" alignment="end" hasHoverIndication={false}>
                        <IconButton
                          size="sm"
                          variant={editing ? 'secondary' : 'ghost'}
                          data-testid="req-board-edit-btn"
                          label={editing ? '退出编辑' : '编辑'}
                          aria-pressed={editing}
                          icon={<MorphGlyph kind="edit-toggle" name={editing ? 'X' : 'Pencil'} size={15} />}
                          onClick={() => setEditing(prev => !prev)}
                        />
                      </Tooltip>
                    </div>
                  )}
                </div>

                {hasMetaRow && (
                  <div className="req-board-meta-row">
                    {board?.iteration && <Badge variant="neutral" label={board.iteration} />}
                    {stageInfo && (
                      <span className="req-board-status-inline">
                        <StatusDot variant={toDotVariant(stageInfo.tone)} label={stageInfo.label} />
                        <span>{stageInfo.label}</span>
                      </span>
                    )}
                    {updatedText && <span className="req-board-meta">{updatedText}</span>}
                  </div>
                )}

                {!editing && tabs.length > 1 && (
                  <div className="req-board-tabs">
                    <TabList
                      value={activeTab}
                      onChange={setRequestedTab}
                      size="sm"
                      edge="outsetStart"
                      role="tablist"
                      data-testid="req-board-tablist"
                    >
                      {tabs.map(tab => (
                        <Tab key={tab.id} value={tab.id} label={tab.label} />
                      ))}
                    </TabList>
                  </div>
                )}
              </div>
            </header>

            {error && (
              <div className="req-board-alert-bar">
                <div className="req-board-content-inner">
                  <Badge variant="error" label={error} role="alert" />
                </div>
              </div>
            )}

            {editing ? (
              <div className="req-board-body">
                <div className="req-board-content-inner">
                  <RequirementBoardEditor
                    board={board}
                    fallbackTitle={projectTitle}
                    saving={saving}
                    onSave={handleSave}
                    onCancel={() => setEditing(false)}
                  />
                </div>
              </div>
            ) : activeTab === 'metrics' ? (
              <RequirementBoardMetrics metrics={metrics} />
            ) : activeTab === 'tracking' ? (
              <RequirementBoardTracking
                board={board}
                canUseDocsBrowser={canUseDocsBrowser}
                onOpenReference={onOpenReference}
              />
            ) : (
              <RequirementBoardOverview
                board={board}
                onLocateBoard={onLocateBoard}
              />
            )}
          </motion.div>
        )}
      </AnimatePresence>

      {hasDock && <RequirementBoardDock boardTitle={board?.title} activeTab={activeTab} isPublicReview={isPublicReview} canCollaborateAgent={canCollaborateAgent} agents={agents} targetAgent={targetAgent} launchState={launchState} sceneId={sceneId} sceneTitle={sceneTitle} storage={storage} voice={voice} promptVoiceResult={promptVoiceResult} selectedBot={selectedBot} commandBus={commandBus} onSelectBot={onSelectBot} onSelectSession={onSelectSession} onConfirmLaunch={onConfirmLaunch} onNotify={onNotify} />}

      <AnimatePresence>
        {aiWorking && (
          <motion.div
            key="req-board-ai-glow"
            className="req-board-ai-glow"
            data-testid="req-board-ai-glow"
            aria-hidden="true"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1, transition: glowEnterTransition }}
            exit={{ opacity: 0, transition: glowExitTransition }}
          />
        )}
      </AnimatePresence>
    </div>
  );
}
