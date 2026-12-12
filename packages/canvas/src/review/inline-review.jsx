import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, DropdownMenu, HStack, IconButton, Text, VStack } from '../ui/controls';
import { MotionList, Presence } from '../ui/motion';
import { PanelAlertDialog } from '../ui';
import { AnnotationInput, handleCommentTextareaKeyDown } from './annotation-input';
import { formatAnnotationTime, relativeAnnotationTime } from './annotation-time.mjs';
import { resolveAuthorIdentity } from './review-author.mjs';
import { ReviewAuthorPopover, ReviewAvatar } from './review-author-popover';
import { attachmentAccept, attachmentsOf, AttachmentChips, AttachmentDialog } from './review-attachments';
import {
  CARD_WIDTH,
  COMPOSER_MIN_HEIGHT,
  COMPOSER_WIDTH,
  PIN_SIZE,
  computeInlineSurfacePosition,
  resolveDensePinLayouts,
} from './review-geometry.mjs';
import './review-inline.css';

const emptyList = [];
const repliesOf = note => (Array.isArray(note?.['x-replies'])
  ? note['x-replies'].filter(reply => typeof reply?.id === 'string' && typeof reply.text === 'string')
  : emptyList);

/**
 * 评论工具激活时跟随指针的头像提示，固定屏幕尺寸且不遮挡落点本身。
 */
export function CommentPointerAvatar({ visible, point, authorProfile }) {
  if (!visible || !point || !Number.isFinite(point.x) || !Number.isFinite(point.y)) return null;
  const author = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);
  return <div className="canvas-comment-pointer-avatar" aria-hidden="true"
    data-testid="comment-pointer-avatar"
    style={{ left: point.x + 'px', top: point.y + 'px' }}>
    <ReviewAvatar name={author.name} avatar={author.avatar} src={author.src} size={22} />
  </div>;
}

function PinHoverPreview({ item, x, y, bounds, authorProfile }) {
  if (!item) return null;
  const identity = resolveAuthorIdentity(item, authorProfile);
  const time = relativeAnnotationTime(item.createdAt) || formatAnnotationTime(item.createdAt);
  const pos = computeInlineSurfacePosition({
    point: { x, y },
    bounds,
    surfaceWidth: 260,
    surfaceHeight: 56,
    gap: 10,
  });
  return <div className="ui-panel canvas-screen-pin-hover-preview" role="tooltip"
    data-testid="inline-pin-hover-preview"
    style={{ left: pos.left + 'px', top: pos.top + 'px' }}>
    <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={22} />
    <VStack gap={0}>
      <HStack gap={0.5} align="center">
        <Text size="sm" weight="semibold">{identity.name}</Text>
        {time && <Text type="caption" color="secondary">{time}</Text>}
      </HStack>
      <Text size="sm" maxLines={2}>{item.text}</Text>
    </VStack>
  </div>;
}

/**
 * 圆形头像标记层（约 28px，无蓝色水滴，密集气泡自动避让，悬停可预览）。
 * 已由用户人工确认 verified 的条目收起；旧 status==='resolved' 除非显式 verified 否则仍可独立保留/不擅自等同验收。
 */
