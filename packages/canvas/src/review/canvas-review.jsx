import { Crossfade, MotionList, Presence } from '../ui/motion';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { createPortal } from 'react-dom';
import { DropdownMenu, HStack, IconButton, KbdCombo, Popover, Text, TextInput, Theme, VStack, neutralTheme } from '../ui/controls';
import { EmptyState, PanelAlertDialog, PanelHeader, Segmented } from '../ui';
import { AnnotationInput } from './annotation-input';
import { formatAnnotationTime, relativeAnnotationTime } from './annotation-time.mjs';
import { writeMessage } from '../canvas/canvas-data';
import { AnnotationOverlay, CanvasPins, contentSize, useReviewProjection } from './review-position';
import { attachmentAccept, attachmentsOf, AttachmentChips, AttachmentDialog, submitAttachments, useReplyDrafts } from './review-attachments';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { agentDisplayColor } from '../agents/agent-palette.mjs';

const authorKey = 'miyoo-canvas-annotation-author';
const newId = () => 'a-' + crypto.randomUUID();
const timestamp = () => new Date().toISOString();
const emptyItems = [];
const repliesOf = note => Array.isArray(note?.['x-replies'])
  ? note['x-replies'].filter(reply => typeof reply?.id === 'string' && typeof reply.text === 'string')
  : emptyItems;

function waitForFrame(bridges, scene, route) {
  function ready() {
    const frame = bridges.get(scene);
    return frame?.ready && (!route || frame.state.route === route) ? frame : null;
  }
  const frame = ready();
  if (frame) return Promise.resolve(frame);
  return new Promise(resolve => {
    function finish(frame) {
      clearTimeout(timer);
      unsubscribe();
      resolve(frame);
    }
    const unsubscribe = bridges.subscribe(() => {
      const frame = ready();
      if (frame) finish(frame);
    });
    const timer = setTimeout(() => finish(null), 2000);
  });
}

