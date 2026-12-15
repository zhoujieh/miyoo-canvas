import React, { useEffect, useMemo, useRef, useState } from 'react';
import { AgentPlaceholderGlyph, Glyph } from '../ui/icons';
import {
  Button,
  Card,
  HStack,
  Text,
  TextInput,
  Tooltip,
  VStack,
} from '../ui/controls';
import { PanelAlertDialog, PanelShell, Pill, Segmented, ToolButton } from '../ui';
import { Collapse, MotionList, Crossfade, useAnimatedPanelHeight } from '../ui/motion';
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
import { pageDraft, stylePageKey } from './style-handoff-model.mjs';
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

/**
 * 左下角合体状态胶囊按钮（固定 28px 高）：
 * - 服务断开（connected=false）：[ ●红点 服务连接中断 ]
 * - 已连接 + 有修改：[ 品牌头像(组)  N 项修改 ]
 * - 已连接 + 0 修改：[ 品牌头像(组) ]（单 Agent 为 28×28 正圆）
 * - 未连接 + 有修改：[ 虚线占位圆  N 项修改 ]
 * - 未连接 + 0 修改：[ 虚线占位圆 ]（28×28 正圆）
 */
export function ChangeSheetTriggerPill({
  connected = true,
  agents = [],
  count = 0,
  open = false,
  loadError = false,
  hasHistory = false,
  onToggle,
}) {
  const isConnected = Boolean(connected);
  const hasChanges = count > 0;
  const labeledAgents = useMemo(() => formatAgentSessionLabels(agents), [agents]);
  const agentCount = labeledAgents.length;
  const agentSummary = useMemo(() => formatAgentsSummary(agents), [agents]);
  const iconOnly = isConnected && !hasChanges;
  const singleIcon = iconOnly && agentCount <= 1;
  const mode = !isConnected
    ? 'disconnected'
    : hasChanges
      ? 'changes'
      : agentCount > 0
        ? 'connected'
        : loadError
          ? 'error'
          : hasHistory
            ? 'history'
            : 'idle';
  const tooltipText = !isConnected
    ? '服务连接中断'
    : agentCount > 0
      ? agentSummary
      : '未连接 Agent · 点击查看连接方式';
  const ariaLabel = !isConnected
    ? '服务连接中断'
    : agentCount > 0
      ? (hasChanges ? `${agentSummary} · ${count} 项修改` : `${agentSummary} · 打开修改单`)
      : (hasChanges ? `未连接 Agent · ${count} 项修改` : '未连接 Agent · 点击查看连接方式');

  return <Tooltip placement="above" alignment="start" focusTrigger="always" hasHoverIndication={false} content={tooltipText}>
    <Pill as="button" type="button"
      className="workspace-pill workspace-connection change-sheet-trigger"
      data-testid="change-sheet-trigger"
      data-connected={isConnected ? 'true' : 'false'}
      data-agent-count={agentCount}
      data-count={count}
      data-has-count={hasChanges ? 'true' : undefined}
      data-icon-only={iconOnly ? 'true' : undefined}
      data-single-icon={singleIcon ? 'true' : undefined}
      data-mode={mode}
      aria-label={ariaLabel}
      aria-expanded={open}
      aria-controls="unified-change-sheet-popover"
      onClick={onToggle}>
      {!isConnected ? (
        <span className="workspace-connection-label">服务连接中断</span>
      ) : (
        <span className="change-sheet-trigger-content">
          {agentCount > 0 ? (
            <AgentAvatarStack agents={agents} interactive={false} />
          ) : (
            <span className="agent-placeholder-circle" aria-hidden="true">
              <AgentPlaceholderGlyph size={22} />
            </span>
          )}
          {hasChanges && <span className="change-sheet-trigger-count">{count} 项修改</span>}
        </span>
      )}
    </Pill>
  </Tooltip>;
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

function ChangeItemRow({
  item,
  elementLabel,
  selected,
  authorProfile,
  missingTarget,
  otherPage,
  onLocate,
  onVerify,
  onAddReply,
  onDirectReply,
  onDeleteStyleItem,
  onRecall,
  styleReply,
  editStyleReply,
  onRestoreLegacy,
  review,
  targetAgent = null,
  hasWakeableAgent = true,
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [localText, setLocalText] = useState('');
  const isStyle = item.kind === 'style' && Boolean(editStyleReply);
  const replyText = isStyle ? styleReply?.text ?? '' : localText;
  const setReplyText = text => (isStyle ? editStyleReply(item, text) : setLocalText(text));
  const [saving, setSaving] = useState(false);

  const verified = item.status === CHANGE_STATUS.VERIFIED;
  const legacyResolved = Boolean(item.legacyResolved) && !verified;
  const isHistory = verified || legacyResolved;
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

  async function submitDirectReply(trimmed) {
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      const handler = onDirectReply || onAddReply;
      if (await handler?.(isStyle ? item : item.id, trimmed)) {
        setReplyText('');
        setReplyOpen(false);
      }
    } finally {
      setSaving(false);
    }
  }

  const canResolve = review && comment && !legacyResolved && item.status === CHANGE_STATUS.PENDING && !item.deliveredRevision && !item.activeBatchId;
  const deletableStyle = item.kind === 'style'
    && item.status === CHANGE_STATUS.PENDING
    && !(item.deliveredRevision > 0)
    && !item.activeBatchId
    && !item.removedFromSource;
  const recallable = Boolean(item.batch?.recallable && onRecall && !item.removedFromSource && !legacyResolved);
  const canRestoreLegacy = Boolean(comment && !isInFlight && !verifiable && legacyResolved);
  const canResolveComment = Boolean(comment && !isInFlight && !verifiable && !legacyResolved && canResolve);

  // 所有条目操作统一收敛进 hover 展示的 `...` 更多菜单，不再常驻状态或底部按钮
  const menuItems = [];
  if (!isHistory && verifiable) {
    menuItems.push({
      id: 'verify',
      label: '标记已验证',
      icon: <Glyph name="Check" size={14} />,
      onClick: () => onVerify?.(item.id),
    });
  }
  if (!isHistory && canReply) {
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
  if (canResolveComment) {
    menuItems.push({
      id: 'resolve',
      label: '标记已处理',
      icon: <Glyph name="Check" size={14} />,
      onClick: () => review.resolveComment(item.annotationId),
    });
  }
  if (canRestoreLegacy) {
    menuItems.push({
      id: 'reopen',
      label: '转为待改',
      icon: <Glyph name="RotateCcw" size={14} />,
      onClick: () => onRestoreLegacy?.(item.id),
    });
  }
  if (deletableStyle) {
    menuItems.push({
      id: 'delete',
      label: '删除',
      icon: <Glyph name="Trash2" size={14} />,
      variant: 'destructive',
      onClick: () => onDeleteStyleItem?.(item),
    });
  }

  const entryIdentity = comment
    ? resolveAuthorIdentity({ author: item.author, 'x-author-avatar': item.authorAvatar }, authorProfile)
    : resolveAuthorIdentity({}, authorProfile);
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
              placeholder={onDirectReply ? '补充评论，Enter 交给 Agent…' : '补充评论…'}
              value={replyText}
              hasAutoFocus
              pending={saving}
              targetAgent={targetAgent}
              hasWakeableAgent={hasWakeableAgent}
              saveLabel="仅保存评论"
              saveTooltip="仅保存评论（⌘/Ctrl+Enter）"
              onChange={setReplyText}
              onSubmit={submitReply}
              onDirectSubmit={onDirectReply ? submitDirectReply : undefined}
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
      hoverActions
      selected={selected}
      onBodyClick={() => onLocate?.(item)}
      body={body}
      footer={footer}
      data-change-item-id={item.id}
      data-annotation-id={item.annotationId}
      data-resolved={legacyResolved || undefined}
      data-unified-state={item.unifiedState || undefined}
      data-review-highlighted={comment && review?.pinHighlight === item.annotationId || undefined}
      data-selected={selected ? 'true' : undefined}
      data-verified={verified ? 'true' : undefined}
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
  onNotifyAgent,
  onRecallItems,
  onRetryBatch,
  onSupersedeBatch,
  onRefreshCurrentPage,
  onVerifyItem,
  onAddFollowUpReply,
  onDirectFollowUpReply,
  hasWakeableAgent = true,
  onDeleteStyleItem,
  onRestoreLegacyItem,
}) {
  const [confirmSupersede, setConfirmSupersede] = useState(null);
  const [copiedInstructions, setCopiedInstructions] = useState(false);
  const [copiedConnectCommand, setCopiedConnectCommand] = useState(false);
  const [localGuideOpen, setLocalGuideOpen] = useState(false);
  const guideControlled = connectGuideOpen !== undefined;
  const effectiveGuideOpen = (guideControlled ? connectGuideOpen : localGuideOpen) && agents.length === 0;
  const summary = useMemo(() => deriveSheetSummary(state), [state]);
  const [filter, setFilter] = useState('open');
  const [confirmClear, setConfirmClear] = useState(false);
  const currentFilter = summary.remaining ? (filter === 'resolved' ? 'resolved' : 'open') : 'resolved';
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
  const pages = useMemo(() => groupChangeItems((state?.items ?? []).filter(item => {
    if (item.removedFromSource) return false;
    const history = Boolean(item.legacyResolved) || item.status === CHANGE_STATUS.VERIFIED;
    return history === (currentFilter === 'resolved');
  })), [state?.items, currentFilter]);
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

  async function handleCopyConnectCommand() {
    await copyText('npm run mcp');
    setCopiedConnectCommand(true);
    setTimeout(() => setCopiedConnectCommand(false), 2000);
  }

  function renderFooterAction() {
    switch (summary.primaryAction) {
      case 'notify_agent':
        return <div className="change-sheet-footer-actions">
          {targetMode === 'copy' ? (
            <Button size="sm" variant="primary"
              data-testid="copy-change-instructions"
              icon={<Glyph name={copiedInstructions ? 'Check' : 'Copy'} />}
              label={copiedInstructions ? '已复制' : '复制说明'}
              onClick={handleCopyInstructions} />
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
            <Button size="sm" variant="primary"
              data-testid="copy-change-instructions"
              icon={<Glyph name={copiedInstructions ? 'Check' : 'Copy'} />}
              label={copiedInstructions ? '已复制' : '复制说明'}
              onClick={handleCopyInstructions} />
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
    || (canClear && currentFilter !== 'resolved')
    || (summary.remaining > 0 && currentFilter !== 'resolved' && summary.primaryAction !== 'none' && summary.primaryAction !== 'all_verified')
  );

  const mergedHeader = (
    <header
      ref={headerRef}
      className="ui-panel-header change-sheet-header"
      data-design-panel-header=""
      data-picking={pickingTarget ? 'true' : undefined}>
      <Segmented label="修改状态" value={currentFilter} onChange={setFilter}
        options={[{ value: 'open', label: '待办' }, { value: 'resolved', label: '历史' }]} />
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
      data-viewport-edge={narrow ? undefined : 'left'}
      role="region" aria-label="修改单" data-testid="unified-change-sheet"
      header={mergedHeader}>
      {/* 可折叠连接指引与状态反馈（收起时不占高度） */}
      <div ref={extraRef} className="change-sheet-extra">
        <Collapse open={effectiveGuideOpen}>
          <div className="change-sheet-extra-inner">
            <Card className="change-sheet-connect-guide" data-testid="agent-connect-guide">
              <ol className="change-sheet-connect-steps">
                <li>
                  <Text type="caption" color="secondary">
                    在当前项目目录打开 Claude Code / Antigravity / Codex 等会话（已装 MiYoo 插件会自动连接）
                  </Text>
                </li>
                <li className="change-sheet-connect-step-action">
                  <Text type="caption" color="secondary">启动接入命令：</Text>
                  <Button size="sm" variant="secondary"
                    className="change-sheet-connect-copy"
                    data-testid="copy-connect-command"
                    icon={<Glyph name={copiedConnectCommand ? 'Check' : 'Copy'} size={14} />}
                    label={copiedConnectCommand ? '已复制 npm run mcp' : '复制 npm run mcp'}
                    onClick={handleCopyConnectCommand} />
                </li>
              </ol>
            </Card>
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

      {/* L2 + L3 独立滚动列表区 */}
      <div className="change-sheet-scroll" onScroll={event => {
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
              {currentFilter === 'resolved' ? '暂无已完成的历史记录。' : '当前项目暂无待改项。'}
            </Text>
          </Collapse>

          <Crossfade key={currentFilter} className="change-sheet-list">
            <MotionList items={pages} itemKey={page => stylePageKey(page)} className="change-sheet-motion-item" renderItem={page => {
              const draft = styles && pageDraft(styles.drafts, page.sceneId, page.route);
              const device = draft?.device || page.device;
              const decodedRoute = decodeDisplayRoute(page.route);
              const codeSummary = draft?.code?.map(ref => ref.path + (ref.line ? ':' + ref.line : '')).join('、') || '';
              return <VStack gap={1} className="change-sheet-scene-group">
                {/* L2 画板上下文卡片 */}
                <Card padding={0} className="change-sheet-scene-card">
                  <HStack gap={1} align="center" justify="between" className="change-sheet-scene-header">
                    <div className="change-sheet-scene-title-wrap">
                      <Tooltip content={page.sceneTitle}>
                        <Text size="sm" weight="semibold" maxLines={1} className="change-sheet-scene-title">
                          {page.sceneTitle}
                        </Text>
                      </Tooltip>
                    </div>
                    {device?.w && device?.h && (
                      <Text type="caption" color="tertiary" className="change-sheet-weak-tag">{device.w}×{device.h}</Text>
                    )}
                  </HStack>
                  <Tooltip content={decodedRoute}>
                    <Text type="caption" color="tertiary" maxLines={1} className="change-sheet-scene-route">
                      {decodedRoute}
                    </Text>
                  </Tooltip>
                  {codeSummary && (
                    <Tooltip content={codeSummary}>
                      <Text type="caption" color="tertiary" maxLines={1} className="change-sheet-scene-route">
                        {codeSummary}
                      </Text>
                    </Tooltip>
                  )}
                </Card>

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
                            targetAgent={dispatchTargetAgent}
                            hasWakeableAgent={hasWakeableAgent}
                            onLocate={onLocateItem}
                            onVerify={onVerifyItem}
                            onAddReply={onAddFollowUpReply}
                            onDirectReply={onDirectFollowUpReply}
                            onDeleteStyleItem={onDeleteStyleItem}
                            onRecall={onRecallItems}
                            onRestoreLegacy={onRestoreLegacyItem}
                          />
                        )}
                      />
                    </div>
                  </div>
                )} />
              </VStack>;
            }} />
          </Crossfade>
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
            {canClear && currentFilter !== 'resolved' && <Button size="sm" label="清空未发送样式" variant="ghost"
              onClick={() => setConfirmClear(true)} />}
            {summary.remaining > 0 && currentFilter !== 'resolved' && renderFooterAction()}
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
