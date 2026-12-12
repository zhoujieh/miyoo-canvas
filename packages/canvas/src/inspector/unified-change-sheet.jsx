import React, { useMemo, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, Code, HStack, IconButton, Text, TextInput, VStack } from '../ui/controls';
import { PanelHeader, PanelShell, Pill } from '../ui';
import { resolveAuthorIdentity } from '../review/review-author.mjs';
import { ReviewAvatar } from '../review/review-author-popover';
import { relativeAnnotationTime } from '../review/annotation-time.mjs';
import {
  CHANGE_STATUS,
  DELIVERY_PHASE,
  deriveSheetSummary,
  describeChangeKind,
  groupChangeItems,
} from './change-sheet-model.mjs';
import './unified-change-sheet.css';

const STATUS_LABELS = Object.freeze({
  [CHANGE_STATUS.PENDING]: '待发送',
  [CHANGE_STATUS.NOTIFIED]: '待接单',
  [CHANGE_STATUS.ACKED]: '处理中',
  [CHANGE_STATUS.DONE]: '待验证',
  [CHANGE_STATUS.VERIFIED]: '已验证',
});

/**
 * 左下角「N 项修改」独立入口胶囊：
 * - 与「服务已连接」分离，为零时自动消失；
 * - 点击切换上方非模态修改单浮层显隐。
 */
export function ChangeSheetTriggerPill({ count, open = false, onToggle }) {
  if (!(count > 0)) return null;
  return <Pill as="button" type="button" className="workspace-pill change-sheet-trigger"
    data-testid="change-sheet-trigger"
    aria-expanded={open}
    aria-controls="unified-change-sheet-popover"
    onClick={onToggle}>
    <span className="change-sheet-trigger-count">{count} 项修改</span>
    <Glyph name={open ? 'ChevronDown' : 'ChevronRight'} size={14} />
  </Pill>;
}

function StyleSummary({ item }) {
  return <VStack gap={0}>
    <Text size="sm" weight="medium">{item.label || item.prop}</Text>
    <HStack gap={0.5} align="center" wrap="wrap">
      <Code>{item.before || '—'}</Code>
      <Text type="caption" color="secondary">→</Text>
      <Code>{item.after || '—'}</Code>
      {item.token?.reference && <Text type="caption" color="secondary">· {item.token.reference}</Text>}
    </HStack>
    {item.note && <Text type="caption" color="secondary">{item.note}</Text>}
  </VStack>;
}