export function useCanvasReview({ data, storage, patchDocument, selectBoard, boards, bridges, mode, selected }) {
  const stored = data.annotations?.items ?? emptyItems;
  const items = useMemo(() => stored.filter(item => item.status !== 'resolved'), [stored]);
  const replies = useReplyDrafts(items);
  const [author, setAuthor] = useState(() => {
    try { return storage?.getItem(authorKey) ?? '我'; } catch { return '我'; }
  });
  const [active, setActive] = useState(null);
  const [savedId, setSavedId] = useState(null);
  const [draft, setDraft] = useState(null);
  const [parked, setParked] = useState([]);
  const [remove, setRemove] = useState(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [inspectorMessage, setInspectorMessage] = useState('');
  const [rowPointer, setRowPointer] = useState(null);
  const [rowFocus, setRowFocus] = useState(null);
  const [pinPointer, setPinPointer] = useState(null);
  const [pinFocus, setPinFocus] = useState(null);
  const busy = useRef(false);
  const frame = bridges.get(selected);
  const documentKey = frame?.documentKey;
  const note = stored.find(item => item.id === active);
  const identity = author.trim() || '我';
  const noteMissing = Boolean(active && (!note || !boards.has(note.scene)));
  const editedReplyMissing = Boolean(draft?.replyId && !noteMissing && !repliesOf(note).some(reply => reply.id === draft.replyId));

  useEffect(() => {
    if (savedId && items.some(item => item.id === savedId)) {
      setActive(savedId);
      setSavedId(null);
    }
  }, [savedId, items]);

  useEffect(() => {
    if (noteMissing) {
      setActive(null);
      setDraft(null);
      setInspectorMessage('目标标注已删除，草稿已关闭。');
    } else if (editedReplyMissing) {
      setDraft(null);
      setMessage('目标回复已删除，编辑已关闭。');
    }
  }, [noteMissing, editedReplyMissing]);

  function changeAuthor(value) {
    setAuthor(value);
    try { storage?.setItem(authorKey, value); } catch { /* 本机偏好不可写时保留会话值。 */ }
  }

  function closeDraft() {
    if (draft?.type === 'add' && draft.text.trim()) setParked(previous => [...previous, draft]);
    setDraft(null);
  }

  function leave() {
    if (busy.current) return;
    closeDraft();
    setSavedId(null);
    setActive(null);
    setMessage('');
    setInspectorMessage('');
    setPinPointer(null);
    setPinFocus(null);
    setRowPointer(null);
    setRowFocus(null);
  }

  async function open(item, scroll = false) {
    if (busy.current) return;
    closeDraft();
    setSavedId(null);
    selectBoard(item.scene);
    setMessage('');
    setInspectorMessage('');
    const frame = bridges.get(item.scene);
    if (!scroll) {
      setActive(item.id);
      return;
    }
    if (item['x-anchor'] || frame?.ready && item.scrollY !== undefined) {
      setActive(null);
      busy.current = true;
      try {
        let target = frame;
        let located = false;
        if (item['x-anchor']) {
          target = await waitForFrame(bridges, item.scene);
          if (target?.ready) {
            try {
              const result = await target.request('focusAnchor', { note: { id: item.id, anchor: item['x-anchor'] }, request: newId() });
              if (result?.navigating) {
                target = await waitForFrame(bridges, item.scene, item['x-anchor'].route);
                if (target) {
                  const after = await target.request('focusAnchor', { note: { id: item.id, anchor: item['x-anchor'] }, request: newId() });
                  located = after?.located === true;
                }
              } else located = result?.located === true;
            } catch (error) {
              setInspectorMessage(error.message);
            }
          }
        }
        if (!located && target?.ready && item.scrollY !== undefined) {
          await target.request('scrollTo', { x: target.state.scrollX, y: item.scrollY });
        }
      } catch {
        setInspectorMessage('无法滚动到标注位置。');
      } finally {
        busy.current = false;
      }
    }
    setActive(item.id);
  }

  function add(board, point, domAnchor) {
    if (busy.current) return;
    closeDraft();
    setSavedId(null);
    selectBoard(board.id);
    setMessage('');
    setInspectorMessage('');
    setActive(null);
    const state = bridges.get(board.id)?.state;
    const anchor = { scene: board.id, point, device: state?.viewport ?? contentSize(board),
      scrollY: Math.max(0, state?.scrollY ?? 0), sceneTitle: board.title, ...(state && { route: state.route }) };
    if (domAnchor) anchor['x-anchor'] = domAnchor;
    const id = newId();
    setDraft({ type: 'add', id, anchor, text: '' });
    const frame = bridges.get(board.id);
    if (!domAnchor && frame?.ready) {
      void frame.request('captureAnchor', { x: point.x * state.viewport.w, y: point.y * state.viewport.h }).then(result => {
        if (result) setDraft(previous => previous?.id === id
          ? { ...previous, anchor: { ...previous.anchor, 'x-anchor': result } } : previous);
      }).catch(() => {});
    }
  }

  const addFromFrame = useRef(null);
  addFromFrame.current = add;
  useEffect(() => {
    if (!documentKey || mode !== 'comment') return;
    return frame.subscribeInspection(message => {
      const { point, anchor } = message;
      const board = boards.get(selected);
      if (message.type === 'annotation-add' && board && point?.width > 0 && point?.height > 0) {
        addFromFrame.current(board, { x: point.x / point.width, y: point.y / point.height }, anchor);
      }
    });
  }, [frame, documentKey, mode, selected, boards]);

  function resume(parkedDraft) {
    if (busy.current) return;
    closeDraft();
    setSavedId(null);
    selectBoard(parkedDraft.anchor.scene);
    setActive(null);
    setMessage('');
    setParked(previous => previous.filter(entry => entry.id !== parkedDraft.id));
    setDraft(parkedDraft);
  }

  function dismissExpanded() {
    if (!remove && !draft && !active && !savedId) return false;
    if (busy.current) return true;
    if (!remove && (!draft || draft.type === 'add') && document.activeElement?.closest('.canvas-annotation-overlay')) {
      document.querySelector('#workspace-panel-canvas .canvas-plane')?.focus({ preventScroll: true });
    }
    if (remove) setRemove(null);
    else if (draft) closeDraft();
    else { setActive(null); setSavedId(null); }
    setMessage('');
    return true;
  }

  async function update(operation, etag, { replay, saved, messageTo = setMessage } = {}) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    messageTo('');
    try {
      const body = typeof operation === 'function' ? await operation() : operation;
      let result = await patchDocument('annotations', body, etag);
      if (result.status === 409 && replay && result.etag && result.data && replay(result)) {
        result = await patchDocument('annotations', body, result.etag);
      }
      if (result.ok) saved?.();
      else if (result.status !== 409 || !replay?.(result, true)) messageTo(writeMessage(result));
    } catch (error) {
      messageTo(error.message || '无法保存标注，请检查画板服务连接。');
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function edit(item, reply) {
    setMessage('');
    setDraft({ type: 'edit', id: item.id, replyId: reply?.id, text: (reply ?? item).text, baseText: (reply ?? item).text,
      etag: data.etags.annotations });
  }

  function submit(event) {
    event.preventDefault();
    const text = draft.text.trim();
    const editingReply = draft.replyId && repliesOf(note).find(reply => reply.id === draft.replyId);
    if ((!text && !attachmentsOf(editingReply).length) || text.length > 2000) return;
    const { id, replyId } = draft;
    const adding = draft.type === 'add';
    const body = adding ? {
      op: 'add', item: { id, ...draft.anchor, text, author: identity, createdAt: timestamp(), status: 'open' },
    } : replyId ? { op: 'editReply', id, replyId, text } : { op: 'update', id, changes: { text } };

    function replay(result, final) {
      if (adding) return !final;
      const current = result.data?.items?.find(item => item.id === id);
      const target = replyId ? repliesOf(current).find(reply => reply.id === replyId) : current;
      if (!final) return target?.text === draft.baseText;
      if (!target) return false;
      setDraft(previous => previous && { ...previous, etag: result.etag, baseText: target.text });
      setMessage('评论在编辑期间已变化，草稿已保留。核对后可再次提交。');
      return true;
    }

    void update(body, adding ? data.etags.annotations : draft.etag, {
      replay,
      saved() {
        setDraft(null);
        if (adding) setSavedId(id);
      },
    });
  }

  function sendReply(event) {
    event.preventDefault();
    const id = note.id;
    const { text, attachments, waiting } = replies.get(id);
    if (waiting || (!text.trim() && !attachments.length) || text.length > 2000) return;
    const reply = { id: newId(), text: text.trim(), author: identity, createdAt: timestamp() };
    void update(async () => {
      if (attachments.length) reply['x-attachments'] = await submitAttachments(attachments);
      return { op: 'reply', id, reply };
    }, data.etags.annotations, {
      replay: (result, final) => !final && result.data?.items?.some(item => item.id === id),
      saved: () => replies.reset(id),
    });
  }

  return {
    items, stored, active, note, draft, parked, remove, pending, message, inspectorMessage, author, replies,
    rowHighlight: rowPointer ?? rowFocus, pinHighlight: pinPointer ?? pinFocus,
    setRowPointer, setRowFocus, setPinPointer, setPinFocus,
    changeAuthor, add, open, leave, resume, dismissExpanded, submit, sendReply, edit,
    setContent: text => setDraft(previous => previous && { ...previous, text }),
    toggleStatus: (item, inInspector) => update({
      op: 'update', id: item.id, changes: { status: 'resolved' },
    }, data.etags.annotations, {
      messageTo: inInspector ? setInspectorMessage : setMessage,
      saved() {
        if (item.id === active) {
          setActive(null);
          setDraft(null);
        }
      },
    }),
    requestDelete: (item, reply) => { setMessage(''); setRemove({ id: item.id, replyId: reply?.id }); },
    confirmDelete: () => {
      const { id, replyId } = remove;
      const body = replyId ? { op: 'deleteReply', id, replyId } : { op: 'delete', id };
      return update(body, data.etags.annotations, { saved() {
        if (!replyId && active === id) setActive(null);
        setRemove(null);
      } });
    },
  };
}

function onTextareaKey(submit, dismiss) {
  return event => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.target.tagName !== 'TEXTAREA') return;
    if (event.key === 'Escape' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey && dismiss) {
      event.preventDefault();
      event.stopPropagation();
      dismiss();
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) submit(event);
  };
}

