import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AgentPlaceholderGlyph, Glyph } from '../ui/icons';
import {
  Button,
  Card,
  IconButton,
  Text,
  TextInput,
  Tooltip,
  VStack,
} from '../ui/controls';
import { PanelAlertDialog, PanelShell, Pill, ToolButton } from '../ui';
import { Collapse, MotionList, useAnimatedPanelHeight } from '../ui/motion';
import { AgentAvatarStack, AgentTargetIcon, formatAgentsSummary } from '../agents/agent-status-pill';
import { resolveAuthorIdentity } from '../review/review-author.mjs';
import { CommentComposerBar, CommentEntryCard } from '../review/comment-components';
import { relativeAnnotationTime } from '../review/annotation-time.mjs';
import {
  CHANGE_STATUS,
  DELIVERY_PHASE,
  canVerifyItem,
  canReplyToItem,
  styleReplyKey,
  deriveSheetSummary,
  groupChangeItems,
} from './change-sheet-model.mjs';
import { stylePageKey } from './style-handoff-model.mjs';
import { formatAgentSessionLabels, formatChangeSheetCopyText, resolveDispatchTargetAgent } from '../agents/agent-target.mjs';
import './unified-change-sheet.css';

function decodeDisplayRoute(route) {
  if (!route) return '/';
  try {
    return decodeURIComponent(route);
  } catch {
    return route;
  }
}

function agentRecencyScore(agent) {
  for (const field of ['lastActiveAt', 'lastSeenAt', 'updatedAt', 'connectedAt']) {
    const ts = agent?.[field] ? Date.parse(agent[field]) : NaN;
    if (Number.isFinite(ts)) return ts;
  }
  return 0;
}

/** 从已标注会话的 Agent 列表中选出最近使用（优先当前目标，其次正在工作或最近活跃）的单个 Agent。 */
export function selectRecentAgent(agents = [], preferredAgentId = null) {
  if (!agents.length) return null;
  if (preferredAgentId) {
    const preferred = agents.find(agent => agent?.agentId === preferredAgentId);
    if (preferred) return preferred;
  }
  let best = agents[0];
  let bestWorking = Boolean(best?.working);
  let bestScore = agentRecencyScore(best);
  for (let i = 1; i < agents.length; i += 1) {
    const candidate = agents[i];
    const working = Boolean(candidate?.working);
    const score = agentRecencyScore(candidate);
    if ((working && !bestWorking) || (working === bestWorking && score > bestScore)) {
      best = candidate;
      bestWorking = working;
      bestScore = score;
    }
  }
  return best;
}

