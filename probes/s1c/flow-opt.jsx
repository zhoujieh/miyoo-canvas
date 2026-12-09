import React, { createContext, memo, useCallback, useContext, useLayoutEffect, useRef, useSyncExternalStore } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ReactFlow, Handle, MiniMap, Position, useEqualSelector, useReactFlowStoreApi, useViewportStore } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import './flow-opt.css';
import { start } from './app.js';
import { boardBox, extent, geometry, intersects, rect, validateScene } from './scene.mjs';
import { imageResource, prepareMips } from './thumbs-opt.js';
import { denseScene, densePath } from './scene-opt.mjs';

const Display = createContext(null);
const handleStyle = { width: 0, height: 0, border: 0, opacity: 0, pointerEvents: 'none' };
const lod = zoom => zoom < .12 ? 'overview' : zoom < .6 ? 'page' : 'focus';
const selectLOD = state => lod(state.transform[2]);
const arrows = new Set(['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']);
const empty = {};
const viewportOf = ({ x, y, s }) => ({ x: -x * s, y: -y * s, zoom: s });
const stageSize = host => ({ w: host.clientWidth, h: host.clientHeight });

function useDetails(id, display) {
  const subscribe = useCallback(callback => display.details.subscribe(id, callback), [display, id]);
  const snapshot = useCallback(() => display.details.get(id), [display, id]);
  return useSyncExternalStore(subscribe, snapshot);
}

function BoardDetails({ id, data, band, bitmap, marks, Header, image, focus, fixedPorts, focusThumbs }) {
  const canvas = useRef(null);
  useLayoutEffect(() => {
    if (canvas.current && bitmap && !image) canvas.current.getContext('2d').drawImage(bitmap, 0, 0);
  }, [bitmap, image, band]);
  return <>
    {!fixedPorts && <>
      <Handle id="in" type="target" position={Position.Left} style={handleStyle} isConnectable={false} />
      <Handle id="out" type="source" position={Position.Right} style={handleStyle} isConnectable={false} />
    </>}
    <div className="flow-board flow-opt-detail">
      {bitmap && (!fixedPorts || band === 'page' || focusThumbs) && (image
        ? <img className="flow-opt-thumb" src={bitmap.src} alt="" decoding="async" />
        : <canvas ref={canvas} width={bitmap.width} height={bitmap.height} />)}
      {Header && band !== 'overview' ? <Header board={data} onFocus={() => focus(id)} />
        : <span className="flow-opt-title">{data.title}</span>}
      {marks?.map((p, i) => <i className="mark" key={i} style={{ left: p.x * 100 + '%', top: p.y * 100 + '%' }} />)}
    </div>
  </>;
}

function Board({ id, data }) {
  const display = useContext(Display);
  const band = useViewportStore(useEqualSelector(selectLOD, Object.is));
  if (display.flags.lod && band === 'overview') {
    return <div className="flow-board flow-opt-overview">{data.title}</div>;
  }
  return display.flags.memo ? <StableDetails id={id} data={data} band={band} />
    : <BoardDetails id={id} data={data} band={band} bitmap={display.thumbs.get(id)}
      marks={display.marks.get(id)} Header={display.Header} image={display.flags.image}
      focus={display.focus} fixedPorts={display.flags.lod} />;
}

function StableDetails({ id, data, band }) {
  const display = useContext(Display);
  return <BoardDetails id={id} data={data} band={band} {...useDetails(id, display)}
    Header={display.Header} image={display.flags.image} focus={display.focus} fixedPorts={display.flags.lod}
    focusThumbs={display.flags.focusThumbs} />;
}

function PreserveStaticPorts() {
  const { optionsStore, nodesStore } = useReactFlowStoreApi();
  useLayoutEffect(() => {
    const { updateNodeInternals } = optionsStore.getState();
    const updateDynamicNodes = updates => {
      const { nodeLookup } = nodesStore.getState();
      const dynamic = new Map();
      for (const [id, update] of updates) {
        const node = nodeLookup.get(id);
        if (node?.type !== 'board' || !node.handles?.length) dynamic.set(id, update);
      }
      if (dynamic.size) updateNodeInternals(dynamic);
    };
    // React Flow 13 的 ResizeObserver 会用 DOM 端口覆盖固定坐标。
    optionsStore.setState({ updateNodeInternals: updateDynamicNodes });
    return () => optionsStore.setState({ updateNodeInternals });
  }, [optionsStore, nodesStore]);
  return null;
}

