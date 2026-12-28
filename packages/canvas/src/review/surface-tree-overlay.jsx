// @ts-check
import React, { useCallback, useMemo, useRef, useState } from 'react';
import {
  buildSurfaceNodePayload,
  createSurfaceTreeSession,
  formatSurfaceNodeBadge,
  hitTestSurfacePoint,
  toViewportPxRect,
} from './surface-tree-overlay-model.mjs';
import '../board/surface-chrome.css';

function pointerToLogicalPoint(/** @type {any} */ event, /** @type {any} */ container, /** @type {any} */ viewport) {
  if (!container) return null;
  const rect = container.getBoundingClientRect();
  if (!(rect.width > 0) || !(rect.height > 0)) return null;
  const scaleX = (viewport?.w || rect.width) / rect.width;
  const scaleY = (viewport?.h || rect.height) / rect.height;
  return {
    x: (event.clientX - rect.left) * scaleX,
    y: (event.clientY - rect.top) * scaleY,
  };
}

function HighlightBox(/** @type {any} */ { hit, unit, state, testId }) {
  if (!hit?.node || !hit.rectPx) return null;
  const { x, y, w, h } = hit.rectPx;
  const badgeTop = y >= 22 ? y - 20 : y + h + 2;
  return (
    <>
      <div
        className="device-surface-tree-box"
        data-state={state}
        data-testid={testId}
        data-node-id={hit.node.nodeId}
        aria-hidden="true"
        style={{ left: x, top: y, width: w, height: h }}
      />
      <span
        className="device-surface-tree-badge"
        data-state={state}
        data-testid="surface-node-badge"
        aria-hidden="true"
        style={{ left: Math.max(2, x), top: badgeTop }}
      >
        {formatSurfaceNodeBadge(hit.node, unit)}
      </span>
    </>
  );
}

/**
 * 原生 App / 小程序离线控件树零开销交互叠加层（零 iframe、零模拟器开销）。
 * 在真机快照上提供悬停高亮框与点击拾取，输出携带 `surfaceKind` / `unit` / `nativeLocator` / `sourceRef` 的标准化载荷。
 */
export function SurfaceTreeOverlay(/** @type {any} */ {
  board,
  uiTree = null,
  viewport = null,
  interactive = true,
  selectedNodeId,
  onHoverNode = null,
  onSelectNode = null,
}) {
  const containerRef = useRef(/** @type {any} */ (null));
  const [hoveredHit, setHoveredHit] = useState(/** @type {any} */ (null));
  const [internalSelectedId, setInternalSelectedId] = useState(/** @type {any} */ (null));
  const isControlled = selectedNodeId !== undefined;

  const session = useMemo(
    () => createSurfaceTreeSession(board, { uiTree: uiTree ?? board?.source?.uiTree, viewport }),
    [board, uiTree, viewport],
  );

  if (isControlled && !selectedNodeId && internalSelectedId !== null) {
    setInternalSelectedId(null);
  }

  const effectiveSelectedId = isControlled ? (selectedNodeId || null) : internalSelectedId;
  const selectedHit = useMemo(() => {
    if (!session || !effectiveSelectedId) return null;
    const node = session.tree.nodes.find((/** @type {any} */ item) => item.nodeId === effectiveSelectedId);
    if (!node) return null;
    return { node, rectPx: toViewportPxRect(node.bounds, node.unit || session.unit, session.viewport) };
  }, [session, effectiveSelectedId]);

  const handlePointerMove = useCallback((/** @type {any} */ event) => {
    if (!interactive || !session) return;
    const pt = pointerToLogicalPoint(event, containerRef.current, session.viewport);
    if (!pt) return;
    const hit = hitTestSurfacePoint(session, pt.x, pt.y);
    setHoveredHit((/** @type {any} */ prev) => (prev?.node?.nodeId === hit?.node?.nodeId ? prev : hit));
    onHoverNode?.(hit ? buildSurfaceNodePayload(session, hit.node, { sceneTitle: board?.title, pointPx: pt }) : null, hit?.node ?? null);
  }, [interactive, session, onHoverNode, board?.title]);

  const handlePointerLeave = useCallback(() => {
    setHoveredHit(null);
    onHoverNode?.(null, null);
  }, [onHoverNode]);

  const handleClick = useCallback((/** @type {any} */ event) => {
    if (!interactive || !session) return;
    const pt = pointerToLogicalPoint(event, containerRef.current, session.viewport);
    if (!pt) return;
    const hit = hitTestSurfacePoint(session, pt.x, pt.y);
    if (!hit) {
      if (!isControlled) setInternalSelectedId(null);
      return;
    }
    event.stopPropagation();
    if (!isControlled) setInternalSelectedId(hit.node.nodeId);
    const payload = buildSurfaceNodePayload(session, hit.node, {
      boardId: board?.id,
      sceneTitle: board?.title,
      route: session.route,
      pointPx: pt,
    });
    onSelectNode?.(payload, hit.node);
  }, [interactive, session, isControlled, board?.id, board?.title, onSelectNode]);

  if (!session) return null;

  return (
    <div
      ref={containerRef}
      className="device-surface-tree-overlay"
      data-testid="surface-tree-overlay"
      data-surface-kind={session.surfaceKind}
      data-surface-unit={session.unit}
      data-interactive={interactive ? 'true' : 'false'}
      onPointerMove={handlePointerMove}
      onPointerLeave={handlePointerLeave}
      onClick={handleClick}
    >
      {selectedHit && (
        <HighlightBox hit={selectedHit} unit={session.unit} state="selected" testId="surface-tree-selected-box" />
      )}
      {hoveredHit && hoveredHit.node.nodeId !== selectedHit?.node?.nodeId && (
        <HighlightBox hit={hoveredHit} unit={session.unit} state="hover" testId="surface-tree-hover-box" />
      )}
    </div>
  );
}
