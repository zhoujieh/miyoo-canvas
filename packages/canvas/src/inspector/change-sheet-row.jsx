// @ts-check
import React, { useState } from 'react';
import { Glyph } from '../ui/icons';
import { IconButton, Text } from '../ui/controls';
import { Collapse } from '../ui/motion';
import { resolveAuthorIdentity } from '../review/review-author.mjs';
import { CommentComposerBar, CommentEntryCard } from '../review/comment-components';
import { relativeAnnotationTime } from '../review/annotation-time.mjs';
import { resolveVisiblePromptText } from '../agents/direct-error-copy.mjs';
import {
  CHANGE_STATUS,
  canVerifyItem,
  canReplyToItem,
} from './change-sheet-model.mjs';

/**
 * 提取简短可读的元素名（过长 DOM 文本只取首段/前 12 字，过滤掉无意义兜底文案）。
 */
export function formatShortElementName(/** @type {any} */ raw) {
  const cleaned = String(raw ?? '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned === '页面标注' || cleaned === '页面元素') return '';
  const firstPart = cleaned.split(/[，。,.；;：:|\n]/)[0].trim();
  const base = firstPart.length >= 2 ? firstPart : cleaned;
  return base.length > 12 ? `${base.slice(0, 12)}…` : base;
}

export function formatStyleChangeLine(/** @type {any} */ item, /** @type {any} */ shortTarget) {
  const propLabel = item.label || item.prop || '样式';
  const before = item.before || '—';
  const after = item.after || '—';
  const change = `${propLabel} ${before} → ${after}`;
  return shortTarget ? `${shortTarget} · ${change}` : change;
}

/**
 * 修改单单条卡片渲染（样式变更与就地评论共用 CommentEntryCard 骨架）。
 */
export function ChangeItemRow(/** @type {any} */ {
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
  const setReplyText = (/** @type {any} */ text) => (isStyle ? editStyleReply(item, text) : setLocalText(text));
  const [saving, setSaving] = useState(false);

  const isInFlight = item.status === CHANGE_STATUS.NOTIFIED || item.status === CHANGE_STATUS.ACKED;
  const verifiable = canVerifyItem(item);
  const canReply = canReplyToItem(item);
  const comment = item.kind === 'comment';

  async function submitReply(/** @type {any} */ trimmed) {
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
  const isHistory = item.status === CHANGE_STATUS.VERIFIED || Boolean(item.legacyResolved);

  const completeAction = canComplete ? (
    <IconButton
      size="sm"
      variant="ghost"
      label="标记已完结"
      tooltip="标记已完结"
      data-change-item-complete={item.id}
      icon={<Glyph name="Check" size={14} />}
      onClick={(/** @type {any} */ event) => {
        event.stopPropagation();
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
      onClick={(/** @type {any} */ event) => {
        event.stopPropagation();
        void onMarkHandled(item.id);
      }}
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
  const timeIso = item.updatedAt || item.createdAt || '';
  const shortTarget = formatShortElementName(elementLabel || item.elementText || '');

  const body = comment ? (
    <>
      <Text type="body" className="change-sheet-comment-text">
        {item.text || '（无文字评论）'}
      </Text>
      {item.replies?.length > 0 && (
        <Text type="caption" color="secondary" maxLines={2}>
          补充：{item.replies[item.replies.length - 1].text}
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
      {resolveVisiblePromptText(item, '（无文字内容）')}
    </Text>
  );

  const footer = (
    <>
      {item.status === CHANGE_STATUS.REPLIED && !isHistory && (
        <Text type="caption" role="status" color="secondary" maxLines={3} className="comment-entry-body" data-testid="agent-replied-summary">
          {`AI 已回复，待你验收${item.agentSummary ? `：${item.agentSummary}` : ''}`}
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