function Edge({ sourceX, sourceY, targetX, targetY, data }) {
  const { flags } = useContext(Display);
  const band = useViewportStore(useEqualSelector(selectLOD, Object.is));
  const { pts, arrow, label, lx, ly, labelW, style } = geometry(
    { x: sourceX, y: sourceY, w: 0, h: 0 }, { x: targetX, y: targetY, w: 0, h: 0 }, data);
  const d = 'M ' + pts.slice(0, 2).join(' ') + ' C ' + pts.slice(2).join(' ');
  if (flags.edges && band === 'overview') {
    return <path d={d} stroke={style.color} strokeWidth="6" fill="none" pointerEvents="none" />;
  }
  return <g pointerEvents="none">
    <path d={d} stroke={style.color} strokeWidth="6" strokeDasharray={style.dash.join(' ')} fill="none" />
    <polygon points={arrow.join(' ')} fill={style.color} />
    {label && <>
      <rect x={lx - labelW / 2} y={ly - 18} width={labelW} height="36" fill="#fffffff2" />
      <text x={lx} y={ly + 8} fill={style.color} fontSize="24" textAnchor="middle">{label}</text>
    </>}
  </g>;
}

const nodeTypes = { board: Board }, edgeTypes = { link: Edge };
const memoNodes = { board: memo(Board) }, memoEdges = { link: memo(Edge) };

function boardDetails() {
  let snapshots = new Map();
  const listeners = new Map();
  return {
    get: id => snapshots.get(id) ?? empty,
    subscribe(id, callback) {
      const callbacks = listeners.get(id) ?? new Set();
      callbacks.add(callback);
      listeners.set(id, callbacks);
      return () => {
        callbacks.delete(callback);
        if (!callbacks.size) listeners.delete(id);
      };
    },
    update(boards, thumbs, marks) {
      const next = new Map();
      const changed = new Set(snapshots.keys());
      for (const { id } of boards) {
        const bitmap = thumbs.get(id), points = marks.get(id), previous = snapshots.get(id);
        if (previous && previous.bitmap === bitmap && previous.marks === points) {
          next.set(id, previous);
          changed.delete(id);
        } else if (bitmap || points) {
          next.set(id, { bitmap, marks: points });
          changed.add(id);
        }
      }
      snapshots = next;
      for (const id of changed) for (const callback of listeners.get(id) ?? []) callback();
    },
  };
}

