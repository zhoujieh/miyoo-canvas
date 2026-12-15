import React, { useMemo, useState } from 'react';
import { Glyph, MorphGlyph } from '../ui/icons';
import { Button, Code, HStack, IconButton, Text, TextInput, VStack } from '../ui/controls';
import { PanelAlertDialog, PanelHeader, PanelShell, Pill, Segmented } from '../ui';
import { MotionList, Crossfade } from '../ui/motion';
import { resolveAuthorIdentity } from '../review/review-author.mjs';
import { ReviewAuthorPopover, ReviewAvatar } from '../review/review-author-popover';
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

const STATUS_LABELS = Object.freeze({
  [CHANGE_STATUS.PENDING]: '待发送',
  [CHANGE_STATUS.NOTIFIED]: '待接单',
  [CHANGE_STATUS.ACKED]: '处理中',
  [CHANGE_STATUS.DONE]: '待验证',
  [CHANGE_STATUS.VERIFIED]: '已验证',
});

/**
 * 左下角状态合并入口胶囊：
 * - 有待处理修改或读取失败时显示「N 项修改」/「修改单」；
 * - 无待处理修改但存在历史记录时切换为「查看历史」；
 * - 均为空时自动隐藏；点击切换上方非模态修改单浮层显隐。
 */
export function ChangeSheetTriggerPill({ count, open = false, loadError = false, hasHistory = false, onToggle }) {
  if (!(count > 0) && !loadError && !hasHistory) return null;
  const mode = count > 0 ? 'changes' : loadError ? 'error' : 'history';
  const label = mode === 'changes' ? `${count} 项修改` : mode === 'error' ? '修改单' : '查看历史';
  return <Pill as="button" type="button" className="workspace-pill change-sheet-trigger"
    data-testid="change-sheet-trigger"
    data-mode={mode}
    aria-expanded={open}
    aria-controls="unified-change-sheet-popover"
    onClick={onToggle}>
    <span className="change-sheet-trigger-count">{label}</span>
    <MorphGlyph kind="sheet" name={open ? 'ChevronDown' : 'ChevronRight'} size={16} />
  </Pill>;
}

function StyleSummary({ item }) {
  return <VStack gap={0}>
    <Text size="sm" weight="medium">{item.label || item.prop}</Text>
    <HStack gap={0.5} align="center" wrap="wrap">
      <Code>{item.before || '—'}</Code>
      <Text type="caption" color="secondary">→</Text>
      <Code>{item.after || '—'}</Code>
      {item.token && <Text type="caption" color="secondary">· {item.token.reference ?? item.token}</Text>}
    </HStack>
    {item.note && <Text type="caption" color="secondary">{item.note}</Text>}
  </VStack>;
}

function CommentSummary({ item, authorProfile, status, statusBadge, showStatus }) {
  const identity = resolveAuthorIdentity({
    author: item.author,
    'x-author-avatar': item.authorAvatar,
  }, authorProfile);
  const replyCount = item.replies?.length ?? 0;
  const attachmentCount = (item.attachments?.length ?? 0)
    + (item.replies ?? []).reduce((sum, reply) => sum + (reply['x-attachments']?.length ?? 0), 0);
  const latestReply = replyCount > 0 ? item.replies[replyCount - 1] : null;

  return <>
    <span className="review-avatar" aria-hidden="true">
      <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={24} />
      {showStatus && item.legacyResolved && <span className="review-avatar-status"><Glyph name="Check" size={12} /></span>}
    </span>
    <span className="review-row-content">
      <span className="review-row-heading">
        <span className="review-row-author">{identity.name}</span>
        <span className="review-row-time">{relativeAnnotationTime(item.createdAt)}</span>
        <span className="review-row-meta">
          {attachmentCount > 0 && <span className="ui-review-attachments" aria-label={attachmentCount + ' 个附件'}>
            <Glyph name="Paperclip" size={16} />{attachmentCount}
          </span>}
          {statusBadge}
          {status}
        </span>
      </span>
      <span className="ui-list-text review-row-text">{item.text}</span>
      {latestReply && <span className="ui-list-text review-row-text">回复（{replyCount}）：{latestReply.text}</span>}
    </span>
  </>;
}

