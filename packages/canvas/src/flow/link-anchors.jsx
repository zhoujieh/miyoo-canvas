// @ts-check
import React, { memo, useLayoutEffect, useMemo, useRef } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { useViewportStore } from '@xyflow/react';
import { tabBarTotalHeight } from '../board/app-stack.mjs';
import { useLinkAnchorUpdates } from '../board/board-bridge';
import { linkEmphasisState } from './use-flow-links';
import { buildLinkPulseSegments, resolveLinkPulseState } from './flow-links-model.mjs';
import { LinkLeadLayer } from '../ui/icons';

/** @param {{ transform: [number, number, number] }} state */
const selectLinkZoom = ({ transform }) => transform[2];
/** @param {{ transform: [number, number, number] }} state */
const selectZoomReady = ({ transform }) => transform[2] >= 0.25;
/** @param {any} anchor */
const hasAnchorQuery = anchor => Boolean(
  anchor && (
    (typeof anchor.selector === 'string' && anchor.selector.trim()) ||
    (typeof anchor.text === 'string' && anchor.text.trim()) ||
    (anchor.point && Number.isFinite(anchor.point.x) && Number.isFinite(anchor.point.y))
  ),
);

/** @param {{ onChange: (ready: boolean) => void }} props */
export function LinkAnchorZoomGuard({ onChange }) {
  const ready = useViewportStore(selectZoomReady);
  useLayoutEffect(() => {
    onChange(ready);
  }, [onChange, ready]);
  return null;
}

/** @param {{ scene: any, live: Map<string, string>, bridges: any, overlays: boolean, zoomReady: boolean }} params */
export function useResolvedLinkAnchors({ scene, live, bridges, overlays, zoomReady }) {
  const bridgeVersion = useLinkAnchorUpdates(bridges);
  /** @type {React.RefObject<Map<string, string>>} */
  const synced = useRef(new Map());

  const anchorsByBoard = useMemo(() => {
    /** @type {Map<string, any[]>} */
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
    const boardIds = new Set(scene.boards.map((/** @type {any} */ board) => board.id));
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
      void bridge.request(BRIDGE_COMMANDS.SYNC_LINK_ANCHORS, { anchors: entries }).catch(() => {
        if (synced.current.get(id) === signature) synced.current.delete(id);
      });
    }
  }, [scene.boards, live, bridges, bridgeVersion, anchorsByBoard]);

  return useMemo(() => {
    void bridgeVersion;
    if (!overlays || !zoomReady) return null;
    const boardsById = new Map(scene.boards.map((/** @type {any} */ board) => [board.id, board]));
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
        let viewport = entry.viewport;
        const board = tabOnTop ? boardsById.get(edge.from) : null;
        if (tabOnTop && board) {
          const ch = Math.max(1, board.h);
          const tabHeight = tabBarTotalHeight(board.device);
          if (ch > tabHeight) {
            viewport = { w: entry.viewport.w, h: entry.viewport.h * (ch / (ch - tabHeight)) };
          }
        }
        resolved.set(edge.id, { ...entry, viewport });
      }
    }
    return resolved.size ? resolved : null;
  }, [scene.boards, scene.edges, live, bridges, bridgeVersion, overlays, zoomReady]);
}

const BoardLinkLeadsInner = memo(function BoardLinkLeadsInner(/** @type {{ board: any, leads: any[], emphasis: any, flowLinks: any }} */ { board, leads, emphasis, flowLinks }) {
  const zoom = useViewportStore(selectLinkZoom);
  const baseStrokeWidth = 1.5 / zoom;
  const radius = 4 / zoom;
  return <LinkLeadLayer width={board.w} height={board.h}>
    {leads.map((/** @type {any} */ item) => {
      const state = linkEmphasisState(emphasis, item.id);
      const hovered = flowLinks?.hoveredLinkId === item.id || flowLinks?.hoveredAnchorLinkId === item.id;
      const following = flowLinks?.followingLink?.linkId === item.id;
      const followingSeq = following ? flowLinks.followingLink.seq : 0;
      const editing = flowLinks?.editingLink?.id === item.id;
      const dragging = flowLinks?.draggingLabel?.id === item.id;
      const pulse = resolveLinkPulseState({ hovered, following, editing, dragging });
      const strokeWidth = baseStrokeWidth * pulse.strokeMultiplier;
      const pulseSegments = pulse.mode
        ? buildLinkPulseSegments({
            routeLength: item.routeLength ?? 0,
            leadLength: item.lead.length ?? 0,
            segmentOffset: 0,
            mode: pulse.mode,
          })
        : [];
      const pulseStrokeWidth = pulse.mode === 'follow' ? strokeWidth * 1.04 : strokeWidth * 0.9;
      const pulseKeyPrefix = pulse.mode === 'follow' ? `follow-${followingSeq}` : 'hover';
      return <g key={item.id} data-link-lead={item.id} data-link-lead-side={item.lead.side} data-link-state={state}
        data-link-hovered={hovered ? '' : undefined}
        data-link-following={following ? '' : undefined}>
        <path className="flow-link flow-link-lead" d={item.lead.path} strokeWidth={strokeWidth} />
        {pulse.mode && pulseSegments.map(seg => (
          <path
            key={`${pulseKeyPrefix}-${seg.id}`}
            d={item.lead.path}
            className={`flow-link-pulse flow-link-pulse--${pulse.mode}`}
            data-link-pulse={pulse.mode}
            data-pulse-segment={seg.id}
            data-pulse-head={seg.isHead ? '' : undefined}
            strokeWidth={pulseStrokeWidth}
            strokeDasharray={seg.dashArray}
            style={/** @type {React.CSSProperties} */ ({
              '--pulse-from': seg.from,
              '--pulse-to': seg.to,
              '--pulse-opacity': seg.opacity,
            })}
            aria-hidden="true"
          />
        ))}
        <circle className="flow-link flow-link-dot" cx={item.lead.start.x} cy={item.lead.start.y}
          r={radius} strokeWidth={strokeWidth} />
      </g>;
    })}
  </LinkLeadLayer>;
});

/** @param {{ board: any, leads: any[] | null | undefined, emphasis: any, flowLinks: any }} props */
export function BoardLinkLeads({ board, leads, emphasis, flowLinks }) {
  if (!leads?.length) return null;
  return <BoardLinkLeadsInner board={board} leads={leads} emphasis={emphasis} flowLinks={flowLinks} />;
}