function CommentSummary({ item, authorProfile }) {
  const identity = resolveAuthorIdentity({
    author: item.author,
    'x-author-avatar': item.authorAvatar,
  }, authorProfile);
  const replyCount = item.replies?.length ?? 0;
  const attachmentCount = (item.attachments?.length ?? 0)
    + (item.replies ?? []).reduce((sum, reply) => sum + (reply['x-attachments']?.length ?? 0), 0);
  const latestReply = replyCount > 0 ? item.replies[replyCount - 1] : null;

  return <VStack gap={0.5}>
    <HStack gap={0.5} align="center">
      <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={18} />
      <Text size="sm" weight="semibold">{identity.name}</Text>
      {item.createdAt && (
        <Text type="caption" color="secondary">{relativeAnnotationTime(item.createdAt)}</Text>
      )}
      {attachmentCount > 0 && (
        <Text type="caption" color="secondary">
          <Glyph name="Paperclip" size={12} /> {attachmentCount}
        </Text>
      )}
    </HStack>
    <Text size="sm" maxLines={2}>{item.text}</Text>
    {latestReply && (
      <Text type="caption" color="secondary" maxLines={1}>
        回复（{replyCount}）：{latestReply.text}
      </Text>
    )}
  </VStack>;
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
  canVerify,
  authorProfile,
  missingTarget,
  onLocate,
  onVerify,
  onAddReply,
  onRestoreLegacy,
}) {
  const [replyOpen, setReplyOpen] = useState(false);
  const [replyText, setReplyText] = useState('');
  const descriptor = describeChangeKind(item.kind, item.kindLabel);
  const verified = item.status === CHANGE_STATUS.VERIFIED;
  const legacyResolved = Boolean(item.legacyResolved) && !verified;
  const statusLabel = legacyResolved ? '旧已处理（待确认）' : (STATUS_LABELS[item.status] ?? '待发送');

  function submitReply(event) {
    event?.preventDefault?.();
    const trimmed = replyText.trim();
    if (!trimmed) return;
    onAddReply?.(item.id, trimmed);
    setReplyText('');
    setReplyOpen(false);
  }

  return <div className="change-sheet-row" data-change-item-id={item.id}
    data-selected={selected || undefined}
    data-verified={verified || undefined}>
    <button type="button" className="change-sheet-row-button"
      onClick={() => onLocate?.(item)}
      aria-current={selected || undefined}>
      <span className="ui-pill change-sheet-kind-badge" data-kind={item.kind}>
        {descriptor.badgeLabel}
      </span>
      <div className="change-sheet-row-body">
        {item.kind === 'style' ? <StyleSummary item={item} />
          : item.kind === 'comment' ? <CommentSummary item={item} authorProfile={authorProfile} />
            : <GenericSummary item={item} />}
      </div>
      <Text type="caption" color="secondary">{statusLabel}</Text>
    </button>

    {missingTarget && (
      <Text type="caption" role="status" className="change-sheet-status-error">
        当前页面未找到目标元素，已保留原条目
      </Text>
    )}

    {!verified && !legacyResolved && (canVerify || item.status === CHANGE_STATUS.DONE) && (
      <div className="change-sheet-row-actions">
        <Button size="sm" variant="secondary" label="标记已验证"
          icon={<Glyph name="Check" />} onClick={() => onVerify?.(item.id)} />
        <Button size="sm" variant="ghost" label={replyOpen ? '收起评论' : '评论'}
          onClick={() => setReplyOpen(prev => !prev)} />
      </div>
    )}

    {legacyResolved && (
      <div className="change-sheet-row-actions">
        <Button size="sm" variant="secondary" label="转为待改"
          onClick={() => onRestoreLegacy?.(item.id)} />
        <Button size="sm" variant="ghost" label="标记已验证"
          onClick={() => onVerify?.(item.id)} />
      </div>
    )}

    {replyOpen && !verified && (
      <form className="change-sheet-reply-box" onSubmit={submitReply}>
        <TextInput size="sm" label="补充修改意见" isLabelHidden width="100%"
          placeholder="补充具体返修要求…" value={replyText} onChange={setReplyText} />
        <IconButton size="sm" variant="primary" type="submit" label="保存评论"
          icon={<Glyph name="ArrowUp" />} isDisabled={!replyText.trim()} />
      </form>
    )}
  </div>;
}

/**
 * 唯一非模态修改单浮层（约 320px 宽，可由左下角胶囊开关，验收期间支持保持展开）。
 */