export function InlinePinLayer({
  pins = emptyList,
  itemsById,
  activeId = null,
  hoveredId = null,
  rowHighlight,
  draft = null,
  draftPoint = null,
  parked = emptyList,
  bounds,
  zoom = 1,
  authorProfile,
  onOpen,
  onHoverChange,
  onZoomCluster,
  onResumeDraft,
}) {
  const layouts = useMemo(
    // 来源删除比下一帧的投影更新更早，先剔除失效坐标，让 MotionList 保留上一帧头像退场。
    () => resolveDensePinLayouts(pins.filter(pin => itemsById.has(pin.id)), { pinSize: PIN_SIZE, zoom, activeId }),
    [pins, itemsById, zoom, activeId],
  );
  const hoveredLayout = hoveredId
    ? layouts.find(layout => layout.type === 'pin' && layout.lead?.id === hoveredId)
    : null;
  const hoveredItem = hoveredLayout ? itemsById?.get(hoveredId) : null;
  const currentIdentity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);

  return <div className="canvas-pin-layer" data-canvas-controls="" aria-label="画板评论头像标记">
    <MotionList items={layouts} itemKey={layout => layout.key} motion="pin"
      canExit={key => key.split(',').some(id => !itemsById.has(id))} renderItem={layout => {
      if (layout.type === 'cluster') {
        return <button key={layout.key} type="button" className="canvas-screen-pin canvas-screen-pin-avatar"
          data-cluster="true"
          aria-label={layout.items.length + ' 条评论，放大查看'}
          style={{ left: layout.displayX + 'px', top: layout.displayY + 'px' }}
          onClick={() => onZoomCluster?.({ x: layout.x, y: layout.y })}>
          <Text size="sm" weight="semibold">{layout.items.length}</Text>
        </button>;
      }
      const pin = layout.lead;
      const item = itemsById?.get(pin.id);
      if (!item) return null;
      const identity = resolveAuthorIdentity(item, authorProfile);
      const selected = activeId === pin.id;
      return <button key={layout.key} type="button" className="canvas-screen-pin canvas-screen-pin-avatar"
        data-annotation-pin-id={pin.id} data-testid="inline-screen-pin"
        data-nudge={rowHighlight === pin.id || undefined}
        data-selected={selected || undefined}
        data-avoided={layout.avoided || undefined}
        aria-label={'查看 ' + identity.name + ' 的评论'}
        aria-pressed={selected}
        style={{ left: layout.displayX + 'px', top: layout.displayY + 'px' }}
        onPointerEnter={() => onHoverChange?.(pin.id)}
        onPointerLeave={() => onHoverChange?.(prev => (prev === pin.id ? null : prev))}
        onFocus={() => onHoverChange?.(pin.id)}
        onBlur={() => onHoverChange?.(prev => (prev === pin.id ? null : prev))}
        onClick={event => {
          event.stopPropagation();
          onOpen?.(item);
        }}>
        <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />
      </button>;
    }} />

    {draft?.type === 'add' && draftPoint && (
      <span className="canvas-screen-pin canvas-screen-pin-avatar" role="img"
        aria-label="当前落点" data-testid="inline-draft-pin" data-selected="true"
        style={{ left: draftPoint.x + 'px', top: draftPoint.y + 'px' }}>
        <ReviewAvatar name={currentIdentity.name} avatar={currentIdentity.avatar} src={currentIdentity.src} size={PIN_SIZE - 4} />
      </span>
    )}

    {parked.map(entry => (
      <button key={entry.id} type="button" className="canvas-screen-pin canvas-screen-pin-avatar"
        aria-label="恢复未发送评论" data-testid="inline-parked-pin"
        style={{ left: entry.x + 'px', top: entry.y + 'px' }}
        onClick={event => { event.stopPropagation(); onResumeDraft?.(entry); }}>
        <ReviewAvatar name={currentIdentity.name} avatar={currentIdentity.avatar} src={currentIdentity.src} size={PIN_SIZE - 4} />
      </button>
    ))}

    {hoveredItem && hoveredLayout && hoveredId !== activeId && (
      <PinHoverPreview item={hoveredItem} x={hoveredLayout.displayX} y={hoveredLayout.displayY}
        bounds={bounds} authorProfile={authorProfile} />
    )}
  </div>;
}

/**
 * 轻量磨砂圆角就地输入条（~320×44px，去掉「新建标注」标题、关闭栏与蓝色水滴）：
 * - 自动聚焦、多行自适应、固定屏幕尺寸；
 * - 空白禁止发送，Enter 提交，Shift+Enter 换行，中文输入选词不误发。
 */
export function InlineCommentComposer({
  text = '',
  pending = false,
  error = '',
  authorProfile,
  onChangeText,
  onSubmit,
  onDismiss,
  onChangeAuthorName,
  onSelectAuthorPreset,
  onUploadAuthorAvatar,
  onResetAuthorAvatar,
  placeholder = '添加评论…',
}) {
  const trimmed = String(text ?? '').trim();
  const canSubmit = Boolean(trimmed) && trimmed.length <= 2000 && !pending;

  function handleSubmit(event) {
    event?.preventDefault?.();
    if (!canSubmit) return;
    onSubmit?.(trimmed);
  }

  return <form className="ui-glass canvas-inline-composer" data-testid="inline-comment-composer"
    onSubmit={handleSubmit}
    onClick={event => event.stopPropagation()}
    onKeyDown={event => handleCommentTextareaKeyDown(event, {
      canSubmit,
      onSubmit: handleSubmit,
      onDismiss,
    })}>
    {onChangeAuthorName && <ReviewAuthorPopover profile={authorProfile}
      onChangeName={onChangeAuthorName} onSelectPreset={onSelectAuthorPreset}
      onUploadFile={onUploadAuthorAvatar} onResetAvatar={onResetAuthorAvatar}
      placement="below" alignment="start" triggerLabel="设置评论头像与昵称" />}
    <div className="canvas-inline-composer-field">
      <AnnotationInput label="评论内容" placeholder={placeholder} value={text}
        hasAutoFocus isDisabled={pending} onChange={value => onChangeText?.(value)} />
    </div>
    <div className="canvas-inline-composer-actions">
      <IconButton size="sm" variant="primary" type="submit" label="发送评论" tooltip="发送评论"
        icon={<Glyph name="ArrowUp" />} isLoading={pending} isDisabled={!canSubmit} />
    </div>
    {error && <Text type="caption" role="status" className="review-author-error">{error}</Text>}
  </form>;
}

