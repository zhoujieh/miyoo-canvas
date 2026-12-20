import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { DndContext, DragOverlay, MeasuringStrategy, MouseSensor, TouchSensor, pointerWithin, rectIntersection, useDroppable, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Glyph } from '../ui/icons';
import { ContextMenu, Tooltip } from '../ui/controls';
import { sortablePosition } from '../ui/motion';
import { BranchedTreeSvg } from '../ui/branched-tree';
import { usePanelState } from '../ui/use-panel-state';
import { sceneNavGlyph } from './scene-nav-icons.mjs';
import { SceneIconPicker } from './scene-icon-picker';
import { moveScene } from './scene-order.mjs';
import { resolveInlineRename, resolveVisibleNavGroups } from './scene-navigation-model.mjs';
import {
  BM_DEFAULT_ROW_HEIGHT,
  BM_MARK,
  computeBranchMetrics,
  moveCategoryBlock,
  planCrossCategoryMove,
  resolveBranchedNavGroups,
  resolveCategoryRenamePlan,
} from './branched-menu-geometry.mjs';
import '../ui/branched-menu.css';

export function computeMarkerTop(navRect, targetRect, scrollTop = 0, markHeight = BM_MARK) {
  if (!navRect || !targetRect) return 0;
  return targetRect.top - navRect.top + scrollTop + (targetRect.height - markHeight) / 2;
}

export function toggleCollapsedGroupId(collapsed, groupId) {
  const list = Array.isArray(collapsed) ? collapsed : [];
  return list.includes(groupId) ? list.filter(item => item !== groupId) : [...list, groupId];
}

export function sceneNavCollisionDetection(args) {
  const pointerHits = pointerWithin(args);
  const hits = pointerHits.length > 0 ? pointerHits : rectIntersection(args);
  if (hits.length <= 1) return hits;
  const kindOf = hit => hit?.data?.droppableContainer?.data?.current?.kind
    ?? args?.droppableContainers?.find?.(container => container.id === hit.id)?.data?.current?.kind;
  const sceneHits = hits.filter(hit => kindOf(hit) === 'scene');
  if (sceneHits.length > 0) return sceneHits;
  const catHits = hits.filter(hit => kindOf(hit) === 'category');
  return catHits.length > 0 ? catHits : hits;
}

export function buildCategoryMenuItems({
  groupId, index = 0, total = 0, items = [], canSortCategories = false,
  onStartCategoryEdit, onMoveCategory, onRenameCategory, onDeleteCategory,
}) {
  return [
    ...(onRenameCategory ? [{ id: 'category-rename', label: '重命名', icon: <Glyph name="Pencil" />, onClick: () => onStartCategoryEdit?.(groupId) }] : []),
    ...(canSortCategories && index > 0 ? [{ id: 'category-move-up', label: '上移', icon: <Glyph name="ArrowUp" />, onClick: () => onMoveCategory?.('up') }] : []),
    ...(canSortCategories && index < total - 1 ? [{ id: 'category-move-down', label: '下移', icon: <Glyph name="ArrowDown" />, onClick: () => onMoveCategory?.('down') }] : []),
    ...(onDeleteCategory ? [{ id: 'category-delete', label: '删除分组', icon: <Glyph name="Trash2" />, onClick: () => { void onDeleteCategory(items.map(item => item.id)); } }] : []),
  ];
}

function SceneDragOverlayRow({ scene, width }) {
  if (!scene) return null;
  const kind = scene.group === 'flow' ? 'flow' : scene.group === 'state' ? 'page' : 'section';
  const glyphName = sceneNavGlyph(kind, scene.navIcon, scene);
  return (
    <div className="bm-item-row bm-drag-overlay scene-nav-row" data-active="true" aria-hidden="true"
      style={Number.isFinite(width) && width > 0 ? { inlineSize: `${width}px` } : undefined}>
      <span className="bm-item-icon-slot"><Glyph name={glyphName} size={15} /></span>
      <span className="bm-item-label ui-list-text">{scene.title}</span>
    </div>
  );
}

