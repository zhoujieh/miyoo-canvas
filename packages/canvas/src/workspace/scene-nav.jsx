import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { DndContext, MouseSensor, TouchSensor, pointerWithin, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { sceneNavGlyph } from './scene-nav-icons.mjs';
import { SceneIconPicker } from './scene-icon-picker';
import { createSceneOrder, moveScene, restoreSceneOrder } from './scene-order.mjs';
import { Collapse, sortablePosition } from '../ui/motion';
import { ListRow, SectionHeader } from '../ui';
import { ContextMenu } from '../ui/controls';
import { resolveInlineRename, resolveVisibleNavGroups } from './scene-navigation-model.mjs';
import { usePanelState } from '../ui/use-panel-state';

export function useSceneOrder(scope, storage) {
  const [store] = useState(() => createSceneOrder(scope, storage));
  const [groups, setGroups] = useState(store.initial);
  return {
    groups,
    reorder: (group, items) => setGroups(store.update(groups, group, items)),
  };
}

export function SceneEntry({
  scene,
  selected,
  editing,
  onStartEdit,
  onEndEdit,
  onSwitch,
  onRenameGroup,
  onUpdateGroupIcon,
  onDeleteGroup,
  canSort,
  onKeyDown,
}) {
  const canManage = Boolean(scene.id && !scene.id.startsWith(':'));
  const { isDragging, setNodeRef, listeners, transform, transition } = useSortable({
    id: scene.id,
    disabled: !canSort || editing,
  });
  const label = scene.title;
  const kind = scene.group === 'flow' ? 'flow' : scene.group === 'state' ? 'page' : 'section';
  const [pendingTitle, setPendingTitle] = useState(null);
  const displayLabel = pendingTitle && pendingTitle.base === label ? pendingTitle.value : label;
  const [draft, setDraft] = useState(displayLabel);
  const [isTruncated, setIsTruncated] = useState(false);
  const rowRef = useRef(null);
  const inputRef = useRef(null);
  const finishedRef = useRef(false);

  const setMergedRef = useCallback(node => {
    rowRef.current = node;
    setNodeRef(node);
  }, [setNodeRef]);

  const measureOverflow = useCallback(() => {
    const textEl = rowRef.current?.querySelector('.ui-list-text');
    if (!textEl) {
      setIsTruncated(false);
      return;
    }
    const overflow = textEl.scrollWidth > textEl.clientWidth + 1;
    setIsTruncated(prev => (prev === overflow ? prev : overflow));
  }, []);

  useEffect(() => {
    if (editing) {
      setIsTruncated(false);
      return;
    }
    measureOverflow();
    const textEl = rowRef.current?.querySelector('.ui-list-text');
    if (!textEl || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measureOverflow);
    observer.observe(textEl);
    return () => observer.disconnect();
  }, [displayLabel, editing, measureOverflow]);

  useEffect(() => {
    if (pendingTitle && pendingTitle.base !== label) {
      setPendingTitle(null);
    }
  }, [label, pendingTitle]);

  useEffect(() => {
    if (!editing) return;
    setDraft(displayLabel);
    finishedRef.current = false;
    const focusInput = () => {
      const node = inputRef.current;
      if (node && document.activeElement !== node) {
        node.focus({ preventScroll: true });
        node.select();
      }
    };
    focusInput();
    const raf = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(raf);
  }, [editing, displayLabel]);

  function finish(cancelled = false) {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onEndEdit?.();
    if (cancelled) {
      setDraft(displayLabel);
      return;
    }
    const resolved = resolveInlineRename(draft, displayLabel);
    setDraft(resolved.value);
    if (resolved.commit) {
      const nextPending = { base: label, value: resolved.value };
      setPendingTitle(nextPending);
      const rollback = () => {
        setPendingTitle(current => (current === nextPending ? null : current));
      };
      try {
        Promise.resolve(onRenameGroup?.(scene.id, resolved.value))
          .then(result => {
            if (result?.ok === false) rollback();
          })
          .catch(rollback);
      } catch {
        rollback();
      }
    }
  }

  const glyphName = sceneNavGlyph(kind, scene.navIcon, scene);
  const iconNode = <Glyph name={glyphName} />;
  const canEditIcon = Boolean(canManage && onUpdateGroupIcon && !editing);
  const rowContent = editing ? (
    <div
      className="ui-list-row scene-nav-item"
      data-selected={selected || undefined}
      data-scene-editing="true"
    >
      <span className="ui-list-icon" aria-hidden="true">{iconNode}</span>
      <input
        ref={inputRef}
        type="text"
        className="scene-nav-inline-input"
        data-testid={`scene-rename-input-${scene.id}`}
        aria-label="重命名分组"
        value={draft}
        onChange={event => setDraft(event.target.value)}
        onPointerDown={event => event.stopPropagation()}
        onClick={event => event.stopPropagation()}
        onKeyDown={event => {
          if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.key === 'Process') return;
          if (event.key === 'Enter') {
            event.preventDefault();
            event.stopPropagation();
            finish(false);
          } else if (event.key === 'Escape') {
            event.preventDefault();
            event.stopPropagation();
            finish(true);
          }
        }}
        onBlur={() => finish(false)}
      />
    </div>
  ) : (
    <ListRow
      className="scene-nav-item"
      text={displayLabel}
      selected={selected}
      tooltip={isTruncated ? displayLabel : undefined}
      icon={canEditIcon ? <span className="scene-nav-icon-placeholder" aria-hidden="true" /> : iconNode}
      aria-keyshortcuts={canSort ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      onPointerEnter={measureOverflow}
      onFocus={measureOverflow}
      onClick={() => onSwitch(scene)}
      onDoubleClick={canManage && onRenameGroup ? event => {
        event.stopPropagation();
        onStartEdit?.(scene.id);
      } : undefined}
    />
  );

  const menuItems = canManage && !editing ? [
    ...(onRenameGroup ? [{ id: 'scene-rename', label: '重命名', icon: <Glyph name="Pencil" />, onClick: () => onStartEdit?.(scene.id) }] : []),
    ...(onDeleteGroup ? [{ id: 'scene-delete', label: '删除场景', icon: <Glyph name="Trash2" />, onClick: () => { void onDeleteGroup(scene.id); } }] : []),
  ] : [];

  return (
    <div
      ref={setMergedRef}
      className="scene-nav-row"
      data-scene-order-id={scene.id}
      data-scene-dragging={isDragging || undefined}
      data-scene-reorderable={(canSort && !editing) || undefined}
      style={sortablePosition(transform, transition)}
      onKeyDown={editing ? undefined : onKeyDown}
      {...(editing ? {} : listeners)}
    >
      {menuItems.length > 0 ? (
        <ContextMenu label={`分组 ${displayLabel} 操作`} menuWidth={160} size="sm" items={menuItems}>
          {rowContent}
        </ContextMenu>
      ) : rowContent}
      {canEditIcon && (
        <span className="scene-nav-icon-slot">
          <SceneIconPicker
            sceneId={scene.id}
            sceneTitle={displayLabel}
            currentIcon={glyphName}
            hasCustomIcon={Boolean(scene.navIcon)}
            onSelect={nextIcon => { void onUpdateGroupIcon(scene.id, nextIcon); }}
          />
        </span>
      )}
    </div>
  );
}

function SceneGroup({
  title,
  flat = false,
  items,
  current,
  editingId,
  onStartEdit,
  onEndEdit,
  onSwitch,
  onRenameGroup,
  onUpdateGroupIcon,
  onDeleteGroup,
  onReorder,
  expanded,
  onToggle,
}) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { delay: 250, tolerance: 12 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 10 } }),
  );
  const canSort = items.length > 1;
  const key = useId();

  function onDragEnd({ active, over }) {
    if (!over || over.id === active.id) return;
    const sourceIndex = items.findIndex(item => item.id === active.id);
    const targetIndex = items.findIndex(item => item.id === over.id);
    const next = moveScene(items, active.id, over.id, sourceIndex < targetIndex ? 'after' : 'before');
    if (next !== items) onReorder(next);
  }

  function onReorderKey(event, index) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const down = event.key === 'ArrowDown';
    const neighbor = items[index + (down ? 1 : -1)];
    if (!neighbor) return;
    const item = event.target;
    onReorder(moveScene(items, items[index].id, neighbor.id, down ? 'after' : 'before'));
    requestAnimationFrame(() => item.focus());
  }

  const listContent = (
    <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={onDragEnd}>
      <SortableContext items={items.map(item => item.id)} strategy={verticalListSortingStrategy}>
        {items.map((scene, index) => <SceneEntry key={scene.id} scene={scene} selected={scene.id === current?.id}
          editing={editingId === scene.id}
          onStartEdit={onStartEdit}
          onEndEdit={onEndEdit}
          onSwitch={onSwitch}
          onRenameGroup={onRenameGroup}
          onUpdateGroupIcon={onUpdateGroupIcon}
          onDeleteGroup={onDeleteGroup}
          canSort={canSort}
          onKeyDown={canSort ? event => onReorderKey(event, index) : undefined} />)}
      </SortableContext>
    </DndContext>
  );

  if (flat || !title) {
    return <div className="scene-nav-flat" data-scene-nav-flat="true">{listContent}</div>;
  }

  return <section className="scene-nav-group" aria-label={title}>
    <SectionHeader className="scene-nav-group-heading" trailingChevron title={title} count={items.length}
      expanded={expanded} controls={key} onToggle={onToggle} />
    <Collapse open={expanded} id={key}>
      {listContent}
    </Collapse>
  </section>;
}