function Composer({ review, allowEmpty = false }) {
  const { draft, pending } = review;
  const adding = draft.type === "add";
  const label = adding ? "标注内容" : draft.replyId ? "编辑回复内容" : "编辑标注内容";
  const submit = adding ? "保存标注" : "保存修改";
  return <form className={"canvas-comment-composer" + (adding ? "" : " canvas-reply-composer annotation-edit-form")}
    onSubmit={review.submit} onKeyDown={onTextareaKey(review.submit, review.dismissExpanded)}>
    <div className="canvas-comment-control">
      <AnnotationInput label={label} placeholder={adding ? "添加标注" : undefined} value={draft.text}
        hasAutoFocus isDisabled={pending} onChange={review.setContent} />
      <HStack className="canvas-comment-actions" gap={1} justify="end" align="center">
        <IconButton size="sm" variant="primary" type="submit" label={submit} tooltip={submit} icon={<Glyph name="ArrowUp" />}
          isLoading={pending} isDisabled={(!draft.text.trim() && !allowEmpty) || pending} />
      </HStack>
    </div>
  </form>;
}

function ReplyComposer({ review, onPreview }) {
  const fileInput = useRef(null);
  const id = review.note.id;
  const { text, attachments, waiting, error } = review.replies.get(id);
  return <form className="canvas-comment-composer canvas-reply-composer" onSubmit={review.sendReply}
    onKeyDown={onTextareaKey(review.sendReply)}>
    <AttachmentChips attachments={attachments} onPreview={onPreview} disabled={review.pending}
      onRemove={attachmentId => review.replies.remove(id, attachmentId)} />
    <div className="canvas-comment-control">
      <AnnotationInput label="回复内容" placeholder="请输入标注内容" value={text}
        isDisabled={review.pending} onChange={next => review.replies.text(id, next)} onPaste={event => {
          const images = [...event.clipboardData.files].filter(file => ["image/png", "image/jpeg"].includes(file.type));
          if (images.length) {
            event.preventDefault();
            review.replies.enqueue(id, images);
          }
        }} />
      <HStack className="canvas-comment-actions" gap={1} justify="end" align="center">
        <IconButton size="sm" variant="secondary" label="添加图片或视频" tooltip="添加图片或视频" icon={<Glyph name="ImagePlus" />}
          isDisabled={review.pending} onClick={() => fileInput.current?.click()} />
        <IconButton size="sm" variant="primary" type="submit" label="发送回复" tooltip="发送回复" icon={<Glyph name="ArrowUp" />}
          isDisabled={review.pending || Boolean(waiting) || (!text.trim() && !attachments.length)} />
      </HStack>
    </div>
    <input ref={fileInput} type="file" accept={attachmentAccept} multiple hidden onChange={event => {
      review.replies.enqueue(id, [...event.currentTarget.files]);
      event.currentTarget.value = "";
    }} />
    {error && <Text role="status" type="caption">{error}</Text>}
  </form>;
}