function flowEngine(options, Header, Provider) {
  return (host, scene, api) => {
    const flags = { ...options, focusThumbs: api.focusThumbs };
    const surface = document.createElement('div');
    surface.className = 'surface';
    host.append(surface);
    const root = createRoot(surface);
    const viewportListeners = new Set(), dropListeners = new Set(), layers = new Map();
    const details = boardDetails();
    let nodes, edges, overviewEdges, camera, instance, current, controls;
    let dirty = true, minimap = false, keyboard = false, peakBytes = 0, bytes = 0;
    host.classList.toggle('flow-opt-contain', flags.contain);
    host.classList.toggle('flow-opt-content', flags.content);
    host.classList.toggle('flow-opt-hint', flags.will);
    host.classList.toggle('flow-astryx', Boolean(Header));
    host.addEventListener('keydown', event => { keyboard = arrows.has(event.key); }, true);
    host.addEventListener('keyup', () => { keyboard = false; }, true);

    function load(next) {
      scene = next;
      nodes = scene.boards.map(b => ({
        id: b.id, type: 'board', width: b.w, height: b.h, position: { x: b.x, y: b.y },
        // 固定尺寸和端口已知，避免首次观察尺寸时用空 DOM 端口覆盖。
        ...(flags.lod && { measured: { width: b.w, height: b.h } }),
        data: { title: b.title, device: b.device, hasPage: Boolean(b.url) }, ariaLabel: b.title,
        handles: [{ id: 'in', type: 'target', position: Position.Left, x: 0, y: b.h / 2, width: 0, height: 0 },
          { id: 'out', type: 'source', position: Position.Right, x: b.w, y: b.h / 2, width: 0, height: 0 }],
      }));
      edges = scene.edges.map((edge, i) => ({
        id: 'e' + i, source: edge.from, target: edge.to, type: 'link', sourceHandle: 'out',
        targetHandle: 'in', data: edge, selectable: false, focusable: false,
      }));
      overviewEdges = edges.map(edge => ({ ...edge, interactionWidth: 0 }));
      dirty = true;
    }
    load(scene);

    const listen = (list, cb) => {
      list.add(cb);
      return () => list.delete(cb);
    };
    function center(bounds, s) {
      const { w, h } = stageSize(host);
      return adapter.setCamera({ s, x: (bounds.minX + bounds.maxX - w / s) / 2,
        y: (bounds.minY + bounds.maxY - h / s) / 2 });
    }
    function visible(box) {
      return scene.boards.filter(b => intersects(boardBox(b), box));
    }
    /** @type {import('./engine-adapter.js').EngineAdapter} */
    const adapter = {
      setScene(next) {
        load({ ...validateScene(next), groups: next.groups });
        api.replaceScene(scene);
        if (camera) api.renderCamera(camera);
      },
      getCamera: () => ({ ...camera }),
      setCamera(next) {
        if (![next.x, next.y, next.s].every(Number.isFinite)) throw new Error('相机坐标无效');
        api.renderCamera({ x: next.x, y: next.y, s: Math.max(.005, Math.min(2, next.s)) });
        return adapter.getCamera();
      },
      focus(id) {
        const board = api.byId.get(id);
        if (!board) throw new Error('不存在的板：' + id);
        return center(boardBox(board), .9);
      },
      fitView() {
        const bounds = extent(scene.boards), { w, h } = stageSize(host);
        const scale = .9 * Math.min(w / (bounds.maxX - bounds.minX), h / (bounds.maxY - bounds.minY));
        return center(bounds, Math.max(.005, Math.min(2, scale)));
      },
      onViewportChange: cb => listen(viewportListeners, cb),
      onBoardDrop: cb => listen(dropListeners, cb),
      getVisibleBoards() {
        const { w, h } = stageSize(host);
        return visible(rect(camera.x, camera.y, camera.x + w / camera.s, camera.y + h / camera.s));
      },
      registerLayer(name, render) {
        if (layers.has(name)) throw new Error('图层已注册：' + name);
        const element = document.createElement('div');
        element.className = 'flow-opt-layer';
        const layer = { element, render };
        layers.set(name, layer);
        host.append(element);
        if (current) renderLayer(layer);
        return () => {
          if (layers.get(name) === layer) layers.delete(name);
          element.remove();
        };
      },
    };

    const onInit = value => { instance = value; };
    function notifyCamera(next, interactive) {
      if (next.s === camera?.s && Math.abs(next.x - camera.x) < .01 && Math.abs(next.y - camera.y) < .01) return;
      camera = next;
      for (const cb of viewportListeners) cb(interactive ? next : { ...next });
    }
    function onMove(_, { x, y, zoom }) {
      notifyCamera({ x: -x / zoom, y: -y / zoom, s: zoom }, true);
    }
    function onViewportChange(viewport) {
      onMove(null, viewport);
    }
    const drop = (id, x, y) => {
      for (const cb of dropListeners) cb({ id, x, y });
    };
    function onNodesChange(changes) {
      nodes = changes.applyTo(nodes);
      dirty = true;
      for (const change of changes) {
        if (change.type !== 'position' || !change.position) continue;
        const { x, y } = change.position;
        if (keyboard) drop(change.id, x, y);
        else api.move(change.id, x, y, false);
      }
      api.invalidate();
    }
    const onNodeDragStop = (_, node) => drop(node.id, node.position.x, node.position.y);
    function onNodeClick(event, node) {
      const point = instance.screenToFlowPosition({ x: event.clientX, y: event.clientY });
      api.annotate(node.id, point.x, point.y);
    }

    const stableDisplay = { flags, Header, details, focus: adapter.focus };
    function renderLayer({ element, render }) {
      const { x, y, zoom } = viewportOf(current.camera);
      element.style.transform = 'translate(' + x + 'px,' + y + 'px) scale(' + zoom + ')';
      render(element, { camera: current.camera, visibleBoards: current.boards, scene });
    }
    function draw(state) {
      current = state;
      const { camera: next, boards, thumbs, marks, minZoom } = state;
      const overview = lod(next.s) === 'overview';
      const lightweight = flags.interaction && overview;
      const simplifiedEdges = flags.edges && overview;
      const mode = [lightweight, simplifiedEdges, minZoom].join('/');
      const viewport = viewportOf(next);
      const cameraMoved = !camera || camera.x !== next.x || camera.y !== next.y || camera.s !== next.s;
      camera = next;
      // 更新可见节点的订阅、树结构和视口，保证采样计入同步提交。
      flushSync(() => {
        if (flags.memo) details.update(overview && flags.lod ? [] : boards, thumbs, marks);
        if (!flags.memo || dirty || controls !== mode) {
          controls = mode;
          dirty = false;
          root.render(<Provider><Display.Provider value={flags.memo ? stableDisplay : { ...stableDisplay, thumbs, marks }}>
            <ReactFlow nodes={nodes} edges={simplifiedEdges ? overviewEdges : edges}
              nodeTypes={flags.memo ? memoNodes : nodeTypes} edgeTypes={flags.memo ? memoEdges : edgeTypes}
              {...(flags.memo ? { defaultViewport: viewport, onMove } : { viewport, onViewportChange })}
              onNodesChange={onNodesChange} onInit={onInit} minZoom={minZoom} maxZoom={2}
              onlyRenderVisibleElements nodesConnectable={false} deleteKeyCode={null} panOnDrag zoomOnScroll
              nodesFocusable={!lightweight} elementsSelectable={!lightweight} elevateNodesOnSelect={!lightweight}
              elevateEdgesOnSelect={!lightweight} nodeDragThreshold={4}
              onNodeDragStop={onNodeDragStop} onNodeClick={onNodeClick}>
              {flags.lod && <PreserveStaticPorts />}
              {minimap && <MiniMap pannable zoomable />}
            </ReactFlow>
          </Display.Provider></Provider>);
        }
        if (flags.memo && cameraMoved && instance) void instance.setViewport(viewport);
      });
      if (cameraMoved) {
        for (const cb of viewportListeners) cb(next);
      }
      for (const layer of layers.values()) renderLayer(layer);
      bytes = 0;
      if (!flags.image && !overview) for (const { id } of boards) {
        const bitmap = thumbs.get(id);
        if (bitmap) bytes += bitmap.width * bitmap.height * 4;
      }
      peakBytes = Math.max(peakBytes, bytes);
    }
    return {
      adapter, draw, visible,
      usesThumbnails: scale => !flags.lod || lod(scale) === 'page' || (flags.focusThumbs && lod(scale) === 'focus'),
      toggleMap() { dirty = true; minimap = !minimap; draw(current); },
      stats: () => ({ thumbCanvasBytesEstimate: bytes, peakThumbCanvasBytesEstimate: peakBytes,
        mountedNodes: host.querySelectorAll('.react-flow__node').length,
        mountedEdges: host.querySelectorAll('.react-flow__edge').length,
        mountedHeaders: host.querySelectorAll('.flow-astryx-head').length }),
      dispose() {
        root.unmount();
        for (const { element } of layers.values()) element.remove();
        layers.clear();
      },
    };
  };
}

export function startFlow(name, { Header, Provider = React.Fragment, external = false, liveExperiment } = {}) {
  const full = ['lod', 'memo', 'edges', 'interaction', 'contain', 'image'];
  const params = new URLSearchParams(location.search);
  const variant = params.get('opt') ?? 'full';
  const dense = params.has('dense');
  const options = {
    full, base: [], lod: ['lod'], memo: ['memo'], edges: ['edges'],
    interaction: ['interaction'], contain: ['contain'], image: ['image'],
    canvas: full.filter(key => key !== 'image'), content: [...full, 'content'], will: [...full, 'will'],
  };
  if (!Object.hasOwn(options, variant)) throw new Error('未知优化组合：' + variant);
  const flags = Object.fromEntries([...full, 'content', 'will'].map(key => [key, options[variant].includes(key)]));
  start(name, flowEngine(flags, Header, Provider), {
    external, liveExperiment,
    variant: dense ? variant + '-dense' : variant,
    fixture: dense ? denseScene : undefined,
    path: dense ? densePath : undefined,
    prepare: flags.image ? prepareMips : undefined,
    resource: flags.image ? imageResource : undefined,
  });
}