function CommentActionMenu({ onEdit, onDelete, disabled }) {
  const items = [
    { id: 'edit', label: '编辑', icon: <Glyph name="Pencil" />, onClick: () => onEdit?.() },
    { id: 'delete', label: '删除', icon: <Glyph name="Trash2" />, variant: 'destructive', onClick: () => onDelete?.() },
  ];
  return <DropdownMenu placement="below" alignment="end" presentation="popover"
    renderTrigger={trigger => <IconButton {...trigger} size="sm" variant="ghost"
      label="更多操作" isDisabled={disabled} icon={<Glyph name="Ellipsis" />} />}
    items={items} />;
}

/**
 * 提交后原地展开的讨论卡片：
 * 展示头像、姓名、时间、原文、附件、连续回复、编辑/删除、以及可选「✓ 标记已验证」。
 */
export function InlineCommentBubble({
  note,
  authorProfile,
  editingDraft = null,
  replyDraft = { text: '', attachments: [], waiting: 0, error: '' },
  pending = false,
  message = '',
  drifted = false,
  canVerify = false,
  onChangeEditText,
  onSaveEdit,
  onCancelEdit,
  onStartEdit,
  onRequestDelete,
  onChangeReplyText,
  onEnqueueReplyFiles,
  onRemoveReplyAttachment,
  onSendReply,
  onMarkVerified,
  onResolve,
  onDismiss,
}) {
  const [previewAttachment, setPreviewAttachment] = useState(null);
  const fileInputRef = useRef(null);
  if (!note) return null;

  const mainIdentity = resolveAuthorIdentity(note, authorProfile);
  const mainAttachments = attachmentsOf(note);
  const replies = repliesOf(note);
  const editingMain = editingDraft?.type === 'edit' && !editingDraft.replyId;
  const replyText = replyDraft?.text ?? '';
  const replyAttachments = replyDraft?.attachments ?? emptyList;
  const canSendReply = !pending && !replyDraft?.waiting
    && (Boolean(replyText.trim()) || replyAttachments.length > 0) && replyText.length <= 2000;
  const isVerified = note.verificationStatus === 'verified' || note['x-verified'] === true;

  function submitEdit(event) {
    event?.preventDefault?.();
    const trimmed = String(editingDraft?.text ?? '').trim();
    if ((!trimmed && !attachmentsOf(replies.find(reply => reply.id === editingDraft?.replyId)).length)
      || trimmed.length > 2000 || pending) return;
    onSaveEdit?.(trimmed);
  }

  function submitReply(event) {
    event?.preventDefault?.();
    if (!canSendReply) return;
    onSendReply?.();
  }

  return <section className="ui-panel canvas-inline-card" role="dialog" aria-modal="false"
    aria-label={'评论讨论 · ' + mainIdentity.name}
    data-testid="inline-comment-bubble"
    onClick={event => event.stopPropagation()}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !editingDraft && !previewAttachment &&
        !event.target.closest('dialog, [popover]')) {
        event.preventDefault();
        event.stopPropagation();
        onDismiss?.();
      }
    }}>
    <header className="canvas-inline-card-header">
      <ReviewAvatar name={mainIdentity.name} avatar={mainIdentity.avatar} src={mainIdentity.src} size={24} />
      <div className="canvas-inline-card-meta">
        <Text size="sm" weight="semibold">{mainIdentity.name}</Text>
        <Text type="caption" color="secondary" title={formatAnnotationTime(note.createdAt)}>
          {relativeAnnotationTime(note.createdAt)}
        </Text>
      </div>
      <CommentActionMenu disabled={pending}
        onEdit={() => onStartEdit?.(note, null)}
        onDelete={() => onRequestDelete?.(note, null)} />
      {onResolve && <IconButton size="sm" variant="ghost" label="标记已处理" tooltip="标记已处理"
        data-annotation-status-action="标记已处理" isDisabled={pending}
        icon={<Glyph name="Check" />} onClick={() => onResolve(note.id)} />}
      {canVerify && !isVerified && (
        <Button size="sm" variant="secondary" label="标记已验证"
          icon={<Glyph name="Check" />} isDisabled={pending}
          onClick={() => onMarkVerified?.(note)} />
      )}
      <IconButton size="sm" variant="ghost" label="收起讨论" icon={<Glyph name="X" />} onClick={onDismiss} />
    </header>

    <div className="canvas-inline-card-body">
      {editingMain ? (
        <form className="canvas-comment-composer annotation-edit-form"
          onSubmit={submitEdit}
          onKeyDown={event => handleCommentTextareaKeyDown(event, {
            canSubmit: Boolean(String(editingDraft?.text ?? '').trim()) && !pending,
            onSubmit: submitEdit,
            onDismiss: onCancelEdit,
          })}>
          <HStack gap={1} align="end">
            <div className="canvas-inline-composer-field">
              <AnnotationInput label="编辑评论内容" value={editingDraft.text} hasAutoFocus
                isDisabled={pending} onChange={value => onChangeEditText?.(value)} />
            </div>
            <IconButton size="sm" variant="primary" type="submit" label="保存修改"
              icon={<Glyph name="ArrowUp" />} isDisabled={!String(editingDraft?.text ?? '').trim() || pending} />
          </HStack>
        </form>
      ) : (
        <Text type="body" className="canvas-annotation-message">{note.text}</Text>
      )}
      <AttachmentChips attachments={mainAttachments} onPreview={setPreviewAttachment} />
      {drifted && (
        <Text type="caption" color="secondary">页面路由或尺寸已变化，标注位置可能有偏移。</Text>
      )}
    </div>

    {replies.length > 0 && (
      <div className="canvas-inline-reply-list">
        {replies.map(reply => {
          const replyIdentity = resolveAuthorIdentity(reply, authorProfile);
          const itemAttachments = attachmentsOf(reply);
          const editingReply = editingDraft?.type === 'edit' && editingDraft.replyId === reply.id;
          return <VStack key={reply.id} gap={0.5} data-reply-id={reply.id}>
            <div className="canvas-inline-card-header">
              <ReviewAvatar name={replyIdentity.name} avatar={replyIdentity.avatar} src={replyIdentity.src} size={20} />
              <div className="canvas-inline-card-meta">
                <Text size="sm" weight="semibold">{replyIdentity.name}</Text>
                <Text type="caption" color="secondary" title={formatAnnotationTime(reply.createdAt)}>
                  {relativeAnnotationTime(reply.createdAt)}
                </Text>
              </div>
              <CommentActionMenu disabled={pending}
                onEdit={() => onStartEdit?.(note, reply)}
                onDelete={() => onRequestDelete?.(note, reply)} />
            </div>
            <div className="canvas-inline-card-body">
              {editingReply ? (
                <form className="canvas-comment-composer annotation-edit-form"
                  onSubmit={submitEdit}
                  onKeyDown={event => handleCommentTextareaKeyDown(event, {
                    canSubmit: (Boolean(String(editingDraft?.text ?? '').trim()) || itemAttachments.length > 0) && !pending,
                    onSubmit: submitEdit,
                    onDismiss: onCancelEdit,
                  })}>
                  <HStack gap={1} align="end">
                    <div className="canvas-inline-composer-field">
                      <AnnotationInput label="编辑回复内容" value={editingDraft.text} hasAutoFocus
                        isDisabled={pending} onChange={value => onChangeEditText?.(value)} />
                    </div>
                    <IconButton size="sm" variant="primary" type="submit" label="保存回复"
                      icon={<Glyph name="ArrowUp" />} isDisabled={!String(editingDraft?.text ?? '').trim() && !itemAttachments.length} />
                  </HStack>
                </form>
              ) : (
                reply.text && <Text type="body" className="canvas-annotation-message">{reply.text}</Text>
              )}
              <AttachmentChips attachments={itemAttachments} onPreview={setPreviewAttachment} />
            </div>
          </VStack>;
        })}
      </div>
    )}

    <AttachmentChips attachments={replyAttachments} onPreview={setPreviewAttachment}
      disabled={pending} onRemove={id => onRemoveReplyAttachment?.(note.id, id)} />
    <form className="ui-pill canvas-inline-reply-bar" data-testid="inline-reply-form"
      onSubmit={submitReply}
      onKeyDown={event => handleCommentTextareaKeyDown(event, {
        canSubmit: canSendReply,
        onSubmit: submitReply,
        onDismiss,
      })}>
      <ReviewAvatar name={authorProfile?.name} avatar={authorProfile?.avatar} size={20} />
      <div className="canvas-inline-composer-field">
        <AnnotationInput label="回复内容"
          placeholder={replies.length ? '继续回复…' : '回复…'}
          value={replyText} isDisabled={pending}
          onChange={value => onChangeReplyText?.(note.id, value)}
          onPaste={event => {
            const images = [...(event.clipboardData?.files ?? [])]
              .filter(file => ['image/png', 'image/jpeg'].includes(file.type));
            if (images.length) {
              event.preventDefault();
              onEnqueueReplyFiles?.(note.id, images);
            }
          }} />
      </div>
      {onEnqueueReplyFiles && <>
        <input ref={fileInputRef} type="file" accept={attachmentAccept} multiple hidden
          onChange={event => {
            const files = [...(event.target.files ?? [])];
            event.target.value = '';
            if (files.length) onEnqueueReplyFiles(note.id, files);
          }} />
        <IconButton size="sm" variant="ghost" label="添加附件" tooltip="添加附件"
          icon={<Glyph name="Paperclip" />} isDisabled={pending}
          onClick={() => fileInputRef.current?.click()} />
      </>}
      <IconButton size="sm" variant="primary" type="submit" label="发送回复" tooltip="发送回复"
        icon={<Glyph name="ArrowUp" />} isLoading={pending || Boolean(replyDraft?.waiting)}
        isDisabled={!canSendReply} />
    </form>

    {(replyDraft?.error || message) && (
      <Text type="caption" role="status">{replyDraft?.error || message}</Text>
    )}
    <AttachmentDialog attachment={previewAttachment} onClose={() => setPreviewAttachment(null)} />
  </section>;
}