function metadata(item, number) {
  const time = typeof item.createdAt === 'string' ? formatAnnotationTime(item.createdAt) : '';
  return [number && '#' + number, item.author, time].filter(Boolean).join(' · ');
}

function StatusAction({ item, review, inInspector = false }) {
  if (item.status === 'orphaned' || item.status === 'resolved') return null;
  const label = "标记已处理";
  return <IconButton size="sm" variant="ghost" label={label} tooltip={label}
    icon={<Glyph name="Check" />} data-annotation-status-action={label}
    isDisabled={review.pending} onClick={event => { event.stopPropagation(); review.toggleStatus(item, inInspector); }} />;
}

function AnnotationMoreMenu({ label, onEdit, onDelete, disabled }) {
  return <DropdownMenu placement="below" alignment="end" presentation="popover" menuWidth={112}
    renderTrigger={trigger => <IconButton {...trigger} label={label} tooltip={label} size="sm" variant="ghost"
      icon={<Glyph name="Ellipsis" />} isDisabled={disabled} />}
    items={[{ label: '编辑', onClick: onEdit }, { label: '删除', variant: 'destructive', onClick: onDelete }]} />;
}

function AnnotationDetail({ review, board, state }) {
  const { note, draft } = review;
  const [preview, setPreview] = useState(null);
  const current = state?.viewport ?? contentSize(board);
  const changed = (note.sceneTitle !== undefined && note.sceneTitle !== board.title) ||
    (note.device && (note.device.w !== current.w || note.device.h !== current.h)) ||
    (note.route !== undefined && state && note.route !== state.route);
  const menu = reply => draft?.type === 'edit' && draft.replyId === reply?.id ? null : <AnnotationMoreMenu label={reply ? '回复操作' : '标注操作'}
    onEdit={() => review.edit(note, reply)} onDelete={() => review.requestDelete(note, reply)} disabled={review.pending} />;
  return <VStack gap={2}>
    <HStack align="start" justify="between" gap={1}>
      <div className="annotation-content">
        {draft?.type === 'edit' && !draft.replyId ? <Composer review={review} />
          : <Text type="body" weight="medium" className="canvas-annotation-message">{note.text}</Text>}
      </div>
      {menu()}
    </HStack>
    <AttachmentChips attachments={attachmentsOf(note)} onPreview={setPreview} />
    {changed && <Text type="caption" color="secondary">页面路由、内容区尺寸或画板标题已变化，标注可能已漂移。</Text>}
    {repliesOf(note).map(reply => {
      const attachments = attachmentsOf(reply);
      return <VStack key={reply.id} gap={1} className="canvas-annotation-reply" data-reply-id={reply.id}>
        <Text type="supporting" color="secondary">{metadata(reply)}</Text>
        <HStack align="start" justify="between" gap={1}>
          <div className="annotation-content">
            {draft?.replyId === reply.id ? <Composer review={review} allowEmpty={Boolean(attachments.length)} />
              : reply.text && <Text type="body" className="canvas-annotation-message">{reply.text}</Text>}
          </div>
          {menu(reply)}
        </HStack>
        <AttachmentChips attachments={attachments} onPreview={setPreview} />
      </VStack>;
    })}
    <ReplyComposer review={review} onPreview={setPreview} />
    <AttachmentDialog attachment={preview} onClose={() => setPreview(null)} />
  </VStack>;
}