function InlineTitleInput({ inputRef, value, ariaLabel, testId, onChange, onFinish }) {
  return (
    <input ref={inputRef} type="text" className="bm-inline-input scene-nav-inline-input"
      data-testid={testId} aria-label={ariaLabel} value={value}
      onChange={event => onChange(event.target.value)}
      onPointerDown={event => event.stopPropagation()} onClick={event => event.stopPropagation()}
      onKeyDown={event => {
        if (event.nativeEvent?.isComposing || event.keyCode === 229 || event.key === 'Process') return;
        if (event.key === 'Enter') { event.preventDefault(); event.stopPropagation(); onFinish(false); }
        else if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); onFinish(true); }
      }}
      onBlur={() => onFinish(false)} />
  );
}

export function SceneEntry({
  scene, groupId, selected, editing, crossGroupActive = false, onStartEdit, onEndEdit, onSwitch,
  onRenameGroup, onUpdateGroupIcon, onDeleteGroup, canSort, onKeyDown,
}) {
  const canManage = Boolean(scene.id && !scene.id.startsWith(':'));
  const { isDragging, setNodeRef, listeners, transform, transition } = useSortable({
    id: scene.id,
    disabled: !canSort || editing,
    data: { kind: 'scene', groupId },
  });
  const label = scene.title;
  const kind = scene.group === 'flow' ? 'flow' : scene.group === 'state' ? 'page' : 'section';
  const [pendingTitle, setPendingTitle] = useState(null);
  const displayLabel = pendingTitle && pendingTitle.base === label ? pendingTitle.value : label;
  const [draft, setDraft] = useState(displayLabel);
  const [isTruncated, setIsTruncated] = useState(false);
  const rowRef = useRef(null);
  const labelRef = useRef(null);
  const inputRef = useRef(null);
  const finishedRef = useRef(false);

  const setMergedRef = useCallback(node => { rowRef.current = node; setNodeRef(node); }, [setNodeRef]);
  const measureOverflow = useCallback(() => {
    const textEl = labelRef.current;
    if (!textEl) { setIsTruncated(false); return; }
    const overflow = textEl.scrollWidth > textEl.clientWidth + 1;
    setIsTruncated(prev => (prev === overflow ? prev : overflow));
  }, []);

  useEffect(() => {
    if (editing) { setIsTruncated(false); return; }
    measureOverflow();
    const textEl = labelRef.current;
    if (!textEl || typeof ResizeObserver !== 'function') return;
    const observer = new ResizeObserver(measureOverflow);
    observer.observe(textEl);
    return () => observer.disconnect();
  }, [displayLabel, editing, measureOverflow]);

  useEffect(() => { if (pendingTitle && pendingTitle.base !== label) setPendingTitle(null); }, [label, pendingTitle]);
  useEffect(() => {
    if (!editing) return;
    setDraft(displayLabel);
    finishedRef.current = false;
    const focusInput = () => {
      const node = inputRef.current;
      if (node && document.activeElement !== node) { node.focus({ preventScroll: true }); node.select(); }
    };
    focusInput();
    const raf = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(raf);
  }, [editing, displayLabel]);

  function finish(cancelled = false) {
    if (finishedRef.current) return;
    finishedRef.current = true;
    onEndEdit?.();
    if (cancelled) { setDraft(displayLabel); return; }
    const resolved = resolveInlineRename(draft, displayLabel);
    setDraft(resolved.value);
    if (resolved.commit) {
      const nextPending = { base: label, value: resolved.value };
      setPendingTitle(nextPending);
      const rollback = () => setPendingTitle(current => (current === nextPending ? null : current));
      try {
        Promise.resolve(onRenameGroup?.(scene.id, resolved.value))
          .then(result => { if (result?.ok === false) rollback(); })
          .catch(rollback);
      } catch { rollback(); }
    }
  }

  const glyphName = sceneNavGlyph(kind, scene.navIcon, scene);
  const iconNode = <Glyph name={glyphName} size={15} />;
  const canEditIcon = Boolean(canManage && onUpdateGroupIcon && !editing);
  const labelContent = editing ? (
    <InlineTitleInput inputRef={inputRef} value={draft} ariaLabel="重命名场景" testId={`scene-rename-input-${scene.id}`} onChange={setDraft} onFinish={finish} />
  ) : (
    <button type="button" className="bm-item scene-nav-item" aria-current={selected ? 'true' : undefined}
      aria-keyshortcuts={canSort ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      data-active={selected || undefined} data-selected={selected || undefined}
      onPointerEnter={measureOverflow} onFocus={measureOverflow} onClick={() => onSwitch(scene)}
      onDoubleClick={canManage && onRenameGroup ? event => { event.stopPropagation(); onStartEdit?.(scene.id); } : undefined}>
      <span ref={labelRef} className="bm-item-label ui-list-text">{displayLabel}</span>
    </button>
  );
  const wrappedLabel = !editing && isTruncated
    ? <Tooltip content={displayLabel} placement="after" alignment="center" focusTrigger="never" hasHoverIndication={false}>{labelContent}</Tooltip>
    : labelContent;
  const menuItems = canManage && !editing ? [
    ...(onRenameGroup ? [{ id: 'scene-rename', label: '重命名', icon: <Glyph name="Pencil" />, onClick: () => onStartEdit?.(scene.id) }] : []),
    ...(onDeleteGroup ? [{ id: 'scene-delete', label: '删除场景', icon: <Glyph name="Trash2" />, onClick: () => { void onDeleteGroup(scene.id); } }] : []),
  ] : [];

  const rowStyle = isDragging || crossGroupActive ? undefined : sortablePosition(transform, transition);
  const rowInner = (
    <div ref={setMergedRef} className="bm-item-row scene-nav-row" data-active={selected || undefined}
      data-scene-editing={editing || undefined} data-scene-order-id={scene.id}
      data-scene-dragging={isDragging || undefined} data-scene-reorderable={(canSort && !editing) || undefined}
      style={rowStyle} onKeyDown={editing ? undefined : onKeyDown}
      {...(editing ? {} : listeners)}>
      <span className="bm-item-icon-slot">
        {canEditIcon ? (
          <SceneIconPicker sceneId={scene.id} sceneTitle={displayLabel} currentIcon={glyphName}
            hasCustomIcon={Boolean(scene.navIcon)} onSelect={nextIcon => { void onUpdateGroupIcon(scene.id, nextIcon); }} />
        ) : iconNode}
      </span>
      {wrappedLabel}
    </div>
  );
  return menuItems.length > 0
    ? <ContextMenu label={`场景 ${displayLabel} 操作`} menuWidth={160} size="sm" items={menuItems}>{rowInner}</ContextMenu>
    : rowInner;
}

function SceneBranchSection({
  groupId, index, total, title, items, current, editingId, onStartEdit, onEndEdit, onSwitch,
  onRenameGroup, onUpdateGroupIcon, onDeleteGroup, onReorder, canReorderScene,
  canSortCategories, editingCategory, onStartCategoryEdit, onEndCategoryEdit,
  onRenameCategory, onDeleteCategory, onMoveCategory, onCategoryKeyDown,
  expanded, onToggle, headRef, rowHeight, isDropTarget = false, crossGroupActive = false,
}) {
  const { setNodeRef: setDropNodeRef } = useDroppable({
    id: groupId,
    disabled: !canReorderScene || editingCategory,
    data: { kind: 'category', groupId },
  });
  const canSortSameGroup = Boolean(canReorderScene && items.length > 1);
  const key = useId();
  const hasActive = items.some(item => item.id === current?.id);
  const metrics = useMemo(() => computeBranchMetrics({ count: items.length, rowHeight }), [items.length, rowHeight]);
  const [catPending, setCatPending] = useState(null);
  const displayTitle = catPending && catPending.base === title ? catPending.value : title;
  const [catDraft, setCatDraft] = useState(displayTitle);
  const catInputRef = useRef(null);
  const catFinishedRef = useRef(false);

  useEffect(() => { if (catPending && catPending.base !== title) setCatPending(null); }, [title, catPending]);
  useEffect(() => {
    if (!editingCategory) return;
    setCatDraft(displayTitle);
    catFinishedRef.current = false;
    const focusInput = () => {
      const node = catInputRef.current;
      if (node && document.activeElement !== node) { node.focus({ preventScroll: true }); node.select(); }
    };
    focusInput();
    const raf = requestAnimationFrame(focusInput);
    return () => cancelAnimationFrame(raf);
  }, [editingCategory, displayTitle]);

  function finishCategory(cancelled = false) {
    if (catFinishedRef.current) return;
    catFinishedRef.current = true;
    onEndCategoryEdit?.();
    if (cancelled) { setCatDraft(displayTitle); return; }
    const plan = resolveCategoryRenamePlan(items, catDraft, displayTitle);
    setCatDraft(plan.value);
    if (plan.commit) {
      const nextPending = { base: title, value: plan.value };
      setCatPending(nextPending);
      const rollback = () => setCatPending(curr => (curr === nextPending ? null : curr));
      try {
        Promise.resolve(onRenameCategory?.(plan.items))
          .then(res => { if (res?.ok === false) rollback(); })
          .catch(rollback);
      } catch { rollback(); }
    }
  }

  function onReorderKey(event, index) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const down = event.key === 'ArrowDown';
    const neighbor = items[index + (down ? 1 : -1)];
    if (!neighbor) return;
    const itemEl = event.target;
    const next = moveScene(items, items[index].id, neighbor.id, down ? 'after' : 'before');
    if (next !== items) onReorder?.(next.map(item => item.id));
    requestAnimationFrame(() => itemEl?.focus?.());
  }

  const headContent = editingCategory ? (
    <div ref={headRef} className="bm-section-head" data-category-editing="true">
      <InlineTitleInput inputRef={catInputRef} value={catDraft} ariaLabel="重命名分组" testId={`category-rename-input-${groupId}`} onChange={setCatDraft} onFinish={finishCategory} />
      <span className="bm-chevron" aria-hidden="true"><Glyph name="ChevronDown" size={16} /></span>
    </div>
  ) : (
    <button ref={headRef} type="button" className="bm-section-head" aria-expanded={expanded} aria-controls={key}
      aria-keyshortcuts={canSortCategories ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      onClick={onToggle} onKeyDown={onCategoryKeyDown}
      onDoubleClick={onRenameCategory ? event => { event.stopPropagation(); onStartCategoryEdit?.(groupId); } : undefined}>
      <span className="bm-section-title">{displayTitle}</span>
      <span className="bm-chevron" aria-hidden="true"><Glyph name="ChevronDown" size={16} /></span>
    </button>
  );

  const catMenuItems = !editingCategory ? buildCategoryMenuItems({
    groupId, index, total, items, canSortCategories,
    onStartCategoryEdit, onMoveCategory, onRenameCategory, onDeleteCategory,
  }) : [];

  return (
    <section ref={setDropNodeRef} className="bm-section scene-nav-group" aria-label={displayTitle}
      data-open={expanded ? 'true' : undefined} data-has-active={hasActive ? 'true' : undefined}
      data-category-id={groupId} data-category-drop={isDropTarget ? 'true' : undefined}>
      {catMenuItems.length > 0
        ? <ContextMenu label={`分组 ${displayTitle} 操作`} menuWidth={160} size="sm" items={catMenuItems}>{headContent}</ContextMenu>
        : headContent}
      <div id={key} className="bm-fold">
        <div className="bm-fold-inner">
          <div className="bm-body">
            <BranchedTreeSvg metrics={metrics} items={items} activeId={current?.id} />
            <SortableContext items={items.map(item => item.id)} strategy={verticalListSortingStrategy}>
              {items.map((scene, sceneIndex) => (
                <SceneEntry key={scene.id} scene={scene} groupId={groupId} selected={scene.id === current?.id} editing={editingId === scene.id}
                  crossGroupActive={crossGroupActive}
                  onStartEdit={onStartEdit} onEndEdit={onEndEdit} onSwitch={onSwitch}
                  onRenameGroup={onRenameGroup} onUpdateGroupIcon={onUpdateGroupIcon} onDeleteGroup={onDeleteGroup}
                  canSort={Boolean(canReorderScene)} onKeyDown={canSortSameGroup ? event => onReorderKey(event, sceneIndex) : undefined} />
              ))}
            </SortableContext>
          </div>
        </div>
      </div>
    </section>
  );
}

export function Scenes({
  scope, groups, current, onSwitch, onRenameGroup, onUpdateGroupIcon, onDeleteGroup,
  onReorderGroups, onRenameCategory, onDeleteCategory, onMoveSceneToCategory,
  editingId: controlledEditingId, onEditingIdChange,
}) {
  const [collapsed, setCollapsed] = usePanelState(scope ? 'miyoo-scene-groups:' + scope : 'miyoo-scene-groups', []);
  const [activeDrag, setActiveDrag] = useState(null);
  const [dropCategoryId, setDropCategoryId] = useState(null);
  const [localEditingId, setLocalEditingId] = useState(null);
  const [editingCategoryId, setEditingCategoryId] = useState(null);
  const [rowHeight, setRowHeight] = useState(BM_DEFAULT_ROW_HEIGHT);
  const editingId = controlledEditingId !== undefined ? controlledEditingId : localEditingId;
  const setEditingId = onEditingIdChange ?? setLocalEditingId;
  const navRef = useRef(null);
  const markerRef = useRef(null);
  const headRefs = useRef(new Map());
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { delay: 250, tolerance: 12 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 10 } }),
  );
  const branchedGroups = useMemo(() => resolveBranchedNavGroups(resolveVisibleNavGroups(groups)), [groups]);
  const canSortCategories = Boolean(onReorderGroups && branchedGroups.length > 1);
  const canDragScenes = Boolean(onReorderGroups || onMoveSceneToCategory);
  const activeSection = branchedGroups.find(group => group.items.some(item => item.id === current?.id)) ?? null;
  const markerShown = Boolean(activeSection && !collapsed.includes(activeSection.id));
  const isCrossGroupActive = Boolean(activeDrag && dropCategoryId && dropCategoryId !== activeDrag.groupId);

  const measureRowHeight = useCallback(() => {
    const sample = navRef.current?.querySelector('.bm-item-row:not([data-scene-dragging])');
    const measured = sample?.getBoundingClientRect?.().height || sample?.offsetHeight;
    if (Number.isFinite(measured) && measured > 0) {
      setRowHeight(prev => (Math.abs(prev - measured) < 0.1 ? prev : measured));
    }
  }, []);

  const placeMarker = useCallback((animate) => {
    const marker = markerRef.current;
    const nav = navRef.current;
    if (!marker || !nav) return;
    const target = activeSection ? headRefs.current.get(activeSection.id) : null;
    if (!markerShown || !target) { marker.removeAttribute('data-on'); return; }
    const nextTop = computeMarkerTop(nav.getBoundingClientRect(), target.getBoundingClientRect(), nav.scrollTop, BM_MARK);
    if (!animate) { marker.style.transition = 'none'; marker.style.top = `${nextTop}px`; void marker.offsetHeight; marker.style.transition = ''; }
    else { marker.style.top = `${nextTop}px`; }
    marker.setAttribute('data-on', 'true');
  }, [activeSection, markerShown]);

  useLayoutEffect(() => {
    measureRowHeight();
    placeMarker(true);
  }, [measureRowHeight, placeMarker, branchedGroups, collapsed, rowHeight]);
  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver !== 'function') return;
    let first = true;
    const observer = new ResizeObserver(() => {
      measureRowHeight();
      if (first) { first = false; return; }
      placeMarker(false);
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, [measureRowHeight, placeMarker]);

  function moveCategoryByDirection(index, direction) {
    if (!canSortCategories) return;
    const down = direction === 'down';
    const neighbor = branchedGroups[index + (down ? 1 : -1)];
    if (!neighbor) return;
    const nextIds = moveCategoryBlock(branchedGroups, branchedGroups[index].id, neighbor.id, down ? 'after' : 'before');
    if (nextIds) void onReorderGroups?.(nextIds);
  }

  function onDragStart({ active }) {
    const activeData = active?.data?.current;
    if (activeData?.kind !== 'scene') return;
    const sourceGroup = branchedGroups.find(group => group.id === activeData.groupId);
    const scene = sourceGroup?.items?.find(item => item.id === active.id) ?? null;
    const width = active?.rect?.current?.initial?.width;
    setActiveDrag({ id: active.id, groupId: activeData.groupId, scene, width });
    setDropCategoryId(null);
  }

  function onDragOver({ active, over }) {
    const activeData = active?.data?.current;
    const overGroupId = over?.data?.current?.groupId ?? null;
    const next = activeData?.kind === 'scene' && overGroupId && activeData.groupId && overGroupId !== activeData.groupId
      ? overGroupId
      : null;
    setDropCategoryId(prev => (prev === next ? prev : next));
  }

  function onDragCancel() {
    setActiveDrag(null);
    setDropCategoryId(null);
  }

  function onDragEnd({ active, over }) {
    setActiveDrag(null);
    setDropCategoryId(null);
    if (!over || over.id === active.id) return;
    const activeData = active.data?.current;
    const overData = over.data?.current;
    if (activeData?.kind !== 'scene') return;
    const overGroupId = overData?.groupId ?? null;
    if (overData?.kind === 'scene' && activeData.groupId === overGroupId) {
      const group = branchedGroups.find(g => g.id === activeData.groupId);
      if (!group) return;
      const sIdx = group.items.findIndex(item => item.id === active.id);
      const tIdx = group.items.findIndex(item => item.id === over.id);
      const next = moveScene(group.items, active.id, over.id, sIdx < tIdx ? 'after' : 'before');
      if (next !== group.items) void onReorderGroups?.(next.map(item => item.id));
      return;
    }
    if (!onMoveSceneToCategory || !overGroupId || overGroupId === activeData.groupId) return;
    const overKind = overData?.kind === 'scene' ? 'scene' : 'category';
    const targetId = overKind === 'scene' ? over.id : overGroupId;
    const plan = planCrossCategoryMove(branchedGroups, active.id, targetId, overKind, 'after');
    if (plan) void onMoveSceneToCategory(plan);
  }

  function onCategoryKeyDown(event, index) {
    if (!canSortCategories || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const btn = event.target;
    moveCategoryByDirection(index, event.key === 'ArrowDown' ? 'down' : 'up');
    requestAnimationFrame(() => btn?.focus?.());
  }

  if (branchedGroups.length === 0) return null;
  const overlayNode = (
    <DragOverlay dropAnimation={null}>
      {activeDrag?.scene ? <SceneDragOverlayRow scene={activeDrag.scene} width={activeDrag.width} /> : null}
    </DragOverlay>
  );
  return (
    <nav ref={navRef} className="bm-nav scene-nav" aria-label="场景列表"
      onTransitionEnd={event => { if (event.propertyName === 'grid-template-rows') placeMarker(false); }}>
      <span ref={markerRef} className="bm-marker" aria-hidden="true" />
      <DndContext sensors={sensors} collisionDetection={sceneNavCollisionDetection}
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        onDragStart={onDragStart} onDragOver={onDragOver} onDragCancel={onDragCancel} onDragEnd={onDragEnd}>
        {branchedGroups.map((group, index) => (
          <SceneBranchSection key={group.id} groupId={group.id} index={index} total={branchedGroups.length}
            title={group.title} items={group.items}
            expanded={!collapsed.includes(group.id)}
            onToggle={() => setCollapsed(toggleCollapsedGroupId(collapsed, group.id))}
            current={current} editingId={editingId} onStartEdit={setEditingId} onEndEdit={() => setEditingId(null)}
            onSwitch={onSwitch} onRenameGroup={onRenameGroup} onUpdateGroupIcon={onUpdateGroupIcon} onDeleteGroup={onDeleteGroup}
            canReorderScene={canDragScenes && (group.items.length > 1 || branchedGroups.length > 1)}
            onReorder={nextIds => { void onReorderGroups?.(nextIds); }}
            canSortCategories={canSortCategories} editingCategory={editingCategoryId === group.id}
            onStartCategoryEdit={setEditingCategoryId} onEndCategoryEdit={() => setEditingCategoryId(null)}
            onRenameCategory={onRenameCategory} onDeleteCategory={onDeleteCategory}
            onMoveCategory={direction => moveCategoryByDirection(index, direction)}
            onCategoryKeyDown={canSortCategories ? event => onCategoryKeyDown(event, index) : undefined}
            rowHeight={rowHeight}
            isDropTarget={isCrossGroupActive && dropCategoryId === group.id}
            crossGroupActive={isCrossGroupActive}
            headRef={node => { if (node) headRefs.current.set(group.id, node); else headRefs.current.delete(group.id); }} />
        ))}
        {typeof document !== 'undefined' && typeof createPortal === 'function'
          ? createPortal(overlayNode, document.body)
          : overlayNode}
      </DndContext>
    </nav>
  );
}
