import React, { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { useViewportStore } from '@xyflow/react';
import { TAB_BAR_HEIGHT } from '../board/app-stack.mjs';
import { useLinkAnchorUpdates } from '../board/board-bridge';
import { LinkLeadLayer } from '../ui/icons';

const selectLinkZoom = ({ transform }) => transform[2];
const selectZoomReady = ({ transform }) => transform[2] >= 0.25;
const hasAnchorQuery = anchor => Boolean(
  anchor && (
    (typeof anchor.selector === 'string' && anchor.selector.trim()) ||
    (typeof anchor.text === 'string' && anchor.text.trim()) ||
    (anchor.point && Number.isFinite(anchor.point.x) && Number.isFinite(anchor.point.y))
  ),
);

export function LinkAnchorZoomGuard({ onChange }) {
  const ready = useViewportStore(selectZoomReady);
  useLayoutEffect(() => {
    onChange(ready);
  }, [onChange, ready]);
  return null;
}

export function useResolvedLinkAnchors({ scene, live, bridges, overlays, zoomReady }) {
  const bridgeVersion = useLinkAnchorUpdates(bridges);
  const synced = useRef(new Map());

  const anchorsByBoard = useMemo(() => {
    const grouped = new Map();
    if (!overlays) return grouped;
    for (const edge of scene.edges) {
      if (!hasAnchorQuery(edge.anchor)) continue;
      const list = grouped.get(edge.from) ?? [];
      const { selector, text, route, point } = edge.anchor;
      list.push({
        id: edge.id,
        anchor: {
          ...(typeof selector === 'string' && selector.trim() ? { selector } : null),
          ...(typeof text === 'string' && text.trim() ? { text } : null),
          ...(typeof route === 'string' && route.trim() ? { route } : null),
          ...(point ? { point } : null),
        },
      });
      grouped.set(edge.from, list);
    }
    return grouped;
  }, [scene.edges, overlays]);

  useLayoutEffect(() => {
    const boardIds = new Set(scene.boards.map(board => board.id));
    for (const id of synced.current.keys()) {
      if (!boardIds.has(id)) synced.current.delete(id);
    }
    for (const id of boardIds) {
      const bridge = bridges.get(id);
      if (live.get(id) !== 'live' || !bridge?.ready) {
        synced.current.delete(id);
        continue;
      }
      const entries = anchorsByBoard.get(id) ?? [];
      if (!entries.length && !synced.current.has(id)) continue;
      const signature = bridge.documentKey + ':' + JSON.stringify(entries);
      if (synced.current.get(id) === signature) continue;
      synced.current.set(id, signature);
      void bridge.request('syncLinkAnchors', { anchors: entries }).catch(() => {
        if (synced.current.get(id) === signature) synced.current.delete(id);
      });
    }
  }, [scene.boards, live, bridges, bridgeVersion, anchorsByBoard]);

  return useMemo(() => {
    if (!overlays || !zoomReady) return null;
    const boardsById = new Map(scene.boards.map(board => [board.id, board]));
    const resolved = new Map();
    for (const edge of scene.edges) {
      if (!hasAnchorQuery(edge.anchor)) continue;
      if (live.get(edge.from) !== 'live') continue;
      const bridge = bridges.get(edge.from);
      if (!bridge?.ready) continue;
      const entry = bridge.linkAnchors?.[edge.id];
      if (entry?.status === 'resolved' && entry.rect) {
        const stack = bridges.getStack?.(edge.from);
        const tabOnTop = Boolean(stack?.hasTabBar && stack.activeLayerIndex === 0);
        const rawConsumed = bridge.shellState?.consumed;
        const consumed = tabOnTop ? { ...rawConsumed, bottom: false } : rawConsumed;
        let viewport = entry.viewport;
        const board = tabOnTop ? boardsById.get(edge.from) : null;
        if (tabOnTop && board) {
          const dt = consumed?.top ? 0 : (board.device?.top ?? 0);
          const db = consumed?.bottom ? 0 : (board.device?.bottom ?? 0);
          const ch = Math.max(1, board.h - dt - db);
          if (ch > TAB_BAR_HEIGHT) {
            viewport = { w: entry.viewport.w, h: entry.viewport.h * (ch / (ch - TAB_BAR_HEIGHT)) };
          }
        }
        // App 容器的原生标题栏形态：页面从状态栏 + 标题栏下面开始，锚点换算要把这段让出来。
        const headerBoard = bridge.shellState?.form === 'titlebar' ? boardsById.get(edge.from) : null;
        const extraTop = headerBoard ? (headerBoard.device?.top ?? 0) + 44 : 0;
        resolved.set(edge.id, { ...entry, viewport, consumed: extraTop ? { ...consumed, top: true } : consumed, ...(extraTop && { extraTop }) });
      }
    }
    return resolved.size ? resolved : null;
  }, [scene.boards, scene.edges, live, bridges, bridgeVersion, overlays, zoomReady]);
}

const BoardLinkLeadsInner = memo(function BoardLinkLeadsInner({ board, leads }) {
  const zoom = useViewportStore(selectLinkZoom);
  const strokeWidth = 1.5 / zoom;
  const radius = 4 / zoom;
  return <LinkLeadLayer width={board.w} height={board.h}>
    {leads.map(item => <g key={item.id} data-link-lead={item.id} data-link-lead-side={item.lead.side}>
      <path className="flow-link flow-link-lead" d={item.lead.path} strokeWidth={strokeWidth} />
      <circle className="flow-link flow-link-dot" cx={item.lead.start.x} cy={item.lead.start.y}
        r={radius} strokeWidth={strokeWidth} />
    </g>)}
  </LinkLeadLayer>;
});

export function BoardLinkLeads({ board, leads }) {
  if (!leads?.length) return null;
  return <BoardLinkLeadsInner board={board} leads={leads} />;
}
