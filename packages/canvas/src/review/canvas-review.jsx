import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { createPortal } from 'react-dom';
import { Theme, neutralTheme } from '../ui/controls';
import { themeStore } from '../workspace/theme.mjs';
import { writeMessage } from '../canvas/canvas-data';
import { contentSize, useReviewProjection } from './review-position';
import { attachmentsOf, submitAttachments, useReplyDrafts } from './review-attachments';
import { InlineReviewOverlay } from './inline-review';
import {
  loadAuthorProfile,
  normalizeAuthorName,
  prepareUploadedAvatar,
  saveAuthorProfile,
  serializeAvatarExtension,
} from './review-author.mjs';
import { DEFAULT_PORTRAIT_ID } from './review-portraits.mjs';
import { canVerifyItem } from '../inspector/change-sheet-model.mjs';

const newId = () => 'a-' + crypto.randomUUID();
const timestamp = () => new Date().toISOString();
const emptyItems = [];
const repliesOf = note => Array.isArray(note?.['x-replies'])
  ? note['x-replies'].filter(reply => typeof reply?.id === 'string' && typeof reply.text === 'string')
  : emptyItems;

export function waitForFrame(bridges, scene, route, previousKey) {
  function ready() {
    const frame = bridges.get(scene);
    return frame?.ready && (!previousKey || previousKey !== frame.documentKey) && (!route || frame.state.route === route) ? frame : null;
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

export function useCanvasReview({
  data,
  storage,
  patchDocument,
  selectBoard,
  boards,
  bridges,
  mode,
  selected,
  changeItemsByAnnotationId = null,
  onOpenHistory,
}) {
  const stored = data.annotations?.items ?? emptyItems;
  const items = useMemo(() => stored.filter(item => {
    const sheetItem = changeItemsByAnnotationId?.get(item.id);
    if (sheetItem) {
      if (sheetItem.status === 'verified' || sheetItem.removedFromSource) return false;
      if (sheetItem.legacyResolved) return false;
      return true;
    }
    return item.status !== 'resolved';
  }), [stored, changeItemsByAnnotationId]);
  const replies = useReplyDrafts(stored);
  const [authorProfile, setAuthorProfile] = useState(() => loadAuthorProfile(storage));
  const [pinHighlight, setPinHighlight] = useState(null);
  const [rowHighlight, setRowHighlight] = useState(null);
  const [active, setActive] = useState(null);
  const [savedId, setSavedId] = useState(null);
  const [draft, setDraft] = useState(null);
  const [parked, setParked] = useState([]);
  const [remove, setRemove] = useState(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [inspectorMessage, setInspectorMessage] = useState('');
  const busy = useRef(false);
  const frame = bridges.get(selected);
  const documentKey = frame?.documentKey;
  const note = stored.find(item => item.id === active) ?? null;
  const identity = normalizeAuthorName(authorProfile?.name);
  const noteMissing = Boolean(active && (!note || !boards.has(note.scene)));
  const editedReplyMissing = Boolean(draft?.replyId && !noteMissing && !repliesOf(note).some(reply => reply.id === draft.replyId));

  useEffect(() => {
    if (savedId && stored.some(item => item.id === savedId)) {
      setActive(savedId);
      setSavedId(null);
    }
  }, [savedId, stored]);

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

  const persistProfile = useCallback((next, rawName = undefined) => {
    const normalized = {
      version: 1,
      name: normalizeAuthorName(next.name),
      avatar: next.avatar ?? { kind: 'preset', id: DEFAULT_PORTRAIT_ID },
    };
    saveAuthorProfile(storage, normalized);
    setAuthorProfile({
      ...normalized,
      ...(rawName !== undefined ? { rawName } : {}),
    });
  }, [storage]);

  const changeAuthorName = useCallback(rawValue => {
    const raw = typeof rawValue === 'string' ? rawValue : '';
    setAuthorProfile(prev => {
      const normalizedName = normalizeAuthorName(raw);
      const next = {
        version: 1,
        name: normalizedName,
        avatar: prev?.avatar ?? { kind: 'preset', id: DEFAULT_PORTRAIT_ID },
      };
      saveAuthorProfile(storage, next);
      return { ...next, rawName: raw };
    });
  }, [storage]);

  const selectAuthorPreset = useCallback(presetId => {
    setAuthorProfile(prev => {
      const next = {
        version: 1,
        name: normalizeAuthorName(prev?.name),
        avatar: { kind: 'preset', id: presetId },
        ...(prev?.rawName !== undefined ? { rawName: prev.rawName } : {}),
      };
      saveAuthorProfile(storage, next);
      return next;
    });
  }, [storage]);

  const uploadAuthorAvatar = useCallback(async file => {
    const avatar = await prepareUploadedAvatar(file);
    persistProfile({ name: authorProfile?.name, avatar }, authorProfile?.rawName);
  }, [authorProfile?.name, authorProfile?.rawName, persistProfile]);

  const resetAuthorAvatar = useCallback(() => {
    persistProfile({
      name: authorProfile?.name,
      avatar: { kind: 'preset', id: DEFAULT_PORTRAIT_ID },
    }, authorProfile?.rawName);
  }, [authorProfile?.name, authorProfile?.rawName, persistProfile]);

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
  }

  async function open(item, scroll = false, focusBoard = selectBoard) {
    if (!item || busy.current) return { ok: false, located: false };
    closeDraft();
    setSavedId(null);
    focusBoard(item.scene);
    setMessage('');
    setInspectorMessage('');
    const targetFrame = bridges.get(item.scene);
    let located = true;
    if (scroll && (item['x-anchor'] || (targetFrame?.ready && item.scrollY !== undefined))) {
      setActive(null);
      busy.current = true;
      located = false;
      try {
        let target = targetFrame;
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
              } else {
                located = result?.located === true;
              }
            } catch (error) {
              setInspectorMessage(error.message);
            }
          }
        }
        if (!located && target?.ready && item.scrollY !== undefined) {
          await target.request('scrollTo', { x: target.state.scrollX, y: item.scrollY });
          if (!item['x-anchor']) located = true;
        }
      } catch {
        setInspectorMessage('无法滚动到标注位置。');
      } finally {
        busy.current = false;
      }
    }
    setActive(item.id);
    return { ok: true, located };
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
    const anchor = {
      scene: board.id,
      point,
      device: state?.viewport ?? contentSize(board),
      scrollY: Math.max(0, state?.scrollY ?? 0),
      sceneTitle: board.title,
      ...(state && { route: state.route }),
    };
    if (domAnchor) anchor['x-anchor'] = domAnchor;
    const id = newId();
    setDraft({ type: 'add', id, anchor, text: '' });
    const targetFrame = bridges.get(board.id);
    if (!domAnchor && targetFrame?.ready) {
      void targetFrame.request('captureAnchor', { x: point.x * state.viewport.w, y: point.y * state.viewport.h }).then(result => {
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
      const targetBoard = boards.get(selected);
      if (message.type === 'annotation-add' && targetBoard && point?.width > 0 && point?.height > 0) {
        addFromFrame.current(targetBoard, { x: point.x / point.width, y: point.y / point.height }, anchor);
      }
    });
  }, [frame, documentKey, mode, selected, boards]);

  function resume(parkedDraft) {
    if (!parkedDraft || busy.current) return;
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
    if (!remove && (!draft || draft.type === 'add') && document.activeElement?.closest('.canvas-inline-stage')) {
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
    setDraft({
      type: 'edit',
      id: item.id,
      replyId: reply?.id,
      text: (reply ?? item).text,
      baseText: (reply ?? item).text,
      etag: data.etags.annotations,
    });
  }

  function submit(textOrEvent) {
    if (typeof textOrEvent?.preventDefault === 'function') {
      textOrEvent.preventDefault();
    }
    if (!draft) return;
    const rawText = typeof textOrEvent === 'string' ? textOrEvent : draft.text;
    const text = String(rawText ?? '').trim();
    const editingReply = draft.replyId && repliesOf(note).find(reply => reply.id === draft.replyId);
    if ((!text && !attachmentsOf(editingReply).length) || text.length > 2000) return;
    const { id, replyId } = draft;
    const adding = draft.type === 'add';
    const body = adding ? {
      op: 'add',
      item: {
        id,
        ...draft.anchor,
        text,
        author: identity,
        'x-author-avatar': serializeAvatarExtension(authorProfile?.avatar),
        createdAt: timestamp(),
        status: 'open',
      },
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
    if (typeof event?.preventDefault === 'function') {
      event.preventDefault();
    }
    if (!note) return;
    const id = note.id;
    const { text, attachments, waiting } = replies.get(id);
    if (waiting || (!text.trim() && !attachments.length) || text.length > 2000) return;
    const reply = {
      id: newId(),
      text: text.trim(),
      author: identity,
      'x-author-avatar': authorProfile.avatar,
      createdAt: timestamp(),
    };
    void update(async () => {
      if (attachments.length) reply['x-attachments'] = await submitAttachments(attachments);
      return { op: 'reply', id, reply };
    }, data.etags.annotations, {
      replay: (result, final) => !final && result.data?.items?.some(item => item.id === id),
      saved: () => replies.reset(id),
    });
  }

  function resolveComment(id) {
    const item = changeItemsByAnnotationId?.get(id);
    if (!item || item.status !== 'pending' || item.activeBatchId || item.deliveredRevision) return;
    return update({ op: 'update', id, changes: { status: 'resolved' } }, data.etags.annotations, {
      saved() {
        if (active === id) { setDraft(null); setActive(null); }
      },
      messageTo: active === id ? setMessage : setInspectorMessage,
    });
  }

  return {
    items,
    stored,
    onOpenHistory,
    pinHighlight, setPinHighlight, rowHighlight, setRowHighlight, resolveComment,
    active,
    note,
    draft,
    parked,
    remove,
    pending,
    message,
    inspectorMessage,
    author: identity,
    authorProfile,
    replies,
    changeAuthor: changeAuthorName,
    changeAuthorName,
    selectAuthorPreset,
    uploadAuthorAvatar,
    resetAuthorAvatar,
    add,
    open,
    leave,
    resume,
    dismissExpanded,
    submit,
    sendReply,
    edit,
    cancelEdit: () => setDraft(null),
    setContent: text => setDraft(previous => previous && { ...previous, text }),
    requestDelete: (item, reply) => { setMessage(''); setRemove({ id: item.id, replyId: reply?.id }); },
    cancelDelete: () => setRemove(null),
    confirmDelete: () => {
      const { id, replyId } = remove;
      const body = replyId ? { op: 'deleteReply', id, replyId } : { op: 'delete', id };
      return update(body, data.etags.annotations, {
        saved() {
          if (!replyId && active === id) setActive(null);
          setRemove(null);
        },
      });
    },
    closeActive: () => {
      setActive(null);
      setDraft(null);
    },
  };
}

export function CanvasAnnotations({
  scene,
  review,
  bridges,
  area,
  visible,
  overlays = true,
  mode = 'preview',
  pointer = null,
  changeItemsByAnnotationId = null,
  onMarkVerified,
  onZoomCluster,
}) {
  const projection = useReviewProjection({ scene, review, bridges, area, visible });
  const itemsById = useMemo(
    () => new Map(review.stored.map(item => [item.id, item])),
    [review.stored],
  );
  const isAdding = review.draft?.type === 'add';
  const activeNote = isAdding ? null : review.note;
  const activeBoard = activeNote ? scene.boards.find(entry => entry.id === activeNote.scene) : null;
  const activeState = activeBoard ? bridges.get(activeBoard.id)?.state : null;
  const drifted = Boolean(activeNote && activeBoard && activeState && (
    (activeNote.route !== undefined && activeState.route !== activeNote.route)
    || (activeNote.device && (activeState.viewport.w !== activeNote.device.w || activeState.viewport.h !== activeNote.device.h))
    || (activeNote.sceneTitle !== undefined && activeBoard.title !== activeNote.sceneTitle)
  ));
  const activeChangeItem = activeNote ? changeItemsByAnnotationId?.get(activeNote.id) : null;
  const canVerify = Boolean(activeChangeItem && canVerifyItem(activeChangeItem));
  const replyDraft = activeNote ? review.replies.get(activeNote.id) : undefined;

  const themeSnapshot = useSyncExternalStore(
    themeStore ? themeStore.subscribe : () => () => {},
    themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }),
    () => ({ mode: 'light' }),
  );
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';

  return createPortal(<Theme theme={neutralTheme} mode={themeMode}>
    <InlineReviewOverlay
      visible={Boolean(visible)}
      onOpenHistory={review.onOpenHistory}
      hoveredId={review.pinHighlight} onHoverChange={review.setPinHighlight}
      rowHighlight={review.rowHighlight}
      onResolve={activeChangeItem?.status === 'pending' && !activeChangeItem.legacyResolved &&
        !activeChangeItem.activeBatchId && !activeChangeItem.deliveredRevision ? review.resolveComment : undefined}
      showPassivePins={overlays}
      commentMode={mode === 'comment'}
      pointer={pointer}
      pins={projection?.pins ?? []}
      itemsById={itemsById}
      activeNote={activeNote}
      activePoint={!isAdding && activeNote ? projection?.anchor : null}
      draft={review.draft}
      draftPoint={isAdding ? projection?.anchor : null}
      parked={projection?.parked ?? []}
      bounds={projection?.bounds}
      zoom={projection?.zoom ?? 1}
      authorProfile={review.authorProfile}
      replyDraft={replyDraft}
      pending={review.pending}
      message={review.message}
      drifted={drifted}
      canVerify={canVerify}
      removeTarget={review.remove}
      onOpen={item => void review.open(item)}
      onResumeDraft={entry => {
        const parkedDraft = review.parked.find(item => item.id === entry?.id);
        if (parkedDraft) review.resume(parkedDraft);
      }}
      onZoomCluster={onZoomCluster}
      onChangeDraftText={review.setContent}
      onSubmitDraft={text => review.submit(text)}
      onStartEdit={review.edit}
      onSaveEdit={text => review.submit(text)}
      onCancelEdit={review.cancelEdit}
      onRequestDelete={review.requestDelete}
      onConfirmDelete={review.confirmDelete}
      onCancelDelete={review.cancelDelete}
      onChangeReplyText={review.replies.text}
      onEnqueueReplyFiles={review.replies.enqueue}
      onRemoveReplyAttachment={review.replies.remove}
      onSendReply={() => review.sendReply()}
      onMarkVerified={note => onMarkVerified?.(note)}
      onDismiss={review.dismissExpanded}
      onChangeAuthorName={review.changeAuthorName}
      onSelectAuthorPreset={review.selectAuthorPreset}
      onUploadAuthorAvatar={review.uploadAuthorAvatar}
      onResetAuthorAvatar={review.resetAuthorAvatar}
    />
  </Theme>, document.body);
}
