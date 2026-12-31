// @ts-check
import React, { Suspense, lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS, BRIDGE_INSPECTION_EVENTS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import { safeRandomUUID } from '@miyoo/schema/uuid';
import { createPortal } from 'react-dom';
import { MiYooProvider, canvasTheme } from '../ui/workspace-controls';
import { themeStore } from '../workspace/theme.mjs';
import { writeMessage } from '../canvas/canvas-data';
import { contentSize, shouldRunReviewProjection, useReviewProjection } from './review-position';
import { attachmentsOf, submitAttachments, useReplyDrafts } from './review-attachments-model.mjs';
import { PIN_SIZE, createFreeCanvasDraft, filterVisibleReviewItems, isClientPointInCommentSafeZone, markerCameraShift, parkDraftEntry, waitForFrame } from './review-geometry.mjs'; export { filterVisibleReviewItems, waitForFrame };
const InlineReviewOverlay = /** @type {import('react').ComponentType<any>} */ (lazy(() => import('./inline-review').then(m => ({ default: m.InlineReviewOverlay }))));
import {
  derivePublicReviewerDefaults,
  loadAuthorProfile,
  normalizeAuthorName,
  prepareUploadedAvatar,
  saveAuthorProfile,
  serializeAvatarExtension,
} from './review-author.mjs';
import { DEFAULT_PORTRAIT_ID } from './review-portraits.mjs';
import { buildVoiceCommitPatch } from './voice-comment-model.mjs';
import { canVerifyItem } from '../inspector/change-sheet-model.mjs';
import { companionStreamStore } from '../agents/companion-stream-store.mjs';
import { createCapabilityGate } from '../workspace/capabilities.mjs';
import { buildAnnotationHistoryCommand, pruneDeliveredCommentCommands } from '../history/comment-commands.mjs';

const newId = () => 'a-' + safeRandomUUID();
const timestamp = () => new Date().toISOString();
const emptyItems = /** @type {any[]} */ ([]);
const repliesOf = (/** @type {any} */ note) => Array.isArray(note?.['x-replies'])
  ? note['x-replies'].filter(reply => typeof reply?.id === 'string' && typeof reply.text === 'string')
  : emptyItems;

export function useCanvasReview(/** @type {any} */ {
  data, storage, patchDocument, selectBoard, boards, bridges, mode, selected,
  changeItemsByAnnotationId = null, onDirectDispatchComment, onRecallItem, onDismissActive,
  capabilities: capabilitiesProp, voice = null, currentSceneTabId = null, historyEngine = null,
}) {
  const capabilities = useMemo(
    () => capabilitiesProp ?? createCapabilityGate(data?.runtime),
    [capabilitiesProp, data?.runtime],
  );
  const { canWriteAnnotation, canManageAnnotation, viewerAuthorId, canEditAnnotation, canDeleteAnnotation } = capabilities;
  const reviewerDefaults = useMemo(
    () => (capabilities.serverMode === 'public-review' && canWriteAnnotation
      ? derivePublicReviewerDefaults(viewerAuthorId)
      : null),
    [capabilities.serverMode, canWriteAnnotation, viewerAuthorId],
  );
  const profileOptions = useMemo(
    () => (reviewerDefaults ? { defaultName: reviewerDefaults.name, defaultAvatar: reviewerDefaults.avatar } : {}),
    [reviewerDefaults],
  );
  const defaultAuthorName = reviewerDefaults?.name ?? '我';
  const defaultAuthorAvatar = useMemo(() => reviewerDefaults?.avatar ?? { kind: 'preset', id: DEFAULT_PORTRAIT_ID }, [reviewerDefaults?.avatar]);
  const stored = data.annotations?.items ?? emptyItems;
  const items = useMemo(
    () => filterVisibleReviewItems(stored, changeItemsByAnnotationId),
    [stored, changeItemsByAnnotationId],
  );
  const replies = useReplyDrafts(stored, { maxVideoBytes: data?.runtime?.maxMediaBytes });
  const [authorProfile, setAuthorProfile] = useState(() => loadAuthorProfile(storage, profileOptions));
  const [pinHighlight, setPinHighlight] = useState(/** @type {any} */ (null));
  const [rowHighlight, setRowHighlight] = useState(/** @type {any} */ (null));
  const [replying, setReplying] = useState(false);
  const [active, setActive] = useState(/** @type {any} */ (null));
  const [savedId, setSavedId] = useState(/** @type {any} */ (null));
  const [draft, setDraft] = useState(/** @type {any} */ (null));
  const [parked, setParked] = useState(/** @type {any[]} */ ([]));
  const [remove, setRemove] = useState(/** @type {any} */ (null));
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [inspectorMessage, setInspectorMessage] = useState('');
  const busy = useRef(false);
  const draftTextRef = useRef({ id: null, text: '' });
  const changeItemsRef = useRef(changeItemsByAnnotationId);
  changeItemsRef.current = changeItemsByAnnotationId;
  const storedRef = useRef(stored);
  storedRef.current = stored;
  const frame = bridges.get(selected);
  const documentKey = frame?.documentKey;
  const rawNote = stored.find((/** @type {any} */ item) => item.id === active) ?? null;
  const note = items.find((/** @type {any} */ item) => item.id === active) ?? null;
  const identity = normalizeAuthorName(authorProfile?.name, defaultAuthorName);
  const noteResolvedOrVerified = Boolean(active && rawNote && !note);
  const noteMissing = Boolean(active && (!rawNote || !boards.has(rawNote.scene)));
  const editedReplyMissing = Boolean(draft?.replyId && !noteMissing && !noteResolvedOrVerified && !repliesOf(note).some(reply => reply.id === draft.replyId));

  const useUnifiedCompanion = Boolean(capabilities.canCollaborateAgent && capabilities.serverMode !== 'public-review');
  if (savedId && stored.some((/** @type {any} */ item) => item.id === savedId)) {
    setDraft(null); setReplying(false); setSavedId(null);
    if (!useUnifiedCompanion) setActive(savedId);
  }

  useEffect(() => {
    if (parked.length && stored.length) {
      const storedIds = new Set(stored.map((/** @type {any} */ item) => item.id));
      if (parked.some(entry => storedIds.has(entry.id))) {
        setParked(previous => previous.filter(entry => !storedIds.has(entry.id)));
      }
    }
  }, [stored, parked]);

  useEffect(() => {
    if (noteResolvedOrVerified) {
      setActive(null);
      setDraft(null);
      setReplying(false);
    } else if (noteMissing) {
      setActive(null);
      setDraft(null);
      setInspectorMessage('目标标注已删除，草稿已关闭。');
    } else if (editedReplyMissing) {
      setDraft(null);
      setMessage('目标回复已删除，编辑已关闭。');
    }
  }, [noteResolvedOrVerified, noteMissing, editedReplyMissing]);

  const persistProfile = useCallback((/** @type {any} */ next, /** @type {any} */ rawName = undefined) => {
    const normalized = {
      version: 1,
      name: normalizeAuthorName(next.name, defaultAuthorName),
      avatar: next.avatar ?? defaultAuthorAvatar,
    };
    saveAuthorProfile(storage, normalized, profileOptions);
    setAuthorProfile({
      ...normalized,
      ...(rawName !== undefined ? { rawName } : {}),
    });
  }, [storage, defaultAuthorName, defaultAuthorAvatar, profileOptions]);

  const changeAuthorName = useCallback((/** @type {any} */ rawValue) => {
    const raw = typeof rawValue === 'string' ? rawValue : '';
    setAuthorProfile((/** @type {any} */ prev) => {
      const normalizedName = normalizeAuthorName(raw, defaultAuthorName);
      const next = {
        version: 1,
        name: normalizedName,
        avatar: prev?.avatar ?? defaultAuthorAvatar,
      };
      saveAuthorProfile(storage, next, profileOptions);
      return { ...next, rawName: raw };
    });
  }, [storage, defaultAuthorName, defaultAuthorAvatar, profileOptions]);

  const selectAuthorPreset = useCallback((/** @type {any} */ presetId) => {
    setAuthorProfile((/** @type {any} */ prev) => {
      const next = {
        version: 1,
        name: normalizeAuthorName(prev?.name, defaultAuthorName),
        avatar: { kind: 'preset', id: presetId },
        ...(prev?.rawName !== undefined ? { rawName: prev.rawName } : {}),
      };
      saveAuthorProfile(storage, next, profileOptions);
      return next;
    });
  }, [storage, defaultAuthorName, profileOptions]);

  const uploadAuthorAvatar = useCallback(async (/** @type {any} */ file) => {
    const avatar = await prepareUploadedAvatar(file);
    persistProfile({ name: authorProfile?.name, avatar }, authorProfile?.rawName);
  }, [authorProfile?.name, authorProfile?.rawName, persistProfile]);

  const resetAuthorAvatar = useCallback(() => {
    persistProfile({
      name: authorProfile?.name,
      avatar: defaultAuthorAvatar,
    }, authorProfile?.rawName);
  }, [authorProfile?.name, authorProfile?.rawName, defaultAuthorAvatar, persistProfile]);

  function closeDraft(/** @type {any} */ { discard = false, text } = {}) {
    const fallbackText = (draftTextRef.current.id && draftTextRef.current.id === draft?.id) ? draftTextRef.current.text : (draft?.text ?? '');
    const resolvedText = typeof text === 'string' ? text : fallbackText;
    draftTextRef.current = { id: null, text: '' };
    if (!discard && draft?.type === 'add' && resolvedText.trim()) {
      setParked(previous => parkDraftEntry(previous, draft, resolvedText, { savedId, stored }));
    }
    setDraft(null);
  }
  function openFreeDraft(/** @type {any} */ opts = {}) {
    if (!canWriteAnnotation || busy.current || (!opts.worldPoint && !opts.clientPoint)) return null;
    closeDraft(); setSavedId(null); setActive(null); setMessage(''); setInspectorMessage('');
    const nextDraft = createFreeCanvasDraft({ ...opts, fallbackSceneId: currentSceneTabId });
    setDraft(nextDraft);
    return nextDraft;
  }
  const updateParkedDraftText = (/** @type {any} */ draftId, /** @type {any} */ nextText) => {
    if (!draftId) return false;
    const val = String(nextText ?? '');
    setParked(previous => previous.map(entry => (entry?.id === draftId ? { ...entry, text: val } : entry)));
    if (draft?.id === draftId) setDraft((/** @type {any} */ prev) => (prev ? { ...prev, text: val } : prev));
    return true;
  };
  const deleteDraftAnnotation = (/** @type {any} */ id) => {
    const targetItem = id ? stored.find((/** @type {any} */ entry) => entry.id === id) : null;
    if (!targetItem || !canDeleteAnnotation(targetItem)) return Promise.resolve(false);
    return update({ op: 'delete', id }, data.etags.annotations, {
      saved() { if (active === id) setActive(null); if (remove?.id === id) setRemove(null); },
    });
  };
  const updateDraftAnnotationText = (/** @type {any} */ id, /** @type {any} */ nextText) => {
    const trimmed = String(nextText ?? '').trim();
    const targetItem = id ? stored.find((/** @type {any} */ entry) => entry.id === id) : null;
    if (!targetItem || !trimmed || !canEditAnnotation(targetItem) || targetItem.text === trimmed) return Promise.resolve(true);
    return update({ op: 'update', id, changes: { text: trimmed } }, data.etags.annotations);
  };
  const discardFreeDraft = (/** @type {any} */ draftId = null) => {
    let removed = false;
    if (draftId) {
      setParked(previous => {
        const next = previous.filter(entry => entry.id !== draftId);
        if (next.length !== previous.length) removed = true;
        return next;
      });
    }
    if (draft?.targetKind === 'free-canvas' && (!draftId || draft.id === draftId)) {
      closeDraft({ discard: true });
      removed = true;
    }
    return removed;
  };

  function leave() {
    if (busy.current) return;
    closeDraft(); setSavedId(null); setActive(null); setMessage(''); setInspectorMessage('');
  }

  async function open(/** @type {any} */ item, scroll = false, focusBoard = selectBoard, reply = true) {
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
          target = await waitForFrame(bridges, item.scene, undefined, undefined);
          if (target?.ready) {
            try {
              const trustDomain = (capabilities.serverMode === 'public-review' || item['x-trust-domain'] === 'public' || item['x-anchor']?.['x-trust-domain'] === 'public') ? 'public' : 'local';
              const restorePayload = () => ({
                anchor: item['x-anchor'],
                note: { id: item.id, anchor: item['x-anchor'], ...(item['x-trust-domain'] ? { 'x-trust-domain': item['x-trust-domain'] } : {}) },
                request: newId(),
                trustDomain,
              });
              const result = await target.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, restorePayload());
              if (result?.navigating) {
                target = await waitForFrame(bridges, item.scene, item['x-anchor'].route, target.documentKey);
                if (target) {
                  const after = await target.request(BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, restorePayload());
                  located = after?.located === true;
                }
              } else {
                located = result?.located === true;
              }
            } catch (error) {
              setInspectorMessage(/** @type {any} */ (error).message);
            }
          }
        }
        if (!located && target?.ready && item.scrollY !== undefined) {
          await target.request(BRIDGE_COMMANDS.SCROLL_TO, { x: target.state.scrollX, y: item.scrollY });
          if (!item['x-anchor']) located = true;
        }
      } catch {
        setInspectorMessage('无法滚动到标注位置。');
      } finally {
        busy.current = false;
      }
    }
    setReplying(reply);
    setActive(item.id);
    return { ok: true, located };
  }

  function add(/** @type {any} */ board, /** @type {any} */ point, /** @type {any} */ domAnchor) {
    if (!canWriteAnnotation || busy.current) return;
    if (voice?.isActive) {
      if (voice.isRecording) voice.collapse();
      return;
    }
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
    const id = newId(), autoVoice = voice?.commentDefaultInput === 'voice';
    if (autoVoice && voice?.inlineVoiceEnabled) {
      setDraft({ type: 'add', targetKind: 'board-element', id, anchor, text: '' });
      void voice.startCaptureSession({ id, captureId: `comment:new:${id}:${Date.now()}`, targetKind: 'new', anchor, draftText: '', sceneTabId: currentSceneTabId, inlineMode: true });
    } else if (autoVoice) {
      void voice.startCaptureSession({ id, targetKind: 'new', anchor, sceneTabId: currentSceneTabId, inlineMode: false }).then((/** @type {any} */ res) => { if (res?.fallbackText) setDraft({ type: 'add', targetKind: 'board-element', id, anchor, text: '' }); });
    } else setDraft({ type: 'add', targetKind: 'board-element', id, anchor, text: '' });
    const targetFrame = bridges.get(board.id);
    if (!domAnchor && targetFrame?.ready) {
      void targetFrame.request(BRIDGE_COMMANDS.CAPTURE_ANCHOR, { x: point.x * state.viewport.w, y: point.y * state.viewport.h }).then((/** @type {any} */ result) => {
        if (!result) return;
        setDraft((/** @type {any} */ previous) => previous?.id === id ? { ...previous, anchor: { ...previous.anchor, 'x-anchor': result } } : previous);
        voice?.updateAnchor?.(id, { 'x-anchor': result });
      }).catch((/** @type {unknown} */ err) => { console.debug?.('[canvas-review] 捕获锚点失败', err); });
    }
  }

  const addFromFrame = useRef(/** @type {any} */ (null));
  addFromFrame.current = add;
  useEffect(() => {
    if (!canWriteAnnotation || !documentKey || mode !== 'comment') return;
    // 镜头跳变或浮层退场时，按下可能命中父文档的 iframe 元素，
    // 而释放落在子文档。只接续父页实际收到的手势，子文档事件不会冒泡到这里。
    /** @type {any} */ let press;
    function cancelPress() { press = null; }
    function hitsFrame(/** @type {any} */ target, /** @type {any} */ x, /** @type {any} */ y) {
      return target.matches?.('iframe.board-live-frame[data-interactive="true"]') &&
        target.closest('.canvas-plane[data-mode="comment"]') &&
        !target.closest('[inert], [data-space-pan]') && target.closest('[data-board]')?.dataset.board === selected &&
        bridges.get(selected) === frame && frame.documentKey === documentKey &&
        document.elementFromPoint(x, y) === target;
    }
    function onFrameDown(/** @type {any} */ event) {
      cancelPress();
      if (event.isTrusted && event.isPrimary && event.button === 0 && !event.defaultPrevented &&
          event.pointerType === 'mouse' && hitsFrame(event.target, event.clientX, event.clientY)) {
        press = { target: event.target, x: event.clientX, y: event.clientY };
      }
    }
    function onFrameMove(/** @type {any} */ event) {
      if (press && Math.hypot(event.clientX - press.x, event.clientY - press.y) >= 4) cancelPress();
    }
    function finishPress(/** @type {any} */ clientX, /** @type {any} */ clientY) {
      const start = press;
      cancelPress();
      if (!start || Math.hypot(clientX - start.x, clientY - start.y) >= 4 || !hitsFrame(start.target, clientX, clientY) || isClientPointInCommentSafeZone({ x: clientX, y: clientY })) return;
      const box = start.target.getBoundingClientRect();
      const x = (clientX - box.left) / box.width;
      const y = (clientY - box.top) / box.height;
      const board = boards.get(selected);
      if (board && x >= 0 && x < 1 && y >= 0 && y < 1) addFromFrame.current(board, { x, y });
    }
    function onFrameClick(/** @type {any} */ event) {
      if (event.isTrusted && event.button === 0 && event.detail && !event.defaultPrevented &&
          event.target === press?.target) finishPress(event.clientX, event.clientY);
      else cancelPress();
    }
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    document.addEventListener('pointerdown', onFrameDown, options);
    document.addEventListener('pointermove', onFrameMove, options);
    document.addEventListener('click', onFrameClick, options);
    for (const type of ['pointercancel', 'keydown', 'wheel', 'visibilitychange']) {
      document.addEventListener(type, cancelPress, options);
    }
    const unsubscribe = frame.subscribeInspection((/** @type {any} */ message) => {
      const { point, anchor } = message;
      if (message.type === BRIDGE_INSPECTION_EVENTS.COMMENT_POINTER_RELEASE && point) finishPress(point.x, point.y);
      const targetBoard = boards.get(selected);
      if (message.type === BRIDGE_PAGE_TYPES.ANNOTATION_ADD && targetBoard && point?.width > 0 && point?.height > 0) {
        cancelPress();
        addFromFrame.current(targetBoard, { x: point.x / point.width, y: point.y / point.height }, anchor);
      }
    });
    return () => {
      controller.abort();
      unsubscribe();
    };
  }, [canWriteAnnotation, frame, documentKey, mode, selected, boards, bridges]);

  function resume(/** @type {any} */ parkedDraft) {
    if (!parkedDraft || busy.current) return;
    closeDraft();
    setSavedId(null);
    if (parkedDraft.targetKind !== 'free-canvas' && parkedDraft.anchor?.scene) {
      selectBoard(parkedDraft.anchor.scene);
    }
    setActive(null);
    setMessage('');
    setParked(previous => previous.filter(entry => entry.id !== parkedDraft.id));
    setDraft({
      ...parkedDraft,
      targetKind: parkedDraft.targetKind === 'free-canvas' ? 'free-canvas' : 'board-element',
      ...(parkedDraft.targetKind === 'free-canvas' ? { hoverPreview: false } : {}),
    });
  }

  function dismissExpanded() {
    if (!remove && !draft && !active && !savedId) return false;
    if (busy.current) return true;
    if (!remove && (!draft || draft.type === 'add') && document.activeElement?.closest('.canvas-inline-stage')) {
      /** @type {HTMLElement | null} */ (document.querySelector('#workspace-panel-canvas .canvas-plane'))?.focus({ preventScroll: true });
    }
    if (remove) setRemove(null);
    else if (draft) closeDraft();
    else { setActive(null); setSavedId(null); onDismissActive?.(); }
    setMessage('');
    return true;
  }

  async function update(/** @type {any} */ operation, /** @type {any} */ etag, /** @type {any} */ { replay, saved, messageTo = setMessage, recordHistory = true } = {}) {
    if (busy.current) return false;
    busy.current = true;
    setPending(true);
    messageTo('');
    const executeWrite = async (/** @type {any} */ snapshot) => {
      const beforeItems = snapshot?.data?.annotations?.items ?? storedRef.current;
      const body = typeof operation === 'function' ? await operation() : operation;
      const useEtag = (body?.op === 'update' || body?.op === 'editReply') ? etag : (snapshot?.etags?.annotations ?? etag);
      let result = await patchDocument('annotations', body, useEtag);
      if (result.status === 409 && replay && result.etag && result.data && replay(result)) {
        result = await patchDocument('annotations', body, result.etag);
      }
      if (result.ok) {
        const command = recordHistory && historyEngine
          ? buildAnnotationHistoryCommand({ body, result, beforeItems, sceneScopeId: currentSceneTabId, patchDocument, getSheetItem: (/** @type {any} */ id) => changeItemsRef.current?.get(id) })
          : null;
        saved?.();
        return { ok: true, command };
      }
      if (result.status !== 409 || !replay?.(result, true)) messageTo(writeMessage(result));
      return { ok: false };
    };
    try {
      const outcome = historyEngine ? await historyEngine.runAndPush(executeWrite) : await executeWrite(null);
      return Boolean(outcome?.ok);
    } catch (error) {
      messageTo(/** @type {any} */ (error).message || '无法保存标注，请检查画板服务连接。');
      return false;
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function edit(/** @type {any} */ item, /** @type {any} */ reply) {
    if (!canEditAnnotation(reply ?? item)) return;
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

  function submit(/** @type {any} */ textOrEvent, /** @type {any} */ draftOverride = null) {
    if (typeof textOrEvent?.preventDefault === 'function') {
      textOrEvent.preventDefault();
    }
    const targetDraft = draftOverride ?? draft;
    if (!targetDraft || targetDraft.targetKind === 'free-canvas') return Promise.resolve(false);
    const rawText = typeof textOrEvent === 'string' ? textOrEvent : targetDraft.text;
    const text = String(rawText ?? '').trim();
    const editingReply = targetDraft.replyId && repliesOf(note).find(reply => reply.id === targetDraft.replyId);
    const adding = targetDraft.type === 'add';
    if (adding ? !canWriteAnnotation : !canEditAnnotation(editingReply ?? note)) return Promise.resolve(false);
    if ((!text && !attachmentsOf(editingReply).length) || text.length > 2000) return Promise.resolve(false);
    const { id, replyId } = targetDraft;
    const rawAnchor = adding ? targetDraft.anchor?.['x-anchor'] : null;
    const cachedCrop = rawAnchor?.anchorId && !rawAnchor.cropRef ? companionStreamStore.getAnchorCrop(rawAnchor.anchorId) : null;
    const enrichedDraftAnchor = adding && cachedCrop
      ? { ...targetDraft.anchor, 'x-anchor': { ...rawAnchor, cropRef: cachedCrop } }
      : targetDraft.anchor;
    const body = adding ? {
      op: 'add',
      item: {
        id,
        ...enrichedDraftAnchor,
        text,
        author: identity,
        'x-author-avatar': serializeAvatarExtension(authorProfile?.avatar),
        createdAt: timestamp(),
        status: 'open',
      },
    } : replyId ? { op: 'editReply', id, replyId, text } : { op: 'update', id, changes: { text } };

    function replay(/** @type {any} */ result, /** @type {any} */ final) {
      if (adding) return !final;
      const current = result.data?.items?.find((/** @type {any} */ item) => item.id === id);
      const target = replyId ? repliesOf(current).find(reply => reply.id === replyId) : current;
      if (!final) return target?.text === targetDraft.baseText;
      if (!target) return false;
      setDraft((/** @type {any} */ previous) => previous && { ...previous, etag: result.etag, baseText: target.text });
      setMessage('评论在编辑期间已变化，草稿已保留。核对后可再次提交。');
      return true;
    }

    return update(body, adding ? data.etags.annotations : targetDraft.etag, {
      replay,
      saved() {
        if (draftOverride) setParked(previous => previous.filter(entry => entry.id !== id));
        else if (adding && !useUnifiedCompanion) setSavedId(id);
        else { setDraft(null); setActive(null); setSavedId(null); }
      },
    });
  }

  async function submitDirect(/** @type {any} */ textOrEvent, /** @type {any} */ options = {}) {
    if (typeof textOrEvent?.preventDefault === 'function') {
      textOrEvent.preventDefault();
    }
    const targetDraft = options?.parkedDraft ?? (options?.parkedDraftId ? parked.find(entry => entry.id === options.parkedDraftId) : null) ?? draft;
    if (!targetDraft || targetDraft.type !== 'add' || targetDraft.targetKind === 'free-canvas') return { ok: false };
    const annotationId = targetDraft.id;
    const boardId = targetDraft.anchor?.scene ?? selected ?? null;
    const ok = await submit(textOrEvent, targetDraft !== draft ? targetDraft : null);
    if (!ok) return { ok: false };
    if (onDirectDispatchComment) {
      setPending(true);
      try {
        const res = await onDirectDispatchComment(annotationId, options?.targetAgentId ?? null, { ...options, boardId });
        if (res?.ok && historyEngine) pruneDeliveredCommentCommands(historyEngine, /** @type {any} */ ({ annotationIds: [annotationId] }));
        return res;
      } finally {
        setPending(false);
      }
    }
    return { ok: true };
  }

  function sendReply(/** @type {any} */ eventOrText) {
    if (typeof eventOrText?.preventDefault === 'function') eventOrText.preventDefault();
    if (!canWriteAnnotation || !note) return Promise.resolve(false);
    const id = note.id, { text: draftText, attachments, waiting } = replies.get(id);
    const text = typeof eventOrText === 'string' ? eventOrText : draftText;
    if (waiting || (!text.trim() && !attachments.length) || text.length > 2000) return Promise.resolve(false);
    const reply = /** @type {Record<string, any>} */ ({ id: newId(), text: text.trim(), author: identity, 'x-author-avatar': authorProfile.avatar, createdAt: timestamp() });
    return update(async () => {
      if (attachments.length) reply['x-attachments'] = await submitAttachments(attachments);
      return { op: 'reply', id, reply };
    }, data.etags.annotations, {
      replay: (/** @type {any} */ result, /** @type {any} */ final) => !final && result.data?.items?.some((/** @type {any} */ item) => item.id === id),
      saved: () => replies.reset(id),
    });
  }

  async function sendReplyDirect(/** @type {any} */ eventOrOptions, /** @type {any} */ extraOptions = null) {
    if (!note) return { ok: false };
    const isDomEvent = typeof eventOrOptions?.preventDefault === 'function';
    const isTextOverride = typeof eventOrOptions === 'string';
    const options = extraOptions ?? (isDomEvent || isTextOverride ? null : eventOrOptions);
    const annotationId = note.id, boardId = note.scene ?? selected ?? null;
    const ok = await sendReply(isDomEvent || isTextOverride ? eventOrOptions : undefined);
    if (!ok) return { ok: false };
    if (onDirectDispatchComment) {
      setPending(true);
      try {
        const res = await onDirectDispatchComment(annotationId, options?.targetAgentId ?? null, { ...(options ?? {}), boardId });
        if (res?.ok && historyEngine) pruneDeliveredCommentCommands(historyEngine, /** @type {any} */ ({ annotationIds: [annotationId] }));
        return res;
      } finally {
        setPending(false);
      }
    }
    return { ok: true };
  }

  function resolveComment(/** @type {any} */ id) {
    if (!canManageAnnotation) return;
    const item = changeItemsByAnnotationId?.get(id);
    if (item && (item.status !== 'pending' || item.activeBatchId || item.deliveredRevision)) return;
    return update({ op: 'update', id, changes: { status: 'resolved' } }, data.etags.annotations, {
      saved() {
        if (active === id) { setDraft(null); setActive(null); }
      },
      messageTo: active === id ? setMessage : setInspectorMessage,
    });
  }

  function commitVoice(/** @type {any} */ { snapshot, summary, transcript, attachment }) {
    if (!canWriteAnnotation || !snapshot) return Promise.resolve(false);
    const body = buildVoiceCommitPatch({
      snapshot, summary, transcript, attachment, author: identity, replyId: newId(),
      avatar: serializeAvatarExtension(authorProfile?.avatar), replyAvatar: authorProfile?.avatar,
      createdAt: snapshot.createdAt || timestamp(),
    });
    const isReply = body.op === 'reply';
    return update(body, data.etags.annotations, {
      replay: (/** @type {any} */ result, /** @type {any} */ final) => !final && (!isReply || result.data?.items?.some((/** @type {any} */ item) => item.id === snapshot.replyNoteId)),
      saved: isReply ? undefined : () => setSavedId(snapshot.id),
    });
  }
  const fallbackVoiceToText = (/** @type {any} */ snap) => {
    if (!snap || snap.targetKind !== 'new' || !snap.anchor) return;
    setDraft({ type: 'add', id: snap.id, anchor: snap.anchor, text: snap.draftText || '' });
  };
  const startDraftVoice = (/** @type {any} */ currentDraft) => {
    if (!currentDraft || !voice) return;
    if (voice.inlineVoiceEnabled) {
      void voice.startCaptureSession({ id: currentDraft.id, captureId: `comment:new:${currentDraft.id}:${Date.now()}`, targetKind: 'new', anchor: currentDraft.anchor, draftText: currentDraft.text || '', sceneTabId: currentSceneTabId, inlineMode: true });
      return;
    }
    void voice.startCaptureSession({ id: currentDraft.id, targetKind: 'new', anchor: currentDraft.anchor, draftText: currentDraft.text || '', sceneTabId: currentSceneTabId, inlineMode: false })
      .then((/** @type {any} */ res) => { if (res?.ok) setDraft(null); });
  };
  const startReplyVoice = (/** @type {any} */ targetNote) => {
    if (!targetNote || !voice) return;
    const inline = Boolean(voice.inlineVoiceEnabled);
    const replySessionId = newId();
    void voice.startCaptureSession({ id: replySessionId, captureId: inline ? `comment:reply:${targetNote.id}:${Date.now()}` : replySessionId, targetKind: 'reply', replyNoteId: targetNote.id, draftText: inline ? (replies.get(targetNote.id)?.text || '') : '', sceneTabId: currentSceneTabId, inlineMode: inline });
  };

  return {
    items,
    stored,
    canWriteAnnotation,
    canManageAnnotation,
    viewerAuthorId,
    defaultAuthorName,
    defaultAuthorAvatar,
    canEditEntry: canEditAnnotation,
    canDeleteEntry: canDeleteAnnotation,
    pinHighlight, setPinHighlight, rowHighlight, setRowHighlight, resolveComment,
    active,
    replying,
    note,
    draft,
    parked,
    remove,
    pending,
    message,
    inspectorMessage,
    author: identity,
    authorProfile,
    confirmAuthorProfile: () => persistProfile(authorProfile, authorProfile?.rawName),
    replies,
    changeAuthor: changeAuthorName,
    changeAuthorName,
    selectAuthorPreset,
    uploadAuthorAvatar,
    resetAuthorAvatar,
    add,
    open,
    leave,
    closeDraft,
    openFreeDraft,
    updateParkedDraftText,
    deleteDraftAnnotation,
    updateDraftAnnotationText,
    discardFreeDraft,
    resume,
    dismissExpanded,
    submit,
    voice,
    commitVoice,
    fallbackVoiceToText,
    startDraftVoice,
    startReplyVoice,
    submitDirect: onDirectDispatchComment ? submitDirect : undefined,
    recallItem: onRecallItem,
    sendReply,
    sendReplyDirect: onDirectDispatchComment ? sendReplyDirect : undefined,
    edit,
    cancelEdit: () => setDraft(null),
    syncDraftText: (/** @type {any} */ id, /** @type {any} */ text) => { draftTextRef.current = { id, text: String(text ?? '') }; },
    setContent: (/** @type {any} */ text) => setDraft((/** @type {any} */ previous) => (previous && previous.id === draft?.id
      ? { ...previous, text, ...(previous.targetKind === 'free-canvas' ? { hoverPreview: false } : {}) }
      : previous)),
    requestDelete: (/** @type {any} */ item, /** @type {any} */ reply) => {
      if (!canDeleteAnnotation(reply ?? item)) return;
      setMessage('');
      setRemove({ id: item.id, replyId: reply?.id });
    },
    cancelDelete: () => setRemove(null),
    confirmDelete: () => {
      const { id, replyId } = remove;
      const targetItem = stored.find((/** @type {any} */ entry) => entry.id === id);
      const targetReply = replyId ? repliesOf(targetItem).find(reply => reply.id === replyId) : null;
      if (!canDeleteAnnotation(targetReply ?? targetItem)) return Promise.resolve(false);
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
      setSavedId(null);
      setReplying(false);
    },
  };
}

export function CanvasAnnotations(/** @type {any} */ {
  scene, review, bridges, area, visible, overlays = true, hidePassivePins = false, hideDraftComposer = false,
  suppressedBoardIds = null, mode = 'preview', hasWakeableAgent = true, canCreateSession = false,
  directTargetAgent = null, directNeedsAgentPick = false, directLaunchContext = null, directAgents = emptyItems,
  onSelectDirectTargetAgent = null, agents = emptyItems, pointer = null, pointerStore = null, changeItemsByAnnotationId = null,
  onMarkVerified, onCompleteComment, onMarkHandled, onZoomCluster, onPositionMarker, voice: voiceProp = null, parkedDraftHandlers = null,
}) {
  const voice = voiceProp ?? review.voice ?? null;
  const projectionActive = shouldRunReviewProjection({
    visible,
    hidePassivePins,
    hideDraftComposer,
    overlays,
    review,
    voiceState: voice?.state ?? null,
  });
  const projection = useReviewProjection({ scene, review, bridges, area, visible: projectionActive, voiceState: voice?.state ?? null });
  const itemsById = useMemo(
    () => new Map(review.items.map((/** @type {any} */ item) => [item.id, item])),
    [review.items],
  );
  const isAdding = review.draft?.type === 'add' && review.draft?.targetKind !== 'free-canvas';
  const positioned = useRef(/** @type {any} */ (null));
  useLayoutEffect(() => {
    if (!isAdding) { positioned.current = null; return; }
    const id = review.draft.id;
    if (positioned.current === id || projection?.anchorId !== id || !projection.anchor) return;
    positioned.current = id;
    const { dx, dy } = markerCameraShift({ x: projection.anchor.x + PIN_SIZE / 2, y: projection.anchor.y - PIN_SIZE / 2 }, projection.bounds);
    onPositionMarker(dx, dy);
  }, [isAdding, review.draft?.id, projection, onPositionMarker]);
  const suppressedBoards = useMemo(
    () => (suppressedBoardIds instanceof Set ? suppressedBoardIds : (suppressedBoardIds ? new Set(suppressedBoardIds) : null)),
    [suppressedBoardIds],
  );
  const activeNote = isAdding ? null : review.note;
  const displayed = activeNote ?? itemsById.get(review.pinHighlight);
  const activeBoard = displayed ? scene.boards.find((/** @type {any} */ entry) => entry.id === displayed.scene) : null;
  const activeState = activeBoard ? bridges.get(activeBoard.id)?.state : null;
  const drifted = Boolean(displayed && activeBoard && activeState && (
    (displayed.route !== undefined && activeState.route !== displayed.route)
    || (displayed.device && (activeState.viewport.w !== displayed.device.w || activeState.viewport.h !== displayed.device.h))
    || (displayed.sceneTitle !== undefined && activeBoard.title !== displayed.sceneTitle)
  ));
  // 保存后的首帧可能还没有新钉子的列表投影，沿用同一标记的落点。
  const pins = projection?.pins ?? emptyItems;
  const anchoredPins = activeNote && projection?.adding && projection.anchorId === activeNote.id && projection.anchor &&
    review.items.some((/** @type {any} */ item) => item.id === activeNote.id) && !pins.some((/** @type {any} */ pin) => pin.id === activeNote.id)
    ? [...pins, { ...projection.anchor, id: activeNote.id }] : pins;
  const activeChangeItem = displayed ? changeItemsByAnnotationId?.get(displayed.id) : null;
  const canVerify = Boolean(activeChangeItem && canVerifyItem(activeChangeItem));
  const replyDraft = activeNote ? review.replies.get(activeNote.id) : undefined;

  const themeSnapshot = useSyncExternalStore(themeStore ? themeStore.subscribe : () => () => {}, themeStore ? themeStore.getSnapshot : () => ({ mode: 'light' }), () => ({ mode: 'light' }));
  const themeMode = themeSnapshot?.mode === 'dark' ? 'dark' : 'light';
  if (!visible && !displayed && !review.draft && !review.remove && mode !== 'comment') return null;
  return createPortal(<MiYooProvider theme={canvasTheme} mode={themeMode}><Suspense fallback={null}><InlineReviewOverlay
      visible={Boolean(visible)} onHoverChange={review.setPinHighlight} rowHighlight={review.rowHighlight}
      onResolve={review.resolveComment} onCompleteComment={(/** @type {any} */ note) => (onCompleteComment ? onCompleteComment(note) : review.resolveComment(note?.id))}
      onMarkHandled={onMarkHandled} showPassivePins={overlays && !hidePassivePins} showParkedPins={overlays}
      hideDraftComposer={hideDraftComposer} suppressedBoardIds={suppressedBoards} commentMode={mode === 'comment'}
      hasWakeableAgent={hasWakeableAgent} canCreateSession={canCreateSession} targetAgent={directTargetAgent}
      needsAgentPick={directNeedsAgentPick} launchContext={directLaunchContext} onSelectTargetAgent={onSelectDirectTargetAgent}
      pointer={pointer} pointerStore={pointerStore} pins={anchoredPins} itemsById={itemsById} agents={directAgents.length ? directAgents : agents}
      changeItemsByAnnotationId={changeItemsByAnnotationId} activeNote={activeNote} replying={review.replying}
      activePoint={!isAdding && activeNote ? projection?.anchor : null} draft={review.draft}
      draftPoint={isAdding ? projection?.anchor : null} moving={projection?.moving} parked={projection?.parked ?? []}
      bounds={projection?.bounds} zoom={projection?.zoom ?? 1} authorProfile={review.authorProfile}
      replyDraft={replyDraft} pending={review.pending} message={review.message} drifted={drifted}
      canVerify={canVerify} removeTarget={review.remove} onOpen={(/** @type {any} */ item, reply = true) => void review.open(item, false, undefined, reply)}
      onResumeDraft={(/** @type {any} */ entry) => { const p = review.parked.find((/** @type {any} */ item) => item.id === entry?.id); if (p) review.resume(p); }} parkedDraftHandlers={parkedDraftHandlers}
      onZoomCluster={onZoomCluster} onChangeDraftText={review.setContent} onSubmitDraft={review.submit}
      onSubmitDirect={review.submitDirect} onRecallItem={review.recallItem} onStartEdit={review.edit}
      onSaveEdit={(/** @type {any} */ text) => review.submit(text)} onCancelEdit={review.cancelEdit} onRequestDelete={review.requestDelete}
      onConfirmDelete={review.confirmDelete} onCancelDelete={review.cancelDelete} onChangeReplyText={review.replies.text}
      onEnqueueReplyFiles={review.replies.enqueue} onRemoveReplyAttachment={review.replies.remove}
      onSendReply={(/** @type {any} */ textOrEvent) => review.sendReply(textOrEvent)} onSendReplyDirect={review.sendReplyDirect} onMarkVerified={(/** @type {any} */ note) => onMarkVerified?.(note)}
      onDismiss={review.dismissExpanded} onChangeAuthorName={review.changeAuthorName} onSelectAuthorPreset={review.selectAuthorPreset}
      onUploadAuthorAvatar={review.uploadAuthorAvatar} onResetAuthorAvatar={review.resetAuthorAvatar}
      voice={voice} voicePoint={projection?.voicePoint ?? null} onStartDraftVoice={review.startDraftVoice}
      onStartReplyVoice={review.startReplyVoice} canWriteAnnotation={review.canWriteAnnotation ?? true}
      canManageAnnotation={review.canManageAnnotation ?? true} canEditEntry={review.canEditEntry ?? null}
      defaultAuthorName={review.defaultAuthorName ?? '我'}
    /></Suspense></MiYooProvider>, document.body);
}
