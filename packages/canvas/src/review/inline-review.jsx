// @ts-check
import React, { useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { Glyph } from '../ui/icons';
import { DropdownMenu, IconButton, Text, VStack } from '../ui/controls';
import { AnimatePresence, ExpandingSurface, MOTION_EASE, MotionList, Presence, motion, useArrival, usePinLanding, usePointerMotion, useReducedMotion } from '../ui/motion';
import { PanelAlertDialog } from '../ui';
import { useEscapeDismiss, useHoverIntent } from '../ui/use-overlay-dismiss';
import { canVerifyItem } from '../inspector/change-sheet-model.mjs';
import { AnnotationInput, handleCommentTextareaKeyDown } from './annotation-input';
import { CommentComposerBar } from './comment-components';
import { formatAnnotationTime, relativeAnnotationTime } from './annotation-time.mjs';
import { resolveAuthorIdentity } from './review-author.mjs';
import { ReviewAvatar } from './review-author-popover';
import { attachmentAccept, attachmentsOf, AttachmentChips, AttachmentDialog } from './review-attachments';
import { VoiceAudioList, VoiceCardAuroraOverlay, VoiceComposerCapsule, VoiceOptimisticCard, VoiceRecordingPin, VoiceReplyBar } from './voice-comment-ui';
import {
  CARD_WIDTH,
  COMPOSER_MIN_HEIGHT,
  COMPOSER_WIDTH,
  PIN_SIZE,
  VOICE_COMPOSER_WIDTH,
  computeInlineSurfacePosition,
  hoverBridge,
  resolveDensePinLayouts,
} from './review-geometry.mjs';
import './review-inline.css';

const emptyList = /** @type {any[]} */ ([]);
const noopSubscribe = () => () => {};
const repliesOf = (/** @type {any} */ note) => (Array.isArray(note?.['x-replies'])
  ? note['x-replies'].filter(reply => typeof reply?.id === 'string' && typeof reply.text === 'string')
  : emptyList);

/**
 * 评论工具激活时跟随指针的头像提示，固定屏幕尺寸且不遮挡落点本身
 */
export function CommentPointerAvatar(/** @type {any} */ { visible, point, pointerStore = null, authorProfile }) {
  const storePoint = useSyncExternalStore(
    visible && pointerStore ? pointerStore.subscribe : noopSubscribe,
    () => (visible && pointerStore ? pointerStore.getState().pointer : null),
    () => null,
  );
  const effectivePoint = pointerStore ? storePoint : point;
  const shellRef = useRef(/** @type {any} */ (null)), lastPointRef = useRef(/** @type {any} */ (null)), reduced = Boolean(useReducedMotion());
  const active = Boolean(visible && effectivePoint && Number.isFinite(effectivePoint.x) && Number.isFinite(effectivePoint.y));
  if (active) lastPointRef.current = effectivePoint;
  const renderPoint = active ? effectivePoint : lastPointRef.current;
  usePointerMotion(shellRef, active ? effectivePoint : null, active);
  const author = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);
  const motionProps = reduced
    ? { initial: { opacity: 0 }, animate: { opacity: 1, transition: { duration: 0.06 } }, exit: { opacity: 0, transition: { duration: 0.06 } } }
    : { initial: { opacity: 0, scale: 0.76 }, animate: { opacity: 1, scale: 1, transition: { duration: 0.15, ease: MOTION_EASE.out } }, exit: { opacity: 0, scale: 0.82, transition: { duration: 0.11, ease: MOTION_EASE.in } } };
  return <AnimatePresence>{active && renderPoint && <div key="comment-pointer-avatar" className="canvas-screen-pin-pointer canvas-comment-pointer-avatar" aria-hidden="true" data-testid="comment-pointer-avatar" style={{ translate: `${renderPoint.x}px ${renderPoint.y}px` }}><motion.div className="canvas-comment-pointer-motion" {...motionProps}><div ref={shellRef} className="canvas-comment-pointer-shell"><ReviewAvatar name={author.name} avatar={author.avatar} src={author.src} size={PIN_SIZE - 4} /></div></motion.div></div>}</AnimatePresence>;
}

/**
 * 圆形头像标记层（约 34px，亮白光学隔离描边，密集气泡自动避让，悬停可预览）。
 * 已由用户人工确认 verified 的条目收起；旧 status==='resolved' 除非显式 verified 否则仍可独立保留/不擅自等同验收。
 */
