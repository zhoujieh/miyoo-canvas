import React, { useEffect, useRef, useState } from 'react';
import { AlertDialog } from '@astryxdesign/core/AlertDialog';
import { Button } from '@astryxdesign/core/Button';
import { Card } from '@astryxdesign/core/Card';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { TextInput } from '@astryxdesign/core/TextInput';
import { Text } from '@astryxdesign/core/Text';
import { VStack } from '@astryxdesign/core/VStack';
import { ArrowUp, Pencil, Trash2, X } from 'lucide-react';
import { AnnotationInput } from './annotation-input';
import { formatAnnotationTime } from './annotation-time.mjs';
import { writeMessage } from './canvas-data';
import { ShortcutTooltip } from './shortcut-tooltip';
import { useBridgeUpdates } from './board-bridge';

const authorKey = 'miyoo-canvas-annotation-author';
const newId = () => 'a-' + crypto.randomUUID();
const timestamp = () => new Date().toISOString();

const contentSize = ({ device }) => ({
  w: device.w - device.left - device.right,
  h: device.h - device.top - device.bottom,
});

export function useCanvasReview({ data, storage, patchDocument, selectBoard, boards, bridges }) {
  const items = data.annotations?.items ?? [];
  const [author, setAuthor] = useState(() => {
    try { return storage?.getItem(authorKey) ?? '我'; } catch { return '我'; }
  });
  const [active, setActive] = useState(null);
  const [draft, setDraft] = useState(null);
  const [remove, setRemove] = useState(null);
  const [pending, setPending] = useState(false);
  const [message, setMessage] = useState('');
  const [inspectorMessage, setInspectorMessage] = useState('');
  const busy = useRef(false);
  const note = items.find(item => item.id === active);
  const identity = author.trim() || '我';

  const draftTarget = draft && draft.type !== 'add' && items.find(item => item.id === draft.id);
  const draftTargetMissing = draft && draft.type !== 'add' && (!draftTarget || !boards.has(draftTarget.scene));

  useEffect(() => {
    if (!draftTargetMissing) return;
    setDraft(null);
    setActive(null);
    setMessage('目标标注已删除，草稿已关闭。');
  }, [draftTargetMissing]);

  function changeAuthor(value) {
    setAuthor(value);
    try { storage?.setItem(authorKey, value); } catch { /* 本机偏好不可写时保留会话值。 */ }
  }

  function startDraft(value) {
    setMessage('');
    setDraft(value);
  }

  async function open(item, scroll = false) {
    if (busy.current || (draft && !draftTargetMissing)) return;
    selectBoard(item.scene);
    setMessage('');
    const frame = bridges.get(item.scene);
    if (scroll && frame?.ready && item.scrollY !== undefined) {
      busy.current = true;
      try {
        await frame.request('scrollTo', { x: frame.state.scrollX, y: item.scrollY });
      } catch {
        setMessage('无法滚动到标注位置。');
      } finally {
        busy.current = false;
      }
    }
    setActive(item.id);
  }

  function add(board, point) {
    if (busy.current || (draft && !draftTargetMissing)) return;
    selectBoard(board.id);
    setActive(null);
    const state = bridges.get(board.id)?.state;
    const anchor = { point, device: state?.viewport ?? contentSize(board), scrollY: Math.max(0, state?.scrollY ?? 0),
      sceneTitle: board.title, ...(state && { route: state.route }) };
    startDraft({ type: 'add', board, anchor, text: '' });
  }

  function dismissExpanded() {
    if (busy.current) return Boolean(remove || draft || active);
    if (remove) setRemove(null);
    else if (draft) setDraft(null);
    else if (active) setActive(null);
    else return false;
    setMessage('');
    return true;
  }

  async function update(body, etag, onSuccess, onConflict, showMessage = setMessage) {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    showMessage('');
    try {
      const result = await patchDocument('annotations', body, etag);
      if (result.status === 409 && onConflict) await onConflict(result);
      else if (result.ok) onSuccess?.();
      else showMessage(writeMessage(result));
    } catch {
      showMessage('无法保存标注，请检查画板服务连接。');
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  function submit(event) {
    event.preventDefault();
    const text = draft?.text.trim();
    if (!text || text.length > 2000) return;
    let body;
    if (draft.type === 'add') {
      const { board, anchor } = draft;
      body = { op: 'add', item: { id: newId(), scene: board.id, ...anchor, text, author: identity, createdAt: timestamp(),
        status: 'open' } };
    } else if (draft.type === 'edit') {
      body = { op: 'update', id: draft.id, changes: { text } };
    } else {
      body = { op: 'reply', id: draft.id, reply: { id: newId(), text, author: identity, createdAt: timestamp() } };
    }
    function saved() {
      setDraft(null);
      if (body.item) setActive(body.item.id);
    }

    async function reconcile(conflict) {
      const currentItem = result => result.data?.items?.find(item => item.id === draft.id);
      const canReplay = draft.type === 'add' || (draft.type === 'reply' ? currentItem(conflict) :
        currentItem(conflict)?.text === draft.baseText);
      let result = conflict;
      if (canReplay && conflict.etag && conflict.data) {
        result = await patchDocument('annotations', body, conflict.etag);
        if (result.ok) {
          saved();
          return;
        }
      }
      if (result.status === 409 && draft.type !== 'add' && result.data && !currentItem(result)) {
        setDraft(null);
        setActive(null);
        setMessage('目标标注已删除，草稿已关闭。');
        return;
      }
      if (result.status === 409 && draft.type === 'edit' && currentItem(result)) {
        setDraft(previous => previous && { ...previous, etag: result.etag, baseText: currentItem(result).text });
        setMessage('标注在编辑期间已变化，草稿已保留。核对后可再次提交。');
      } else setMessage(writeMessage(result));
    }

    void update(body, draft.type === 'edit' ? draft.etag : data.etags.annotations, saved, reconcile);
  }

  return {
    items, active, note, draft, remove, pending, message, inspectorMessage, author, changeAuthor, add, open, dismissExpanded, submit,
    setContent: text => setDraft(previous => previous && { ...previous, text }),
    edit: () => startDraft({ type: 'edit', id: note.id, text: note.text, baseText: note.text, etag: data.etags.annotations }),
    reply: () => startDraft({ type: 'reply', id: note.id, text: '' }),
    toggleStatus: (item, inInspector) => update({
      op: 'update', id: item.id, changes: { status: item.status === 'resolved' ? 'open' : 'resolved' },
    }, data.etags.annotations, undefined, undefined, inInspector ? setInspectorMessage : setMessage),
    requestDelete: () => { setMessage(''); setRemove({ id: note.id }); },
    confirmDelete: () => update({ op: 'delete', id: remove.id }, data.etags.annotations, () => {
      setActive(null);
      setRemove(null);
    }),
  };
}

function Composer({ review }) {
  const { draft, pending } = review;
  const label = { add: '标注内容', edit: '编辑标注内容', reply: '回复内容' }[draft.type];
  return <form className="canvas-comment-composer" onSubmit={review.submit} onKeyDown={event => {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.target.tagName !== 'TEXTAREA') return;
    if (event.key === 'Enter' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !event.altKey) review.submit(event);
  }}>
    <VStack gap={1}>
      <AnnotationInput label={label} placeholder={draft.type === 'reply' ? '添加回复' : '添加标注'} value={draft.text}
        hasAutoFocus isDisabled={pending} onChange={review.setContent} />
      <HStack gap={1} justify="end">
        <ShortcutTooltip label="取消" shortcut="Esc"><IconButton size="sm" variant="ghost" label="取消"
          icon={<Icon icon={X} />} isDisabled={pending} onClick={review.dismissExpanded} /></ShortcutTooltip>
        <ShortcutTooltip label="保存" shortcut="Enter · Shift+Enter 换行"><IconButton size="sm" variant="primary"
          type="submit" label="保存" icon={<Icon icon={ArrowUp} />} isDisabled={!draft.text.trim() || pending} /></ShortcutTooltip>
      </HStack>
    </VStack>
  </form>;
}

function AnnotationText({ item }) {
  const time = typeof item.createdAt === 'string' ? formatAnnotationTime(item.createdAt) : '';
  const author = typeof item.author === 'string' ? item.author : '';
  return <VStack gap={0.5}>
    {(author || time) && <Text type="caption" color="secondary">{[author, time].filter(Boolean).join(' · ')}</Text>}
    <Text className="canvas-annotation-message">{item.text}</Text>
  </VStack>;
}

function StatusAction({ item, review, inInspector = false }) {
  if (item.status === 'orphaned') return null;
  const label = item.status === 'resolved' ? '重新打开' : '标为已解决';
  return <HStack justify="end">
    <Button size="sm" variant="secondary" data-annotation-status-action={label} isDisabled={review.pending}
      onClick={() => review.toggleStatus(item, inInspector)}>{label}</Button>
  </HStack>;
}

function Detail({ review, board, state }) {
  const note = review.note;
  const replies = Array.isArray(note['x-replies']) ? note['x-replies'].filter(reply => typeof reply?.text === 'string') : [];
  const current = state?.viewport ?? contentSize(board);
  const changed = (note.sceneTitle !== undefined && note.sceneTitle !== board.title) ||
    (note.device && (note.device.w !== current.w || note.device.h !== current.h)) ||
    (note.route !== undefined && state && note.route !== state.route);
  return <VStack gap={2}>
    {review.draft?.type === 'edit' ? <>
      <Composer review={review} />
      <StatusAction item={note} review={review} />
    </> : <AnnotationText item={note} />}
    {changed && <Text type="caption" color="secondary">页面路由、内容区尺寸或画板标题已变化，标注可能已漂移。</Text>}
    {replies.map((item, index) => <AnnotationText key={index} item={item} />)}
    {review.draft?.type === 'reply' && <Composer review={review} />}
    {!review.draft && <HStack gap={1} align="center">
      <Button size="sm" variant="secondary" onClick={review.reply}>回复</Button>
      <IconButton size="sm" variant="ghost" label="编辑标注" tooltip="编辑标注" icon={<Icon icon={Pencil} />} onClick={review.edit} />
      <IconButton size="sm" variant="ghost" label="删除标注" tooltip="删除标注" icon={<Icon icon={Trash2} />} onClick={review.requestDelete} />
      <ShortcutTooltip label="关闭标注" shortcut="Esc"><IconButton size="sm" variant="ghost" label="关闭标注"
        icon={<Icon icon={X} />} onClick={review.dismissExpanded} /></ShortcutTooltip>
    </HStack>}
  </VStack>;
}

function pointPosition(board, item, state) {
  const { w, h } = contentSize(board);
  const y = (item.scrollY ?? 0) + item.point.y * (item.device?.h ?? h) - Math.max(0, state?.scrollY ?? 0);
  return {
    visible: y >= 0 && y <= h,
    style: {
      '--miyoo-point-x': (board.x + board.device.left + item.point.x * w) + 'px',
      '--miyoo-point-y': (board.y + board.device.top + Math.min(h, Math.max(0, y))) + 'px',
    },
  };
}

export function CanvasAnnotations({ scene, review, bridges }) {
  useBridgeUpdates(bridges);
  const boards = new Map(scene.boards.map(board => [board.id, board]));
  const target = review.draft?.type === 'add'
    ? { scene: review.draft.board.id, ...review.draft.anchor }
    : review.note;
  const board = boards.get(target?.scene);
  const state = bridges.get(board?.id)?.state;
  const position = board && pointPosition(board, target, state);
  return <section className="canvas-annotations" aria-label="画板标注">
    {review.items.map((item, index) => {
      const owner = boards.get(item.scene);
      if (!owner) return null;
      const pin = pointPosition(owner, item, bridges.get(owner.id)?.state);
      if (!pin.visible) return null;
      return <span key={item.id} className="canvas-annotation-pin" style={pin.style}>
        <Button size="sm" label={'打开标注 ' + (index + 1)} tooltip={item.text} aria-pressed={review.active === item.id}
          variant={item.status === 'resolved' ? 'secondary' : 'primary'} className="canvas-screen-pin" data-status={item.status} onClick={() => review.open(item)}>{index + 1}</Button>
      </span>;
    })}
    {position?.visible && review.draft?.type === 'add' &&
      <span className="canvas-annotation-pin canvas-annotation-anchor" style={position.style} aria-hidden="true" />}
    {board && <section className="canvas-annotation-overlay" data-canvas-controls="" aria-label={review.draft?.type === 'add' ? '新建标注' : '标注详情'}
      style={position.style}>
      <Card padding={2} elevation="med" className="canvas-annotation-card">
        {review.draft?.type === 'add' ? <Composer review={review} /> : <Detail review={review} board={board} state={state} />}
        {review.message && !review.remove && <Text role="status" type="caption">{review.message}</Text>}
      </Card>
    </section>}
    {review.remove && <AlertDialog isOpen onOpenChange={open => { if (!open) review.dismissExpanded(); }}
      title="删除标注？" description={review.message || '这条标注及其回复将被删除。'} actionLabel="删除" cancelLabel="取消"
      isActionLoading={review.pending} onAction={review.confirmDelete} />}
  </section>;
}

export function ReviewInspector({ review, selected, boards }) {
  const notes = review.items.filter(item => item.scene === selected);
  const orphaned = review.items.filter(item => !boards.has(item.scene) || item.status === 'orphaned');
  return <VStack gap={2} className="inspector-fields">
    <TextInput label="评论作者" value={review.author} onChange={review.changeAuthor} placeholder="我" />
    <Text weight="semibold">当前画板评论</Text>
    {!notes.length && <Text type="caption" color="secondary">暂无评论</Text>}
    {notes.map(item => <VStack key={item.id} gap={0.5} data-annotation-id={item.id}>
      <Button size="sm" variant="ghost" label={item.text} onClick={() => review.open(item, true)}>
        <Text maxLines={2} className="canvas-annotation-message">{item.text}</Text>
      </Button>
      <StatusAction item={item} review={review} inInspector />
    </VStack>)}
    {!!orphaned.length && <VStack gap={1}>
      <Text weight="semibold">孤立标注（{orphaned.length}）</Text>
      {orphaned.map(item => <Text key={item.id} type="caption" color="secondary">
        {item.sceneTitle || item.scene} · {item.text}
      </Text>)}
    </VStack>}
    {review.inspectorMessage && <Text role="status" type="caption">{review.inspectorMessage}</Text>}
    {review.message && !review.remove && (!review.note || !boards.has(review.note.scene)) &&
      <Text role="status" type="caption">{review.message}</Text>}
    {review.draft?.type === 'add' && !boards.has(review.draft.board.id) &&
      <Text role="status">画板已删除，草稿仍保留。按 Esc 取消草稿。</Text>}
  </VStack>;
}
