import Konva from 'konva/lib/Core.js';
import { Rect } from 'konva/lib/shapes/Rect.js';
import { Image as SceneImage } from 'konva/lib/shapes/Image.js';
import { Text } from 'konva/lib/shapes/Text.js';
import { Circle } from 'konva/lib/shapes/Circle.js';
import { Line } from 'konva/lib/shapes/Line.js';
import { start } from './app.js';
import { geometry, intersects } from './scene.mjs';

Konva.autoDrawEnabled = false;

function konva(host, scene, api) {
  const stage = new Konva.Stage({ container: host, width: 1, height: 1, draggable: true, dragDistance: 4 });
  const layer = new Konva.Layer();
  const edgeLayer = new Konva.Group({ listening: false }), boardLayer = new Konva.Group();
  layer.add(edgeLayer, boardLayer);
  stage.add(layer);
  const boardNodes = new Map(scene.boards.map(b => {
    const group = new Konva.Group({ x: b.x, y: b.y, draggable: true, dragDistance: 4, visible: false });
    const outline = new Rect({ width: b.w, height: b.h, fill: '#fff', stroke: '#8a8fa3',
      strokeWidth: 6, cornerRadius: 24 });
    const image = new SceneImage({ x: 6, y: 6, width: b.w - 12, height: b.h - 12, listening: false });
    const title = new Text({ x: 24, y: 20, fontFamily: 'system-ui', fontSize: 42, text: b.title,
      fill: '#334', listening: false });
    const dots = new Konva.Group({ listening: false });
    group.add(outline, image, title, dots);
    boardLayer.add(group);
    group.on('dragmove dragend', event => {
      event.cancelBubble = true;
      api.move(b.id, group.x(), group.y(), event.type === 'dragend');
    });
    group.on('click tap', () => {
      const point = stage.getRelativePointerPosition();
      if (point) api.annotate(b.id, point.x, point.y);
    });
    return [b.id, { group, image, dots }];
  }));
  const touching = new Map(scene.boards.map(b => [b.id, []]));
  const edges = scene.edges.map(edge => {
    const group = new Konva.Group();
    const curve = new Line({ bezier: true, strokeWidth: 6, perfectDrawEnabled: false });
    const arrow = new Line({ closed: true, perfectDrawEnabled: false });
    group.add(curve, arrow);
    let badge, text;
    if (edge.label) {
      badge = new Rect({ height: 36, fill: '#fffffff2' });
      text = new Text({ text: edge.label, fontFamily: 'system-ui', fontSize: 24, align: 'center' });
      group.add(badge, text);
    }
    const node = { group, edge, curve, arrow, badge, text };
    updateEdge(node);
    edgeLayer.add(group);
    touching.get(edge.from).push(node);
    if (edge.to !== edge.from) touching.get(edge.to).push(node);
    return node;
  });
  function updateEdge(item) {
    const { edge, curve, arrow, badge, text } = item;
    const data = geometry(api.byId.get(edge.from), api.byId.get(edge.to), edge);
    item.box = data.box;
    curve.setAttrs({ points: data.pts, stroke: data.style.color, dash: data.style.dash });
    arrow.setAttrs({ points: data.arrow, fill: data.style.color });
    if (badge) {
      badge.setAttrs({ x: data.lx - data.labelW / 2, y: data.ly - 18, width: data.labelW });
      text.setAttrs({ x: badge.x(), y: data.ly - 12, width: data.labelW, fill: data.style.color });
    }
  }
  stage.on('dragmove', event => {
    if (event.target !== stage) return;
    const s = stage.scaleX();
    api.setCamera({ s, x: -stage.x() / s, y: -stage.y() / s });
  });
  stage.on('wheel', event => {
    event.evt.preventDefault();
    const p = stage.getPointerPosition();
    if (!p) return;
    const unit = event.evt.deltaMode === 1 ? 16 : event.evt.deltaMode === 2 ? host.clientHeight : 1;
    api.zoom(p.x, p.y, Math.exp(-event.evt.deltaY * unit * .002));
  });

  let previous = new Set();
  return {
    moved(b) { for (const edge of touching.get(b.id)) updateEdge(edge); },
    draw({ camera, size, box, boards, thumbs, marks }) {
      if (stage.width() !== size.w || stage.height() !== size.h) stage.size({ width: size.w, height: size.h });
      stage.position({ x: -camera.x * camera.s, y: -camera.y * camera.s });
      stage.scale({ x: camera.s, y: camera.s });
      for (const edge of edges) edge.group.visible(intersects(edge.box, box));
      const visible = new Set(boards.map(b => b.id));
      for (const id of previous) {
        if (visible.has(id)) continue;
        const node = boardNodes.get(id);
        node.group.hide();
        node.image.image(null);
      }
      for (const b of boards) {
        const node = boardNodes.get(b.id);
        node.group.show();
        node.image.image(thumbs.get(b.id) ?? null);
        const points = marks.get(b.id);
        if (node.points === points) continue;
        node.points = points;
        node.dots.destroyChildren();
        for (const p of points ?? []) node.dots.add(new Circle({
          x: p.x * b.w, y: p.y * b.h, radius: 16, fill: '#e2642d',
        }));
      }
      previous = visible;
      layer.draw();
    },
    dispose() { stage.destroy(); },
  };
}

start('B', konva);