export function InlinePinLayer(/** @type {any} */ {
  pins = emptyList,
  itemsById,
  changeItemsByAnnotationId: _changeItemsByAnnotationId = null,
  activeId = null,
  onPinLeave,
  rowHighlight,
  draft = null,
  draftPoint = null,
  parked = emptyList,
  zoom = 1,
  authorProfile,
  onOpen,
  onHoverChange,
  onZoomCluster,
  onResumeDraft,
  parkedDraftHandlers = null,
  voiceState = null,
  voicePoint = null,
  onExpandVoice = null,
}) {
  const layouts = useMemo(
    // 来源删除比下一帧的投影更新更早，先剔除失效坐标，让 MotionList 保留上一帧头像退场。
    () => resolveDensePinLayouts(pins.filter((/** @type {any} */ pin) => itemsById.has(pin.id)), { pinSize: PIN_SIZE, zoom, activeId }),
    [pins, itemsById, zoom, activeId],
  );
  const draftPin = useRef(/** @type {any} */ (null));
  usePinLanding(draftPin, draftPoint && draft?.id);
  const currentIdentity = resolveAuthorIdentity({ author: authorProfile?.name }, authorProfile);

  return <div className="canvas-pin-layer" data-canvas-controls="" aria-label="画板评论头像标记">
    <MotionList items={layouts} itemKey={(/** @type {any} */ layout) => layout.key} motion="pin"
      canExit={(/** @type {any} */ key) => key.split(',').some((/** @type {any} */ id) => !itemsById.has(id))} renderItem={(/** @type {any} */ layout) => {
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
        style={{
          left: layout.displayX + 'px',
          top: layout.displayY + 'px',
        }}
        onPointerEnter={event => { if (event.pointerType !== 'touch') onHoverChange?.(pin.id, layout); }}
        onPointerLeave={onPinLeave}
        onFocus={() => onHoverChange?.(pin.id, layout)}
        onBlur={onPinLeave}
        onClick={event => {
          event.stopPropagation();
          onOpen?.(item);
        }}>
        <ReviewAvatar name={identity.name} avatar={identity.avatar} src={identity.src} size={PIN_SIZE - 4} />
      </button>;
    }} />

    {draft?.type === 'add' && draftPoint && (
      <span className="canvas-screen-pin canvas-screen-pin-avatar" role="img"
        ref={draftPin} key={draft.id} data-draft-pin="" aria-label="当前落点" data-testid="inline-draft-pin" data-selected="true"
        style={{ translate: `${draftPoint.x}px ${draftPoint.y}px` }}>
        <ReviewAvatar name={currentIdentity.name} avatar={currentIdentity.avatar} src={currentIdentity.src} size={PIN_SIZE - 4} />
      </span>
    )}

    {voiceState?.phase && voiceState.phase !== 'idle' && voiceState.targetKind === 'new' && voicePoint && (
      <VoiceRecordingPin
        point={voicePoint}
        authorProfile={authorProfile}
        phase={voiceState.phase}
        expanded={voiceState.expanded}
        onExpand={onExpandVoice}
      />
    )}

    {parked.map((/** @type {any} */ entry) => {
      const isExpanded = parkedDraftHandlers?.expandedPinId === entry.id;
      const isMorphed = Boolean(isExpanded || (parkedDraftHandlers?.morphedPinId && parkedDraftHandlers.morphedPinId === entry.id));
      const pt = { x: entry.x + PIN_SIZE / 2, y: entry.y - PIN_SIZE / 2 };
      return <button key={entry.id} type="button" className="canvas-screen-pin canvas-screen-pin-avatar"
        aria-label="恢复未发送评论" data-testid="inline-parked-pin" data-pin-id={entry.id}
        data-pin-expanded={isExpanded ? 'true' : undefined} data-pin-morphed={isMorphed ? 'true' : undefined}
        style={{ left: entry.x + 'px', top: entry.y + 'px' }}
        onPointerEnter={event => { if (event.pointerType !== 'touch') parkedDraftHandlers?.onHover?.(entry, pt, event); }}
        onPointerLeave={event => parkedDraftHandlers?.onLeave?.(entry, event)}
        onPointerDown={event => { event.stopPropagation(); parkedDraftHandlers?.onPointerDown?.(entry, event); }}
        onClick={event => { event.stopPropagation(); if (parkedDraftHandlers?.onClick) parkedDraftHandlers.onClick(entry, pt, event); else onResumeDraft?.(entry); }}>
        <ReviewAvatar name={currentIdentity.name} avatar={currentIdentity.avatar} src={currentIdentity.src} size={PIN_SIZE - 4} />
      </button>;
    })}

  </div>;
}

/**
 * 轻量磨砂圆角就地输入条（~320×44px，去掉「新建标注」标题、关闭栏与蓝色水滴）：
 * - 自动聚焦、多行自适应、固定屏幕尺寸；
 * - 空白禁止发送；提供 onDirectSubmit 时 Enter 直接交给 Agent、Cmd/Ctrl+Enter 仅保存评论；Shift+Enter 换行，中文输入选词不误发。
 */