export function UnifiedChangeSheet({
  state,
  open = false,
  authorProfile,
  missingTargetIds = null,
  onClose,
  onLocateItem,
  onNotifyAgent,
  onRefreshCurrentPage,
  onVerifyItem,
  onAddFollowUpReply,
  onRestoreLegacyItem,
}) {
  const summary = useMemo(() => deriveSheetSummary(state), [state]);
  const pages = useMemo(() => {
    const activeItems = state.items.filter(item => !item.legacyResolved || item.status === CHANGE_STATUS.VERIFIED);
    return groupChangeItems(activeItems);
  }, [state.items]);
  const legacyItems = useMemo(
    () => state.items.filter(item => item.legacyResolved && item.status !== CHANGE_STATUS.VERIFIED),
    [state.items],
  );

  if (!open) return null;

  const { delivery } = state;
  const hasError = delivery?.phase === DELIVERY_PHASE.ERROR && delivery?.message;

  function renderFooterAction() {
    switch (summary.primaryAction) {
      case 'notify_agent':
        return <Button size="sm" variant="primary" width="100%"
          label={hasError ? '重试通知 Agent 修改' : '通知 Agent 修改'}
          isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
          onClick={() => onNotifyAgent?.('initial')} />;
      case 'waiting_agent':
        return <Button size="sm" variant="secondary" width="100%"
          label={delivery.message || `${delivery.agentLabel || 'Agent'} 修改中…`}
          isDisabled />;
      case 'refresh_verify':
        return <Button size="sm" variant="primary" width="100%"
          label="刷新当前页并验收" icon={<Glyph name="RefreshCw" />}
          onClick={() => onRefreshCurrentPage?.()} />;
      case 'notify_rework':
        return <Button size="sm" variant="primary" width="100%"
          label="发送评论并通知 Agent 返修"
          isLoading={delivery.inFlight} isDisabled={delivery.inFlight}
          onClick={() => onNotifyAgent?.('rework')} />;
      case 'all_verified':
        return <Button size="sm" variant="secondary" width="100%"
          label="全部已验证，收起" icon={<Glyph name="Check" />}
          onClick={() => onClose?.()} />;
      default:
        return null;
    }
  }

  return <PanelShell id="unified-change-sheet-popover" className="change-sheet-popover"
    role="region" aria-label="修改单" data-testid="unified-change-sheet"
    header={<PanelHeader title="修改单"
      subtitle={summary.remaining > 0 ? `${summary.remaining} 项待办` : '已全部验证'}
      onClose={onClose} />}>
      <div className="change-sheet-scroll">
        {!pages.length && !legacyItems.length && (
          <Text size="sm" color="secondary">当前项目暂无待改项。</Text>
        )}

        {pages.map(page => (
          <VStack key={page.sceneId} gap={1}>
            <HStack gap={0.5} align="center" justify="between">
              <Text size="sm" weight="semibold">{page.sceneTitle}</Text>
              <Code color="secondary">{page.route}</Code>
            </HStack>
            {page.elements.map(element => (
              <div key={element.elementKey} className="change-sheet-element-group">
                <Text type="caption" color="secondary">
                  {element.elementText || '页面元素'} {element.selector ? `· ${element.selector}` : ''}
                </Text>
                {element.items.map(item => (
                  <ChangeItemRow key={item.id} item={item}
                    selected={state.selectedItemId === item.id}
                    canVerify={summary.canVerifyItems}
                    authorProfile={authorProfile}
                    missingTarget={Boolean(missingTargetIds?.has?.(item.id))}
                    onLocate={onLocateItem}
                    onVerify={onVerifyItem}
                    onAddReply={onAddFollowUpReply}
                    onRestoreLegacy={onRestoreLegacyItem} />
                ))}
              </div>
            ))}
          </VStack>
        ))}

        {legacyItems.length > 0 && (
          <VStack gap={0.5} className="change-sheet-element-group">
            <Text type="caption" color="secondary">历史已处理记录（{legacyItems.length} · 需人工确认）</Text>
            {legacyItems.map(item => (
              <ChangeItemRow key={item.id} item={item}
                selected={state.selectedItemId === item.id}
                canVerify={false}
                authorProfile={authorProfile}
                missingTarget={Boolean(missingTargetIds?.has?.(item.id))}
                onLocate={onLocateItem}
                onVerify={onVerifyItem}
                onAddReply={onAddFollowUpReply}
                onRestoreLegacy={onRestoreLegacyItem} />
            ))}
          </VStack>
        )}
      </div>

      <footer className="change-sheet-footer">
        {hasError && (
          <Text type="caption" role="status" className="change-sheet-status-error">{delivery.message}</Text>
        )}
        {!hasError && delivery?.message && summary.primaryAction !== 'waiting_agent' && (
          <Text type="caption" role="status" color="secondary">{delivery.message}</Text>
        )}
        {renderFooterAction()}
      </footer>
    </PanelShell>;
}
