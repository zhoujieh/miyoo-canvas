// @ts-check
import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DndContext, DragOverlay, MeasuringStrategy, MouseSensor, TouchSensor, pointerWithin, rectIntersection, useDroppable, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Glyph as RawGlyph } from '../ui/icons';
import { OverlayPortal as RawOverlayPortal } from '../ui';
import { ContextMenu as RawContextMenu, SideNavSection as RawSideNavSection, Tooltip as RawTooltip, canvasTheme } from '../ui/controls';
import { LayoutGroup, animateMotionValue, motion, reducedMotion, useMotionValue } from '../ui/motion';
import { collectVisibleNavSceneIds, handleSceneNavKeyDown, shouldJumpHighlightPill } from '../ui/use-sliding-highlight.mjs';
import { usePanelState } from '../ui/use-panel-state';
import { SceneWorkingRing as RawSceneWorkingRing, useDebouncedActivityMap } from '../agents/scene-working-ring';
import {
  migrateCategoryIconKey,
  resolveCategoryNavIcon,
  sceneNavGlyph,
  updateCategoryIconMap,
} from './scene-nav-icons.mjs';
import { SceneIconPicker } from './scene-icon-picker';
import { moveScene } from './scene-order.mjs';
import { resolveInlineRename, resolveVisibleNavGroups } from './scene-navigation-model.mjs';
import {
  applyDraftSceneMove,
  moveCategoryBlock,
  planDraftCommit,
  resolveBranchedNavGroups,
  resolveCategoryRenamePlan,
} from './branched-menu-geometry.mjs';
import '../ui/branched-menu.css';

const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const OverlayPortal = /** @type {import('react').ComponentType<any>} */ (RawOverlayPortal);
const ContextMenu = /** @type {import('react').ComponentType<any>} */ (RawContextMenu);
const SideNavSection = /** @type {import('react').ComponentType<any>} */ (RawSideNavSection);
const Tooltip = /** @type {import('react').ComponentType<any>} */ (RawTooltip);
const SceneWorkingRing = /** @type {import('react').ComponentType<any>} */ (RawSceneWorkingRing);

/** @param {string[] | null | undefined} collapsed @param {string} groupId */
export function toggleCollapsedGroupId(collapsed, groupId) {
  const list = Array.isArray(collapsed) ? collapsed : [];
  return list.includes(groupId) ? list.filter(item => item !== groupId) : [...list, groupId];
}

/** @param {any} args */
export function sceneNavCollisionDetection(args) {
  const pointerHits = pointerWithin(args);
  const hits = pointerHits.length > 0 ? pointerHits : rectIntersection(args);
  if (hits.length <= 1) return hits;
  const kindOf = (/** @type {any} */ hit) => hit?.data?.droppableContainer?.data?.current?.kind
    ?? args?.droppableContainers?.find?.((/** @type {any} */ container) => container.id === hit.id)?.data?.current?.kind;
  const sceneHits = hits.filter(hit => kindOf(hit) === 'scene');
  if (sceneHits.length > 0) return sceneHits;
  const catHits = hits.filter(hit => kindOf(hit) === 'category');
  return catHits.length > 0 ? catHits : hits;
}

/** @param {any} params */
export function buildCategoryMenuItems({
  groupId, index = 0, total = 0, items = [], canSortCategories = false,
  onStartCategoryEdit, onMoveCategory, onRenameCategory, onDeleteCategory,
}) {
  return [
    ...(onRenameCategory ? [{ id: 'category-rename', label: '重命名', icon: <Glyph name="Pencil" />, onClick: () => onStartCategoryEdit?.(groupId) }] : []),
    ...(canSortCategories && index > 0 ? [{ id: 'category-move-up', label: '上移', icon: <Glyph name="ArrowUp" />, onClick: () => onMoveCategory?.('up') }] : []),
    ...(canSortCategories && index < total - 1 ? [{ id: 'category-move-down', label: '下移', icon: <Glyph name="ArrowDown" />, onClick: () => onMoveCategory?.('down') }] : []),
    ...(onDeleteCategory ? [{ id: 'category-delete', label: '删除分组', icon: <Glyph name="Trash2" />, onClick: () => { void onDeleteCategory(items.map((/** @type {any} */ item) => item.id)); } }] : []),
  ];
}

