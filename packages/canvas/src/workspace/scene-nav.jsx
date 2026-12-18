import React, { useEffect, useId, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { DndContext, MouseSensor, TouchSensor, pointerWithin, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { sceneNavGlyph } from './scene-nav-icons.mjs';
import { createSceneOrder, moveScene, restoreSceneOrder } from './scene-order.mjs';
import { Collapse, sortablePosition } from '../ui/motion';
import { ListRow, SectionHeader } from '../ui';
import { ContextMenu } from '../ui/controls';
import { overviewId } from './scene-model.mjs';
import { resolveInlineRename, shouldShowOverviewEntry } from './scene-navigation-model.mjs';
import { usePanelState } from '../ui/use-panel-state';

export function useSceneOrder(scope, storage) {
  const [store] = useState(() => createSceneOrder(scope, storage));
  const [groups, setGroups] = useState(store.initial);
  return {
    groups,
    reorder: (group, items) => setGroups(store.update(groups, group, items)),
  };
}

function SceneEntry({
  scene,
  selected,
  editing,
  onStartEdit,
  onEndEdit,
  onSwitch,
  onRenameGroup,
  onDissolveGroup,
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
  const [draft, setDraft] = useState(label);
  const inputRef = useRef(null);
  const finishedRef = useRef(false);

  useEffect(() => {
    if (!editing) return;
    setDraft(label);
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
  }, [editing, label]);

  function finish(cancelled = false) {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onEndEdit?.();
    if (cancelled) {
      setDraft(label);
      return;
    }
    const resolved = resolveInlineRename(draft, label);
    setDraft(resolved.value);
    if (resolved.commit) {
      void onRenameGroup?.(scene.id, resolved.value);
    }
  }

  const iconNode = <Glyph name={sceneNavGlyph(kind, scene.navIcon, scene)} />;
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
      text={label}
      selected={selected}
      tooltip={canSort ? label + ' · Alt+↑ / Alt+↓ 排序' : label}
      icon={iconNode}
      aria-keyshortcuts={canSort ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      onClick={() => onSwitch(scene)}
      onDoubleClick={canManage && onRenameGroup ? event => {
        event.stopPropagation();
        onStartEdit?.(scene.id);
      } : undefined}
    />
  );

  const menuItems = canManage && !editing ? [
    ...(onRenameGroup ? [{ id: 'scene-rename', label: '重命名', icon: <Glyph name="Pencil" />, onClick: () => onStartEdit?.(scene.id) }] : []),
    ...(onDissolveGroup ? [{ id: 'scene-dissolve', label: '解散分组', icon: <Glyph name="SquareDashed" />, onClick: () => { void onDissolveGroup(scene.id); } }] : []),
    ...(onDeleteGroup ? [{ id: 'scene-delete', label: '删除分组', icon: <Glyph name="Trash2" />, onClick: () => { void onDeleteGroup(scene.id); } }] : []),
  ] : [];

  return (
    <div
      ref={setNodeRef}
      className="scene-nav-row"
      data-scene-order-id={scene.id}
      data-scene-dragging={isDragging || undefined}
      data-scene-reorderable={(canSort && !editing) || undefined}
      style={sortablePosition(transform, transition)}
      onKeyDown={editing ? undefined : onKeyDown}
      {...(editing ? {} : listeners)}
    >
      {menuItems.length > 0 ? (
        <ContextMenu label={`分组 ${label} 操作`} menuWidth={160} size="sm" items={menuItems}>
          {rowContent}
        </ContextMenu>
      ) : rowContent}
    </div>
  );
}

function SceneGroup({
  title,
  items,
  current,
  editingId,
  onStartEdit,
  onEndEdit,
  onSwitch,
  onRenameGroup,
  onDissolveGroup,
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

  return <section className="scene-nav-group" aria-label={title}>
    <SectionHeader className="scene-nav-group-heading" trailingChevron title={title} count={items.length}
      expanded={expanded} controls={key} onToggle={onToggle} />
    <Collapse open={expanded} id={key}>
      <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={onDragEnd}>
      <SortableContext items={items.map(item => item.id)} strategy={verticalListSortingStrategy}>
        {items.map((scene, index) => <SceneEntry key={scene.id} scene={scene} selected={scene.id === current?.id}
          editing={editingId === scene.id}
          onStartEdit={onStartEdit}
          onEndEdit={onEndEdit}
          onSwitch={onSwitch}
          onRenameGroup={onRenameGroup}
          onDissolveGroup={onDissolveGroup}
          onDeleteGroup={onDeleteGroup}
          canSort={canSort}
          onKeyDown={canSort ? event => onReorderKey(event, index) : undefined} />)}
      </SortableContext>
      </DndContext>
    </Collapse>
  </section>;
}

export function Scenes({
  scope,
  groups,
  current,
  onSwitch,
  onRenameGroup,
  onDissolveGroup,
  onDeleteGroup,
  order,
}) {
  const [collapsed, setCollapsed] = usePanelState(scope ? 'miyoo-scene-groups:' + scope : 'miyoo-scene-groups', []);
  const [editingId, setEditingId] = useState(null);
  const showOverview = shouldShowOverviewEntry(groups, current?.id, overviewId);
  return <nav className="scene-nav" aria-label="场景列表">
    {showOverview && <div className="scene-nav-row" data-scene-order-id={overviewId}>
      <ListRow className="scene-nav-overview-item" text="全部场景" selected={false}
        icon={<Glyph name="LayoutGrid" />}
        onClick={() => onSwitch({ id: overviewId, title: '全部场景' })} />
    </div>}
    {groups.filter(group => group.items.length).map(({ id, items, ...group }) =>
      <SceneGroup key={id} {...group} items={restoreSceneOrder(items, order.groups[id])}
        expanded={!collapsed.includes(id)} onToggle={() => setCollapsed(collapsed.includes(id) ? collapsed.filter(item => item !== id) : [...collapsed, id])}
        current={current}
        editingId={editingId}
        onStartEdit={setEditingId}
        onEndEdit={() => setEditingId(null)}
        onSwitch={onSwitch}
        onRenameGroup={onRenameGroup}
        onDissolveGroup={onDissolveGroup}
        onDeleteGroup={onDeleteGroup}
        onReorder={next => order.reorder(id, next)} />)}
  </nav>;
}
