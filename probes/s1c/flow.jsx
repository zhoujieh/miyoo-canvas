import React, { createContext, useContext, useLayoutEffect, useRef } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { ReactFlow, Handle, Position, MiniMap } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { start } from './app.js';
import { geometry } from './scene.mjs';

const Display = createContext(null);
const handleStyle = { width: 0, height: 0, border: 0, opacity: 0, pointerEvents: 'none' };

function Board({ id, data }) {
  const { thumbs, marks } = useContext(Display);
  const bitmap = thumbs.get(id);
  const canvas = useRef(null);
  useLayoutEffect(() => {
    if (bitmap) canvas.current.getContext('2d').drawImage(bitmap, 0, 0);
  }, [bitmap]);
  return <>
    <Handle id="in" type="target" position={Position.Left} style={handleStyle} isConnectable={false} />
    <Handle id="out" type="source" position={Position.Right} style={handleStyle} isConnectable={false} />
    <div className="flow-board">
      {bitmap && <canvas ref={canvas} width={bitmap.width} height={bitmap.height} />}
      <span>{data.title}</span>
      {marks.get(id)?.map((p, i) => <i className="mark" key={i} style={{ left: p.x * 100 + '%', top: p.y * 100 + '%' }} />)}
    </div>
  </>;
}

function Edge({ sourceX, sourceY, targetX, targetY, data }) {
  const shape = geometry({ x: sourceX, y: sourceY, w: 0, h: 0 },
    { x: targetX, y: targetY, w: 0, h: 0 }, data);
  const { pts, arrow, label, lx, ly, labelW, style } = shape;
  return <g pointerEvents="none">
    <path d={'M ' + pts.slice(0, 2).join(' ') + ' C ' + pts.slice(2).join(' ')}
      stroke={style.color} strokeWidth="6" strokeDasharray={style.dash.join(' ')} fill="none" />
    <polygon points={arrow.join(' ')} fill={style.color} />
    {label && <>
      <rect x={lx - labelW / 2} y={ly - 18} width={labelW} height="36" fill="#fffffff2" />
      <text x={lx} y={ly + 8} fill={style.color} fontSize="24" textAnchor="middle">{label}</text>
    </>}
  </g>;
}

const nodeTypes = { board: Board }, edgeTypes = { link: Edge };
const arrowKeys = new Set(['ArrowLeft', 'ArrowUp', 'ArrowRight', 'ArrowDown']);

function reactFlow(host, scene, api) {
  const root = createRoot(host);
  let nodes = scene.boards.map(b => ({
    id: b.id, type: 'board', width: b.w, height: b.h, position: { x: b.x, y: b.y },
    data: { title: b.title }, ariaLabel: b.title,
    handles: [{ id: 'in', type: 'target', position: Position.Left, x: 0, y: b.h / 2, width: 0, height: 0 },
      { id: 'out', type: 'source', position: Position.Right, x: b.w, y: b.h / 2, width: 0, height: 0 }],
  }));
  const edges = scene.edges.map((edge, i) => ({
    id: 'e' + i, source: edge.from, target: edge.to, type: 'link', sourceHandle: 'out',
    targetHandle: 'in', data: edge, selectable: false, focusable: false,
  }));
  let minimap = false, current, instance, bytes = 0, peak = 0, keyboard = false;
  host.addEventListener('keydown', event => { keyboard = arrowKeys.has(event.key); }, true);
  host.addEventListener('keyup', () => { keyboard = false; }, true);

  function draw(state) {
    current = state;
    const { camera, boards, thumbs } = state;
    const viewport = { x: -camera.x * camera.s, y: -camera.y * camera.s, zoom: camera.s };
    const onViewportChange = ({ x, y, zoom }) => {
      const cam = api.camera();
      if (zoom !== cam.s || Math.abs(x + cam.x * zoom) > .01 || Math.abs(y + cam.y * zoom) > .01) {
        api.setCamera({ x: -x / zoom, y: -y / zoom, s: zoom });
      }
    };
    const onNodesChange = changes => {
      nodes = changes.applyTo(nodes);
      api.invalidate();
      for (const change of changes) {
        if (change.type === 'position' && change.position) {
          api.move(change.id, change.position.x, change.position.y, keyboard);
        }
      }
    };
    flushSync(() => root.render(<Display.Provider value={state}>
      <ReactFlow nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes}
        viewport={viewport} onViewportChange={onViewportChange} onNodesChange={onNodesChange}
        onInit={value => { instance = value; }} minZoom={state.minZoom} maxZoom={2} onlyRenderVisibleElements
        nodesConnectable={false} deleteKeyCode={null} panOnDrag zoomOnScroll nodeDragThreshold={4}
        onNodeDragStop={(_, node) => api.move(node.id, node.position.x, node.position.y, true)}
        onNodeClick={(event, node) => {
          const point = instance.screenToFlowPosition({ x: event.clientX, y: event.clientY });
          api.annotate(node.id, point.x, point.y);
        }}>
        {minimap && <MiniMap pannable zoomable />}
      </ReactFlow>
    </Display.Provider>));
    bytes = 0;
    for (const b of boards) {
      const bitmap = thumbs.get(b.id);
      if (bitmap) bytes += bitmap.width * bitmap.height * 4;
    }
    peak = Math.max(peak, bytes);
  }
  return {
    draw,
    toggleMap() { minimap = !minimap; draw(current); },
    stats: () => ({ thumbCanvasBytesEstimate: bytes, peakThumbCanvasBytesEstimate: peak }),
    dispose() { root.unmount(); },
  };
}

start('A', reactFlow);