export const InlineCommentComposer = React.memo(function InlineCommentComposer(/** @type {any} */ {
  text = '',
  pending = false,
  error = '',
  hasWakeableAgent = true,
  canCreateSession = false,
  agents = emptyList,
  targetAgent = null,
  needsAgentPick = false,
  launchContext = null,
  onSelectTargetAgent = null,
  authorProfile: _authorProfile,
  onChangeText,
  onSubmit,
  onDirectSubmit,
  onDismiss,
  onChangeAuthorName: _onChangeAuthorName,
  onSelectAuthorPreset: _onSelectAuthorPreset,
  onUploadAuthorAvatar: _onUploadAuthorAvatar,
  onResetAuthorAvatar: _onResetAuthorAvatar,
  placeholder,
  defaultAuthorName: _defaultAuthorName = '我', voice = null, draftId = '', voiceAnchor = null, voiceSceneTabId = null, voiceVisible = false, onStartVoice = null, onMultilineChange = null,
}) {
  const inlineVoice = Boolean(voice?.inlineVoiceEnabled && draftId);
  return <CommentComposerBar
    className="canvas-inline-composer" testId="inline-comment-composer" animateShape={false}
    value={text} onChange={onChangeText} onMultilineChange={onMultilineChange} placeholder={placeholder} label="评论内容" hasAutoFocus pending={pending} error={error}
    hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession} agents={agents} targetAgent={targetAgent} needsAgentPick={needsAgentPick} launchContext={launchContext} onSelectTargetAgent={onSelectTargetAgent}
    voice={voice} captureIdPrefix={inlineVoice ? `comment:new:${draftId}:` : ''} voiceTargetKind="new" voiceAnchor={voiceAnchor} voiceSceneTabId={voiceSceneTabId} voiceVisible={voiceVisible} voiceLabel="语音评论" voiceTestId="inline-composer-voice-trigger"
    trailing={!inlineVoice && voiceVisible && onStartVoice ? (
      <IconButton size="sm" variant="ghost" label="语音评论" tooltip="语音评论" data-testid="inline-composer-voice-trigger" icon={<Glyph name="Mic" size={14} />} isDisabled={pending} onClick={onStartVoice} />
    ) : null}
    onSubmit={onSubmit} onDirectSubmit={onDirectSubmit} onDismiss={onDismiss} />;
});

function CommentActionMenu(/** @type {any} */ { onEdit, onDelete, disabled }) {
  const items = [
    { id: 'edit', label: '编辑', icon: <Glyph name="Pencil" />, onClick: () => onEdit?.() },
    { id: 'delete', label: '删除', icon: <Glyph name="Trash2" />, variant: 'destructive', onClick: () => onDelete?.() },
  ];
  return <DropdownMenu placement="below" alignment="end" presentation="popover"
    renderTrigger={trigger => <IconButton {...trigger} size="sm" variant="ghost"
      label="更多操作" isDisabled={disabled} icon={<Glyph name="Ellipsis" />} />}
    items={/** @type {any} */ (items)} />;
}

/**
 * 提交后原地展开的讨论卡片：
 * 展示头像、姓名、时间、原文、附件、连续回复、编辑/删除、以及可选「✓ 标记已验证」。
 */