/** @param {any} activity @param {string | null} [heading] */
function renderSceneActivityTooltip(activity, heading = null) {
  if (!activity?.active) return null;
  const rows = Array.isArray(activity.agents) ? activity.agents : [];
  return (
    <span className="scene-activity-tooltip">
      {heading && <span className="scene-activity-tooltip-heading">{heading}</span>}
      {rows.length > 0 ? rows.map((/** @type {any} */ agent) => {
        const status = agent.label || agent.actionLabel;
        const boards = Array.isArray(agent.boardTitles) && agent.boardTitles.length > 0
          ? `（${agent.boardTitles.join('、')}）`
          : '';
        return (
          <span key={agent.agentId} className="scene-activity-tooltip-row">
            <span className="scene-activity-tooltip-dot" aria-hidden="true"
              style={agent.color ? /** @type {import('react').CSSProperties} */ ({ '--agent-color': agent.color }) : undefined} />
            <span>{agent.name} · {status}{boards}</span>
          </span>
        );
      }) : <span>{activity.tooltipText || '构建中'}</span>}
    </span>
  );
}

/** @param {any} props */
export function SceneDragOverlayRow({ scene, selected = false, width, workingActivity = null, showIcon = false }) {
  if (!scene) return null;
  const kind = scene.group === 'flow' ? 'flow' : scene.group === 'state' ? 'page' : 'section';
  const glyphName = showIcon ? sceneNavGlyph(kind, scene.navIcon, scene) : null;
  const isWorking = Boolean(workingActivity?.active);
  return (
    <div className={['bm-item-row', showIcon && 'bm-item-row--flat', 'bm-drag-overlay', 'scene-nav-row'].filter(Boolean).join(' ')}
      data-active={selected || undefined}
      data-scene-working={isWorking ? 'true' : undefined} aria-hidden="true"
      style={Number.isFinite(width) && width > 0 ? { inlineSize: `${width}px` } : undefined}>
      {showIcon && (
        <span className="bm-item-icon-slot">
          <Glyph name={glyphName} size={16} />
        </span>
      )}
      <span className="bm-item-label ui-list-text">{scene.title}</span>
      {isWorking && (
        <span className="bm-item-status" aria-hidden="true">
          <SceneWorkingRing size={14} color={workingActivity.primaryColor} />
        </span>
      )}
    </div>
  );
}

/** @param {any} props */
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

