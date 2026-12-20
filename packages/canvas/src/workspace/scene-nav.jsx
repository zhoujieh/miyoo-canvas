import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { DndContext, MouseSensor, TouchSensor, pointerWithin, useSensor, useSensors } from '@dnd-kit/core';
import { SortableContext, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { Glyph } from '../ui/icons';
import { ContextMenu, Tooltip } from '../ui/controls';
import { sortablePosition } from '../ui/motion';
import { usePanelState } from '../ui/use-panel-state';
import { sceneNavGlyph } from './scene-nav-icons.mjs';
import { SceneIconPicker } from './scene-icon-picker';
import { moveScene } from './scene-order.mjs';
import { resolveInlineRename, resolveVisibleNavGroups } from './scene-navigation-model.mjs';
import { BM_MARK, computeBranchMetrics, resolveBranchedNavGroups } from './branched-menu-geometry.mjs';
import { overviewId } from './scene-model.mjs';
import '../ui/branched-menu.css';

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
  const labelRef = useRef(null);
  const inputRef = useRef(null);
  const finishedRef = useRef(false);

  const setMergedRef = useCallback(node => {
    rowRef.current = node;
    setNodeRef(node);
  }, [setNodeRef]);

  const measureOverflow = useCallback(() => {
    const textEl = labelRef.current;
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
    const textEl = labelRef.current;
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
  const iconNode = <Glyph name={glyphName} size={15} />;
  const canEditIcon = Boolean(canManage && onUpdateGroupIcon && !editing);

  const itemButton = editing ? (
    <div
      className="bm-item scene-nav-item"
      data-active={selected || undefined}
      data-selected={selected || undefined}
      data-scene-editing="true"
    >
      <span className="bm-item-icon-placeholder" aria-hidden="true">{iconNode}</span>
      <input
        ref={inputRef}
        type="text"
        className="bm-inline-input scene-nav-inline-input"
        data-testid={`scene-rename-input-${scene.id}`}
        aria-label="重命名场景"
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
    <button
      type="button"
      className="bm-item scene-nav-item"
      aria-current={selected ? 'true' : undefined}
      aria-keyshortcuts={canSort ? 'Alt+ArrowUp Alt+ArrowDown' : undefined}
      data-active={selected || undefined}
      data-selected={selected || undefined}
      onPointerEnter={measureOverflow}
      onFocus={measureOverflow}
      onClick={() => onSwitch(scene)}
      onDoubleClick={canManage && onRenameGroup ? event => {
        event.stopPropagation();
        onStartEdit?.(scene.id);
      } : undefined}
    >
      {canEditIcon
        ? <span className="bm-item-icon-placeholder" aria-hidden="true" />
        : <span className="bm-item-icon-placeholder" aria-hidden="true">{iconNode}</span>}
      <span ref={labelRef} className="bm-item-label ui-list-text">{displayLabel}</span>
    </button>
  );

  const rowContent = !editing && isTruncated ? (
    <Tooltip content={displayLabel} placement="after" alignment="center" focusTrigger="never" hasHoverIndication={false}>
      {itemButton}
    </Tooltip>
  ) : itemButton;

  const menuItems = canManage && !editing ? [
    ...(onRenameGroup ? [{ id: 'scene-rename', label: '重命名', icon: <Glyph name="Pencil" />, onClick: () => onStartEdit?.(scene.id) }] : []),
    ...(onDeleteGroup ? [{ id: 'scene-delete', label: '删除场景', icon: <Glyph name="Trash2" />, onClick: () => { void onDeleteGroup(scene.id); } }] : []),
  ] : [];

  return (
    <div
      ref={setMergedRef}
      className="bm-item-row scene-nav-row"
      data-active={selected || undefined}
      data-scene-order-id={scene.id}
      data-scene-dragging={isDragging || undefined}
      data-scene-reorderable={(canSort && !editing) || undefined}
      style={sortablePosition(transform, transition)}
      onKeyDown={editing ? undefined : onKeyDown}
      {...(editing ? {} : listeners)}
    >
      {menuItems.length > 0 ? (
        <ContextMenu label={`场景 ${displayLabel} 操作`} menuWidth={160} size="sm" items={menuItems}>
          {rowContent}
        </ContextMenu>
      ) : rowContent}
      {canEditIcon && (
        <span className="bm-item-icon-slot">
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

function SceneBranchSection({
  title,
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
  canReorder,
  expanded,
  onToggle,
  headRef,
}) {
  const sensors = useSensors(
    useSensor(MouseSensor, { activationConstraint: { delay: 250, tolerance: 12 } }),
    useSensor(TouchSensor, { activationConstraint: { delay: 300, tolerance: 10 } }),
  );
  const canSort = Boolean(canReorder && items.length > 1);
  const key = useId();
  const hasActive = items.some(item => item.id === current?.id);
  const metrics = useMemo(() => computeBranchMetrics({ count: items.length }), [items.length]);

  function onDragEnd({ active, over }) {
    if (!over || over.id === active.id) return;
    const sourceIndex = items.findIndex(item => item.id === active.id);
    const targetIndex = items.findIndex(item => item.id === over.id);
    const next = moveScene(items, active.id, over.id, sourceIndex < targetIndex ? 'after' : 'before');
    if (next !== items) onReorder?.(next.map(item => item.id));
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

  return (
    <section
      className="bm-section scene-nav-group"
      aria-label={title}
      data-open={expanded ? 'true' : undefined}
      data-has-active={hasActive ? 'true' : undefined}
    >
      <button
        ref={headRef}
        type="button"
        className="bm-section-head"
        aria-expanded={expanded}
        aria-controls={key}
        onClick={onToggle}
      >
        <span className="bm-section-title">{title}</span>
        <span className="bm-chevron" aria-hidden="true">
          <Glyph name="ChevronDown" size={16} />
        </span>
      </button>
      <div id={key} className="bm-fold">
        <div className="bm-fold-inner">
          <div className="bm-body" style={{ height: metrics.bodyH }}>
            <svg
              className="bm-svg"
              viewBox={`0 0 ${metrics.indent} ${metrics.bodyH}`}
              aria-hidden="true"
            >
              {metrics.trunkPath && <path className="bm-path-base" d={metrics.trunkPath} />}
              {metrics.branches.map((branch, index) => (
                <path key={`base-${items[index].id}`} className="bm-path-base" d={branch.branchPath} />
              ))}
              {metrics.branches.map((branch, index) => {
                const isActive = items[index].id === current?.id;
                return (
                  <path
                    key={`reach-${items[index].id}`}
                    className="bm-path-active"
                    d={branch.reachPath}
                    style={{
                      strokeDasharray: branch.length,
                      strokeDashoffset: isActive ? 0 : branch.length,
                    }}
                  />
                );
              })}
            </svg>
            <DndContext sensors={sensors} collisionDetection={pointerWithin} onDragEnd={onDragEnd}>
              <SortableContext items={items.map(item => item.id)} strategy={verticalListSortingStrategy}>
                {items.map((scene, index) => (
                  <SceneEntry
                    key={scene.id}
                    scene={scene}
                    selected={scene.id === current?.id}
                    editing={editingId === scene.id}
                    onStartEdit={onStartEdit}
                    onEndEdit={onEndEdit}
                    onSwitch={onSwitch}
                    onRenameGroup={onRenameGroup}
                    onUpdateGroupIcon={onUpdateGroupIcon}
                    onDeleteGroup={onDeleteGroup}
                    canSort={canSort}
                    onKeyDown={canSort ? event => onReorderKey(event, index) : undefined}
                  />
                ))}
              </SortableContext>
            </DndContext>
          </div>
        </div>
      </div>
    </section>
  );
}

export function Scenes({
  scope,
  groups,
  current,
  onSwitch,
  onRenameGroup,
  onUpdateGroupIcon,
  onDeleteGroup,
  onReorderGroups,
  editingId: controlledEditingId,
  onEditingIdChange,
}) {
  const [collapsed, setCollapsed] = usePanelState(scope ? 'miyoo-scene-groups:' + scope : 'miyoo-scene-groups', []);
  const [localEditingId, setLocalEditingId] = useState(null);
  const editingId = controlledEditingId !== undefined ? controlledEditingId : localEditingId;
  const setEditingId = onEditingIdChange ?? setLocalEditingId;
  const navRef = useRef(null);
  const leafRef = useRef(null);
  const markerRef = useRef(null);
  const headRefs = useRef(new Map());

  const branchedGroups = useMemo(
    () => resolveBranchedNavGroups(resolveVisibleNavGroups(groups)),
    [groups],
  );
  const overviewSelected = current?.id === overviewId;
  const activeSectionIndex = branchedGroups.findIndex(group => group.items.some(item => item.id === current?.id));
  const activeSection = activeSectionIndex >= 0 ? branchedGroups[activeSectionIndex] : null;
  const markerShown = overviewSelected || Boolean(activeSection && !collapsed.includes(activeSection.id));

  const placeMarker = useCallback((animate) => {
    const marker = markerRef.current;
    if (!marker) return;
    const target = overviewSelected
      ? leafRef.current
      : (activeSection ? headRefs.current.get(activeSection.id) : null);
    if (!markerShown || !target) {
      marker.removeAttribute('data-on');
      return;
    }
    const nextTop = target.offsetTop + (target.offsetHeight - BM_MARK) / 2;
    if (!animate) {
      marker.style.transition = 'none';
      marker.style.top = `${nextTop}px`;
      void marker.offsetHeight;
      marker.style.transition = '';
    } else {
      marker.style.top = `${nextTop}px`;
    }
    marker.setAttribute('data-on', 'true');
  }, [activeSection, markerShown, overviewSelected]);

  useLayoutEffect(() => {
    placeMarker(true);
  }, [placeMarker, branchedGroups, collapsed]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav || typeof ResizeObserver !== 'function') return;
    let first = true;
    const observer = new ResizeObserver(() => {
      if (first) {
        first = false;
        return;
      }
      placeMarker(false);
    });
    observer.observe(nav);
    return () => observer.disconnect();
  }, [placeMarker]);

  if (branchedGroups.length === 0) return null;

  return (
    <nav ref={navRef} className="bm-nav scene-nav" aria-label="场景列表">
      <span ref={markerRef} className="bm-marker" aria-hidden="true" />
      <div className="bm-item-row scene-nav-row" data-scene-order-id={overviewId}>
        <button
          ref={leafRef}
          type="button"
          className="bm-leaf scene-nav-overview-item"
          aria-current={overviewSelected ? 'true' : undefined}
          data-active={overviewSelected || undefined}
          data-selected={overviewSelected || undefined}
          onClick={() => onSwitch?.({ id: overviewId, title: '全部场景' })}
        >
          <span className="bm-leaf-icon" aria-hidden="true"><Glyph name="LayoutGrid" size={15} /></span>
          <span className="bm-leaf-label">全部场景</span>
        </button>
      </div>
      {branchedGroups.map(group => {
        const isOpen = !collapsed.includes(group.id);
        return (
          <SceneBranchSection
            key={group.id}
            title={group.title}
            items={group.items}
            expanded={isOpen}
            onToggle={() => setCollapsed(isOpen ? collapsed.filter(item => item !== group.id) : [...collapsed, group.id])}
            current={current}
            editingId={editingId}
            onStartEdit={setEditingId}
            onEndEdit={() => setEditingId(null)}
            onSwitch={onSwitch}
            onRenameGroup={onRenameGroup}
            onUpdateGroupIcon={onUpdateGroupIcon}
            onDeleteGroup={onDeleteGroup}
            canReorder={Boolean(onReorderGroups)}
            onReorder={nextIds => { void onReorderGroups?.(nextIds); }}
            headRef={node => {
              if (node) headRefs.current.set(group.id, node);
              else headRefs.current.delete(group.id);
            }}
          />
        );
      })}
    </nav>
  );
}