export function Scenes({
  scope,
  groups,
  current,
  onSwitch,
  onRenameGroup,
  onUpdateGroupIcon,
  onDeleteGroup,
  order,
  editingId: controlledEditingId,
  onEditingIdChange,
}) {
  const [collapsed, setCollapsed] = usePanelState(scope ? 'miyoo-scene-groups:' + scope : 'miyoo-scene-groups', []);
  const [localEditingId, setLocalEditingId] = useState(null);
  const editingId = controlledEditingId !== undefined ? controlledEditingId : localEditingId;
  const setEditingId = onEditingIdChange ?? setLocalEditingId;
  const visibleGroups = resolveVisibleNavGroups(groups);
  return <nav className="scene-nav" aria-label="场景列表">
    {visibleGroups.map(({ id, items, ...group }) =>
      <SceneGroup key={id} {...group} items={restoreSceneOrder(items, order.groups[id])}
        expanded={!collapsed.includes(id)} onToggle={() => setCollapsed(collapsed.includes(id) ? collapsed.filter(item => item !== id) : [...collapsed, id])}
        current={current}
        editingId={editingId}
        onStartEdit={setEditingId}
        onEndEdit={() => setEditingId(null)}
        onSwitch={onSwitch}
        onRenameGroup={onRenameGroup}
        onUpdateGroupIcon={onUpdateGroupIcon}
        onDeleteGroup={onDeleteGroup}
        onReorder={next => order.reorder(id, next)} />)}
  </nav>;
}
