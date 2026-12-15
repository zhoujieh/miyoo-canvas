import React, { useMemo, useState } from 'react';
import { Glyph } from '../ui/icons';
import {
  Button,
  Card,
  Code,
  DropdownMenu,
  HStack,
  IconButton,
  Text,
  TextInput,
  Tooltip,
  VStack,
} from '../ui/controls';
import { PanelAlertDialog, PanelHeader, PanelShell, Pill, Segmented } from '../ui';
import { MotionList, Crossfade } from '../ui/motion';
import { resolveAuthorIdentity } from '../review/review-author.mjs';
import { ReviewAvatar } from '../review/review-author-popover';
import { relativeAnnotationTime } from '../review/annotation-time.mjs';
import {
  CHANGE_STATUS,
  DELIVERY_PHASE,
  canVerifyItem,
  canReplyToItem,
  styleReplyKey,
  deriveSheetSummary,
  describeChangeKind,
  groupChangeItems,
} from './change-sheet-model.mjs';
import { pageDraft, stylePageKey } from './style-handoff-model.mjs';
import { formatChangeSheetCopyText } from '../agents/agent-target.mjs';
import { UnifiedStateBadge } from './change-state-badge';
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
 * 左下角状态合并入口胶囊：
 * - 有待处理修改或读取失败时显示「N 项修改」/「修改单」；
 * - 无待处理修改但存在历史记录时切换为「历史修改单」；
 * - 均为空时自动隐藏；胶囊内仅展示干净文字，无多余圆点或展开箭头。
 */
export function ChangeSheetTriggerPill({ count, open = false, loadError = false, hasHistory = false, onToggle }) {
  if (!(count > 0) && !loadError && !hasHistory) return null;
  const mode = count > 0 ? 'changes' : loadError ? 'error' : 'history';
  const label = mode === 'changes' ? `${count} 项修改` : mode === 'error' ? '修改单' : '历史修改单';
  return <Pill as="button" type="button" className="workspace-pill change-sheet-trigger"
    data-testid="change-sheet-trigger"
    data-mode={mode}
    aria-expanded={open}
    aria-controls="unified-change-sheet-popover"
    onClick={onToggle}>
    <span className="change-sheet-trigger-count">{label}</span>
  </Pill>;
}

function StyleSummary({ item }) {
  return <VStack gap={0.5}>
    <Text type="body" className="change-sheet-comment-text">{item.label || item.prop}</Text>
    <HStack gap={0.5} align="center" wrap="wrap">
      <Code>{item.before || '—'}</Code>
      <Text type="caption" color="secondary">→</Text>
      <Code>{item.after || '—'}</Code>
      {item.token && <Text type="caption" color="secondary">· {item.token.reference ?? item.token}</Text>}
    </HStack>
    {item.note && <Text type="caption" color="secondary">{item.note}</Text>}
  </VStack>;
}

function StyleIntentNoteEditor({ value = '', onChange }) {
  const hasValue = Boolean(String(value ?? '').trim());
  const [expanded, setExpanded] = useState(hasValue);
  const isOpen = expanded || hasValue;
  if (!isOpen) {
    return <div className="change-sheet-intent-row">
      <Button size="sm" variant="ghost" className="change-sheet-intent-trigger"
        data-testid="style-intent-toggle"
        icon={<Glyph name="MessageSquarePlus" size={14} />}
        label="补充修改意图"
        onClick={() => setExpanded(true)} />
    </div>;
  }
  return <div className="change-sheet-intent-editor">
    <TextInput size="sm" label="修改意图" width="100%" placeholder="补充说明修改意图…"
      value={value} onChange={onChange} />
  </div>;
}

function GenericSummary({ item }) {
  return <VStack gap={0.5}>
    <Text size="sm" weight="medium">{item.title || item.summary || item.id}</Text>
    {(item.before !== undefined || item.after !== undefined) ? (
      <HStack gap={0.5} align="center">
        <Code>{String(item.before ?? '—')}</Code>
        <Text type="caption" color="secondary">→</Text>
        <Code>{String(item.after ?? '—')}</Code>
      </HStack>
    ) : item.summary && item.title ? (
      <Text type="caption" color="secondary">{item.summary}</Text>
    ) : null}
  </VStack>;
}