function GenericSummary({ item }) {
  return <VStack gap={0}>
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
  selected,
  authorProfile,
  missingTarget,
  otherPage,
  onLocate,
  onVerify,
  onAddReply,
  onDeleteStyleItem,
  onRecall,
  styleReply, editStyleReply,
  onRestoreLegacy,
  showStatus, review,
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [localText, setLocalText] = useState('');
  const isStyle = item.kind === 'style' && Boolean(editStyleReply);
  const replyText = isStyle ? styleReply?.text ?? '' : localText;
  const setReplyText = text => isStyle ? editStyleReply(item, text) : setLocalText(text);
  const [saving, setSaving] = useState(false);
  const descriptor = describeChangeKind(item.kind, item.kindLabel);
  const verified = item.status === CHANGE_STATUS.VERIFIED;
  const legacyResolved = Boolean(item.legacyResolved) && !verified;
  const verifiable = canVerifyItem(item);
  const canReply = canReplyToItem(item);
  const statusLabel = item.removedFromSource
    ? '源评论已删除'
    : legacyResolved
      ? '已处理'
      : item.hasUnverifiedFollowUp
        ? '待返修'
        : (STATUS_LABELS[item.status] ?? '待发送');

  async function submitReply(event) {
    event.preventDefault();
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
  const statusBadge = !item.removedFromSource && !legacyResolved
    ? <UnifiedStateBadge item={item} className="ui-change-state-badge" size={12} />
    : null;
  const rowButton = <button type="button" className={'ui-list-row change-sheet-row-button' + (comment ? ' review-row-main' : '')}
    onClick={() => onLocate?.(item)}
    aria-current={selected || undefined}>
    {comment ? <CommentSummary item={item} authorProfile={authorProfile} showStatus={showStatus} status={statusLabel} statusBadge={statusBadge} /> : <>
      <span className="ui-pill change-sheet-kind-badge" data-kind={item.kind}>{descriptor.badgeLabel}</span>
      <div className="change-sheet-row-body">
        {item.kind === 'style' ? <StyleSummary item={item} /> : <GenericSummary item={item} />}
      </div>
      {statusBadge}
      <Text type="caption" color="secondary">{statusLabel}</Text>
    </>}
  </button>;
  return <div className={comment ? "change-sheet-row review-row" : "change-sheet-row"} data-change-item-id={item.id}
    data-annotation-id={item.annotationId} data-resolved={legacyResolved || undefined}
    data-unified-state={item.unifiedState || undefined}
    data-review-highlighted={comment && review?.pinHighlight === item.annotationId || undefined}
    onPointerEnter={() => review?.setRowHighlight(item.annotationId)}
    onPointerLeave={() => review?.setRowHighlight(null)}
    data-selected={selected || undefined}
    data-verified={verified || undefined}>
    {comment ? rowButton : (
      <div className="change-sheet-row-header">
        {rowButton}
        {recallable && (
          <IconButton size="sm" variant="ghost" label="撤回" tooltip="撤回"
            data-change-item-recall={item.id}
            icon={<Glyph name="Undo2" />} onClick={() => onRecall(item.id)} />
        )}
        {deletableStyle && (
          <IconButton size="sm" variant="ghost" label="删除修改" tooltip="删除修改"
            data-change-item-delete={item.id}
            icon={<Glyph name="Trash2" />} onClick={() => onDeleteStyleItem?.(item)} />
        )}
      </div>
    )}

    {comment && <div className="review-row-actions">
      {recallable && (
        <IconButton size="sm" variant="ghost" label="撤回" tooltip="撤回"
          data-change-item-recall={item.id}
          icon={<Glyph name="Undo2" />} onClick={() => onRecall(item.id)} />
      )}
      {legacyResolved ? <IconButton size="sm" variant="ghost" label="转为待改" tooltip="转为待改"
        icon={<Glyph name="RotateCcw" />} onClick={() => onRestoreLegacy?.(item.id)} /> : canResolve ? <IconButton size="sm" variant="ghost" label="标记已处理" tooltip="标记已处理"
        data-annotation-status-action="标记已处理" icon={<Glyph name="Check" />}
        onClick={() => review.resolveComment(item.annotationId)} /> :
        <IconButton size="sm" variant="ghost" label="查看讨论" tooltip="查看讨论"
          icon={<Glyph name="MessageSquare" />} onClick={() => onLocate?.(item)} />}
    </div>}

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
    {item.agentSummary && !verified && (
      <Text type="caption" color="secondary">回执：{item.agentSummary}</Text>
    )}

    {(verifiable || canReply) && !legacyResolved && (
      <div className="change-sheet-row-actions">
        {verifiable && (
          <Button size="sm" variant="secondary" label="标记已验证"
            icon={<Glyph name="Check" />} onClick={() => onVerify?.(item.id)} />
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
  </div>;
}

/**
 * 唯一非模态修改单浮层（约 320px 宽，可由左下角胶囊开关，验收期间支持保持展开）。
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
  onChangeAuthorName,
  onSelectAuthorPreset,
  onUploadAuthorAvatar,
  onResetAuthorAvatar,
}) {
  const [confirmSupersede, setConfirmSupersede] = useState(null);
  const [copiedInstructions, setCopiedInstructions] = useState(false);
  const summary = useMemo(() => deriveSheetSummary(state), [state]);
  const [filter, setFilter] = useState('open');
  const [confirmClear, setConfirmClear] = useState(false);
  const currentFilter = summary.remaining ? filter : 'resolved';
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
            <Button size="sm" variant="primary" width="100%"
              data-testid="copy-change-instructions"
              icon={<Glyph name={copiedInstructions ? 'Check' : 'Copy'} />}
              label={copiedInstructions ? '已复制修改说明' : '复制修改说明'}
              onClick={handleCopyInstructions} />
          ) : (
            <Button size="sm" variant="primary" width="100%"
              label={hasError ? '重试通知 Agent 修改' : '通知 Agent 修改'}
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onNotifyAgent?.('initial')} />
          )}
          {summary.done > 0 && onRefreshCurrentPage && (
            <Button size="sm" variant="secondary" width="100%"
              label="刷新当前页并验收" icon={<Glyph name="RefreshCw" />}
              onClick={() => onRefreshCurrentPage()} />
          )}
        </div>;
      case 'unconfirmed_batch':
        return <div className="change-sheet-footer-actions">
          {unconfirmedBatch && onRetryBatch && (
            <Button size="sm" variant="secondary" width="100%"
              label="校验回执并安全重试"
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onRetryBatch(unconfirmedBatch.batchId)} />
          )}
          {unconfirmedBatch && onSupersedeBatch && (
            <Button size="sm" variant="primary" width="100%"
              label="确认重复风险并废止重发"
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
          label="刷新当前页并验收" icon={<Glyph name="RefreshCw" />}
          onClick={() => onRefreshCurrentPage?.()} />;
      case 'notify_rework':
        return <div className="change-sheet-footer-actions">
          {targetMode === 'copy' ? (
            <Button size="sm" variant="primary" width="100%"
              data-testid="copy-change-instructions"
              icon={<Glyph name={copiedInstructions ? 'Check' : 'Copy'} />}
              label={copiedInstructions ? '已复制修改说明' : '复制修改说明'}
              onClick={handleCopyInstructions} />
          ) : (
            <Button size="sm" variant="primary" width="100%"
              label="发送评论并通知 Agent 返修"
              isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
              onClick={() => onNotifyAgent?.('rework')} />
          )}
          {summary.done > 0 && onRefreshCurrentPage && (
            <Button size="sm" variant="secondary" width="100%"
              label="刷新当前页并验收" icon={<Glyph name="RefreshCw" />}
              onClick={() => onRefreshCurrentPage()} />
          )}
        </div>;
      default:
        return null;
    }
  }

  return <>
    <PanelShell id="unified-change-sheet-popover" className="change-sheet-popover"
      data-viewport-edge={narrow ? undefined : "left"}
      role="region" aria-label="修改单" data-testid="unified-change-sheet"
      header={<PanelHeader title="修改单"
        subtitle={summary.remaining > 0 ? `${summary.remaining} 项待办` : '修改历史'}
        onClose={onClose} />}>
      {summary.remaining > 0 && (summary.legacy + summary.verified > 0 || filter !== 'open') &&
        <Segmented label="修改状态" value={filter} onChange={setFilter}
          options={[{ value: 'open', label: '待办' }, { value: 'resolved', label: '历史' }, { value: 'all', label: '全部' }]} />}
      {review?.inspectorMessage && <Text role="status" type="caption">{review.inspectorMessage}</Text>}
      <div className="change-sheet-scroll review-scroll" onScroll={event => {
        const list = event.currentTarget;
        list.toggleAttribute('data-list-scrolled', list.scrollTop > 0);
      }}>
        {detachedReplies.map(([key, draft]) => <TextInput key={key} size="sm"
          label="原属性已失效，补评未保存" value={draft.text}
          onChange={text => state.editStyleReply(draft, text)} />)}
        {onChangeAuthorName && (
          <div className="change-sheet-author-bar">
            <Text type="caption" color="secondary">评论身份 · {authorProfile?.name}</Text>
            <ReviewAuthorPopover profile={authorProfile}
              onChangeName={onChangeAuthorName} onSelectPreset={onSelectAuthorPreset}
              onUploadFile={onUploadAuthorAvatar} onResetAvatar={onResetAuthorAvatar}
              placement="below" alignment="end" triggerLabel="设置评论作者与头像" />
          </div>
        )}
        {targetMode === 'legacy_binding' && bindingSummary && bindingSummary.bound === false && summary.remaining > 0 && (
          <div className="change-sheet-banner" role="status">
            <Text type="caption" className="change-sheet-status-warning">
              {bindingSummary.message || '尚未配置可用的 Agent 绑定，派单前请确认本地绑定设置'}
            </Text>
          </div>
        )}

        {orphans.length > 0 && <VStack gap={0.5}>
          <Text size="sm" weight="semibold">孤立标注（{orphans.length}）</Text>
          {orphans.map(note => <Text key={note.id} size="sm">{note.sceneTitle || note.scene} · {note.text}</Text>)}
        </VStack>}
        {!pages.length && !orphans.length && (
          <Text size="sm" color="secondary">当前项目暂无待改项。</Text>
        )}

        <Crossfade key={currentFilter} className="change-sheet-list review-sidebar-list">
          {pages.map(page => {
            const draft = styles && pageDraft(styles.drafts, page.sceneId, page.route);
            return <VStack key={stylePageKey(page)} gap={1}>
              <HStack gap={0.5} align="center" justify="between">
                <Text size="sm" weight="semibold">{page.sceneTitle}</Text>
                <Code color="secondary">{page.route}</Code>
              </HStack>
              {draft && <Text type="caption" color="secondary">
                {draft.device?.w} × {draft.device?.h} {draft.code?.map(ref => ref.path + (ref.line ? ':' + ref.line : '')).join('、')}
              </Text>}
              <MotionList items={page.elements} itemKey={element => element.elementKey} renderItem={element => {
                const target = draft?.elements.find(entry => entry.selector === element.selector);
                const editable = target && element.items.some(item => item.kind === 'style') &&
                  element.items.every(item => item.kind !== 'style' || item.status === 'pending' && !item.deliveredRevision && !item.activeBatchId);
                return <div className="change-sheet-element-group">
                  {element.selector && <div className="ui-draft-heading" data-draft-heading={element.selector}>
                    <span className="ui-text" data-draft-name="" data-type="title">{element.elementText || '页面元素'}</span>
                    <span className="ui-text" data-draft-identifier="" data-type="mono">{element.tag || '元素'} · {element.selector}</span>
                    <span className="ui-badge" data-draft-count="">{element.items.length}</span>
                  </div>}
                  {element.items.map(item => <ChangeItemRow key={item.kind === 'style' ? styleReplyKey(item) : item.id} item={item}
                    editStyleReply={state.editStyleReply}
                    styleReply={state.styleReplies?.get(styleReplyKey(item))}
                    showStatus={currentFilter === 'all'} review={review} selected={state.selectedItemId === item.id}
                    authorProfile={authorProfile}
                    missingTarget={Boolean(missingTargetIds?.has?.(item.id))}
                    otherPage={Boolean(otherPageIds?.has?.(item.id))}
                    onLocate={onLocateItem} onVerify={onVerifyItem}
                    onAddReply={onAddFollowUpReply} onDeleteStyleItem={onDeleteStyleItem} onRecall={onRecallItems} onRestoreLegacy={onRestoreLegacyItem} />)}
                  {editable && <TextInput size="sm" label="修改意图" value={target.note ?? ''}
                    onChange={value => styles.note(draft, target, value)} />}
                </div>;
              }} />
            </VStack>;
          })}
        </Crossfade>
      </div>

      <footer className="change-sheet-footer">
        {hasError && (
          <Text type="caption" role="status" className="change-sheet-status-error">{delivery.message}</Text>
        )}
        {!hasError && isUnconfirmed && (
          <Text type="caption" role="status" className="change-sheet-status-warning">
            {unconfirmedBatch?.errorMessage || delivery?.message || '上一批次未收到确认回执，建议先校验回执；若确认废止重发，Agent 可能重复收到通知。'}
          </Text>
        )}
        {!hasError && !isUnconfirmed && delivery?.message && summary.primaryAction !== 'waiting_agent' && (
          <Text type="caption" role="status" color="secondary">{delivery.message}</Text>
        )}
        {canClear && currentFilter !== 'resolved' && <Button size="sm" label="清空未发送样式" variant="ghost"
          onClick={() => setConfirmClear(true)} />}
        {summary.remaining > 0 && currentFilter !== 'resolved' && renderFooterAction()}
      </footer>
    </PanelShell>

    {confirmClear && <PanelAlertDialog isOpen onOpenChange={setConfirmClear}
      title="清空未发送样式？" description="还原当前样式草稿，已交付记录和评论将保留。"
      actionLabel="确认清空" onAction={() => { setConfirmClear(false); void styles.clear(); }} />}

    {confirmSupersede && (
      <PanelAlertDialog isOpen
        onOpenChange={nextOpen => { if (!nextOpen) setConfirmSupersede(null); }}
        title="确认重复风险并废止重发？"
        description="上一批次已发往宿主通道但未收到确认回执。废止后重发新批次可能会导致目标 Agent 收到两次指令。"
        actionLabel="确认废止并重发"
        isActionLoading={delivery.inFlight}
        onAction={() => {
          const targetId = confirmSupersede.batchId;
          setConfirmSupersede(null);
          onSupersedeBatch?.(targetId);
        }} />
    )}
  </>;
}
