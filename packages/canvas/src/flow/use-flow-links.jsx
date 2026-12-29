// @ts-check
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { disposeQuietly } from '@miyoo/schema/errors';
import { clampValue, projectPointOntoRoute } from './edge-geometry.mjs';
import { FLOW_LINK_FOLLOW_DURATION_MS, computeLinkEmphasis, linkEmphasisState } from './flow-links-model.mjs';

export { computeLinkEmphasis, linkEmphasisState };

const roundPosition = (/** @type {any} */ t) => Math.round(clampValue(t, 0.04, 0.96) * 10000) / 10000;

export function useFlowLinks(/** @type {any} */ {
  active,
  scene,
  selectedBoardIds,
  area,
  cameraRef,
  history,
  onFollow,
  canEditCanvas = true,
}) {
  const [selectedLinkId, setSelectedLinkId] = useState(/** @type {string | null} */ (null));
  const [hoveredLinkId, setHoveredLinkId] = useState(/** @type {string | null} */ (null));
  const [hoveredAnchorLinkId, setHoveredAnchorLinkId] = useState(/** @type {string | null} */ (null));
  const [hoveredBoardId, setHoveredBoardId] = useState(/** @type {string | null} */ (null));
  const [editingLink, setEditingLink] = useState(/** @type {any} */ (null));
  const [draggingLabel, setDraggingLabel] = useState(/** @type {any} */ (null));
  const [followingLink, setFollowingLink] = useState(/** @type {any} */ (null));
  const followTimerRef = useRef(/** @type {any} */ (0));
  const followSeqRef = useRef(0);
  const stateRef = useRef(/** @type {{ selectedLinkId: string | null, editingLink: any }} */ ({ selectedLinkId: null, editingLink: null }));
  stateRef.current = { selectedLinkId, editingLink };
  const latestRef = useRef({ edges: scene.edges, history, canEditCanvas });
  latestRef.current = { edges: scene.edges, history, canEditCanvas };
  const writeQueueRef = useRef(Promise.resolve());
  const enqueueWrite = useCallback((/** @type {any} */ task) => {
    const next = writeQueueRef.current.then(() => task(), () => task());
    writeQueueRef.current = Promise.resolve(disposeQuietly(next));
    return next;
  }, []);

  const clearFollowingLink = useCallback(() => {
    ++followSeqRef.current;
    clearTimeout(followTimerRef.current);
    followTimerRef.current = 0;
    setFollowingLink(null);
  }, []);

  useEffect(() => () => {
    ++followSeqRef.current;
    clearTimeout(followTimerRef.current);
  }, []);

  // 场景变化或连线被删除时，自动清理失效的连线状态
  const edgeIds = useMemo(() => new Set((scene.edges ?? []).map((/** @type {any} */ edge) => edge.id)), [scene.edges]);
  useEffect(() => {
    if (selectedLinkId && !edgeIds.has(selectedLinkId)) setSelectedLinkId(null);
    if (hoveredLinkId && !edgeIds.has(hoveredLinkId)) setHoveredLinkId(null);
    if (hoveredAnchorLinkId && !edgeIds.has(hoveredAnchorLinkId)) setHoveredAnchorLinkId(null);
    if (editingLink && !edgeIds.has(editingLink.id)) setEditingLink(null);
    if (draggingLabel && !edgeIds.has(draggingLabel.id)) setDraggingLabel(null);
    if (followingLink && !edgeIds.has(followingLink.linkId)) clearFollowingLink();
  }, [edgeIds, selectedLinkId, hoveredLinkId, hoveredAnchorLinkId, editingLink, draggingLabel, followingLink, clearFollowingLink]);

  useEffect(() => {
    if (!active) {
      setHoveredLinkId(null);
      setHoveredAnchorLinkId(null);
      setHoveredBoardId(null);
      setEditingLink(null);
      setDraggingLabel(null);
      clearFollowingLink();
    }
  }, [active, clearFollowingLink]);

  const screenToWorld = useCallback((/** @type {any} */ clientX, /** @type {any} */ clientY) => {
    const viewport = area.current;
    const cam = cameraRef.current;
    if (!viewport || !cam) return null;
    const rect = viewport.getBoundingClientRect();
    const zoom = cam.zoom || 1;
    return {
      x: (clientX - rect.left - cam.x) / zoom,
      y: (clientY - rect.top - cam.y) / zoom,
    };
  }, [area, cameraRef]);

  const clearLinkSelection = useCallback(() => {
    setSelectedLinkId(null);
    setEditingLink(null);
  }, []);

  const triggerLinkFollow = useCallback((/** @type {any} */ { linkId, targetBoardId, arrivalPoint = null, targetSide = null } = {}) => {
    if (!targetBoardId) return;
    clearTimeout(followTimerRef.current);
    followTimerRef.current = 0;
    if (!linkId) {
      onFollow?.(targetBoardId);
      return;
    }
    const seq = ++followSeqRef.current;
    let arrived = false;
    const startArrival = () => {
      if (arrived || followSeqRef.current !== seq) return;
      arrived = true;
      clearTimeout(followTimerRef.current);
      setFollowingLink({
        linkId,
        targetBoardId,
        arrivalPoint,
        targetSide,
        seq,
        arrived: true,
      });
      followTimerRef.current = setTimeout(() => {
        followTimerRef.current = 0;
        setFollowingLink((/** @type {any} */ prev) => (prev?.seq === seq ? null : prev));
      }, FLOW_LINK_FOLLOW_DURATION_MS);
    };
    setFollowingLink({
      linkId,
      targetBoardId,
      arrivalPoint,
      targetSide,
      seq,
      arrived: false,
    });
    followTimerRef.current = setTimeout(() => {
      if (followSeqRef.current !== seq) return;
      followTimerRef.current = 0;
      setFollowingLink((/** @type {any} */ prev) => (prev?.seq === seq ? null : prev));
    }, 1500);
    if (onFollow) {
      onFollow(targetBoardId, true, startArrival);
    } else {
      startArrival();
    }
  }, [onFollow]);

  const selectLink = useCallback((/** @type {any} */ id, /** @type {any} */ { follow = false, targetId } = {}) => {
    setSelectedLinkId(id);
    if (stateRef.current.editingLink && stateRef.current.editingLink.id !== id) {
      setEditingLink(null);
    }
    if (follow && targetId) triggerLinkFollow({ linkId: id, targetBoardId: targetId });
  }, [triggerLinkFollow]);

  const startEditLink = useCallback((/** @type {any} */ edge, /** @type {any} */ route, /** @type {any} */ clickClient) => {
    if (!edge?.id) return;
    let labelPosition = edge.labelPosition;
    if (!edge.label && route && clickClient) {
      const world = screenToWorld(clickClient.x, clickClient.y);
      if (world) {
        const proj = projectPointOntoRoute(route, world);
        labelPosition = roundPosition(proj.t);
      }
    }
    setSelectedLinkId(edge.id);
    setEditingLink({
      id: edge.id,
      initial: edge.label ?? '',
      labelPosition,
      isNew: !edge.label,
    });
  }, [screenToWorld]);

  const cancelEditLink = useCallback(() => {
    setEditingLink(null);
  }, []);

  const commitEditLink = useCallback((/** @type {any} */ id, /** @type {any} */ rawText, /** @type {any} */ newLabelPosition) => {
    setEditingLink(null);
    if (!latestRef.current.canEditCanvas) return Promise.resolve();
    return enqueueWrite(async () => {
      const { edges, history: hist } = latestRef.current;
      const edge = (edges ?? []).find((/** @type {any} */ item) => item.id === id);
      if (!edge || !hist?.updateLink) return;
      const trimmed = String(rawText ?? '').replace(/\r\n?/g, '\n').trim();
      const currentLabel = String(edge.label ?? '').replace(/\r\n?/g, '\n').trim();
      if (!trimmed && !currentLabel) return;
      const changes = {};
      if (trimmed !== currentLabel) changes.label = trimmed || null;
      if (!trimmed) {
        if (edge.labelPosition !== undefined) changes.labelPosition = null;
      } else if (!currentLabel && Number.isFinite(newLabelPosition)) {
        changes.labelPosition = roundPosition(newLabelPosition);
      }
      if (!Object.keys(changes).length) return;
      await hist.updateLink(id, changes);
    });
  }, [enqueueWrite]);

  const previewLabelDrag = useCallback((/** @type {any} */ id, /** @type {any} */ t) => {
    if (!latestRef.current.canEditCanvas) return;
    if (!id) setDraggingLabel(null);
    else setDraggingLabel({ id, t: roundPosition(t) });
  }, []);

  const commitLabelDrag = useCallback((/** @type {any} */ id, /** @type {any} */ t) => {
    if (!latestRef.current.canEditCanvas || !id || !Number.isFinite(t)) {
      setDraggingLabel(null);
      return Promise.resolve();
    }
    const nextPos = roundPosition(t);
    setDraggingLabel({ id, t: nextPos });
    return enqueueWrite(async () => {
      try {
        const { edges, history: hist } = latestRef.current;
        if (!hist?.updateLink) return;
        const edge = (edges ?? []).find((/** @type {any} */ item) => item.id === id);
        if (!edge || edge.labelPosition === nextPos) return;
        await hist.updateLink(id, { labelPosition: nextPos });
      } finally {
        setDraggingLabel((/** @type {any} */ prev) => (prev?.id === id && prev?.t === nextPos ? null : prev));
      }
    });
  }, [enqueueWrite]);

  const deleteLink = useCallback((/** @type {any} */ id) => {
    if (!id || !latestRef.current.canEditCanvas) return Promise.resolve(false);
    setSelectedLinkId((/** @type {any} */ prev) => (prev === id ? null : prev));
    setEditingLink((/** @type {any} */ prev) => (prev?.id === id ? null : prev));
    setHoveredLinkId((/** @type {any} */ prev) => (prev === id ? null : prev));
    setHoveredAnchorLinkId((/** @type {any} */ prev) => (prev === id ? null : prev));
    setFollowingLink((/** @type {any} */ prev) => {
      if (prev?.linkId === id) {
        clearTimeout(followTimerRef.current);
        followTimerRef.current = 0;
        return null;
      }
      return prev;
    });
    return enqueueWrite(async () => {
      const { history: hist } = latestRef.current;
      if (!hist?.deleteLinks) return false;
      const result = await hist.deleteLinks([id]);
      return Boolean(result?.ok);
    });
  }, [enqueueWrite]);

  const emphasis = useMemo(() => computeLinkEmphasis({
    edges: scene.edges,
    selectedLinkId,
    hoveredLinkId,
    hoveredAnchorLinkId,
    hoveredBoardId,
    selectedBoardIds,
    editingLinkId: editingLink?.id ?? null,
    draggingLinkId: draggingLabel?.id ?? null,
    followingLinkId: followingLink?.linkId ?? null,
  }), [scene.edges, selectedLinkId, hoveredLinkId, hoveredAnchorLinkId, hoveredBoardId, selectedBoardIds, editingLink, draggingLabel, followingLink]);

  const handleKeyDown = useCallback((/** @type {any} */ event, /** @type {any} */ { active: isActive, mode, hasGuideSelection }) => {
    const { selectedLinkId: selId, editingLink: editing } = stateRef.current;
    if (!selId) return false;
    if (event.key === 'Escape') {
      clearLinkSelection();
      event.preventDefault();
      return true;
    }
    if (latestRef.current.canEditCanvas && (event.key === 'Delete' || event.key === 'Backspace') && isActive && mode === 'preview' &&
        !hasGuideSelection && !event.repeat && !event.metaKey && !event.ctrlKey && !event.altKey && !editing) {
      event.preventDefault();
      void deleteLink(selId);
      return true;
    }
    return false;
  }, [clearLinkSelection, deleteLink]);

  return {
    selectedLinkId,
    hoveredLinkId,
    hoveredAnchorLinkId,
    hoveredBoardId,
    editingLink,
    draggingLabel,
    followingLink,
    emphasis,
    stateRef,
    setHoveredLinkId,
    setHoveredAnchorLinkId,
    setHoveredBoardId,
    selectLink,
    triggerLinkFollow,
    clearFollowingLink,
    clearLinkSelection,
    startEditLink,
    cancelEditLink,
    commitEditLink,
    previewLabelDrag,
    commitLabelDrag,
    deleteLink,
    handleKeyDown,
    screenToWorld,
  };
}