/** 修改单与 Agent 状态入口按钮：toolbar 模式为右侧工具栏首分组 32px 按钮，pill 模式为 28px 胶囊。 */
export function ChangeSheetTriggerPill({
  connected = true, agents = [], count = 0, open = false, loadError = false, hasHistory = false, layout = 'pill',
  recentAgentId = null,
  groups = [], currentGroupId = null, currentGroupTitle = null, sessionActions = null, onCreateSession = null, onToggle,
}) {
  const isConnected = Boolean(connected);
  const isToolbar = layout === 'toolbar';
  const hasChanges = count > 0;
  const labeledAgents = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const agentCount = labeledAgents.length;
  const recentAgent = useMemo(() => (isToolbar ? selectRecentAgent(labeledAgents, recentAgentId) : null), [isToolbar, labeledAgents, recentAgentId]);
  const displayAgents = isToolbar ? (recentAgent ? [recentAgent] : []) : agents;
  const agentSummary = useMemo(() => formatAgentsSummary(agents), [agents]);
  const iconOnly = isConnected && !hasChanges;
  const singleIcon = iconOnly && (isToolbar || agentCount <= 1);
  const mode = !isConnected ? 'disconnected' : hasChanges ? 'changes' : agentCount > 0 ? 'connected'
    : loadError ? 'error' : hasHistory ? 'history' : 'idle';
  const tooltipText = isToolbar ? '修改单'
    : !isConnected ? '服务连接中断'
      : agentCount > 0 ? (hasChanges ? `${agentSummary} · ${count} 项修改` : agentSummary)
        : (hasChanges ? `未连接 Agent · ${count} 项修改` : '未连接 Agent · 点击查看连接方式');
  const ariaLabel = !isConnected ? '服务连接中断'
    : agentCount > 0 ? (hasChanges ? `${agentSummary} · ${count} 项修改` : `${agentSummary} · 打开修改单`)
      : (hasChanges ? `未连接 Agent · ${count} 项修改` : '未连接 Agent · 点击查看连接方式');
  const placeholder = <span className="agent-placeholder-circle" aria-hidden="true"><AgentPlaceholderGlyph size={22} /></span>;

  const pill = <Pill as="button" type="button"
    className={isToolbar ? 'workspace-connection change-sheet-trigger' : 'workspace-pill workspace-connection change-sheet-trigger'}
    data-testid="change-sheet-trigger" data-layout={isToolbar ? 'toolbar' : undefined}
    data-connected={isConnected ? 'true' : 'false'} data-agent-count={agentCount} data-count={count}
    data-has-count={hasChanges ? 'true' : undefined} data-icon-only={iconOnly ? 'true' : undefined}
    data-single-icon={singleIcon ? 'true' : undefined} data-mode={mode}
    aria-label={ariaLabel} aria-expanded={open} aria-controls="unified-change-sheet-popover" onClick={onToggle}>
    {!isConnected ? (
      isToolbar ? <span className="change-sheet-trigger-content">{placeholder}</span>
        : <span className="workspace-connection-label">服务连接中断</span>
    ) : (
      <span className="change-sheet-trigger-content">
        {displayAgents.length > 0 ? <AgentAvatarStack agents={displayAgents} interactive={false} /> : placeholder}
        {hasChanges && (
          <span className="change-sheet-trigger-count">
            {isToolbar ? (count > 99 ? '99+' : count) : `${count} 项修改`}
          </span>
        )}
      </span>
    )}
  </Pill>;

  return <Tooltip placement={isToolbar ? 'start' : 'above'} alignment={isToolbar ? 'center' : 'start'}
    focusTrigger="always" hasHoverIndication={false} content={tooltipText}>{pill}</Tooltip>;
}

/**
 * 提取简短可读的元素名（过长 DOM 文本只取首段/前 12 字，过滤掉无意义兜底文案）。
 */
function formatShortElementName(raw) {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '页面标注' || cleaned === '页面元素') return '';
  const firstPart = cleaned.split(/[，。,.；;：:|\n]/)[0].trim();
  const base = firstPart.length >= 2 ? firstPart : cleaned;
  return base.length > 12 ? `${base.slice(0, 12)}…` : base;
}

function formatStyleChangeLine(item, shortTarget) {
  const propLabel = item.label || item.prop || '样式';
  const before = item.before || '—';
  const after = item.after || '—';
  const change = `${propLabel} ${before} → ${after}`;
  return shortTarget ? `${shortTarget} · ${change}` : change;
}

/**
 * 生成复制给 Agent 的完整连接提示词（展示区保持极简两步说明，点击整块复制此完整提示词）。
 */
export function buildAgentConnectPrompt({ projectName = '', projectId = '', origin = '' } = {}) {
  const scope = [
    projectName ? `项目「${projectName}」` : '当前项目',
    projectId ? `（${projectId}）` : '',
    origin ? `，画板地址 ${origin}` : '',
  ].filter(Boolean).join('');
  return [
    `请连接 ${scope} 的 MiYoo 画板 MCP 服务（miyoo-canvas）：`,
    '1. 若当前会话未自动挂载 MiYoo MCP，请在项目根目录启用 .mcp.json 或运行 `npm run mcp`。',
    '2. 连接后调用 `miyoo_get_changes` 读取待处理修改单，完成对应代码改动并通过 `miyoo_ack_changes` / `miyoo_report_changes` 回报进度与结果。',
  ].join('\n');
}

