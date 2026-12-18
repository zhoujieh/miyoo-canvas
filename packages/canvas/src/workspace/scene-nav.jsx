import React, { useId, useState } from 'react';
import { Glyph } from '../ui/icons';
import { DndContext, MouseSensor, TouchSensor, pointerWithin, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { sceneNavGlyph } from './scene-nav-icons.mjs';
import { createSceneOrder, moveScene, restoreSceneOrder } from './scene-order.mjs';
import { Collapse, sortablePosition } from '../ui/motion';
import { ListRow, SectionHeader } from '../ui';
import { IconButton } from '../ui/controls';
import { overviewId } from './scene-model.mjs';
import { usePanelState } from '../ui/use-panel-state';

export function useSceneOrder(scope, storage) {
  const [store] = useState(() => createSceneOrder(scope, storage));
  const [groups, setGroups] = useState(store.initial);
  return {
    groups,
    reorder: (group, items) => setGroups(store.update(groups, group, items)),
  };
}

function SceneEntry({ scene, selected, onSwitch, onDeleteGroup, canSort, onKeyDown }) {
  const { isDragging, setNodeRef, listeners, transform, transition } = useSortable({ id: scene.id, disabled: !canSort });
  const label = scene.title;
  const kind = scene.group === 'flow' ? 'flow' : scene.group === 'state' ? 'page' : 'section';
  const canDelete = Boolean(onDeleteGroup && scene.id && !scene.id.startsWith(':'));
  return <div ref={setNodeRef} className="scene-nav-row" data-scene-order-id={scene.id}
      data-scene-dragging={isDragging || undefined} data-scene-reorderable={canSort || undefined}
      style={sortablePosition(transform, transition)}
      onKeyDown={onKeyDown} {...listeners}>
      <ListRow className="scene-nav-item" text={label} selected={selected}
        tooltip={canSort ? label + ' · Alt+↑ / Alt+↓ 排序' : label}
        icon={<Glyph name={sceneNavGlyph(kind, scene.navIcon, scene)} />}
        aria-keyshortcuts={canSort ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        actions={canDelete ? <IconButton size="sm" variant="ghost" label={`删除分组 ${label}`}
          title="删除分组" data-testid={`scene-delete-${scene.id}`} icon={<Glyph name="Trash2" size={14} />}
          onPointerDown={event => event.stopPropagation()}
          onClick={event => { event.stopPropagation(); onDeleteGroup(scene.id); }} /> : undefined}
        onClick={() => onSwitch(scene)} />
    </div>;
}

function SceneGroup({ title, items, current, onSwitch, onDeleteGroup, onReorder, expanded, onToggle }) {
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
          onSwitch={onSwitch} onDeleteGroup={onDeleteGroup} canSort={canSort} onKeyDown={canSort ? event => onReorderKey(event, index) : undefined} />)}
      </SortableContext>
      </DndContext>
    </Collapse>
  </section>;
}

export function Scenes({ scope, groups, current, onSwitch, onDeleteGroup, order }) {
  const [collapsed, setCollapsed] = usePanelState(scope ? 'miyoo-scene-groups:' + scope : 'miyoo-scene-groups', []);
  const hasGroups = groups.some(group => group.items.length > 0);
  return <nav className="scene-nav" aria-label="场景列表">
    {hasGroups && <div className="scene-nav-row" data-scene-order-id={overviewId}>
      <ListRow className="scene-nav-overview-item" text="全部场景" selected={current?.id === overviewId}
        icon={<Glyph name="LayoutGrid" />}
        onClick={() => onSwitch({ id: overviewId, title: '全部场景' })} />
    </div>}
    {groups.filter(group => group.items.length).map(({ id, items, ...group }) =>
      <SceneGroup key={id} {...group} items={restoreSceneOrder(items, order.groups[id])}
        expanded={!collapsed.includes(id)} onToggle={() => setCollapsed(collapsed.includes(id) ? collapsed.filter(item => item !== id) : [...collapsed, id])}
        current={current} onSwitch={onSwitch} onDeleteGroup={onDeleteGroup} onReorder={next => order.reorder(id, next)} />)}
  </nav>;
}
