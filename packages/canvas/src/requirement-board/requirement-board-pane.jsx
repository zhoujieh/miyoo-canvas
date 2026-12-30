// @ts-check
import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { PaneCompanionDock as RawPaneCompanionDock } from '../agents/pane-companion-dock';
import { Badge as RawBadge, StatusDot as RawStatusDot, Tab, TabList } from '../ui/controls';
import { AnimatePresence, MOTION_DURATION, MOTION_EASE, motion, useReducedMotion } from '../ui/motion';
import { RequirementBoardEmpty } from './requirement-board-empty';
import { RequirementBoardMetrics } from './requirement-board-metrics';
import {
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
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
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
 * 需求看板主面板：有数直看、空态引导、模块快捷切换（概览 / 数据看板 / 埋点与资料）与底部统一 AI 入口。
 * @param {any} props
 */
export function RequirementBoardPane({
  board = null,
  metrics = null,
  loading = false,
  error = '',
  isPublicReview = false,
  canCollaborateAgent = false,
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
  onLocateBoard = null,
  onOpenReference = null,
  onNotify = null,
}) {
  const reduced = Boolean(useReducedMotion());
  const [requestedTab, setRequestedTab] = useState('overview');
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
  const isWideTab = activeTab === 'metrics';

  const glowEnterDuration = reduced ? MOTION_DURATION.reduced : 0.34; const glowExitDuration = reduced ? MOTION_DURATION.reduced : 0.22;
  const stageTransition = /** @type {any} */ ({ duration: reduced ? MOTION_DURATION.reduced : MOTION_DURATION.base, ease: MOTION_EASE.out });
  const glowEnterTransition = /** @type {any} */ ({ duration: glowEnterDuration, ease: MOTION_EASE.out }); const glowExitTransition = /** @type {any} */ ({ duration: glowExitDuration, ease: MOTION_EASE.in });
  const paneKey = (loading && !hasContent) ? 'loading' : !hasContent ? 'empty' : 'content';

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
                  {!isPublicReview && aiWorking && (
                    <div className="req-board-actions">
                      <span className="req-board-ai-status" data-testid="req-board-ai-status" role="status">
                        <span className="req-board-ai-status-dot" aria-hidden="true" />
                        <span>AI 更新中…</span>
                      </span>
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

                {tabs.length > 1 && (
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

            {activeTab === 'metrics' ? (
              <RequirementBoardMetrics metrics={metrics} />
            ) : activeTab === 'tracking' ? (
              <RequirementBoardTracking
                board={board}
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