function ChangeItemRow({
  item,
  elementLabel,
  selected,
  authorProfile,
  missingTarget,
  otherPage,
  onLocate,
  onVerify,
  onCompleteItem,
  onMarkHandled,
  onAddReply,
  onDeleteStyleItem,
  onDeleteCommentItem,
  onRecall,
  styleReply,
  editStyleReply,
  review,
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [localText, setLocalText] = useState('');
  const isStyle = item.kind === 'style' && Boolean(editStyleReply);
  const replyText = isStyle ? styleReply?.text ?? '' : localText;
  const setReplyText = text => (isStyle ? editStyleReply(item, text) : setLocalText(text));
  const [saving, setSaving] = useState(false);

  const isInFlight = item.status === CHANGE_STATUS.NOTIFIED || item.status === CHANGE_STATUS.ACKED;
  const verifiable = canVerifyItem(item);
  const canReply = canReplyToItem(item);
  const comment = item.kind === 'comment';

  async function submitReply(trimmed) {
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      if (await onAddReply?.(isStyle ? item : item.id, trimmed)) {
        setReplyText('');
        setReplyOpen(false);
      }
    } finally {
      setSaving(false);
    }
  }

  const canResolve = review && comment && item.status === CHANGE_STATUS.PENDING && !item.deliveredRevision && !item.activeBatchId;
  const canComplete = Boolean(!isInFlight && !item.removedFromSource && (verifiable || onCompleteItem || canResolve));
  const deletableStyle = Boolean(item.kind === 'style' && !isInFlight && !item.removedFromSource && (
    (item.status === CHANGE_STATUS.PENDING && !(item.deliveredRevision > 0) && !item.activeBatchId)
    || Boolean(onDeleteStyleItem)
  ));
  const deletableComment = Boolean(comment && !isInFlight && !item.removedFromSource && (onDeleteCommentItem || review?.requestDelete));
  const recallable = Boolean(item.batch?.recallable && onRecall && !item.removedFromSource);

  // 「标记已完结」外露常驻在卡片右上角最右侧，其余条目操作收敛进 hover 展示的 `...` 更多菜单
  const completeAction = canComplete ? (
    <IconButton
      size="sm"
      variant="ghost"
      label="标记已完结"
      tooltip="标记已完结"
      data-change-item-complete={item.id}
      icon={<Glyph name="Check" size={14} />}
      onClick={() => {
        if (verifiable) onVerify?.(item.id);
        else if (onCompleteItem) onCompleteItem(item);
        else if (canResolve) review.resolveComment(item.annotationId);
      }}
    />
  ) : (isInFlight && onMarkHandled ? (
    <IconButton
      size="sm"
      variant="ghost"
      label="标记已处理"
      tooltip="标记已处理"
      data-change-item-mark-handled={item.id}
      icon={<Glyph name="Check" size={14} />}
      onClick={() => onMarkHandled(item.id)}
    />
  ) : null);

  const menuItems = [];
  if (canReply) {
    menuItems.push({
      id: 'reply',
      label: replyOpen ? '收起评论' : '评论',
      icon: <Glyph name="MessageSquare" size={14} />,
      onClick: () => setReplyOpen(prev => !prev),
    });
  }
  if (recallable) {
    menuItems.push({
      id: 'recall',
      label: '撤回',
      icon: <Glyph name="Undo2" size={14} />,
      onClick: () => onRecall?.(item.id),
    });
  }
  if (deletableStyle || deletableComment) {
    menuItems.push({
      id: 'delete',
      label: '删除',
      icon: <Glyph name="Trash2" size={14} />,
      variant: 'destructive',
      onClick: () => {
        if (item.kind === 'style') onDeleteStyleItem?.(item);
        else if (onDeleteCommentItem) onDeleteCommentItem(item);
        else review?.requestDelete?.({ id: item.annotationId });
      },
    });
  }

  const entryIdentity = comment
    ? resolveAuthorIdentity({ author: item.author, 'x-author-avatar': item.authorAvatar }, authorProfile)
    : resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);
  const shortTarget = formatShortElementName(elementLabel || item.elementText || '');
  const replyCount = comment ? (item.replies?.length ?? 0) : 0;
  const latestReply = replyCount > 0 ? item.replies[replyCount - 1] : null;
  const timeIso = item.updatedAt || item.createdAt || '';

  const body = comment ? (
    <>
      <Text type="body" className="change-sheet-comment-text">{item.text}</Text>
      {latestReply && (
        <Text type="caption" color="secondary" maxLines={2}>
          回复（{replyCount}）：{latestReply.text}
        </Text>
      )}
    </>
  ) : item.kind === 'style' ? (
    <>
      <Text type="body" className="change-sheet-style-line">
        {formatStyleChangeLine(item, shortTarget)}
      </Text>
      {item.note && (
        <Text type="caption" color="secondary" maxLines={2}>{item.note}</Text>
      )}
    </>
  ) : (
    <Text type="body" className="change-sheet-comment-text">
      {item.title || item.summary || item.id}
    </Text>
  );

  const footer = (
    <>
      {item.status === CHANGE_STATUS.REPLIED && !isHistory && (
        <Text type="caption" role="status" color="secondary" maxLines={3} className="comment-entry-body" data-testid="agent-replied-summary">
          {`Agent 已回复，待你验收${item.agentSummary ? `：${item.agentSummary}` : ''}`}
        </Text>
      )}
      {otherPage && !missingTarget && (
        <Text type="caption" role="status" className="change-sheet-status-warning comment-entry-body">
          请先打开修改对应的页面
        </Text>
      )}
      {(missingTarget || item.anchorState === 'missing') && (
        <Text type="caption" role="status" className="change-sheet-status-error comment-entry-body">
          当前页面未找到目标元素，已保留原条目
        </Text>
      )}
      {item.anchorState === 'orphaned' && (
        <Text type="caption" role="status" className="change-sheet-status-warning comment-entry-body">
          未锚定到页面元素，请在画布中重新定位或补充说明
        </Text>
      )}
      <Collapse open={replyOpen && canReply}>
        {replyOpen && canReply && (
          <div className="change-sheet-composer-wrap">
            <CommentComposerBar
              testId="change-sheet-reply-composer"
              label="补充评论"
              placeholder="补充评论…"
              value={replyText}
              hasAutoFocus
              pending={saving}
              saveLabel="发送评论"
              onChange={setReplyText}
              onSubmit={submitReply}
              onDismiss={() => setReplyOpen(false)}
            />
          </div>
        )}
      </Collapse>
    </>
  );

  return (
    <CommentEntryCard
      className={comment ? 'change-sheet-row review-row' : 'change-sheet-row'}
      avatar={entryIdentity}
      authorName={entryIdentity.name}
      timeText={timeIso ? relativeAnnotationTime(timeIso) : ''}
      menuItems={menuItems}
      menuTestId={item.id}
      pinnedActions={completeAction}
      hoverActions
      selected={selected}
      onBodyClick={() => onLocate?.(item)}
      body={body}
      footer={footer}
      data-change-item-id={item.id}
      data-annotation-id={item.annotationId}
      data-unified-state={item.unifiedState || undefined}
      data-review-highlighted={comment && review?.pinHighlight === item.annotationId || undefined}
      data-selected={selected ? 'true' : undefined}
      onPointerEnter={() => review?.setRowHighlight(item.annotationId)}
      onPointerLeave={() => review?.setRowHighlight(null)}
    />
  );
}

