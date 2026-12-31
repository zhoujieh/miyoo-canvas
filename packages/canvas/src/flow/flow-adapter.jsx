// @ts-check
import React, { createContext, memo, useCallback, useContext, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { isLiveWebLikeSource } from '@miyoo/schema/surface-model';
import { Position, ReactFlow, useReactFlowStoreApi, useViewportStore } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { createLayerRecovery } from '../board/route-recovery.mjs';
import { PageRecovery, useAppStackState, useBridgeDocument } from '../board/board-bridge';
import { IconButton } from '../ui/workspace-controls';
import { Glyph } from '../ui/icons';
import { DeviceFrame } from '../board/device-frame';
import { previewBadge, scenarioBadges } from '../board/board-status.mjs';
import { BoardArrivalGlow, FlowLink, flowLabelPositions } from './flow-links';
import { routeAllEdges } from './edge-routing.mjs';
import { boardWork, shouldShowBoardGlow, useBoardGlowEnabled } from '../agents/agent-presence';
import { AgentAuroraGlow } from '../agents/agent-aurora-glow';
import { BoardLinkLeads, LinkAnchorZoomGuard, useResolvedLinkAnchors } from './link-anchors';
import { linkEmphasisState } from './use-flow-links';
import { FreeElementNode } from '../canvas/free-element-node';
import { ResizeHandles } from '../canvas/resize-handles';
import { SectionNode } from '../canvas/section-node';
import { isSectionGroup } from '../canvas/section-model.mjs';
import { hasOfflineSurfaceUiTree, isNativeAppSurface, resolveBoardInteractive } from '../canvas/board-selection.mjs';
import { syncPlaneCameraVars } from '../canvas/canvas-camera-store.mjs';
import { PARKED_BOARD_POSITION, resolveBoardNodeDisplay } from '../board/live-pool.mjs';
export const minimumZoom = 0.02;
export const maximumZoom = 5;
export const clampZoom = (/** @type {any} */ zoom) => Math.min(maximumZoom, Math.max(minimumZoom, zoom));
const viewportOf = (/** @type {any} */ { x, y, s }) => ({ x: -x * s, y: -y * s, zoom: s });

export function useFlowAdapter(/** @type {any} */ initialCamera, /** @type {any} */ onViewportChange, /** @type {any} */ options = {}) {
  const camera = useRef(initialCamera);
  const instance = useRef(/** @type {any} */ (null));
  const viewportStore = useRef(/** @type {any} */ (null));
  const frame = useRef(0);
  const pendingMoving = useRef(/** @type {boolean | undefined} */ (undefined));
  const callback = useRef(onViewportChange);
  const optionsRef = useRef(options);
  useLayoutEffect(() => { callback.current = onViewportChange; }, [onViewportChange]);
  useLayoutEffect(() => { optionsRef.current = options; }, [options]);
  useLayoutEffect(() => () => cancelAnimationFrame(frame.current), []);

  return useMemo(() => {
    function paint(/** @type {any} */ overrideMoving = undefined) {
      frame.current = 0;
      const moving = overrideMoving !== undefined ? overrideMoving : pendingMoving.current;
      pendingMoving.current = undefined;
      const viewport = viewportOf(camera.current);
      const plane = optionsRef.current?.planeRef?.current ?? null;
      const cameraStore = optionsRef.current?.cameraStore ?? null;
      if (instance.current) void instance.current.setViewport(viewport);
      else viewportStore.current?.setState({ transform: [viewport.x, viewport.y, viewport.zoom] });
      // 同帧同步写入 .canvas-plane CSS 变量与 .react-flow__viewport transform，消除跨帧滞后。
      syncPlaneCameraVars(plane, viewport);
      cameraStore?.update(viewport, { plane, moving, syncDom: false });
      callback.current?.(viewport);
    }
    return {
      initialViewport: viewportOf(initialCamera),
      bindViewportStore(/** @type {any} */ store) {
        viewportStore.current = store;
      },
      init(/** @type {any} */ flow) {
        instance.current = flow;
        paint(false);
      },
      getCamera: () => camera.current,
      setCamera(/** @type {any} */ next, /** @type {any} */ setOptions = undefined) {
        camera.current = { ...next, s: clampZoom(next.s) };
        const moving = typeof setOptions?.moving === 'boolean'
          ? setOptions.moving
          : (setOptions?.immediate ? false : undefined);
        pendingMoving.current = moving;
        if (setOptions?.immediate) {
          cancelAnimationFrame(frame.current);
          paint(moving);
        } else if (!frame.current) {
          frame.current = requestAnimationFrame(() => paint());
        }
        return camera.current;
      },
    };
  }, [initialCamera]);
}

// 已测量的节点使用世界坐标端口，避免尺寸观察器用空 DOM 端口覆盖。
function PreserveStaticPorts(/** @type {any} */ { adapter }) {
  const { optionsStore, nodesStore, viewportStore } = useReactFlowStoreApi();
  useLayoutEffect(() => {
    adapter?.bindViewportStore(viewportStore);
    const { updateNodeInternals } = optionsStore.getState();
    optionsStore.setState({
      updateNodeInternals: (/** @type {any} */ updates) => {
        const { nodeLookup } = nodesStore.getState();
        const dynamic = new Map([...updates].filter((/** @type {any} */ [id]) => !nodeLookup.get(id)?.handles?.length));
        if (dynamic.size) updateNodeInternals(dynamic);
      },
    });
    return () => {
      adapter?.bindViewportStore(null);
      optionsStore.setState({ updateNodeInternals });
    };
  }, [adapter, nodesStore, optionsStore, viewportStore]);
  return null;
}

// 拆分低频稳定回调/配置与高频变动选态/悬停/协作状态，避免单板 hover/select 击穿无关画板 memo。
const BoardStableContext = createContext(/** @type {any} */ (null));
const SelectionStateContext = createContext(/** @type {any} */ (null));
// 空节点只订阅调度变化，避免每次选中、桥状态或编辑器更新都重渲染全部占位节点。
const Schedule = createContext(/** @type {any} */ (null));

function showTruncatedBoardTitle(/** @type {any} */ event) {
  const button = event.currentTarget;
  const label = button.querySelector('.board-title-label');
  if (label.scrollWidth > label.clientWidth) button.title = label.textContent;
  else button.removeAttribute('title');
}

const toIdSet = (/** @type {any} */ value) => (
  value instanceof Set ? value
    : Array.isArray(value) ? new Set(value.filter(Boolean))
      : value ? new Set([value]) : new Set()
);

/** @type {any[]} */
const noChangeItems = [];

const BoardNode = memo(function BoardNode(/** @type {any} */ { id, data: board, offscreen = false, parked = false }) {
  const flowLinks = useContext(FlowLinksContext);
  const { active = true, onSelect, onInspectBoard, onAnnotate, onUnbridgedEditAttempt, onPickSurfaceNode = null, selectedNodeId = null, mode, inspecting, hostPick = false, isPublicReview = false, onRetryBoard = null, onResumeInterruptedBoard = null, sources, live, bridges, previews, identities, mocks, canMoveBoards, onHoverBoard, boardGlowEnabled = true } = useContext(BoardStableContext);
  const { selectedSet, inspectedSet, agents, changeBatches, activeGlowBoardIds = null, boardLeads, linkEmphasis, arrivalGlow } = useContext(SelectionStateContext);
  const work = parked ? null : boardWork(board, agents, changeBatches);
  const showBoardGlow = Boolean(active) && !offscreen && boardGlowEnabled && !parked && /** @type {any} */ (shouldShowBoardGlow)({ board, work, activeGlowBoardIds });
  const boardArrival = boardGlowEnabled && !parked && arrivalGlow?.targetBoardId === id ? arrivalGlow : null;
  const preview = previewBadge(board, previews);
  const scenarios = scenarioBadges(board, { identities, mocks });
  const pressed = !parked && selectedSet.has(id);
  const singlePressed = pressed && selectedSet.size === 1;
  const multiPressed = pressed && selectedSet.size >= 2;
  const inspected = !parked && inspectedSet.has(id);
  const frameDocument = useBridgeDocument(bridges, id);
  const stack = useAppStackState(bridges, id);
  const canGoBack = singlePressed && Boolean(stack?.stackActive && (stack.depth > 1 || bridges.get(id)?.resumedRoute));
  const canInspectBoard = !parked && Boolean(onInspectBoard) && selectedSet.size < 2;
  const display = live.get(id);
  const effectiveDisplay = resolveBoardNodeDisplay(display, parked);
  const source = sources.get(id);
  const liveSurface = !parked && effectiveDisplay === 'live' && Boolean(source) && !source.offline;
  const isNativeBoard = isNativeAppSurface(board);
  const hasOfflineUiTree = hasOfflineSurfaceUiTree(board);
  const offlineUiTreeActive = !parked && hasOfflineUiTree && !liveSurface && !(isNativeBoard && mode === 'preview' && !hostPick);
  const bridgedComment = mode === 'comment' && singlePressed && Boolean(frameDocument);
  const unbridgedDirect = isLiveWebLikeSource(board.source) && !source?.bridgeOrigin;
  const unbridgedElementAttempt = unbridgedDirect && (mode === 'edit' || (mode === 'preview' && hostPick));
  const boardInteractive = !parked && resolveBoardInteractive({
    active,
    liveSurface,
    singlePressed,
    inspecting,
    bridgedComment,
    unbridgedElementAttempt,
    hasOfflineUiTree: offlineUiTreeActive,
    isNativeContainer: isNativeBoard,
    hostPick,
    mode,
  });
  const handleSelectSurfaceNode = useCallback((/** @type {any} */ payload) => {
    if (!payload) return;
    if (mode === 'comment') {
      onAnnotate?.(board, payload.point, payload.anchor);
      return;
    }
    if (mode === 'edit' || (mode === 'preview' && hostPick)) {
      onSelect?.(id, true);
      onPickSurfaceNode?.(board, payload, { enterEdit: true });
    }
  }, [board, hostPick, id, mode, onAnnotate, onPickSurfaceNode, onSelect]);
  return <section data-board={parked ? undefined : id} data-board-parked={parked ? 'true' : undefined} inert={offscreen || parked} aria-hidden={parked || undefined} className="canvas-board" aria-label={board.title} data-board-selected={pressed || undefined} data-agent-working={work ? '' : undefined}
    onPointerEnter={parked ? undefined : () => onHoverBoard?.(id)}
    onPointerLeave={parked ? undefined : () => onHoverBoard?.((/** @type {any} */ prev) => (prev === id ? null : prev))}
    style={{ '--board-radius': board.device.radius + 'px',
      ...(work && { '--agent-color': work.color, '--agent-board-radius': board.device.radius + 'px' }) }}>
    <div className="board-heading" data-board-move-handle="" style={{ '--board-heading-world-width': board.w + 'px' }} title={canMoveBoards ? undefined : '请打开所属场景移动画板'}>
      <div className="board-title-row">
        <button type="button" className="board-title" aria-pressed={pressed} onClick={(/** @type {any} */ event) => onSelect(id, true, { shiftKey: event.shiftKey })}
          onDoubleClick={(/** @type {any} */ event) => { event.stopPropagation(); onInspectBoard?.(id, { keepOpen: true, focusTitle: true }); }}
          onPointerEnter={showTruncatedBoardTitle} onFocus={showTruncatedBoardTitle}>
          <span className="board-title-label">{board.title}</span>
          {scenarios.map((/** @type {any} */ badge) => <span key={badge.kind} className="scenario-board-badge"
            data-scenario-badge={badge.kind} data-scenario-missing={badge.missing || undefined}
            title={badge.title}>{badge.text}</span>)}
          {preview && <span className="agent-board-badge" data-preview-source={preview.previewId}
            data-preview-offline={preview.offline || undefined} title={preview.title}>{preview.text}</span>}
        </button>
      </div>
    </div>
    <div className="board-surface-wrap" data-board-surface-wrap="">
      {showBoardGlow && <div className="agent-board-aurora" aria-hidden="true">
        {React.createElement(/** @type {any} */ (AgentAuroraGlow), {
          active: true,
          variant: 'board',
          width: board.w,
          height: board.h,
          borderRadius: board.device?.radius,
        })}
      </div>}
      <div data-board-surface="" className="board-surface" data-selected={pressed}
        style={{ width: board.w, height: board.h, '--board-radius': board.device.radius + 'px' }}>
        {React.createElement(/** @type {any} */ (DeviceFrame), {
          board, source, display: effectiveDisplay, selected: pressed, visible: active && !offscreen,
          interactive: boardInteractive, mode, bridges, isPublicReview, onRetryBoard, onResumeInterruptedBoard,
          selectedNodeId: singlePressed ? (selectedNodeId ?? null) : null,
          onSelectSurfaceNode: offlineUiTreeActive ? handleSelectSurfaceNode : null,
        }, onAnnotate && !bridgedComment && !(offlineUiTreeActive && boardInteractive) && <button className="board-hit-target" type="button"
          aria-label={'在画板上标注 ' + board.title} onClick={(/** @type {any} */ event) => {
            const rect = event.currentTarget.getBoundingClientRect();
            const clamp = (/** @type {any} */ value) => Math.min(1, Math.max(0, value));
            const point = event.detail ? { x: clamp((event.clientX - rect.left) / rect.width), y: clamp((event.clientY - rect.top) / rect.height) }
              : { x: 0.5, y: 0.5 };
            onAnnotate(board, point);
          }} />)}
        {((!pressed && !onAnnotate && !(offlineUiTreeActive && boardInteractive)) || (unbridgedElementAttempt && !onAnnotate)) && <button className="board-hit-target" type="button"
          data-unbridged-pick={unbridgedElementAttempt || undefined}
          aria-label={'选中 ' + board.title} onClick={(/** @type {any} */ event) => {
            onSelect(id, true, { shiftKey: event.shiftKey });
            if (unbridgedElementAttempt || (unbridgedDirect && mode === 'preview' && (event.metaKey || event.ctrlKey))) {
              onUnbridgedEditAttempt?.(id, mode === 'preview' ? 'host-pick' : 'edit');
            }
          }} />}
        {multiPressed && canMoveBoards && !onAnnotate && <button className="board-hit-target board-multi-drag-layer" type="button"
          data-board-move-handle="surface" aria-label={'拖动或选中 ' + board.title}
          onClick={(/** @type {any} */ event) => onSelect(id, true, { shiftKey: event.shiftKey })} />}
        {multiPressed && canMoveBoards && mode === 'preview' && !onAnnotate && <button
          className="ui-board-swap-handle"
          type="button"
          data-board-swap-handle={id}
          aria-label={'拖动换位 ' + board.title}
          title="拖动换位"
          onClick={(/** @type {any} */ event) => event.stopPropagation()}
        />}
      </div>
      {(canGoBack || canInspectBoard) && <div className="board-title-actions">
        {canInspectBoard && <IconButton tool={undefined} className="board-title-info nodrag" size="sm" variant="ghost" label="画板信息"
          title="画板信息" data-testid="board-title-info" aria-pressed={inspected} icon={<Glyph name="Info" className="" ref={undefined} />}
          onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
          onClick={(/** @type {any} */ event) => { event.stopPropagation(); onInspectBoard(id); }} />}
        {canGoBack && <IconButton tool={undefined} className="board-title-back nodrag" size="sm" variant="ghost" label="返回上一页"
          data-testid="board-title-back" icon={<Glyph name="ArrowLeft" className="" ref={undefined} />}
          onPointerDown={(/** @type {any} */ event) => event.stopPropagation()}
          onClick={(/** @type {any} */ event) => { event.stopPropagation(); bridges.back(id); }} />}
      </div>}
    </div>
    {!parked && <BoardLinkLeads board={board} leads={boardLeads?.get(id)} emphasis={linkEmphasis} flowLinks={flowLinks} />}
    <span className="ui-board-selection" aria-hidden="true" />
    {boardArrival && <BoardArrivalGlow board={board} arrival={boardArrival} />}
    {singlePressed && canMoveBoards && mode === 'preview' && board.device?.isCustomSize ? (
      <ResizeHandles
        targetType="board"
        targetId={id}
        showCorners
        className="board-resize-handles"
        ariaLabelPrefix="调整画板大小"
        onHandleClick={(/** @type {any} */ event) => event.stopPropagation()}
      />
    ) : pressed && canMoveBoards && <div className="board-move-border" aria-hidden="true">
      {['top', 'right', 'bottom', 'left'].map((/** @type {any} */ side) => <i key={side} data-board-move-handle={side} />)}
    </div>}
  </section>;
});

function CaptionNode(/** @type {any} */ { data }) {
  return <h3 className="canvas-group-title" data-caption={data.id} data-kind={data.type}>{data.title}</h3>;
}

const ElementNode = memo(function ElementNode(/** @type {any} */ { id, data }) {
  const { onSelect, onStartEditElement, onCommitElementText, onCancelElementEdit, onStartResizeElement, onResetTextAutoWidth } = useContext(BoardStableContext);
  const { selectedSet, editingElementId } = useContext(SelectionStateContext);
  return <FreeElementNode
    id={id}
    data={data}
    selected={selectedSet.has(id)}
    editing={editingElementId === id}
    onSelect={onSelect}
    onStartEdit={onStartEditElement}
    onCommitText={onCommitElementText}
    onCancelEdit={onCancelElementEdit}
    onStartResize={onStartResizeElement}
    onResetTextAutoWidth={onResetTextAutoWidth}
  />;
});

// React Flow 的默认裁剪会直接销毁离屏 iframe。实时场景只保留轻量节点，
// 设备、图片和页面仍只为视野内、保活和单个预读目标挂载。
function ScheduledBoard(/** @type {any} */ props) {
  const { id, data } = props;
  const { sources, live, bridges, parkedIds } = useContext(Schedule);
  const parked = Boolean(parkedIds?.has(id));
  const visible = useViewportStore((/** @type {any} */ { width, height, transform: [x, y, zoom] }) =>
    !parked &&
    x + data.x * zoom < width && x + (data.x + data.w) * zoom > 0 &&
    y + data.y * zoom < height && y + (data.y + data.h) * zoom > 0);
  const display = live.get(id);
  const mounted = display === 'live' || display === 'warm';
  const source = sources.get(id);
  const scope = useMemo(() => source && JSON.stringify([
    source.url, source.bridgeOrigin, source.container, data.theme, data.device, data.context,
  ]), [source, data.theme, data.device, data.context]);
  const recovery = useMemo(createLayerRecovery, [scope]);
  useLayoutEffect(() => {
    if (!mounted) {
      if (bridges.getStack(id)) bridges.markStackUnloaded(id);
      return;
    }
    /** @type {any} */
    let lastState;
    const observe = () => {
      const state = bridges.get(id)?.state;
      if (state && state !== lastState) {
        lastState = state;
        recovery.observe(bridges, id, source);
      }
    };
    observe();
    return bridges.subscribe(observe);
  }, [bridges, id, mounted, recovery, source]);
  return visible || display ? React.createElement(/** @type {any} */ (PageRecovery.Provider), { value: recovery.pages },
    <BoardNode {...props} offscreen={parked || !visible} parked={parked} />
  ) : null;
}

const SectionFlowNode = memo(function SectionFlowNode(/** @type {any} */ { id, data }) {
  const { canMoveBoards, onSelect, onInspectBoard, onFitSection } = useContext(BoardStableContext);
  const { selectedSet, inspectedSet, movingSectionId } = useContext(SelectionStateContext);
  return <SectionNode
    id={id}
    data={data}
    selected={selectedSet.has(id)}
    inspected={inspectedSet.has(id)}
    moving={movingSectionId instanceof Set ? movingSectionId.has(id) : movingSectionId === id}
    canMove={canMoveBoards}
    onSelect={onSelect}
    onInspectSection={onInspectBoard}
    onFitSection={onFitSection}
  />;
});

const nodeTypes = { board: BoardNode, caption: memo(CaptionNode), section: SectionFlowNode, element: ElementNode };
const scheduledTypes = { ...nodeTypes, board: ScheduledBoard };
const selectLinkZoom = (/** @type {any} */ { transform }) => transform[2];
const FlowLinksContext = createContext(/** @type {any} */ (null));
const edgeTypes = { link: memo(function CanvasLink(/** @type {any} */ props) {
  const zoom = useViewportStore(selectLinkZoom);
  const flowLinks = useContext(FlowLinksContext);
  const id = props.data.id;
  const emphasis = linkEmphasisState(flowLinks?.emphasis, id);
  const selected = flowLinks?.selectedLinkId === id;
  const hovered = flowLinks?.hoveredLinkId === id || flowLinks?.hoveredAnchorLinkId === id;
  const following = flowLinks?.followingLink?.linkId === id;
  const followingSeq = following ? flowLinks.followingLink.seq : 0;
  const editing = flowLinks?.editingLink?.id === id ? flowLinks.editingLink : null;
  const draggingT = flowLinks?.draggingLabel?.id === id ? flowLinks.draggingLabel.t : null;
  return <FlowLink
    {...props}
    zoom={zoom}
    selected={selected}
    hovered={hovered}
    following={following}
    followingSeq={followingSeq}
    emphasis={emphasis}
    editing={editing}
    draggingT={draggingT}
    actions={flowLinks}
  />;
}) };
/** @type {any[]} */
const noEdges = [];

const port = (/** @type {any} */ id, /** @type {any} */ type, /** @type {any} */ position, /** @type {any} */ x, /** @type {any} */ y) => ({ id, type, position, x, y, width: 0, height: 0 });

/** @type {Record<string, any>} */
const sideToPosition = {
  top: Position.Top,
  right: Position.Right,
  bottom: Position.Bottom,
  left: Position.Left,
};
const noLabel = () => undefined;
function graphOf(/** @type {any} */ scene, /** @type {any} */ onFollow, /** @type {any} */ moving, /** @type {any} */ resolvedAnchors, /** @type {any} */ parkedBoards = [], /** @type {any} */ boardOrder = null) {
  const movingSet = moving ? toIdSet(moving) : null;
  const isMoving = Boolean(movingSet?.size);
  const ports = new Map(scene.boards.map((/** @type {any} */ board) => [board.id, [
    port("in", "target", Position.Left, 0, board.h / 2),
    port("out", "source", Position.Right, board.w, board.h / 2),
    port("back-out", "source", Position.Left, 0, board.h / 2),
    port("back-in", "target", Position.Right, board.w, board.h / 2),
  ]]));
  const routed = routeAllEdges(scene.boards, scene.edges, resolvedAnchors, { moving: isMoving });
  const boardLeads = new Map();
  for (const endpoint of routed) {
    if (endpoint.lead) {
      const list = boardLeads.get(endpoint.source.id) ?? [];
      list.push({ id: endpoint.edge.id, lead: endpoint.lead, routeLength: endpoint.route.length });
      boardLeads.set(endpoint.source.id, list);
    }
  }
  const edges = routed.map((/** @type {any} */ endpoint) => {
    const { edge, source, target, start, end, sourceSide, targetSide, route, lead } = endpoint;
    const sourceHandle = `s:${edge.id}`;
    const targetHandle = `t:${edge.id}`;
    const targetLocalEnd = { x: end.x - target.x, y: end.y - target.y };
    ports.get(source.id).push(port(sourceHandle, "source", sideToPosition[sourceSide] ?? Position.Right, start.x - source.x, start.y - source.y));
    ports.get(target.id).push(port(targetHandle, "target", sideToPosition[targetSide] ?? Position.Left, targetLocalEnd.x, targetLocalEnd.y));
    return {
      id: edge.id, source: edge.from, target: edge.to, type: "link", sourceHandle, targetHandle,
      zIndex: 0, interactionWidth: 0, selectable: false, focusable: false,
      data: { ...edge, targetTitle: target.title, targetLocalEnd, targetSide, onFollow, route, hasLead: Boolean(lead), leadLength: lead?.length ?? 0 },
    };
  });
  const labelAt = isMoving ? noLabel : flowLabelPositions(edges, scene.boards);
  for (const edge of edges) edge.data.labelAt = labelAt;
  const activeBoardIds = new Set(scene.boards.map((/** @type {any} */ board) => board.id));
  const boardNodes = [
    ...scene.boards.map((/** @type {any} */ board) => ({
      id: board.id, type: 'board', width: board.w, height: board.h,
      measured: { width: board.w, height: board.h }, position: { x: board.x, y: board.y },
      handles: ports.get(board.id), data: board, ariaLabel: board.title,
      ...(movingSet?.has(board.id) && { zIndex: 1 }),
    })),
    ...(parkedBoards ?? []).filter((/** @type {any} */ board) => board?.id && !activeBoardIds.has(board.id)).map((/** @type {any} */ board) => ({
      id: board.id, type: 'board', width: board.w, height: board.h,
      measured: { width: board.w, height: board.h }, position: PARKED_BOARD_POSITION,
      className: 'board-node-parked', zIndex: -10, data: board, ariaLabel: board.title,
    })),
  ];
  if (boardOrder?.size) {
    boardNodes.sort((/** @type {any} */ a, /** @type {any} */ b) => (boardOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (boardOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER));
  }
  const nodes = [
    ...boardNodes,
    ...scene.captions.map((/** @type {any} */ caption) => {
      if (isSectionGroup(caption) && caption.frame) {
        return {
          id: caption.id,
          type: 'section',
          width: caption.frame.w,
          height: caption.frame.h,
          measured: { width: caption.frame.w, height: caption.frame.h },
          position: { x: caption.frame.x, y: caption.frame.y },
          data: caption,
          zIndex: -1,
          style: { pointerEvents: 'none' },
          ariaLabel: `分组 ${caption.title}`,
        };
      }
      return {
        id: caption.id, type: 'caption', width: 1, height: 1,
        position: { x: caption.x, y: caption.y }, data: caption, style: { pointerEvents: 'none' },
      };
    }),
    ...(scene.elements ?? []).map((/** @type {any} */ element) => ({
      id: element.id,
      type: 'element',
      width: element.w,
      height: element.h,
      measured: { width: element.w, height: element.h },
      position: { x: element.x, y: element.y },
      data: element,
      zIndex: movingSet?.has(element.id) ? 12 : 10,
      ariaLabel: element.kind === 'text' ? (element.text || '文本') : (element.alt || '图片'),
    })),
  ];
  // 复用 React Flow 的 SVG 边容器，只在画板上方绘制端点和箭头。
  const adornments = edges.map((/** @type {any} */ edge) => ({
    ...edge, id: `:adornment:${edge.id}`, zIndex: 2, data: { ...edge.data, adornment: true },
  }));
  return { nodes, edges: [...edges, ...adornments], boardLeads };
}

export const FlowScene = memo(function FlowScene(/** @type {any} */ { adapter, scene, active = true, selected, inspectedBoardId, onSelect, onInspectBoard, onFitSection, onFollow, overlays, onAnnotate, onUnbridgedEditAttempt, onPickSurfaceNode = null, selectedNodeId = null, mode, inspecting, hostPick = false, isPublicReview = false, onRetryBoard = null, onResumeInterruptedBoard = null, sources, live, bridges, parkedBoards = [], boardOrder = null, agents, changeItems = noChangeItems, changeBatches, activeGlowBoardIds = null, previews, identities, mocks, moving, movingSectionId, canMoveBoards, editingElementId, onStartEditElement, onCommitElementText, onCancelElementEdit, onStartResizeElement, onResetTextAutoWidth, flowLinks }) {
  const boardGlowEnabled = useBoardGlowEnabled();
  const effectiveBoardGlowEnabled = Boolean(boardGlowEnabled && overlays);
  const [zoomReady, setZoomReady] = useState(() => (adapter.initialViewport?.zoom ?? 1) >= 0.25);
  const resolvedAnchors = useResolvedLinkAnchors({ scene, live, bridges, overlays, zoomReady });
  const { nodes, edges, boardLeads } = useMemo(() => graphOf(scene, onFollow, moving, resolvedAnchors, parkedBoards, boardOrder), [scene, onFollow, moving, resolvedAnchors, parkedBoards, boardOrder]);
  const parkedIds = useMemo(() => new Set((parkedBoards ?? []).map((/** @type {any} */ board) => board.id)), [parkedBoards]);
  const activeGlowBoardIdSet = useMemo(() => (activeGlowBoardIds == null ? null : toIdSet(activeGlowBoardIds)), [activeGlowBoardIds]);
  const schedule = useMemo(() => ({ sources, live, bridges, parkedIds }), [sources, live, bridges, parkedIds]);
  const selectedSet = useMemo(() => toIdSet(selected), [selected]);
  const inspectedSet = useMemo(() => toIdSet(inspectedBoardId), [inspectedBoardId]);
  const linkEmphasis = flowLinks?.emphasis;
  const arrivalGlow = useMemo(() => {
    const activeFollow = flowLinks?.followingLink;
    if (!activeFollow?.arrived) return null;
    if (activeFollow.arrivalPoint) return activeFollow;
    const routedEdge = edges.find((/** @type {any} */ item) => item.id === activeFollow.linkId);
    return routedEdge?.data ? { ...activeFollow, arrivalPoint: routedEdge.data.targetLocalEnd ?? null, targetSide: activeFollow.targetSide ?? routedEdge.data.targetSide ?? 'left' } : activeFollow;
  }, [flowLinks?.followingLink, edges]);
  const onHoverBoard = flowLinks?.setHoveredBoardId;
  const stableConfig = useMemo(() => ({ active, onSelect, onInspectBoard, onFitSection, onAnnotate, onUnbridgedEditAttempt, onPickSurfaceNode, selectedNodeId, mode, inspecting, hostPick, isPublicReview, onRetryBoard, onResumeInterruptedBoard, sources, live, bridges, previews, identities, mocks, canMoveBoards, onHoverBoard, boardGlowEnabled: effectiveBoardGlowEnabled, onStartEditElement, onCommitElementText, onCancelElementEdit, onStartResizeElement, onResetTextAutoWidth }),
    [active, onSelect, onInspectBoard, onFitSection, onAnnotate, onUnbridgedEditAttempt, onPickSurfaceNode, selectedNodeId, mode, inspecting, hostPick, isPublicReview, onRetryBoard, onResumeInterruptedBoard, sources, live, bridges, previews, identities, mocks, canMoveBoards, onHoverBoard, effectiveBoardGlowEnabled, onStartEditElement, onCommitElementText, onCancelElementEdit, onStartResizeElement, onResetTextAutoWidth]);
  const selectionState = useMemo(() => ({ selectedSet, inspectedSet, agents, changeItems, changeBatches, activeGlowBoardIds: activeGlowBoardIdSet, movingSectionId, boardLeads: overlays ? boardLeads : null, linkEmphasis, arrivalGlow, editingElementId }),
    [selectedSet, inspectedSet, agents, changeItems, changeBatches, activeGlowBoardIdSet, movingSectionId, overlays, boardLeads, linkEmphasis, arrivalGlow, editingElementId]);
  const init = useCallback((/** @type {any} */ flow) => adapter.init(flow), [adapter]);
  return <div className="flow-viewport">
    <Schedule.Provider value={schedule}>
      <BoardStableContext.Provider value={stableConfig}>
        <SelectionStateContext.Provider value={selectionState}>
          <FlowLinksContext.Provider value={flowLinks}>
            <ReactFlow nodes={nodes} edges={overlays ? edges : noEdges} nodeTypes={sources.size ? scheduledTypes : nodeTypes} edgeTypes={edgeTypes}
              proOptions={{ hideAttribution: true }}
              defaultViewport={adapter.initialViewport} onInit={init} minZoom={minimumZoom} maxZoom={maximumZoom}
              onlyRenderVisibleElements={!sources.size} nodesDraggable={false} nodesConnectable={false} elementsSelectable={false}
              nodesFocusable={false} edgesFocusable={false} deleteKeyCode={null} disableKeyboardA11y
              panOnDrag={false} panOnScroll={false} panActivationKeyCode={null}
              zoomOnScroll={false} zoomOnPinch={false} zoomOnDoubleClick={false} zoomActivationKeyCode={null}>
              <PreserveStaticPorts adapter={adapter} />
              <LinkAnchorZoomGuard onChange={setZoomReady} />
            </ReactFlow>
          </FlowLinksContext.Provider>
        </SelectionStateContext.Provider>
      </BoardStableContext.Provider>
    </Schedule.Provider>
  </div>;
});