export function CanvasAnnotations({ scene, review, bridges, area, visible, onZoomCluster }) {
  const projection = useReviewProjection({ scene, review, bridges, area, visible });
  const target = review.draft?.type === 'add' ? review.draft.anchor : review.note;
  const board = scene.boards.find(entry => entry.id === target?.scene);
  const reply = Boolean(review.remove?.replyId);
  return createPortal(<Theme theme={neutralTheme} mode="light">
    {visible && projection && <>
      <CanvasPins projection={projection} review={review} onZoomCluster={onZoomCluster} />
      <Presence show={Boolean(board && projection.anchor)} className="ui-annotation-presence" motion="anchor"
        style={projection.anchor && { '--annotation-origin': projection.anchor.x + 'px ' + projection.anchor.y + 'px' }}>
      {board && projection.anchor && <AnnotationOverlay point={projection.anchor} bounds={projection.bounds}
        label={review.draft?.type === 'add' ? '新建标注' : '标注详情'}
        header={<PanelHeader title={review.draft?.type === 'add' ? '新建标注' : '标注详情'} onClose={null}
          subtitle={review.draft?.type === 'add' ? undefined : metadata(review.note, review.items.indexOf(review.note) + 1)}
          actions={<>
            {review.note && review.draft?.type !== 'add' && <StatusAction item={review.note} review={review} />}
            <ShortcutTooltip label="关闭标注" shortcut={['⎋']}>
              <IconButton size="sm" variant="ghost" label="关闭标注" icon={<Glyph name="X" />} onClick={review.dismissExpanded} />
            </ShortcutTooltip>
          </>} />}>
        {review.draft?.type === 'add' ? <Composer key={review.draft.id} review={review} />
          : <AnnotationDetail key={review.note.id} review={review} board={board} state={bridges.get(board.id)?.state} />}
        {review.message && !review.remove && <Text role="status" type="caption">{review.message}</Text>}
      </AnnotationOverlay>}
      </Presence>
    </>}
    {review.remove && <PanelAlertDialog isOpen onOpenChange={open => { if (!open) review.dismissExpanded(); }}
      title={reply ? '删除回复？' : '删除标注？'} description={review.message || (reply ? '这条回复将被删除。' : '这条标注及其回复将被删除。')}
      actionLabel="删除" isActionLoading={review.pending} onAction={review.confirmDelete} />}
  </Theme>, document.body);
}