function ChangeItemRow({
  item,
  elementLabel,
  selected,
  authorProfile,
  missingTarget,
  otherPage,
  isUnconfirmedItem,
  onLocate,
  onVerify,
  onAddReply,
  onDeleteStyleItem,
  onRecall,
  styleReply,
  editStyleReply,
  onRestoreLegacy,
  showStatus,
  review,
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [actionsOpen, setActionsOpen] = useState(false);
  const [localText, setLocalText] = useState('');
  const isStyle = item.kind === 'style' && Boolean(editStyleReply);
  const replyText = isStyle ? styleReply?.text ?? '' : localText;
  const setReplyText = text => isStyle ? editStyleReply(item, text) : setLocalText(text);
  const [saving, setSaving] = useState(false);
  const descriptor = describeChangeKind(item.kind, item.kindLabel);
  const verified = item.status === CHANGE_STATUS.VERIFIED;
  const legacyResolved = Boolean(item.legacyResolved) && !verified;
  const isHistory = verified || legacyResolved;
  const isInFlight = item.status === CHANGE_STATUS.NOTIFIED || item.status === CHANGE_STATUS.ACKED;
  const verifiable = canVerifyItem(item);
  const canReply = canReplyToItem(item);

  async function submitReply(event) {
    event?.preventDefault?.();
    const trimmed = replyText.trim();
    if (!trimmed || saving) return;
    setSaving(true);
    try {
      if (await onAddReply(isStyle ? item : item.id, trimmed)) {
        setReplyText('');
        setReplyOpen(false);
      }
    } finally {
      setSaving(false);
    }
  }

  const comment = item.kind === 'comment';
  const canResolve = review && comment && !legacyResolved && item.status === CHANGE_STATUS.PENDING && !item.deliveredRevision && !item.activeBatchId;
  const deletableStyle = item.kind === 'style'
    && item.status === CHANGE_STATUS.PENDING
    && !(item.deliveredRevision > 0)
    && !item.activeBatchId
    && !item.removedFromSource;
  const recallable = Boolean(item.batch?.recallable && onRecall && !item.removedFromSource && !legacyResolved);
  const canRestoreLegacy = Boolean(comment && !isInFlight && !verifiable && legacyResolved);
  const canResolveComment = Boolean(comment && !isInFlight && !verifiable && !legacyResolved && canResolve);
  const hasHoverActions = recallable || deletableStyle || canRestoreLegacy || canResolveComment;
  const statusBadge = !item.removedFromSource && !legacyResolved
    ? <UnifiedStateBadge item={item} className="ui-change-state-badge" size={12} />
    : null;
  const weakStatusNote = isUnconfirmedItem
    ? { label: '待确认', className: 'change-sheet-status-warning' }
    : item.hasUnverifiedFollowUp
      ? { label: '待返修', className: 'change-sheet-status-warning' }
      : (showStatus && verified)
        ? { label: '已验证', className: 'change-sheet-weak-tag' }
        : null;
  const rawTarget = elementLabel || item.elementText || '';
  const targetSummary = rawTarget && rawTarget !== '页面标注' && rawTarget !== '页面元素' ? rawTarget : '';
  const commentIdentity = comment
    ? resolveAuthorIdentity({ author: item.author, 'x-author-avatar': item.authorAvatar }, authorProfile)
    : null;
  const replyCount = comment ? (item.replies?.length ?? 0) : 0;
  const attachmentCount = comment
    ? (item.attachments?.length ?? 0)
      + (item.replies ?? []).reduce((sum, reply) => sum + (reply['x-attachments']?.length ?? 0), 0)
    : 0;
  const latestReply = replyCount > 0 ? item.replies[replyCount - 1] : null;

  return <Card
    className={comment ? 'change-sheet-row review-row' : 'change-sheet-row'}
    data-change-item-id={item.id}
    data-annotation-id={item.annotationId}
    data-resolved={legacyResolved || undefined}
    data-unified-state={item.unifiedState || undefined}
    data-review-highlighted={comment && review?.pinHighlight === item.annotationId || undefined}
    data-has-hover-actions={hasHoverActions || undefined}
    data-actions-open={actionsOpen || undefined}
    onPointerEnter={() => review?.setRowHighlight(item.annotationId)}
    onPointerLeave={() => review?.setRowHighlight(null)}
    data-selected={selected || undefined}
    data-verified={verified || undefined}>
    <div className="change-sheet-item-top">
      <div className="change-sheet-item-top-left">
        {comment ? (
          <>
            <span className="review-avatar change-sheet-comment-avatar" aria-hidden="true">
              <ReviewAvatar name={commentIdentity.name} avatar={commentIdentity.avatar} src={commentIdentity.src} size={28} />
              {showStatus && item.legacyResolved && <span className="review-avatar-status"><Glyph name="Check" size={12} /></span>}
            </span>
            <div className="change-sheet-comment-meta">
              <Text size="sm" weight="semibold" maxLines={1}>{commentIdentity.name}</Text>
              <Text type="caption" color="secondary">{relativeAnnotationTime(item.createdAt)}</Text>
              {attachmentCount > 0 && (
                <span className="ui-review-attachments" aria-label={attachmentCount + ' 个附件'}>
                  <Glyph name="Paperclip" size={14} />
                  <Text type="caption" color="secondary">{attachmentCount}</Text>
                </span>
              )}
            </div>
          </>
        ) : (
          <div className="change-sheet-comment-meta">
            {targetSummary ? (
              <Tooltip content={targetSummary}>
                <Text size="sm" weight="semibold" maxLines={1} className="change-sheet-item-target">
                  {targetSummary}
                </Text>
              </Tooltip>
            ) : (
              <Text size="sm" weight="semibold" maxLines={1}>{descriptor.badgeLabel}</Text>
            )}
            <Text type="caption" color="tertiary" className="change-sheet-weak-tag">{descriptor.badgeLabel}</Text>
            {(item.updatedAt || item.createdAt) && (
              <Text type="caption" color="tertiary">{relativeAnnotationTime(item.updatedAt || item.createdAt)}</Text>
            )}
          </div>
        )}
      </div>
      <div className="change-sheet-item-top-right">
        {(statusBadge || weakStatusNote) && (
          <div className="change-sheet-row-status">
            {statusBadge}
            {weakStatusNote && (
              <Text type="caption" className={weakStatusNote.className}>{weakStatusNote.label}</Text>
            )}
          </div>
        )}
        {hasHoverActions && (
          <div className="change-sheet-row-hover-actions">
            {recallable && (
              <IconButton size="sm" variant="ghost" label="撤回" tooltip="撤回"
                data-change-item-recall={item.id}
                icon={<Glyph name="Undo2" size={14} />} onClick={() => onRecall(item.id)} />
            )}
            {canRestoreLegacy && (
              <IconButton size="sm" variant="ghost" label="转为待改" tooltip="转为待改"
                icon={<Glyph name="RotateCcw" size={14} />} onClick={() => onRestoreLegacy?.(item.id)} />
            )}
            {canResolveComment && (
              <IconButton size="sm" variant="ghost" label="标记已处理" tooltip="标记已处理"
                data-annotation-status-action="标记已处理"
                icon={<Glyph name="Check" size={14} />}
                onClick={() => review.resolveComment(item.annotationId)} />
            )}
            {deletableStyle && (
              <DropdownMenu placement="below" alignment="end" presentation="popover"
                onOpenChange={setActionsOpen}
                renderTrigger={trigger => (
                  <IconButton {...trigger} size="sm" variant="ghost"
                    label="更多操作" tooltip="更多操作"
                    data-change-item-more={item.id}
                    icon={<Glyph name="Ellipsis" size={14} />} />
                )}
                items={[
                  {
                    id: 'delete',
                    label: '删除',
                    icon: <Glyph name="Trash2" size={14} />,
                    variant: 'destructive',
                    onClick: () => onDeleteStyleItem?.(item),
                  },
                ]} />
            )}
          </div>
        )}
      </div>
    </div>

    <button type="button" className="ui-list-row change-sheet-row-button"
      onClick={() => onLocate?.(item)}
      aria-current={selected || undefined}>
      <div className={comment ? 'change-sheet-row-body change-sheet-comment-body' : 'change-sheet-row-body'}>
        {comment ? (
          <>
            <Text type="body" className="change-sheet-comment-text">{item.text}</Text>
            {latestReply && (
              <Text type="caption" color="secondary" maxLines={2}>
                回复（{replyCount}）：{latestReply.text}
              </Text>
            )}
          </>
        ) : item.kind === 'style' ? (
          <StyleSummary item={item} />
        ) : (
          <GenericSummary item={item} />
        )}
      </div>
    </button>

    {otherPage && !missingTarget && (
      <Text type="caption" role="status" className="change-sheet-status-warning">
        请先打开修改对应的页面
      </Text>
    )}
    {(missingTarget || item.anchorState === 'missing') && (
      <Text type="caption" role="status" className="change-sheet-status-error">
        当前页面未找到目标元素，已保留原条目
      </Text>
    )}
    {item.anchorState === 'orphaned' && (
      <Text type="caption" role="status" className="change-sheet-status-warning">
        未锚定到页面元素，请在画布中重新定位或补充说明
      </Text>
    )}
    {item.agentSummary && (
      <Text type="caption" color="secondary" maxLines={2}
        className={comment ? 'change-sheet-agent-summary change-sheet-comment-body' : 'change-sheet-agent-summary'}>
        结果摘要：{item.agentSummary}
      </Text>
    )}

    {!isHistory && (verifiable || canReply) && (
      <div className="change-sheet-row-actions">
        {verifiable && (
          <Button size="sm" variant="secondary" className="ui-verify-button" label="标记已验证"
            icon={<Glyph name="Check" size={14} />} onClick={() => onVerify?.(item.id)} />
        )}
        {canReply && (
          <Button size="sm" variant="ghost" label={replyOpen ? '收起评论' : '评论'}
            onClick={() => setReplyOpen(prev => !prev)} />
        )}
      </div>
    )}

    {replyOpen && canReply && (
      <form className="change-sheet-reply-box" onSubmit={submitReply}>
        <TextInput size="sm" label="补充修改意见" isLabelHidden width="100%"
          placeholder="补充具体返修要求…" isDisabled={saving} value={replyText} onChange={setReplyText} />
        <IconButton size="sm" variant="primary" type="submit" label="保存评论"
          icon={<Glyph name="ArrowUp" />} isDisabled={saving || !replyText.trim()} />
      </form>
    )}
  </Card>;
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
  onDeleteStyleItem,
  onRestoreLegacyItem,
}) {
  const [confirmSupersede, setConfirmSupersede] = useState(null);
  const [copiedInstructions, setCopiedInstructions] = useState(false);
  const summary = useMemo(() => deriveSheetSummary(state), [state]);
  const [filter, setFilter] = useState('open');
  const [confirmClear, setConfirmClear] = useState(false);
  const currentFilter = summary.remaining ? filter : (filter === 'all' ? 'all' : 'resolved');
  const pages = useMemo(() => groupChangeItems((state?.items ?? []).filter(item => {
    if (item.removedFromSource) return false;
    const history = Boolean(item.legacyResolved) || item.status === CHANGE_STATUS.VERIFIED;
    return currentFilter === 'all' || history === (currentFilter === 'resolved');
  })), [state?.items, currentFilter]);
  const detachedReplies = [...(state.styleReplies ?? [])].filter(([key]) =>
    !state.items.some(item => styleReplyKey(item) === key && canReplyToItem(item)));
  const orphans = (review?.stored ?? []).filter(note => note.status === 'orphaned' &&
    !state.items.some(item => item.annotationId === note.id));
  const localStyles = state.items.filter(item => item.kind === 'style' && styles?.drafts.has(item.sceneId));
  const canClear = localStyles.length > 0 && localStyles.every(item =>
    item.status === 'pending' && !item.deliveredRevision && !item.activeBatchId);

  const { delivery, bindingSummary } = state;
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
    setCopiedInstructions(true);
    setTimeout(() => setCopiedInstructions(false), 2000);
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
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onNotifyAgent?.('initial')} />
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
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onNotifyAgent?.('rework')} />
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

  return <>
    <PanelShell id="unified-change-sheet-popover" className="change-sheet-popover"
      bodyClassName="change-sheet-panel-body"
      data-viewport-edge={narrow ? undefined : 'left'}
      role="region" aria-label="修改单" data-testid="unified-change-sheet"
      header={<PanelHeader title="修改单" onClose={onClose} />}>
      {/* L1 头部控制区：分段切换 + 全局提示 */}
      <div className="change-sheet-toolbar">
        <Segmented label="修改状态" value={currentFilter} onChange={setFilter}
          options={[{ value: 'open', label: '待办' }, { value: 'resolved', label: '历史' }, { value: 'all', label: '全部' }]} />
        {review?.inspectorMessage && <Text role="status" type="caption" color="secondary">{review.inspectorMessage}</Text>}
      </div>

      {/* L2 + L3 独立滚动列表区 */}
      <div className="change-sheet-scroll" onScroll={event => {
        const list = event.currentTarget;
        list.toggleAttribute('data-list-scrolled', list.scrollTop > 0);
      }}>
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

        {!pages.length && !orphans.length && (
          <Text size="sm" color="secondary" className="change-sheet-empty">
            {currentFilter === 'resolved' ? '暂无已完成的历史记录。' : '当前项目暂无待改项。'}
          </Text>
        )}

        <Crossfade key={currentFilter} className="change-sheet-list">
          {pages.map(page => {
            const draft = styles && pageDraft(styles.drafts, page.sceneId, page.route);
            const device = draft?.device || page.device;
            const decodedRoute = decodeDisplayRoute(page.route);
            const codeSummary = draft?.code?.map(ref => ref.path + (ref.line ? ':' + ref.line : '')).join('、') || '';
            return <VStack key={stylePageKey(page)} gap={1} className="change-sheet-scene-group">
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
              <MotionList items={page.elements} itemKey={element => element.elementKey} renderItem={element => {
                const target = draft?.elements.find(entry => entry.selector === element.selector);
                const editable = target && element.items.some(item => item.kind === 'style') &&
                  element.items.every(item => item.kind !== 'style' || item.status === 'pending' && !item.deliveredRevision && !item.activeBatchId);
                return <div className="change-sheet-element-group">
                  <VStack gap={0.5} className="change-sheet-items">
                    {element.items.map(item => (
                      <ChangeItemRow
                        key={item.kind === 'style' ? styleReplyKey(item) : item.id}
                        item={item}
                        elementLabel={element.elementText}
                        editStyleReply={state.editStyleReply}
                        styleReply={state.styleReplies?.get(styleReplyKey(item))}
                        showStatus={currentFilter === 'all'}
                        review={review}
                        selected={state.selectedItemId === item.id}
                        authorProfile={authorProfile}
                        missingTarget={Boolean(missingTargetIds?.has?.(item.id))}
                        otherPage={Boolean(otherPageIds?.has?.(item.id))}
                        isUnconfirmedItem={isUnconfirmed && (unconfirmedItemIds.size === 0 || unconfirmedItemIds.has(item.id))}
                        onLocate={onLocateItem}
                        onVerify={onVerifyItem}
                        onAddReply={onAddFollowUpReply}
                        onDeleteStyleItem={onDeleteStyleItem}
                        onRecall={onRecallItems}
                        onRestoreLegacy={onRestoreLegacyItem}
                      />
                    ))}
                  </VStack>
                  {editable && (
                    <StyleIntentNoteEditor
                      value={target.note ?? ''}
                      onChange={value => styles.note(draft, target, value)} />
                  )}
                </div>;
              }} />
            </VStack>;
          })}
        </Crossfade>
      </div>

      {/* L4 底部独立固定操作区（Flex 独立占位，不遮挡上方列表） */}
      {hasFooterContent && (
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
      )}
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