/** @param {any} props */
export function SceneEntry({
  scene, groupId, selected, editing, layoutTransition, onStartEdit, onEndEdit, onSwitch, onPrewarmScene,
  onRenameGroup, onUpdateGroupIcon, onDeleteGroup, canSort, onKeyDown, workingActivity = null, showIcon = false,
}) {
  const canManage = Boolean(scene.id && !scene.id.startsWith(':'));
  const { isDragging, setNodeRef, listeners } = useSortable({
    id: scene.id,
    disabled: !canSort || editing,
    data: { kind: 'scene', groupId },
  });
  const label = scene.title;
  const kind = scene.group === 'flow' ? 'flow' : scene.group === 'state' ? 'page' : 'section';
  const [pendingTitle, setPendingTitle] = useState(/** @type {{ base: string, value: string } | null} */ (null));
  const displayLabel = pendingTitle && pendingTitle.base === label ? pendingTitle.value : label;
  const [draft, setDraft] = useState(displayLabel);
  const [isTruncated, setIsTruncated] = useState(false);
  /** @type {import('react').MutableRefObject<HTMLElement | null>} */
  const rowRef = useRef(null);
  /** @type {import('react').MutableRefObject<HTMLSpanElement | null>} */
  const labelRef = useRef(null);
  /** @type {import('react').MutableRefObject<HTMLInputElement | null>} */
  const inputRef = useRef(null);
  const finishedRef = useRef(false);

  const setMergedRef = useCallback((/** @type {HTMLElement | null} */ node) => { rowRef.current = node; setNodeRef(node); }, [setNodeRef]);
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

  const glyphName = showIcon ? sceneNavGlyph(kind, scene.navIcon, scene) : null;
  const isWorking = Boolean(workingActivity?.active);
  const iconNode = showIcon ? <Glyph name={glyphName} size={16} /> : null;
  const canEditIcon = Boolean(showIcon && canManage && onUpdateGroupIcon && !editing);
  const handleHoverOrFocus = () => {
    measureOverflow();
    if (!selected) onPrewarmScene?.(scene);
  };
  const labelContent = editing ? (
    <InlineTitleInput inputRef={inputRef} value={draft} ariaLabel="重命名场景" testId={`scene-rename-input-${scene.id}`} onChange={setDraft} onFinish={finish} />
  ) : (
    <button type="button" className="bm-item scene-nav-item" aria-current={selected ? 'true' : undefined}
      aria-label={isWorking && workingActivity.tooltipText ? `${displayLabel}（${workingActivity.tooltipText}）` : undefined}
      aria-keyshortcuts={canSort ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      data-active={selected || undefined} data-selected={selected || undefined}
      onPointerEnter={handleHoverOrFocus} onFocus={handleHoverOrFocus} onClick={() => onSwitch(scene)}
      onDoubleClick={canManage && onRenameGroup ? event => { event.stopPropagation(); onStartEdit?.(scene.id); } : undefined}>
      <span ref={labelRef} className="bm-item-label ui-list-text">{displayLabel}</span>
    </button>
  );
  const labelTooltip = !editing && isTruncated
    ? <Tooltip content={displayLabel} placement="after" alignment="center" focusTrigger="never" hasHoverIndication={false}>{labelContent}</Tooltip>
    : labelContent;
  const wrappedLabel = !editing && isWorking
    ? <Tooltip content={renderSceneActivityTooltip(workingActivity, isTruncated ? displayLabel : null)} placement="after" alignment="center" focusTrigger="never" hasHoverIndication={false}>{labelContent}</Tooltip>
    : labelTooltip;
  const menuItems = canManage && !editing ? [
    ...(onRenameGroup ? [{ id: 'scene-rename', label: '重命名', icon: <Glyph name="Pencil" />, onClick: () => onStartEdit?.(scene.id) }] : []),
    ...(onDeleteGroup ? [{ id: 'scene-delete', label: '删除场景', icon: <Glyph name="Trash2" />, onClick: () => { void onDeleteGroup(scene.id); } }] : []),
  ] : [];

  const rowInner = (
    <motion.div ref={setMergedRef} layout="position" transition={layoutTransition}
      className="bm-item-row scene-nav-row" data-active={selected || undefined}
      data-scene-working={isWorking ? 'true' : undefined}
      data-scene-editing={editing || undefined} data-scene-order-id={scene.id}
      data-scene-dragging={isDragging || undefined} data-scene-reorderable={(canSort && !editing) || undefined}
      onKeyDown={editing ? undefined : onKeyDown}
      {...(editing ? {} : listeners)}>
      {showIcon && (
        <span className="bm-item-icon-slot">
          {canEditIcon && glyphName ? (
            <SceneIconPicker sceneId={scene.id} sceneTitle={displayLabel} currentIcon={glyphName}
              hasCustomIcon={Boolean(scene.navIcon)} working={isWorking}
              workingColor={workingActivity?.primaryColor ?? null}
              workingTitle={workingActivity?.tooltipText ?? null}
              onSelect={nextIcon => { void onUpdateGroupIcon(scene.id, nextIcon); }} />
          ) : iconNode}
        </span>
      )}
      {wrappedLabel}
      {isWorking && (
        <span className="bm-item-status" aria-hidden="true">
          <SceneWorkingRing size={14} color={workingActivity.primaryColor} />
        </span>
      )}
    </motion.div>
  );
  return menuItems.length > 0
    ? <ContextMenu label={`场景 ${displayLabel} 操作`} menuWidth={160} size="sm" items={menuItems}>{rowInner}</ContextMenu>
    : rowInner;
}

/** @param {any} props */
export function SceneBranchSection({
  groupId, index, total, title, flat = false, items, current, editingId, layoutTransition, onStartEdit, onEndEdit, onSwitch, onPrewarmScene,
  onRenameGroup, onUpdateGroupIcon, onDeleteGroup, onReorder, canReorderScene,
  canSortCategories, editingCategory, onStartCategoryEdit, onEndCategoryEdit,
  onRenameCategory, onDeleteCategory, onMoveCategory, onCategoryKeyDown,
  expanded, onToggle, sceneActivityById = null, categoryActivity = null,
  categoryIcon = null, hasCustomCategoryIcon = false, canEditCategoryIcon = false, onUpdateCategoryIcon = null,
}) {
  const { setNodeRef: setDropNodeRef } = useDroppable({
    id: groupId,
    disabled: !canReorderScene || editingCategory,
    data: { kind: 'category', groupId },
  });
  const canSortSameGroup = Boolean(canReorderScene && items.length > 1);
  const key = useId();
  const hasActive = items.some((/** @type {any} */ item) => item.id === current?.id);
  const hasCollapsedWorking = Boolean(!flat && !expanded && categoryActivity?.active);
  const [catPending, setCatPending] = useState(/** @type {{ base: string, value: string } | null} */ (null));
  const displayTitle = catPending && catPending.base === title ? catPending.value : title;
  const [catDraft, setCatDraft] = useState(displayTitle);
  /** @type {import('react').MutableRefObject<HTMLInputElement | null>} */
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

  /** @param {any} event @param {number} itemIndex */
  function onReorderKey(event, itemIndex) {
    if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const down = event.key === 'ArrowDown';
    const neighbor = items[itemIndex + (down ? 1 : -1)];
    if (!neighbor) return;
    const itemEl = event.target;
    const next = moveScene(items, items[itemIndex].id, neighbor.id, down ? 'after' : 'before');
    if (next !== items) onReorder?.(next.map((/** @type {any} */ item) => item.id));
    requestAnimationFrame(() => itemEl?.focus?.());
  }

  const listContent = (
    <SortableContext items={items.map((/** @type {any} */ item) => item.id)} strategy={verticalListSortingStrategy}>
      {items.map((/** @type {any} */ scene, /** @type {number} */ sceneIndex) => (
        <SceneEntry key={scene.id} scene={scene} groupId={groupId} selected={scene.id === current?.id} editing={editingId === scene.id}
          layoutTransition={layoutTransition} showIcon={flat}
          onStartEdit={onStartEdit} onEndEdit={onEndEdit} onSwitch={onSwitch} onPrewarmScene={onPrewarmScene}
          onRenameGroup={onRenameGroup} onUpdateGroupIcon={onUpdateGroupIcon} onDeleteGroup={onDeleteGroup}
          workingActivity={sceneActivityById && Object.hasOwn(sceneActivityById, scene.id) ? sceneActivityById[scene.id] : null}
          canSort={Boolean(canReorderScene)} onKeyDown={canSortSameGroup ? (/** @type {any} */ event) => onReorderKey(event, sceneIndex) : undefined} />
      ))}
    </SortableContext>
  );

  if (flat) {
    return (
      <motion.section ref={setDropNodeRef} layout="position" transition={layoutTransition}
        className="bm-section bm-section--flat scene-nav-group" aria-label="场景列表"
        data-flat="true" data-open="true" data-has-active={hasActive ? 'true' : undefined}
        data-category-id={groupId}>
        <div className="bm-body bm-body--flat">
          {listContent}
        </div>
      </motion.section>
    );
  }

  const resolvedCategoryIcon = resolveCategoryNavIcon(categoryIcon);
  const categoryIconSlot = (
    <span className="bm-section-icon-slot">
      {!editingCategory && canEditCategoryIcon && onUpdateCategoryIcon ? (
        <SceneIconPicker
          sceneId={groupId}
          sceneTitle={displayTitle}
          currentIcon={resolvedCategoryIcon}
          hasCustomIcon={Boolean(hasCustomCategoryIcon)}
          working={hasCollapsedWorking}
          workingColor={categoryActivity?.primaryColor ?? null}
          workingTitle={categoryActivity?.tooltipText ?? null}
          onSelect={nextIcon => { onUpdateCategoryIcon(groupId, nextIcon); }}
        />
      ) : (
        <Glyph name={resolvedCategoryIcon} size={16} />
      )}
    </span>
  );
  const chevronContent = <Glyph name="ChevronRight" size={14} />;
  const workingDot = hasCollapsedWorking
    ? <span className="bm-section-working-dot" aria-hidden="true" />
    : null;
  const headContent = editingCategory ? (
    <div className="bm-section-head" data-category-editing="true">
      {categoryIconSlot}
      <InlineTitleInput inputRef={catInputRef} value={catDraft} ariaLabel="重命名分组" testId={`category-rename-input-${groupId}`} onChange={setCatDraft} onFinish={finishCategory} />
      {workingDot}
      <span className="bm-chevron" aria-hidden="true">{chevronContent}</span>
    </div>
  ) : (
    <div className="bm-section-head">
      {categoryIconSlot}
      <button type="button" className="bm-section-toggle" aria-expanded={expanded} aria-controls={key}
        aria-label={hasCollapsedWorking ? `${displayTitle}（${categoryActivity.tooltipText}）` : undefined}
        title={hasCollapsedWorking ? categoryActivity.tooltipText : undefined}
        aria-keyshortcuts={canSortCategories ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
        onClick={onToggle} onKeyDown={onCategoryKeyDown}
        onDoubleClick={onRenameCategory ? event => { event.stopPropagation(); onStartCategoryEdit?.(groupId); } : undefined}>
        <span className="bm-section-title">{displayTitle}</span>
        {workingDot}
        <span className="bm-chevron" aria-hidden="true">{chevronContent}</span>
      </button>
    </div>
  );

  const catMenuItems = !editingCategory ? buildCategoryMenuItems({
    groupId, index, total, items, canSortCategories,
    onStartCategoryEdit, onMoveCategory, onRenameCategory, onDeleteCategory,
  }) : [];

  return (
    <motion.section ref={setDropNodeRef} layout="position" transition={layoutTransition}
      className="bm-section scene-nav-group" aria-label={displayTitle}
      data-open={expanded ? 'true' : undefined} data-has-active={hasActive ? 'true' : undefined}
      data-has-working={hasCollapsedWorking ? 'true' : undefined}
      data-category-id={groupId}>
      {catMenuItems.length > 0
        ? <ContextMenu label={`分组 ${displayTitle} 操作`} menuWidth={160} size="sm" items={catMenuItems}>{headContent}</ContextMenu>
        : headContent}
      <div id={key} className="bm-fold">
        <div className="bm-fold-inner">
          <div className="bm-body">
            {listContent}
          </div>
        </div>
      </div>
    </motion.section>
  );
}

/** @param {any} props */
export function Scenes({
  scope, groups, current, onSwitch, onPrewarmScene, onRenameGroup, onUpdateGroupIcon, onDeleteGroup,
  onReorderGroups, onRenameCategory, onDeleteCategory, onMoveSceneToCategory,
  editingId: controlledEditingId, onEditingIdChange,
  sceneActivityById = null, categoryActivityById = null, settledSceneIds = null, canCollaborateAgent = true,
}) {
  const [collapsed, setCollapsed] = /** @type {[string[], (next: any) => void]} */ (usePanelState(scope ? 'miyoo-scene-groups:' + scope : 'miyoo-scene-groups', []));
  const [categoryIcons, setCategoryIcons] = /** @type {[Record<string, string>, (next: any) => void]} */ (usePanelState(scope ? 'miyoo-category-icons:' + scope : 'miyoo-category-icons', {}));
  const [activeDrag, setActiveDrag] = useState(/** @type {any} */ (null));
  const [draftGroups, setDraftGroups] = useState(/** @type {any[] | null} */ (null));
  const [localEditingId, setLocalEditingId] = useState(/** @type {string | null} */ (null));
  const [editingCategoryId, setEditingCategoryId] = useState(/** @type {string | null} */ (null));
  const editingId = controlledEditingId !== undefined ? controlledEditingId : localEditingId;
  const setEditingId = onEditingIdChange ?? setLocalEditingId;
  /** @type {import('react').MutableRefObject<HTMLElement | null>} */
  const navRef = useRef(null);
  /** @type {import('react').MutableRefObject<any[] | null>} */
  const draftGroupsRef = useRef(null);
  /** @type {import('react').MutableRefObject<any[] | null>} */
  const initialGroupsRef = useRef(null);
  const awaitingCommitRef = useRef(false);
  /** @type {import('react').MutableRefObject<any>} */
  const preCommitGroupsRef = useRef(null);
  /** @type {import('react').MutableRefObject<{ activeId: any, overId: any, ts: number } | null>} */
  const lastSwapRef = useRef(null);
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { distance: 5 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 250, tolerance: 10 } }),
  );
  const branchedGroups = useMemo(() => resolveBranchedNavGroups(resolveVisibleNavGroups(groups)), [groups]);
  const renderedGroups = draftGroups ?? branchedGroups;
  const debouncedSceneActivity = /** @type {Record<string, any>} */ (useDebouncedActivityMap(sceneActivityById, {
    immediateOffIds: settledSceneIds,
    disabled: !canCollaborateAgent,
  }));
  const effectiveCategoryActivity = useMemo(() => {
    if (!canCollaborateAgent) return /** @type {Record<string, any>} */ ({});
    /** @type {Record<string, any>} */
    const map = {};
    for (const group of renderedGroups) {
      const activeItems = group.items.filter((/** @type {any} */ item) => Object.hasOwn(debouncedSceneActivity, item.id) && debouncedSceneActivity[item.id]?.active);
      if (!activeItems.length) continue;
      const direct = categoryActivityById && Object.hasOwn(categoryActivityById, group.id) ? categoryActivityById[group.id] : null;
      if (direct?.active) {
        map[group.id] = direct;
        continue;
      }
      const latest = activeItems.map((/** @type {any} */ item) => debouncedSceneActivity[item.id]).sort((/** @type {any} */ a, /** @type {any} */ b) => (a.latestUpdatedAt ?? 0) - (b.latestUpdatedAt ?? 0)).at(-1);
      map[group.id] = {
        active: true,
        categoryId: group.id,
        primaryColor: latest?.primaryColor ?? null,
        activeSceneIds: activeItems.map((/** @type {any} */ item) => item.id),
        activeSceneTitles: activeItems.map((/** @type {any} */ item) => item.title || item.id),
        agentCount: activeItems.reduce((/** @type {number} */ sum, /** @type {any} */ item) => sum + (debouncedSceneActivity[item.id]?.agentCount ?? 0), 0),
        tooltipText: activeItems.map((/** @type {any} */ item) => `${item.title || item.id}（${debouncedSceneActivity[item.id]?.tooltipText || '处理中'}）`).join('；'),
      };
    }
    return map;
  }, [canCollaborateAgent, renderedGroups, debouncedSceneActivity, categoryActivityById]);
  const canSortCategories = Boolean(onReorderGroups && branchedGroups.length > 1);
  const canDragScenes = Boolean(onReorderGroups || onMoveSceneToCategory);
  const isReduced = reducedMotion();
  const visibleSceneIds = useMemo(() => collectVisibleNavSceneIds(renderedGroups, collapsed), [renderedGroups, collapsed]);
  const [hoverSceneId, setHoverSceneId] = useState(/** @type {string | null} */ (null));
  const [navFocused, setNavFocused] = useState(false);
  const pillX = useMotionValue(0), pillY = useMotionValue(0), pillW = useMotionValue(0), pillH = useMotionValue(0), pillOpacity = useMotionValue(0);
  /** @type {import('react').MutableRefObject<{ index: number | null, top: number | null, scrollTop: number }>} */
  const pillTrackRef = useRef({ index: null, top: null, scrollTop: 0 });
  const navPillSuppressed = Boolean(activeDrag || editingId || editingCategoryId);
  const currentId = current?.id ?? null;
  const activeNavSceneId = hoverSceneId && visibleSceneIds.includes(hoverSceneId) ? hoverSceneId : (navFocused && currentId ? currentId : null);
  const activeNavIdx = activeNavSceneId ? visibleSceneIds.indexOf(activeNavSceneId) : -1;
  useLayoutEffect(() => {
    const nav = navRef.current;
    const menuOpen = Boolean(nav?.querySelector?.('[aria-expanded="true"][aria-haspopup="menu"], [data-context-menu-open="true"]'));
    if (!nav || navPillSuppressed || menuOpen || activeNavIdx < 0 || !activeNavSceneId) {
      pillOpacity.jump(0); pillTrackRef.current = { index: null, top: null, scrollTop: nav?.scrollTop ?? 0 };
      if (nav) delete nav.dataset.hasPill;
      return undefined;
    }
    const row = [...nav.querySelectorAll('.bm-item-row')].find(el => el.getAttribute('data-scene-order-id') === activeNavSceneId);
    if (!row) { pillOpacity.jump(0); return undefined; }
    const navRect = nav.getBoundingClientRect(), rowRect = row.getBoundingClientRect();
    if (!(rowRect.width > 0 && rowRect.height > 0)) { pillOpacity.jump(0); return undefined; }
    const prevScrollTop = pillTrackRef.current.scrollTop, nextScrollTop = nav.scrollTop ?? 0;
    const nextX = rowRect.left - navRect.left + (nav.scrollLeft ?? 0), nextTop = rowRect.top - navRect.top + nextScrollTop;
    const prev = pillTrackRef.current;
    const jump = shouldJumpHighlightPill(/** @type {any} */ ({ prevIndex: prev.index, nextIndex: activeNavIdx, prevTop: prev.top, nextTop, prevScrollTop, nextScrollTop, reduced: isReduced }));
    pillTrackRef.current = { index: activeNavIdx, top: nextTop, scrollTop: nextScrollTop };
    nav.dataset.hasPill = 'true';
    const onSelectedRow = Boolean(currentId && activeNavSceneId === currentId);
    pillX.jump(nextX); pillW.jump(rowRect.width); pillH.jump(rowRect.height); pillOpacity.jump(onSelectedRow ? 0 : 1);
    if (jump) { pillY.jump(nextTop); return undefined; }
    const anim = animateMotionValue(pillY, nextTop, { type: 'spring', stiffness: 580, damping: 42, mass: 0.45 });
    return () => anim?.stop?.();
  }, [activeNavSceneId, activeNavIdx, currentId, navPillSuppressed, isReduced, renderedGroups, collapsed, pillX, pillY, pillW, pillH, pillOpacity]);
  /** @param {any} event */
  const handleNavKeyDown = event => {
    handleSceneNavKeyDown(event, /** @type {any} */ ({
      visibleIds: visibleSceneIds,
      activeIndex: activeNavIdx >= 0 ? activeNavIdx : Math.max(0, visibleSceneIds.indexOf(currentId)),
      editing: Boolean(editingId || editingCategoryId),
      onMove: (/** @type {number} */ _idx, /** @type {string} */ nextId) => {
        setHoverSceneId(nextId);
        const row = [...(navRef.current?.querySelectorAll?.('.bm-item-row') ?? [])].find(el => el.getAttribute('data-scene-order-id') === nextId);
        /** @type {HTMLElement | null | undefined} */ (row?.querySelector?.('button.bm-item'))?.focus?.({ preventScroll: true });
      },
      onSwitch: (/** @type {string} */ nextId) => {
        const target = renderedGroups.flatMap(g => g.items).find((/** @type {any} */ item) => item.id === nextId);
        if (target) onSwitch?.(target);
      },
    }));
  };
  const layoutTransition = useMemo(
    () => /** @type {any} */ (isReduced ? { duration: 0 } : { duration: 0.24, ease: [0.23, 1, 0.32, 1] }),
    [isReduced],
  );
  const dropAnimation = useMemo(
    () => (isReduced ? null : { duration: 220, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' }),
    [isReduced],
  );

  const clearDraft = useCallback(() => {
    draftGroupsRef.current = null;
    initialGroupsRef.current = null;
    awaitingCommitRef.current = false;
    preCommitGroupsRef.current = null;
    lastSwapRef.current = null;
    setDraftGroups(null);
  }, []);

  useEffect(() => {
    if (awaitingCommitRef.current && groups !== preCommitGroupsRef.current) {
      clearDraft();
    }
  }, [groups, clearDraft]);

  /** @param {number} index @param {string} direction */
  function moveCategoryByDirection(index, direction) {
    if (!canSortCategories) return;
    const down = direction === 'down';
    const neighbor = branchedGroups[index + (down ? 1 : -1)];
    if (!neighbor) return;
    const nextIds = moveCategoryBlock(branchedGroups, branchedGroups[index].id, neighbor.id, down ? 'after' : 'before');
    if (nextIds) void onReorderGroups?.(nextIds);
  }

  /** @param {any} event */
  function onDragStart({ active }) {
    const activeData = active?.data?.current;
    if (activeData?.kind !== 'scene') return;
    const snapshot = branchedGroups.map(group => ({ ...group, items: [...group.items] }));
    const sourceGroup = snapshot.find(group => group.id === activeData.groupId);
    const scene = sourceGroup?.items?.find((/** @type {any} */ item) => item.id === active.id) ?? null;
    const width = active?.rect?.current?.initial?.width;
    awaitingCommitRef.current = false;
    preCommitGroupsRef.current = null;
    lastSwapRef.current = null;
    initialGroupsRef.current = snapshot;
    draftGroupsRef.current = snapshot;
    setDraftGroups(snapshot);
    setActiveDrag({ id: active.id, groupId: activeData.groupId, scene, width, flat: Boolean(sourceGroup?.flat) });
  }

  /** @param {any} event */
  function onDragOver({ active, over }) {
    if (!over || active?.data?.current?.kind !== 'scene' || over.id === active.id) return;
    const currentDraft = draftGroupsRef.current;
    if (!currentDraft) return;
    const now = Date.now();
    const prevSwap = lastSwapRef.current;
    if (prevSwap && prevSwap.activeId === active.id && prevSwap.overId === over.id && now - prevSwap.ts < 180) {
      return;
    }
    const overData = over.data?.current;
    const overKind = overData?.kind === 'scene' ? 'scene' : 'category';
    const targetId = overKind === 'scene' ? over.id : (overData?.groupId ?? over.id);
    const translated = active?.rect?.current?.translated;
    const overRect = over?.rect;
    const insertAfter = Boolean(
      overKind === 'scene' && translated && overRect
      && (translated.top + translated.height / 2) > (overRect.top + overRect.height / 2),
    );
    const nextDraft = applyDraftSceneMove(currentDraft, active.id, targetId, overKind, insertAfter);
    if (nextDraft !== currentDraft) {
      lastSwapRef.current = { activeId: active.id, overId: over.id, ts: now };
      draftGroupsRef.current = nextDraft;
      setDraftGroups(nextDraft);
    }
  }

  function onDragCancel() {
    setActiveDrag(null);
    clearDraft();
  }

  /** @param {any} event */
  function onDragEnd({ active }) {
    setActiveDrag(null);
    const initial = initialGroupsRef.current;
    const finalDraft = draftGroupsRef.current;
    if (!initial || !finalDraft || active?.data?.current?.kind !== 'scene') {
      clearDraft();
      return;
    }
    const commit = planDraftCommit(initial, finalDraft, active.id);
    if (commit.kind === 'none') {
      clearDraft();
      return;
    }
    awaitingCommitRef.current = true;
    preCommitGroupsRef.current = groups;
    const run = commit.kind === 'cross'
      ? onMoveSceneToCategory?.(commit.plan)
      : onReorderGroups?.(commit.ids);
    Promise.resolve(run)
      .then(res => { if (res?.ok === false) clearDraft(); })
      .catch(() => { clearDraft(); });
  }

  /** @param {any} event @param {number} index */
  function onCategoryKeyDown(event, index) {
    if (!canSortCategories || event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229 ||
        !event.altKey || event.ctrlKey || event.metaKey || event.shiftKey ||
        (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const btn = event.target;
    moveCategoryByDirection(index, event.key === 'ArrowDown' ? 'down' : 'up');
    requestAnimationFrame(() => btn?.focus?.());
  }

  if (renderedGroups.length === 0) return null;
  const canEditCategoryIcon = Boolean(onUpdateGroupIcon || onRenameCategory);
  /** @param {string} targetGroupId @param {string | null} nextIcon */
  const handleUpdateCategoryIcon = (targetGroupId, nextIcon) => {
    setCategoryIcons((/** @type {Record<string, string>} */ prev) => updateCategoryIconMap(prev, targetGroupId, nextIcon));
  };
  const overlayNode = (
    <DragOverlay dropAnimation={dropAnimation}>
      {activeDrag?.scene ? (
        <SceneDragOverlayRow scene={activeDrag.scene} selected={activeDrag.scene.id === current?.id} width={activeDrag.width}
          showIcon={Boolean(activeDrag.flat)}
          workingActivity={Object.hasOwn(debouncedSceneActivity, activeDrag.scene.id) ? debouncedSceneActivity[activeDrag.scene.id] : null} />
      ) : null}
    </DragOverlay>
  );
  return (
    <nav ref={navRef} className="bm-nav scene-nav" aria-label="场景列表"
      onKeyDown={handleNavKeyDown}
      onFocus={() => setNavFocused(true)}
      onBlur={event => { if (!navRef.current?.contains?.(event.relatedTarget)) { setNavFocused(false); setHoverSceneId(null); } }}
      onPointerMove={event => {
        const row = /** @type {Element | null} */ (event.target)?.closest?.('.bm-item-row[data-scene-order-id]');
        const id = row?.getAttribute?.('data-scene-order-id') || null;
        if (id !== hoverSceneId) setHoverSceneId(id);
      }}
      onPointerLeave={() => setHoverSceneId(null)}>
      <motion.div className="bm-hover-pill" data-testid="bm-hover-pill" aria-hidden="true" style={{ x: pillX, y: pillY, width: pillW, height: pillH, opacity: pillOpacity }} />
      <DndContext sensors={sensors} collisionDetection={sceneNavCollisionDetection}
        measuring={{ droppable: { strategy: MeasuringStrategy.Always } }}
        onDragStart={onDragStart} onDragOver={onDragOver} onDragCancel={onDragCancel} onDragEnd={onDragEnd}>
        <LayoutGroup id={scope ? `scene-nav-${scope}` : 'scene-nav'}>
          <SideNavSection title="场景" isHeaderHidden>
            {renderedGroups.map((group, index) => {
              const customCategoryIcon = categoryIcons && Object.hasOwn(categoryIcons, group.id) ? categoryIcons[group.id] : null;
              return (
                <SceneBranchSection key={group.id} groupId={group.id} index={index} total={renderedGroups.length}
                  title={group.title} flat={Boolean(group.flat)} items={group.items}
                  expanded={group.flat ? true : !collapsed.includes(group.id)}
                  onToggle={() => setCollapsed(toggleCollapsedGroupId(collapsed, group.id))}
                  current={current} editingId={editingId} onStartEdit={setEditingId} onEndEdit={() => setEditingId(null)}
                  layoutTransition={layoutTransition}
                  onSwitch={onSwitch} onPrewarmScene={onPrewarmScene} onRenameGroup={onRenameGroup} onUpdateGroupIcon={onUpdateGroupIcon} onDeleteGroup={onDeleteGroup}
                  canReorderScene={canDragScenes && (group.items.length > 1 || renderedGroups.length > 1)}
                  onReorder={(/** @type {string[]} */ nextIds) => { void onReorderGroups?.(nextIds); }}
                  canSortCategories={canSortCategories} editingCategory={editingCategoryId === group.id}
                  onStartCategoryEdit={setEditingCategoryId} onEndCategoryEdit={() => setEditingCategoryId(null)}
                  onRenameCategory={onRenameCategory ? async (/** @type {any[]} */ renameItems) => {
                    const res = await onRenameCategory(renameItems);
                    if (res?.ok !== false && renameItems?.[0]?.category) {
                      setCategoryIcons((/** @type {Record<string, string>} */ prev) => migrateCategoryIconKey(prev, group.id, renameItems[0].category));
                    }
                    return res;
                  } : undefined}
                  onDeleteCategory={onDeleteCategory}
                  onMoveCategory={(/** @type {string} */ direction) => moveCategoryByDirection(index, direction)}
                  onCategoryKeyDown={canSortCategories ? (/** @type {any} */ event) => onCategoryKeyDown(event, index) : undefined}
                  sceneActivityById={debouncedSceneActivity}
                  categoryActivity={Object.hasOwn(effectiveCategoryActivity, group.id) ? effectiveCategoryActivity[group.id] : null}
                  categoryIcon={customCategoryIcon}
                  hasCustomCategoryIcon={Boolean(customCategoryIcon)}
                  canEditCategoryIcon={canEditCategoryIcon}
                  onUpdateCategoryIcon={handleUpdateCategoryIcon} />
              );
            })}
          </SideNavSection>
        </LayoutGroup>
        <OverlayPortal theme={canvasTheme} disabled={typeof document === 'undefined'}>
          {overlayNode}
        </OverlayPortal>
      </DndContext>
    </nav>
  );
}