export function InlineCommentBubble(/** @type {any} */ {
  note,
  changeItem = null,
  replying = false,
  onBeginReply,
  onInteract,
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
  onSendReplyDirect,
  hasWakeableAgent = true,
  canCreateSession = false,
  agents = emptyList,
  targetAgent = null,
  needsAgentPick = false,
  launchContext = null,
  onSelectTargetAgent = null,
  onMarkVerified,
  onCompleteComment,
  onMarkHandled,
  onResolve,
  onRecall,
  onDismiss,
  canWriteAnnotation = true,
  canManageAnnotation = true,
  canEditEntry = null,
  voice = null,
  onStartReplyVoice = null,
}) {
  const [previewAttachment, setPreviewAttachment] = useState(/** @type {any} */ (null));
  const fileInputRef = useRef(/** @type {any} */ (null));
  const body = useRef(/** @type {any} */ (null));
  const field = useRef(/** @type {any} */ (null));
  const list = useRef(/** @type {any} */ (null));
  const lastReply = repliesOf(note).at(-1)?.id;
  useArrival(body, note?.id, 'translateY(4px)');
  useArrival(field, replying && note?.id, 'translateY(6px)');
  useArrival(list, replying && lastReply, 'translateY(4px)', 'base', true);
  useLayoutEffect(() => {
    const node = list.current;
    if (node && replying) node.scrollTop = node.scrollHeight;
  }, [lastReply, replying]);
  if (!note) return null;

  const mainIdentity = resolveAuthorIdentity(note, authorProfile);
  const mainAttachments = attachmentsOf(note);
  const replies = repliesOf(note);
  const editingMain = editingDraft?.type === 'edit' && !editingDraft.replyId;
  const replyText = replyDraft?.text ?? '';
  const replyAttachments = replyDraft?.attachments ?? emptyList;
  const canSendReply = !pending && !replyDraft?.waiting
    && (Boolean(replyText.trim()) || replyAttachments.length > 0) && replyText.length <= 2000;
  const itemCanVerify = Boolean(canVerify || (changeItem && canVerifyItem(changeItem)));
  const awaitingVerify = Boolean(changeItem && canVerifyItem(changeItem));
  const isInFlight = changeItem?.status === 'notified' || changeItem?.status === 'acked';
  const isVerified = note.verificationStatus === 'verified'
    || note['x-verified'] === true
    || note.status === 'resolved'
    || changeItem?.status === 'verified'
    || Boolean(changeItem?.legacyResolved);
  const canComplete = canManageAnnotation && !isInFlight && !isVerified;
  const allowEdit = (/** @type {any} */ entry) => (typeof canEditEntry === 'function' ? Boolean(canEditEntry(entry)) : canWriteAnnotation);
  const canEditMain = allowEdit(note);

  function submitEdit(/** @type {any} */ event) {
    event?.preventDefault?.();
    const trimmed = String(editingDraft?.text ?? '').trim();
    if ((!trimmed && !attachmentsOf(replies.find(reply => reply.id === editingDraft?.replyId)).length)
      || trimmed.length > 2000 || pending) return;
    onSaveEdit?.(trimmed);
  }

  function submitReply(/** @type {any} */ finalText) {
    if (!canSendReply && !voice?.inlineVoiceEnabled) return;
    field.current?.querySelector('textarea')?.focus({ preventScroll: true });
    onSendReply?.(typeof finalText === 'string' ? finalText : undefined);
  }

  function submitReplyDirect(/** @type {any} */ finalText, /** @type {any} */ options) {
    if ((!canSendReply && !voice?.inlineVoiceEnabled) || !onSendReplyDirect) return;
    field.current?.querySelector('textarea')?.focus({ preventScroll: true });
    onSendReplyDirect?.(typeof finalText === 'string' ? finalText : options, typeof finalText === 'string' ? options : undefined);
  }

  return <section className="canvas-inline-card" ref={body} role="dialog" aria-modal="false"
    aria-label={'评论讨论 · ' + mainIdentity.name}
    data-testid="inline-comment-bubble"
    onPointerDown={event => {
      if (/** @type {HTMLElement} */ (event.target).closest('button[aria-label="更多操作"], .annotation-attachment')) onInteract?.();
    }}
    onClick={event => {
      event.stopPropagation();
      const target = /** @type {HTMLElement} */ (event.target);
      if (!canWriteAnnotation || replying || editingDraft || previewAttachment || !event.currentTarget.contains(target) ||
          target.closest('button, form, input, textarea, a, [role="menu"], dialog, [popover], .annotation-images') ||
          !window.getSelection()?.isCollapsed) return;
      onBeginReply?.();
    }}
    onKeyDown={event => {
      if (event.key === 'Escape' && !event.defaultPrevented && !editingDraft && !previewAttachment &&
        !/** @type {HTMLElement} */ (event.target).closest('dialog, [popover]')) {
        event.preventDefault();
        event.stopPropagation();
        onDismiss?.();
      }
    }}>
    <header className="canvas-inline-card-header">
      <ReviewAvatar name={mainIdentity.name} avatar={mainIdentity.avatar} src={mainIdentity.src} size={28} />
      <div className="canvas-inline-card-meta">
        <Text size="sm" weight="semibold">{mainIdentity.name}</Text>
        <Text type="caption" color="secondary" title={formatAnnotationTime(note.createdAt)}>
          {relativeAnnotationTime(note.createdAt)}
        </Text>
      </div>
      <VoiceAudioList entry={note} />
      {canEditMain && <CommentActionMenu disabled={pending}
        onEdit={() => onStartEdit?.(note, null)}
        onDelete={() => onRequestDelete?.(note, null)} />}
      {canManageAnnotation && changeItem?.batch?.recallable && onRecall && (
        <IconButton size="sm" variant="ghost" label="撤回排队" tooltip="撤回排队"
          data-testid="comment-recall-action" isDisabled={pending}
          icon={<Glyph name="Undo2" />} onClick={() => onRecall(changeItem.id)} />
      )}
      {canComplete && (
        <IconButton size="sm" variant="ghost"
          label={awaitingVerify ? '验收通过' : '标记已完结'}
          tooltip={awaitingVerify ? '已改完 · 验收通过' : '标记已完结'}
          data-testid="comment-complete-action"
          data-annotation-status-action={awaitingVerify ? '验收通过' : '标记已完结'}
          isDisabled={pending} icon={<Glyph name="Check" />}
          onClick={() => {
            if (itemCanVerify) onMarkVerified?.(note);
            else if (onCompleteComment) onCompleteComment(note);
            else onResolve?.(note.id);
          }} />
      )}
      {canManageAnnotation && isInFlight && onMarkHandled && changeItem && (
        <IconButton size="sm" variant="ghost" label="标记已处理" tooltip="标记已处理"
          data-testid="comment-mark-handled-action" isDisabled={pending}
          icon={<Glyph name="Check" />} onClick={() => onMarkHandled(note)} />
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
          <div className="canvas-inline-composer-field">
            <AnnotationInput label="编辑评论内容" value={editingDraft.text} hasAutoFocus
              isDisabled={pending} onChange={(/** @type {any} */ value) => onChangeEditText?.(value)} />
          </div>
          <IconButton size="sm" variant="primary" type="submit" label="保存修改"
            icon={<Glyph name="ArrowUp" />} isDisabled={!String(editingDraft?.text ?? '').trim() || pending} />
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
      <div ref={list} className="canvas-inline-reply-list">
        {replies.map(reply => {
          const replyIdentity = resolveAuthorIdentity(reply, authorProfile);
          const itemAttachments = attachmentsOf(reply);
          const editingReply = editingDraft?.type === 'edit' && editingDraft.replyId === reply.id;
          return <VStack key={reply.id} gap={1} data-reply-id={reply.id}>
            <div className="canvas-inline-card-header">
              <ReviewAvatar name={replyIdentity.name} avatar={replyIdentity.avatar} src={replyIdentity.src} size={24} />
              <div className="canvas-inline-card-meta">
                <Text size="sm" weight="semibold">{replyIdentity.name}</Text>
                <Text type="caption" color="secondary" title={formatAnnotationTime(reply.createdAt)}>
                  {relativeAnnotationTime(reply.createdAt)}
                </Text>
              </div>
              <VoiceAudioList entry={reply} />
              {allowEdit(reply) && <CommentActionMenu disabled={pending}
                onEdit={() => onStartEdit?.(note, reply)}
                onDelete={() => onRequestDelete?.(note, reply)} />}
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
                  <div className="canvas-inline-composer-field">
                    <AnnotationInput label="编辑回复内容" value={editingDraft.text} hasAutoFocus
                      isDisabled={pending} onChange={(/** @type {any} */ value) => onChangeEditText?.(value)} />
                  </div>
                  <IconButton size="sm" variant="primary" type="submit" label="保存回复"
                    icon={<Glyph name="ArrowUp" />} isDisabled={!String(editingDraft?.text ?? '').trim() && !itemAttachments.length} />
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

    {canWriteAnnotation && replying && <>
      <AttachmentChips attachments={replyAttachments} onPreview={setPreviewAttachment}
        disabled={pending} onRemove={(/** @type {any} */ id) => onRemoveReplyAttachment?.(note.id, id)} />
      {voice?.state?.targetKind === 'reply' && voice.state.replyNoteId === note.id && voice.state.phase !== 'idle' && (!voice?.inlineVoiceEnabled || voice.state.phase !== 'recording' || voice?.live?.backend === 'idle') ? (
        <VoiceReplyBar voice={voice} authorProfile={authorProfile} />
      ) : (
        <CommentComposerBar
          formRef={field} className="canvas-inline-reply-bar" testId="inline-reply-form" label="回复内容" placeholder="回复…" value={replyText} hasAutoFocus
          pending={pending || Boolean(replyDraft?.waiting)} canSubmit={canSendReply} hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession}
          agents={agents} targetAgent={targetAgent} needsAgentPick={needsAgentPick} launchContext={launchContext} onSelectTargetAgent={onSelectTargetAgent}
          saveLabel="仅保存回复" saveTooltip="仅保存回复（⌘/Ctrl+Enter）"
          voice={voice} captureIdPrefix={voice?.inlineVoiceEnabled ? `comment:reply:${note.id}:` : ''} voiceTargetKind="reply" voiceReplyNoteId={note.id} voiceVisible={Boolean(voice?.availability?.visible)} voiceLabel="语音回复" voiceTestId="inline-reply-voice-trigger"
          trailing={(onEnqueueReplyFiles || (!voice?.inlineVoiceEnabled && voice?.availability?.visible && onStartReplyVoice)) ? <>
            {onEnqueueReplyFiles && <>
              <input ref={fileInputRef} type="file" accept={attachmentAccept} multiple hidden
                onChange={event => { const files = [...(event.target.files ?? [])]; event.target.value = ''; if (files.length) onEnqueueReplyFiles(note.id, files); }} />
              <IconButton size="sm" variant="ghost" label="添加附件" tooltip="添加附件" icon={<Glyph name="Paperclip" />} isDisabled={pending} onClick={() => fileInputRef.current?.click()} />
            </>}
            {!voice?.inlineVoiceEnabled && voice?.availability?.visible && onStartReplyVoice && (
              <IconButton size="sm" variant="ghost" label="语音回复" tooltip="语音回复" data-testid="inline-reply-voice-trigger" icon={<Glyph name="Mic" size={14} />} isDisabled={pending} onClick={() => onStartReplyVoice(note)} />
            )}
          </> : null}
          onChange={(/** @type {any} */ value) => onChangeReplyText?.(note.id, value)}
          onPaste={(/** @type {any} */ event) => { const images = [...(event.clipboardData?.files ?? [])].filter(file => ['image/png', 'image/jpeg'].includes(file.type)); if (images.length) { event.preventDefault(); onEnqueueReplyFiles?.(note.id, images); } }}
          onSubmit={submitReply} onDirectSubmit={onSendReplyDirect ? submitReplyDirect : undefined} onDismiss={onDismiss} />
      )}
    </>}

    {(replyDraft?.error || message) && (
      <Text type="caption" role="status">{replyDraft?.error || message}</Text>
    )}
    <AttachmentDialog attachment={previewAttachment} onClose={() => setPreviewAttachment(null)} />
  </section>;
}

const ACTIVE_AGENT_ACTIONS = new Set(['thinking', 'editing', 'generating', 'queued']);

/**
 * 独立于工作区侧栏的画布就地评论层。
 */
export function InlineReviewOverlay(/** @type {any} */ {
  visible = true,
  onHoverChange, rowHighlight,
  showPassivePins = true,
  showParkedPins = undefined,
  hideDraftComposer = false,
  suppressedBoardIds = null,
  commentMode = false,
  hasWakeableAgent = true,
  canCreateSession = false,
  targetAgent = null,
  needsAgentPick = false,
  launchContext = null,
  onSelectTargetAgent = null,
  pointer = null,
  pointerStore = null,
  pins = emptyList,
  itemsById,
  agents = emptyList,
  changeItemsByAnnotationId = null,
  activeNote = null,
  replying = false,
  activePoint = null,
  draft = null,
  draftPoint = null,
  moving = false,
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
  parkedDraftHandlers = null,
  onZoomCluster,
  onChangeDraftText,
  onSubmitDraft,
  onSubmitDirect,
  onRecallItem,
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
  onSendReplyDirect,
  onMarkVerified,
  onCompleteComment,
  onMarkHandled,
  onResolve,
  onDismiss,
  onChangeAuthorName,
  onSelectAuthorPreset,
  onUploadAuthorAvatar,
  onResetAuthorAvatar,
  canWriteAnnotation = true,
  canManageAnnotation = true,
  canEditEntry = null,
  defaultAuthorName = '我',
  voice = null,
  voicePoint = null,
  onStartDraftVoice = null,
  onStartReplyVoice = null,
}) {

  const [preview, setPreview] = useState(/** @type {any} */ (null));
  const { scheduleLeave: leavePin, cancelLeave } = useHoverIntent({ delay: 150, onLeave: clearHover });
  function hoverPin(/** @type {any} */ id, /** @type {any} */ layout) {
    cancelLeave();
    onHoverChange?.(id);
    if (!draft && !activeNote) setPreview({ id, x: layout.displayX, y: layout.displayY });
  }
  function clearHover() {
    cancelLeave();
    onHoverChange?.(null);
    setPreview(null);
  }
  // 穿过跨源 iframe 边界时浏览器不一定派发父文档的 pointerleave。
  const hoverStateRef = useRef({ hasPreview: false, leavePin, cancelLeave, activeNote: null, draft: null }); hoverStateRef.current = { hasPreview: Boolean(preview), leavePin, cancelLeave, activeNote, draft };
  useLayoutEffect(() => {
    if (hoverStateRef.current.hasPreview && pointer) hoverStateRef.current.leavePin();
    if (!pointerStore) return undefined;
    return pointerStore.subscribe(() => {
      if (hoverStateRef.current.hasPreview && pointerStore.getState().pointer) hoverStateRef.current.leavePin();
    });
  }, [pointer, pointerStore]);
  const activeCursorItemIds = useMemo(() => {
    const ids = new Set();
    for (const agent of agents ?? emptyList) {
      if (agent?.itemId && ACTIVE_AGENT_ACTIONS.has(agent.action)) {
        ids.add(agent.itemId);
      }
    }
    return ids;
  }, [agents]);
  const suppressedBoards = useMemo(
    () => (suppressedBoardIds instanceof Set ? suppressedBoardIds : (suppressedBoardIds ? new Set(suppressedBoardIds) : null)),
    [suppressedBoardIds],
  );
  const [composerMultiline, setComposerMultiline] = useState(false);
  const isVoiceOptimistic = Boolean(canWriteAnnotation && (voice?.state?.phase === 'summarizing' || voice?.state?.phase === 'error') && voice.state.targetKind === 'new' && voicePoint);
  const hasDraftPin = Boolean(canWriteAnnotation && !isVoiceOptimistic && draft?.type === 'add' && draftPoint);
  const isVoiceRecordingNew = Boolean(
    canWriteAnnotation
      && !(hideDraftComposer && hasDraftPin)
      && voice?.state?.phase === 'recording'
      && voice.state.targetKind === 'new'
      && voicePoint
      && (!voice?.inlineVoiceEnabled || voice?.live?.backend === 'idle'),
  );
  const isVoiceExpanded = Boolean(isVoiceRecordingNew && voice.state.expanded);
  const showVoicePin = Boolean(!hasDraftPin && (isVoiceRecordingNew || isVoiceOptimistic));
  const isAdding = !hideDraftComposer && hasDraftPin;
  const isComposeSurface = isAdding || isVoiceExpanded;
  const isDraftMultiline = Boolean(isAdding && (String(draft?.text ?? '').includes('\n') || (draft?.text && composerMultiline)));
  const isCapsuleSurface = (isAdding && !isDraftMultiline) || isVoiceExpanded;
  const previewNote = !activeNote && !draft && !isVoiceExpanded && !isVoiceOptimistic && preview && showPassivePins ? itemsById?.get(preview.id) : null;
  const viewing = hideDraftComposer ? null : (activeNote ?? previewNote);
  const rawSurfacePoint = (isVoiceExpanded || isVoiceOptimistic) ? voicePoint : isAdding ? draftPoint : activeNote ? activePoint : previewNote ? preview : null;
  const surfacePoint = useMemo(() => (rawSurfacePoint ? { ...rawSurfacePoint, x: rawSurfacePoint.x + PIN_SIZE / 2, y: rawSurfacePoint.y - PIN_SIZE / 2 } : null), [rawSurfacePoint]);
  const activeNoteId = activeNote?.id ?? null, draftId = draft?.id ?? null, previewId = preview?.id ?? null;
  useLayoutEffect(() => {
    if (hoverStateRef.current.activeNote || hoverStateRef.current.draft || !visible || !showPassivePins || (previewId && !itemsById?.has(previewId))) setPreview(null);
    return () => hoverStateRef.current.cancelLeave();
  }, [activeNoteId, draftId, visible, showPassivePins, previewId, itemsById]);
  useEscapeDismiss({
    active: Boolean(preview),
    layout: true,
    capture: true,
    shouldIgnore: (/** @type {any} */ event) => Boolean(event.isComposing),
    onEscape: (/** @type {any} */ event) => {
      event.preventDefault();
      clearHover();
    },
  });

  const [height, setHeight] = useState(0);
  const shown = Boolean(visible && surfacePoint && (isVoiceExpanded || isVoiceOptimistic || isAdding || viewing));
  const surfacePos = useMemo(() => {
    if (!surfacePoint || !bounds) return null;
    const width = isVoiceExpanded ? VOICE_COMPOSER_WIDTH : isAdding ? COMPOSER_WIDTH : CARD_WIDTH;
    const available = bounds.right - bounds.left - 16;
    const right = bounds.right - 8 - surfacePoint.x - PIN_SIZE / 2 - 10;
    const h = height || (isComposeSurface ? COMPOSER_MIN_HEIGHT : 180);
    const preferred = available < width + PIN_SIZE + 10 ? available - PIN_SIZE - 10 : width;
    const pos = computeInlineSurfacePosition({
      point: surfacePoint, bounds,
      surfaceWidth: Math.max(1, Math.min(width, Math.max(preferred, right))),
      surfaceHeight: h, targetRect,
    });
    // 镜头带着标记进入舒适区时，不在落点左右两边来回翻转。
    if (isComposeSurface && moving) {
      pos.left = surfacePoint.x + PIN_SIZE / 2 + 10;
      pos.placement = 'right';
    }
    // 输入变长时以第一行中线为锚点，空间不足才向上挪动。
    if (pos.placement === 'right' || pos.placement === 'left') {
      pos.top = Math.max(bounds.top + 8, Math.min(surfacePoint.y - 22, bounds.bottom - 8 - h));
    }
    return pos;
  }, [surfacePoint, bounds, isVoiceExpanded, isAdding, isComposeSurface, moving, targetRect, height]);
  if (!visible) return null;

  const visiblePins = (showPassivePins
    ? pins
    : (!hideDraftComposer && activeNote ? pins.filter((/** @type {any} */ pin) => pin.id === activeNote.id) : emptyList)
  ).filter((/** @type {any} */ pin) => {
    const boardId = pin.scene ?? itemsById?.get(pin.id)?.scene;
    if (boardId && suppressedBoards?.has(boardId)) return false;
    const commentItemId = changeItemsByAnnotationId?.get(pin.id)?.id ?? `comment:${pin.id}`;
    return !activeCursorItemIds.has(commentItemId);
  });
  const visibleParked = canWriteAnnotation && (showParkedPins ?? showPassivePins)
    ? (suppressedBoards ? parked.filter((/** @type {any} */ entry) => !suppressedBoards.has(entry?.scene ?? entry?.anchor?.scene)) : parked)
    : emptyList;

  return <div className="canvas-inline-stage" data-testid="inline-review-stage">
    {(showPassivePins || visiblePins.length > 0 || visibleParked.length > 0 || hasDraftPin || (canWriteAnnotation && (isAdding || isVoiceRecordingNew || isVoiceOptimistic))) && (
      <InlinePinLayer pins={visiblePins} itemsById={itemsById} changeItemsByAnnotationId={changeItemsByAnnotationId}
        activeId={activeNote?.id ?? null}
        onPinLeave={leavePin} draft={canWriteAnnotation ? draft : null} draftPoint={canWriteAnnotation && !moving ? draftPoint : null} parked={visibleParked}
        voiceState={showVoicePin ? (voice?.state ?? null) : null} voicePoint={showVoicePin ? voicePoint : null} onExpandVoice={voice?.expand}
        zoom={zoom} authorProfile={authorProfile}
        onOpen={onOpen} onHoverChange={hoverPin} rowHighlight={rowHighlight} onZoomCluster={onZoomCluster}
        onResumeDraft={onResumeDraft} parkedDraftHandlers={parkedDraftHandlers} />
    )}

    <CommentPointerAvatar visible={canWriteAnnotation && commentMode}
      point={pointer} pointerStore={pointerStore} authorProfile={authorProfile} />

    <Presence show={shown} motion="anchor" className="ui-annotation-presence">
      {surfacePos && shown && (
        <div className="canvas-inline-surface"
          data-testid={previewNote ? 'inline-pin-hover-preview' : undefined}
          data-stage={canWriteAnnotation && isComposeSurface ? 'compose' : canWriteAnnotation && replying && !previewNote ? 'reply' : 'read'}
          onPointerEnter={cancelLeave} onPointerMove={cancelLeave} onPointerLeave={leavePin}
          data-placement={surfacePos.placement}
          style={{
            // 只对齐外框到 CSS 像素，避免文字和插入光标在亚像素上抖动；头像仍跟随精确落点。
            transform: `translate3d(${Math.round(surfacePos.left)}px, ${Math.round(surfacePos.top)}px, 0)`,
            height: height || undefined,
            width: surfacePos.width + 'px',
            maxHeight: surfacePos.maxHeight + 'px',
          }}>
          {previewNote && <div className="canvas-pin-bridge" style={hoverBridge(surfacePoint, surfacePos, height)} />}
          <VoiceCardAuroraOverlay active={isVoiceOptimistic && voice?.state?.phase === 'summarizing'} />
          <ExpandingSurface className="ui-glass" width={surfacePos.width} capsule={canWriteAnnotation && isCapsuleSurface}
            preview={Boolean(previewNote)} onMeasure={setHeight}>
            {isVoiceExpanded ? (
              <VoiceComposerCapsule voice={voice} />
            ) : isVoiceOptimistic ? (
              <VoiceOptimisticCard voiceState={voice.state} authorProfile={authorProfile}
                onRetry={voice.retry} onDismiss={voice.dismiss} />
            ) : canWriteAnnotation && isAdding ? (
              <InlineCommentComposer key={draft.id} text={draft.text} pending={pending} error={message}
                defaultAuthorName={defaultAuthorName} voice={voice} draftId={draft.id} voiceAnchor={draft.anchor} voiceSceneTabId={draft.anchor?.scene ?? null} voiceVisible={Boolean(voice?.availability?.visible)}
                onStartVoice={onStartDraftVoice ? () => onStartDraftVoice(draft) : null}
                hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession} agents={agents} targetAgent={targetAgent} needsAgentPick={needsAgentPick} launchContext={launchContext}
                onSelectTargetAgent={(/** @type {any} */ agent) => onSelectTargetAgent?.(agent, draft.anchor?.scene ?? null)}
                authorProfile={authorProfile} onChangeText={onChangeDraftText}
                onSubmit={onSubmitDraft} onDirectSubmit={onSubmitDirect} onDismiss={onDismiss}
                onMultilineChange={setComposerMultiline}
                onChangeAuthorName={onChangeAuthorName} onSelectAuthorPreset={onSelectAuthorPreset}
                onUploadAuthorAvatar={onUploadAuthorAvatar} onResetAuthorAvatar={onResetAuthorAvatar} />
            ) : (
              <InlineCommentBubble key={viewing.id} note={viewing}
                changeItem={changeItemsByAnnotationId?.get(viewing.id) ?? null}
                authorProfile={authorProfile} voice={voice} onStartReplyVoice={onStartReplyVoice}
                replying={Boolean(canWriteAnnotation && activeNote && replying)} onBeginReply={canWriteAnnotation ? () => onOpen?.(viewing) : undefined}
                onInteract={previewNote ? () => onOpen?.(viewing, false) : undefined}
                editingDraft={draft} replyDraft={replyDraft} pending={pending}
                message={message} drifted={drifted} canVerify={canVerify}
                canWriteAnnotation={canWriteAnnotation}
                canManageAnnotation={canManageAnnotation}
                canEditEntry={canEditEntry}
                onChangeEditText={onChangeDraftText} onSaveEdit={onSaveEdit} onCancelEdit={onCancelEdit}
                onStartEdit={onStartEdit} onRequestDelete={onRequestDelete}
                onChangeReplyText={onChangeReplyText} onEnqueueReplyFiles={canWriteAnnotation ? onEnqueueReplyFiles : undefined}
                onRemoveReplyAttachment={canWriteAnnotation ? onRemoveReplyAttachment : undefined} onSendReply={canWriteAnnotation ? onSendReply : undefined}
                onSendReplyDirect={canWriteAnnotation ? onSendReplyDirect : undefined}
                hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession} agents={agents} targetAgent={targetAgent} needsAgentPick={needsAgentPick} launchContext={launchContext}
                onSelectTargetAgent={(/** @type {any} */ agent) => onSelectTargetAgent?.(agent, viewing.scene ?? null)}
                onMarkVerified={canManageAnnotation ? onMarkVerified : undefined} onCompleteComment={canManageAnnotation ? onCompleteComment : undefined} onMarkHandled={canManageAnnotation ? onMarkHandled : undefined} onResolve={canManageAnnotation ? onResolve : undefined} onRecall={canManageAnnotation ? onRecallItem : undefined}
                onDismiss={previewNote ? clearHover : onDismiss} />
            )}
          </ExpandingSurface>
        </div>
      )}
    </Presence>

    {removeTarget && (
      <PanelAlertDialog isOpen onOpenChange={(/** @type {any} */ open) => { if (!open) onCancelDelete?.(); }}
        title={removeTarget.replyId ? '删除回复？' : '删除评论？'}
        description={removeTarget.replyId ? '这条回复将被删除。' : '这条评论及其全部回复将被删除。'}
        actionLabel="删除" isActionLoading={pending} onAction={onConfirmDelete} />
    )}
  </div>;
}