function ReviewRow({ item, review, showStatus, number }) {
  const id = item.id;
  const status = item.status === 'resolved' ? '已处理' : '未处理';
  const count = attachmentsOf(item).length + (item['x-replies'] ?? []).reduce((total, reply) => total + attachmentsOf(reply).length, 0);
  const author = item.author || '未署名';
  const resolved = item.status === 'resolved';
  const selected = review.active === id;
  return <div className="review-row" data-annotation-id={id} data-selected={selected || undefined}
    data-resolved={resolved || undefined} data-review-highlighted={review.pinHighlight === id || review.rowHighlight === id}
    onMouseEnter={() => review.setRowPointer(id)} onMouseLeave={() => review.setRowPointer(null)}
    onFocus={() => review.setRowFocus(id)} onBlur={event => {
      if (!event.currentTarget.contains(event.relatedTarget)) review.setRowFocus(null);
    }}>
    <button type="button" className="ui-list-row review-row-main" onClick={() => review.open(item, true)}
      aria-current={selected || undefined} title={[item.text, metadata(item, number), showStatus && status].filter(Boolean).join(' · ')}>
      <span className="review-avatar" aria-hidden="true" style={{ '--review-avatar-color': agentDisplayColor({ name: author }) }}>
        {Array.from(author)[0]}
        {showStatus && resolved && <span className="review-avatar-status"><Glyph name="Check" size={12} /></span>}
      </span>
      <span className="review-row-content">
        <span className="review-row-heading">
          <span className="review-row-author">{author}</span>
          <span className="review-row-time">{relativeAnnotationTime(item.createdAt)}</span>
          <span className="review-row-meta">
            {count > 0 && <span className="ui-review-attachments" aria-label={count + ' 个附件'}><Glyph name="Paperclip" size={16} />{count}</span>}
            <span>#{number}</span>
          </span>
        </span>
        <span className="ui-list-text review-row-text">{item.text}</span>
      </span>
    </button>
    <HStack gap={0.5} className="review-row-actions">
      <StatusAction item={item} review={review} inInspector />
      <IconButton size="sm" variant="ghost" label="删除标注" tooltip="删除标注" icon={<Glyph name="Trash2" />}
        isDisabled={review.pending} onClick={() => review.requestDelete(item)} />
    </HStack>
  </div>;
}

export function ReviewAuthor({ review }) {
  const [open, setOpen] = useState(false);
  return <Popover label="设置评论作者" placement="below" alignment="end" width={200} isOpen={open} onOpenChange={setOpen}
    content={open && <TextInput size="sm" label="评论作者" value={review.author} onChange={review.changeAuthor} placeholder="我" />}>
    <IconButton size="sm" variant="ghost" label="设置评论作者" tooltip="设置评论作者" icon={<Glyph name="Pencil" />} />
  </Popover>;
}

export function ReviewInspector({ review, selected, boards }) {
  const [filter, setFilter] = useState('open');
  const all = review.stored.filter(item => item.scene === selected && item.status !== 'orphaned');
  const resolved = all.filter(item => item.status === 'resolved');
  const open = all.filter(item => item.status !== 'resolved');
  const notes = { all, open, resolved }[filter];
  const order = new Map([...review.items, ...review.stored.filter(item => item.status === 'resolved')]
    .map((item, index) => [item.id, index + 1]));
  const orphaned = review.items.filter(item => !boards.has(item.scene) || item.status === 'orphaned');
  return <VStack gap={1} className="review-inspector">
    <Segmented label="筛选评审" layout="fill" value={filter} onChange={setFilter}
      options={[{ value: 'all', label: '全部 ' + all.length }, { value: 'open', label: '未处理 ' + open.length },
        { value: 'resolved', label: '已处理 ' + resolved.length }]} />
    <div className="review-scroll" onScroll={event => {
      const scroll = event.currentTarget;
      scroll.toggleAttribute('data-list-scrolled', scroll.scrollTop > 0);
      scroll.closest('.ui-panel').toggleAttribute('data-panel-scrolled', scroll.scrollTop > 0);
    }}>
      {notes.length ? <Crossfade key={filter} className="review-sidebar-list" aria-label="标注">
        <MotionList items={notes} itemKey={item => item.id} renderItem={item =>
          <ReviewRow item={item} review={review} showStatus={filter === 'all'} number={order.get(item.id)} />} />
      </Crossfade> : <EmptyState title="暂无标注" hint={filter === 'open' ? <>按 <KbdCombo keys={['C']} /> 后点击画板添加。</> : undefined} />}
      {!!orphaned.length && <VStack gap={1}>
        <Text type="caption" weight="semibold">孤立标注（{orphaned.length}）</Text>
        {orphaned.map(item => <Text key={item.id} type="caption" color="secondary">
          {item.sceneTitle || item.scene} · {item.text}
        </Text>)}
      </VStack>}
      {review.inspectorMessage && <Text role="status" type="caption">{review.inspectorMessage}</Text>}
      {review.message && !review.remove && (!review.note || !boards.has(review.note.scene)) &&
        <Text role="status" type="caption">{review.message}</Text>}
    </div>
  </VStack>;
}