async function copyText(text) {
  try {
    await navigator.clipboard?.writeText(text);
  } catch {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.setAttribute('readonly', '');
    textarea.style.position = 'fixed';
    textarea.style.opacity = '0';
    document.body.appendChild(textarea);
    textarea.select();
    document.execCommand?.('copy');
    textarea.remove();
  }
}

/**
 * 唯一非模态修改单浮层（约 340px 宽，可由左下角胶囊开关，验收期间支持保持展开）。
 */
export function UnifiedChangeSheet({
  state,
  styles, review, narrow,
  authorProfile,
  projectName = '',
  targetMode = 'legacy_binding',
  agents = [],
  selectedTargetAgentId = null,
  onSelectTargetAgent = null,
  connectGuideOpen,
  onToggleConnectGuide = null,
  pickingTarget = false,
  missingTargetIds = null,
  otherPageIds = null,
  onClose,
  onLocateItem,
  onDeselectItem,
  onNotifyAgent,
  onRecallItems,
  onRetryBatch,
  onSupersedeBatch,
  onRefreshCurrentPage,
  onVerifyItem,
  onCompleteItem,
  onMarkHandled,
  onAddFollowUpReply,
  onDeleteStyleItem,
  onDeleteCommentItem,
  onCreateSession = null,
}) {
  const [confirmSupersede, setConfirmSupersede] = useState(null);
  const [copiedInstructions, setCopiedInstructions] = useState(false);
  const [copiedConnectPrompt, setCopiedConnectPrompt] = useState(false);
  const [localGuideOpen, setLocalGuideOpen] = useState(() => agents.length === 0);
  const guideControlled = connectGuideOpen !== undefined;
  const effectiveGuideOpen = (guideControlled ? connectGuideOpen : localGuideOpen) && agents.length === 0;
  const summary = useMemo(() => deriveSheetSummary(state), [state]);
  const [confirmClear, setConfirmClear] = useState(false);
  const panelRef = useRef(null);
  const headerRef = useRef(null);
  const extraRef = useRef(null);
  const scrollInnerRef = useRef(null);
  const footerWrapRef = useRef(null);
  useAnimatedPanelHeight(panelRef, [headerRef, extraRef, scrollInnerRef, footerWrapRef]);

  useEffect(() => {
    if (agents.length > 0) {
      if (guideControlled) {
        if (connectGuideOpen) onToggleConnectGuide?.(false);
      } else if (localGuideOpen) {
        setLocalGuideOpen(false);
      }
    }
  }, [agents.length, guideControlled, connectGuideOpen, localGuideOpen, onToggleConnectGuide]);

  function handleToggleConnectGuide() {
    const next = !effectiveGuideOpen;
    if (guideControlled) onToggleConnectGuide?.(next);
    else setLocalGuideOpen(next);
  }
  // 面板只展示待办：已验收与旧版已解决条目仍保留在存储中，但不再展示
  const pages = useMemo(() => groupChangeItems((state?.items ?? []).filter(item => {
    if (item.removedFromSource) return false;
    return !(Boolean(item.legacyResolved) || item.status === CHANGE_STATUS.VERIFIED);
  })), [state?.items]);
  const detachedReplies = [...(state.styleReplies ?? [])].filter(([key]) =>
    !state.items.some(item => styleReplyKey(item) === key && canReplyToItem(item)));
  const orphans = (review?.stored ?? []).filter(note => note.status === 'orphaned' &&
    !state.items.some(item => item.annotationId === note.id));
  const localStyles = state.items.filter(item => item.kind === 'style' && styles?.drafts.has(item.sceneId));
  const canClear = localStyles.length > 0 && localStyles.every(item =>
    item.status === 'pending' && !item.deliveredRevision && !item.activeBatchId);

  const { delivery, bindingSummary } = state;
  const activeItems = useMemo(() => (state?.items ?? []).filter(item =>
    !item.removedFromSource && !item.legacyResolved && item.status !== CHANGE_STATUS.VERIFIED), [state?.items]);
  const dispatchTargetAgent = useMemo(() => (targetMode === 'copy' ? null : resolveDispatchTargetAgent({
    agents,
    items: activeItems,
    bindingSummary,
    boardOwners: state?.boardOwners,
    selectedAgentId: selectedTargetAgentId,
  })), [targetMode, agents, activeItems, bindingSummary, state?.boardOwners, selectedTargetAgentId]);
  const targetIcon = dispatchTargetAgent ? <AgentTargetIcon agent={dispatchTargetAgent} size={14} /> : undefined;
  const hasError = delivery?.phase === DELIVERY_PHASE.ERROR && delivery?.message;
  const unconfirmedBatch = summary.unconfirmedBatch;
  const isUnconfirmed = delivery?.phase === DELIVERY_PHASE.UNCONFIRMED || Boolean(unconfirmedBatch);
  const unconfirmedItemIds = useMemo(() => new Set(unconfirmedBatch?.itemIds ?? []), [unconfirmedBatch]);

  async function handleCopyInstructions() {
    const text = formatChangeSheetCopyText({
      projectName,
      projectId: state?.projectId ?? '',
      items: state?.items ?? [],
    });
    await copyText(text);
    setCopiedInstructions(true);
    setTimeout(() => setCopiedInstructions(false), 2000);
  }

  async function handleCopyConnectPrompt() {
    const origin = typeof window !== 'undefined' ? window.location?.origin || '' : '';
    const prompt = buildAgentConnectPrompt({
      projectName,
      projectId: state?.projectId ?? '',
      origin,
    });
    await copyText(prompt);
    setCopiedConnectPrompt(true);
    setTimeout(() => setCopiedConnectPrompt(false), 2000);
  }

  function renderFooterAction() {
    switch (summary.primaryAction) {
      case 'notify_agent':
        return <div className="change-sheet-footer-actions">
          {targetMode === 'copy' ? (
            <>
              {onCreateSession && (
                <Button size="sm" variant="primary"
                  data-testid="sheet-create-session-send"
                  icon={<Glyph name="Plus" />}
                  label="新建会话并发送"
                  onClick={() => onCreateSession()} />
              )}
              <Button size="sm" variant={onCreateSession ? 'secondary' : 'primary'}
                data-testid="copy-change-instructions"
                icon={<Glyph name={copiedInstructions ? 'Check' : 'Copy'} />}
                label={copiedInstructions ? '已复制' : '复制给Agent'}
                onClick={handleCopyInstructions} />
            </>
          ) : (
            <Button size="sm" variant="primary"
              label={hasError ? '重试通知' : '通知修改'}
              icon={targetIcon}
              data-target-agent-id={dispatchTargetAgent?.agentId || undefined}
              data-target-agent-brand={dispatchTargetAgent ? (dispatchTargetAgent.brand || 'fallback') : undefined}
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onNotifyAgent?.('initial', selectedTargetAgentId)} />
          )}
          {summary.done > 0 && onRefreshCurrentPage && (
            <Button size="sm" variant="secondary"
              label="刷新验收" icon={<Glyph name="RefreshCw" />}
              onClick={() => onRefreshCurrentPage()} />
          )}
        </div>;
      case 'unconfirmed_batch':
        return <div className="change-sheet-footer-actions">
          {unconfirmedBatch && onRetryBatch && (
            <Button size="sm" variant="primary"
              label="重新确认"
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onRetryBatch(unconfirmedBatch.batchId)} />
          )}
          {unconfirmedBatch && onSupersedeBatch && (
            <Button size="sm" variant="secondary"
              label="放弃重发"
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => setConfirmSupersede(unconfirmedBatch)} />
          )}
        </div>;
      case 'waiting_agent':
        return <Button size="sm" variant="secondary" width="100%"
          label={delivery.message || `${delivery.agentLabel || 'Agent'} 修改中…`}
          isDisabled />;
      case 'refresh_verify':
        return <Button size="sm" variant="primary" width="100%"
          label="刷新验收" icon={<Glyph name="RefreshCw" />}
          onClick={() => onRefreshCurrentPage?.()} />;
      case 'notify_rework':
        return <div className="change-sheet-footer-actions">
          {targetMode === 'copy' ? (
            <>
              {onCreateSession && (
                <Button size="sm" variant="primary"
                  data-testid="sheet-create-session-send"
                  icon={<Glyph name="Plus" />}
                  label="新建会话并发送"
                  onClick={() => onCreateSession()} />
              )}
              <Button size="sm" variant={onCreateSession ? 'secondary' : 'primary'}
                data-testid="copy-change-instructions"
                icon={<Glyph name={copiedInstructions ? 'Check' : 'Copy'} />}
                label={copiedInstructions ? '已复制' : '复制给Agent'}
                onClick={handleCopyInstructions} />
            </>
          ) : (
            <Button size="sm" variant="primary"
              label="通知返修"
              icon={targetIcon}
              data-target-agent-id={dispatchTargetAgent?.agentId || undefined}
              data-target-agent-brand={dispatchTargetAgent ? (dispatchTargetAgent.brand || 'fallback') : undefined}
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onNotifyAgent?.('rework', selectedTargetAgentId)} />
          )}
          {summary.done > 0 && onRefreshCurrentPage && (
            <Button size="sm" variant="secondary"
              label="刷新验收" icon={<Glyph name="RefreshCw" />}
              onClick={() => onRefreshCurrentPage()} />
          )}
        </div>;
      default:
        return null;
    }
  }

  const hasFooterContent = Boolean(
    hasError
    || isUnconfirmed
    || (delivery?.message && summary.primaryAction !== 'waiting_agent')
    || canClear
    || (summary.remaining > 0 && summary.primaryAction !== 'none' && summary.primaryAction !== 'all_verified')
  );

  const mergedHeader = (
    <header
      ref={headerRef}
      className="ui-panel-header change-sheet-header"
      data-design-panel-header=""
      data-picking={pickingTarget ? 'true' : undefined}>
      <div className="ui-panel-heading">
        <h2 className="ui-panel-title" data-testid="change-sheet-title">修改单</h2>
      </div>
      <div className="ui-panel-actions change-sheet-header-actions">
        <div className="change-sheet-agent-slot">
          {agents.length > 0 ? (
            <AgentAvatarStack
              agents={agents}
              maxVisible={4}
              interactive
              selectedAgentId={selectedTargetAgentId}
              onSelectAgent={agent => onSelectTargetAgent?.(agent)}
            />
          ) : (
            <Tooltip placement="above" alignment="end" focusTrigger="always" content="未连接 Agent，点击查看连接方式">
              <button
                type="button"
                className="agent-connect-trigger"
                data-testid="agent-connect-trigger"
                aria-label="未连接 Agent，点击查看连接方式"
                aria-expanded={effectiveGuideOpen}
                onClick={handleToggleConnectGuide}>
                <AgentPlaceholderGlyph size={22} />
              </button>
            </Tooltip>
          )}
        </div>
        {onClose && <ToolButton label="关闭" icon="X" size={16} onClick={onClose} />}
      </div>
    </header>
  );

  return <>
    <PanelShell ref={panelRef} id="unified-change-sheet-popover" className="change-sheet-popover"
      bodyClassName="change-sheet-panel-body"
      data-viewport-edge={narrow ? undefined : 'right'}
      role="region" aria-label="修改单" data-testid="unified-change-sheet"
      header={mergedHeader}>
      {/* 可折叠连接指引与状态反馈（收起时不占高度） */}
      <div ref={extraRef} className="change-sheet-extra">
        <Collapse open={effectiveGuideOpen}>
          <div className="change-sheet-extra-inner">
            <button
              type="button"
              className="change-sheet-connect-guide"
              data-testid="agent-connect-guide"
              data-copied={copiedConnectPrompt ? 'true' : undefined}
              aria-label={copiedConnectPrompt ? '已复制连接提示词' : '点击复制连接 Agent 提示词'}
              onClick={handleCopyConnectPrompt}>
              <span className="change-sheet-connect-header">
                <Text type="caption" weight="semibold" className="change-sheet-connect-title">连接 Agent</Text>
                <span className="change-sheet-connect-hint" data-copied={copiedConnectPrompt ? 'true' : undefined}>
                  {copiedConnectPrompt && <Glyph name="Check" size={12} />}
                  <span>{copiedConnectPrompt ? '已复制提示词' : '点击复制提示词'}</span>
                </span>
              </span>
              <span className="change-sheet-connect-steps">
                <span className="change-sheet-connect-step">1. 在项目目录打开 Claude / Codex / Antigravity</span>
                <span className="change-sheet-connect-step">2. 粘贴提示词，让 Agent 连接当前画板</span>
              </span>
            </button>
          </div>
        </Collapse>
        <Collapse open={Boolean(review?.inspectorMessage)}>
          {review?.inspectorMessage && (
            <div className="change-sheet-extra-inner">
              <Text role="status" type="caption" color="secondary">{review.inspectorMessage}</Text>
            </div>
          )}
        </Collapse>
      </div>

      {/* L2 + L3 独立滚动列表区（点击空白区也可取消当前条目选中） */}
      <div className="change-sheet-scroll" onClick={event => {
        if (!state?.selectedItemId) return;
        const target = event.target;
        if (target?.closest?.('.comment-entry-card, button, input, textarea, [role="menuitem"]')) return;
        onDeselectItem?.();
      }} onScroll={event => {
        const list = event.currentTarget;
        const scrolled = list.scrollTop > 0;
        list.toggleAttribute('data-list-scrolled', scrolled);
        panelRef.current?.toggleAttribute('data-panel-scrolled', scrolled);
      }}>
        <div ref={scrollInnerRef} className="change-sheet-scroll-inner">
          {detachedReplies.map(([key, draft]) => <TextInput key={key} size="sm"
            label="原属性已失效，补评未保存" value={draft.text}
            onChange={text => state.editStyleReply(draft, text)} />)}

          {targetMode === 'legacy_binding' && bindingSummary && bindingSummary.bound === false && summary.remaining > 0 && (
            <Card className="change-sheet-banner" role="status">
              <Text type="caption" className="change-sheet-status-warning">
                {bindingSummary.message || '尚未配置可用的 Agent 绑定，派单前请确认本地绑定设置'}
              </Text>
            </Card>
          )}

          {orphans.length > 0 && <VStack gap={0.5}>
            <Text size="sm" weight="semibold">孤立标注（{orphans.length}）</Text>
            {orphans.map(note => <Text key={note.id} size="sm">{note.sceneTitle || note.scene} · {note.text}</Text>)}
          </VStack>}

          <Collapse open={!pages.length && !orphans.length}>
            <Text size="sm" color="secondary" className="change-sheet-empty">
              当前项目暂无待改项。
            </Text>
          </Collapse>

          <div className="change-sheet-list">
            <MotionList items={pages} itemKey={page => stylePageKey(page)} className="change-sheet-motion-item" renderItem={page => {
              const decodedRoute = decodeDisplayRoute(page.route);
              return <VStack gap={0} className="change-sheet-scene-group">
                {/* L2 弱化画板分组标题（无背景、仅显示单行画板标题） */}
                <div className="change-sheet-scene-header" data-testid="change-sheet-scene-header" data-scene-route={decodedRoute}>
                  <Tooltip content={page.sceneTitle}>
                    <Text type="caption" color="tertiary" maxLines={1} className="change-sheet-scene-title">
                      {page.sceneTitle}
                    </Text>
                  </Tooltip>
                </div>

                {/* L3 修改项列表 */}
                <MotionList items={page.elements} itemKey={element => element.elementKey} className="change-sheet-motion-item" renderItem={element => (
                  <div className="change-sheet-element-group">
                    <div className="change-sheet-items">
                      <MotionList
                        items={element.items}
                        itemKey={item => (item.kind === 'style' ? styleReplyKey(item) : item.id)}
                        className="change-sheet-row-motion"
                        renderItem={item => (
                          <ChangeItemRow
                            item={item}
                            elementLabel={element.elementText}
                            editStyleReply={state.editStyleReply}
                            styleReply={state.styleReplies?.get(styleReplyKey(item))}
                            review={review}
                            selected={state.selectedItemId === item.id}
                            authorProfile={authorProfile}
                            missingTarget={Boolean(missingTargetIds?.has?.(item.id))}
                            otherPage={Boolean(otherPageIds?.has?.(item.id))}
                            onLocate={onLocateItem}
                            onVerify={onVerifyItem}
                            onCompleteItem={onCompleteItem}
                            onMarkHandled={onMarkHandled}
                            onAddReply={onAddFollowUpReply}
                            onDeleteStyleItem={onDeleteStyleItem}
                            onDeleteCommentItem={onDeleteCommentItem}
                            onRecall={onRecallItems}
                          />
                        )}
                      />
                    </div>
                  </div>
                )} />
              </VStack>;
            }} />
          </div>
        </div>
      </div>

      {/* L4 底部独立固定操作区（随显隐平滑展开收起） */}
      <div ref={footerWrapRef} className="change-sheet-footer-wrap">
        <Collapse open={hasFooterContent}>
          <footer className="change-sheet-footer">
            {hasError && (
              <Text type="caption" role="status" className="change-sheet-status-error">{delivery.message}</Text>
            )}
            {!hasError && isUnconfirmed && (
              <Text type="caption" role="status" className="change-sheet-status-warning">
                {unconfirmedBatch?.errorMessage || delivery?.message || '消息已发出但暂未收到确认回执，建议先重新确认；若放弃并重发，对方可能会收到两次通知。'}
              </Text>
            )}
            {!hasError && !isUnconfirmed && delivery?.message && summary.primaryAction !== 'waiting_agent' && (
              <Text type="caption" role="status" color="secondary">{delivery.message}</Text>
            )}
            {canClear && <Button size="sm" label="清空未发送样式" variant="ghost"
              onClick={() => setConfirmClear(true)} />}
            {summary.remaining > 0 && renderFooterAction()}
          </footer>
        </Collapse>
      </div>
    </PanelShell>

    {confirmClear && <PanelAlertDialog isOpen onOpenChange={setConfirmClear}
      title="清空未发送样式？" description="还原当前样式草稿，已交付记录和评论将保留。"
      actionLabel="确认清空" onAction={() => { setConfirmClear(false); void styles.clear(); }} />}

    {confirmSupersede && (
      <PanelAlertDialog isOpen
        onOpenChange={nextOpen => { if (!nextOpen) setConfirmSupersede(null); }}
        title="确认放弃当前批次并重发？"
        description="上一批消息已发出但未收到确认回执。放弃后重发可能会让对方收到两次相同的修改通知。"
        actionLabel="确认放弃并重发"
        isActionLoading={delivery.inFlight}
        onAction={() => {
          const targetId = confirmSupersede.batchId;
          setConfirmSupersede(null);
          onSupersedeBatch?.(targetId);
        }} />
    )}
  </>;
}
