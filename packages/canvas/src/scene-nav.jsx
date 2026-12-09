import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { SideNav, SideNavItem, SideNavSection } from '@astryxdesign/core/SideNav';
import { Tooltip } from '@astryxdesign/core/Tooltip';
import { DndContext, MouseSensor, TouchSensor, pointerWithin, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { sceneNavCharacter } from './scene-nav-icons.mjs';
import { createSceneOrder, moveScene, restoreSceneOrder } from './scene-order.mjs';

export function useSceneOrder(scope, storage) {
  const [store] = useState(() => createSceneOrder(scope, storage));
  const [groups, setGroups] = useState(store.initial);
  return {
    groups,
    reorder: (group, items) => setGroups(store.update(groups, group, items)),
  };
}

function SceneEntry({ scene, selected, onSwitch, canSort, onKeyDown }) {
  const anchor = useRef(null);
  const { isDragging, setNodeRef, listeners, transform, transition } = useSortable({ id: scene.id, disabled: !canSort });
  const setRow = useCallback(node => {
    anchor.current = node;
    setNodeRef(node);
  }, [setNodeRef]);
  const [truncated, setTruncated] = useState(false);
  const label = scene.title;
  useEffect(() => {
    const text = anchor.current?.querySelector('.scene-nav-item > span:not([aria-hidden="true"])');
    if (!text) return;
    const measure = () => setTruncated(text.clientWidth > 0 && text.scrollWidth > text.clientWidth);
    const observer = new ResizeObserver(measure);
    observer.observe(text);
    document.fonts?.addEventListener('loadingdone', measure);
    measure();
    return () => {
      observer.disconnect();
      document.fonts?.removeEventListener('loadingdone', measure);
    };
  }, [label, selected]);
  return <Tooltip isEnabled={(truncated || canSort) && !isDragging} content={canSort ? label + ' · Alt+↑ / Alt+↓ 排序' : label}
    placement="end" focusTrigger="always" hasHoverIndication={false}>
    <div ref={setRow} className="scene-nav-row" data-scene-order-id={scene.id}
      data-scene-dragging={isDragging || undefined} data-scene-reorderable={canSort || undefined}
      style={{ transform: transform ? `translate3d(0, ${transform.y}px, 0)` : undefined, transition }}
      onKeyDown={onKeyDown} {...listeners}>
      <SideNavItem className="scene-nav-item" label={label} isSelected={selected}
        icon={<span className="scene-nav-glyph" aria-hidden="true">{sceneNavCharacter(scene.group === 'flow' ? 'flow' : 'page', scene.navIcon)}</span>}
        aria-keyshortcuts={canSort ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        onClick={() => onSwitch(scene)} />
    </div>
  </Tooltip>;
}

function SceneGroup({ title, hidden, items, current, onSwitch, onReorder }) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { delay: 250, tolerance: 12 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 10 } }),
  );
  const canSort = items.length > 1;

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

  return <SideNavSection title={title} isHeaderHidden={hidden}>
    <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={onDragEnd}>
      <SortableContext items={items.map(item => item.id)} strategy={verticalListSortingStrategy}>
        {items.map((scene, index) => <SceneEntry key={scene.id} scene={scene} selected={scene.id === current?.id}
          onSwitch={onSwitch} canSort={canSort} onKeyDown={canSort ? event => onReorderKey(event, index) : undefined} />)}
      </SortableContext>
    </DndContext>
  </SideNavSection>;
}

export function Scenes({ groups, current, onSwitch, narrow, order, showHeading = !narrow }) {
  return <SideNav className={narrow ? "scene-nav scene-nav--drawer" : "scene-nav"}
    aria-label={groups[0]?.hidden ? '场景入口' : '场景列表'}
    header={showHeading && <HStack className="scene-nav-heading" align="center">
      <Heading level={2} className="panel-title">场景</Heading>
    </HStack>}>
    {groups.filter(group => group.items.length).map(({ id, items, ...group }) =>
      <SceneGroup key={id} {...group} items={restoreSceneOrder(items, order.groups[id])}
        current={current} onSwitch={onSwitch} onReorder={next => order.reorder(id, next)} />)}
  </SideNav>;
}