/**
 * 独立于工作区侧栏的画布就地评论层。
 */
export function InlineReviewOverlay({
  visible = true,
  hoveredId, onHoverChange, rowHighlight, onOpenHistory,
  showPassivePins = true,
  commentMode = false,
  pointer = null,
  pins = emptyList,
  itemsById,
  activeNote = null,
  activePoint = null,
  draft = null,
  draftPoint = null,
  parked = emptyList,
  bounds,
  targetRect = null,
  zoom = 1,
  authorProfile,
  replyDraft,
  pending = false,
  message = '',
  drifted = false,
  canVerify = false,
  removeTarget = null,
  onOpen,
  onResumeDraft,
  onZoomCluster,
  onChangeDraftText,
  onSubmitDraft,
  onStartEdit,
  onSaveEdit,
  onCancelEdit,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
  onChangeReplyText,
  onEnqueueReplyFiles,
  onRemoveReplyAttachment,
  onSendReply,
  onMarkVerified,
  onResolve,
  onDismiss,
  onChangeAuthorName,
  onSelectAuthorPreset,
  onUploadAuthorAvatar,
  onResetAuthorAvatar,
}) {

  const surfacePoint = draft?.type === 'add' ? draftPoint : activePoint;
  const isAdding = draft?.type === 'add' && Boolean(draftPoint);
  const isViewing = !isAdding && Boolean(activeNote && activePoint);
  const surfaceRef = useRef(null);
  const [height, setHeight] = useState(0);
  useLayoutEffect(() => {
    const surface = surfaceRef.current;
    if (!surface || !visible || (!isAdding && !isViewing)) return;
    // 多行输入、连续回复与附件都能改变实际高度，跟随内容重新选择可见的一侧。
    const observer = new ResizeObserver(() => setHeight(surface.offsetHeight));
    observer.observe(surface);
    return () => observer.disconnect();
  }, [visible, isAdding, isViewing]);
  const surfacePos = useMemo(() => {
    if (!surfacePoint) return null;
    return computeInlineSurfacePosition({
      point: surfacePoint,
      bounds,
      surfaceWidth: isAdding ? COMPOSER_WIDTH : CARD_WIDTH,
      surfaceHeight: height || (isAdding ? COMPOSER_MIN_HEIGHT : 220),
      targetRect,
    });
  }, [surfacePoint, bounds, isAdding, targetRect, height]);

  if (!visible) return null;

  const visiblePins = showPassivePins
    ? pins
    : (activeNote ? pins.filter(pin => pin.id === activeNote.id) : emptyList);
  const visibleParked = showPassivePins ? parked : emptyList;

  return <div className="canvas-inline-stage" data-testid="inline-review-stage">
    {(showPassivePins || visiblePins.length > 0 || isAdding) && (
      <InlinePinLayer pins={visiblePins} itemsById={itemsById} activeId={activeNote?.id ?? null}
        hoveredId={hoveredId} draft={draft} draftPoint={draftPoint} parked={visibleParked}
        bounds={bounds} zoom={zoom} authorProfile={authorProfile}
        onOpen={onOpen} onHoverChange={onHoverChange} rowHighlight={rowHighlight} onZoomCluster={onZoomCluster}
        onResumeDraft={onResumeDraft} />
    )}

    {commentMode && !isAdding && !isViewing && onChangeAuthorName && (
      <div className="canvas-inline-author-chip ui-pill ui-glass" data-testid="comment-author-chip"
        onClick={event => event.stopPropagation()}>
        <ReviewAuthorPopover profile={authorProfile}
          onChangeName={onChangeAuthorName} onSelectPreset={onSelectAuthorPreset}
          onUploadFile={onUploadAuthorAvatar} onResetAvatar={onResetAuthorAvatar}
          showNameInTrigger placement="below" alignment="end" triggerLabel="设置评论头像与昵称" />
        {onOpenHistory && <Button size="sm" variant="ghost" label="查看历史" onClick={onOpenHistory} />}
      </div>
    )}

    <CommentPointerAvatar visible={commentMode && !isAdding && !isViewing && !hoveredId}
      point={pointer} authorProfile={authorProfile} />

    <Presence show={Boolean(surfacePos && (isAdding || isViewing))} motion="anchor" className="ui-annotation-presence">
      {surfacePos && (isAdding || isViewing) && (
        <div ref={surfaceRef} className="canvas-inline-surface"
          data-placement={surfacePos.placement}
          style={{
            left: surfacePos.left + 'px',
            top: surfacePos.top + 'px',
            width: surfacePos.width + 'px',
            maxHeight: surfacePos.maxHeight + 'px',
          }}>
          {isAdding ? (
            <InlineCommentComposer text={draft.text} pending={pending} error={message}
              authorProfile={authorProfile} onChangeText={onChangeDraftText}
              onSubmit={onSubmitDraft} onDismiss={onDismiss}
              onChangeAuthorName={onChangeAuthorName} onSelectAuthorPreset={onSelectAuthorPreset}
              onUploadAuthorAvatar={onUploadAuthorAvatar} onResetAuthorAvatar={onResetAuthorAvatar} />
          ) : (
            <InlineCommentBubble note={activeNote} authorProfile={authorProfile}
              editingDraft={draft} replyDraft={replyDraft} pending={pending}
              message={message} drifted={drifted} canVerify={canVerify}
              onChangeEditText={onChangeDraftText} onSaveEdit={onSaveEdit} onCancelEdit={onCancelEdit}
              onStartEdit={onStartEdit} onRequestDelete={onRequestDelete}
              onChangeReplyText={onChangeReplyText} onEnqueueReplyFiles={onEnqueueReplyFiles}
              onRemoveReplyAttachment={onRemoveReplyAttachment} onSendReply={onSendReply}
              onMarkVerified={onMarkVerified} onResolve={onResolve} onDismiss={onDismiss} />
          )}
        </div>
      )}

    </Presence>

    {removeTarget && (
      <PanelAlertDialog isOpen onOpenChange={open => { if (!open) onCancelDelete?.(); }}
        title={removeTarget.replyId ? '删除回复？' : '删除评论？'}
        description={removeTarget.replyId ? '这条回复将被删除。' : '这条评论及其全部回复将被删除。'}
        actionLabel="删除" isActionLoading={pending} onAction={onConfirmDelete} />
    )}
  </div>;
}
