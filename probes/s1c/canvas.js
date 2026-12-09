import RBush from 'rbush';
import { start } from './app.js';
import { geometry, boardBox, rect } from './scene.mjs';

const indexed = (box, value) => Object.assign({}, box, { value });
const ordered = (a, b) => a.order - b.order;

function canvas2d(host, scene, api) {
  const canvas = document.createElement('canvas');
  host.append(canvas);
  const g = canvas.getContext('2d');
  const order = new Map(scene.boards.map((b, i) => [b.id, i]));
  const boardItems = new Map(scene.boards.map(b => [b.id, indexed(boardBox(b), b)]));
  const boards = new RBush().load([...boardItems.values()]);
  const edgesByBoard = new Map(scene.boards.map(b => [b.id, []]));
  const edgeShape = edge => geometry(api.byId.get(edge.from), api.byId.get(edge.to), edge);
  const edges = new RBush().load(scene.edges.map((edge, i) => {
    const shape = edgeShape(edge);
    const item = { ...indexed(shape.box, shape), order: i };
    edgesByBoard.get(edge.from).push(item);
    if (edge.to !== edge.from) edgesByBoard.get(edge.to).push(item);
    return item;
  }));
  let drag;
  const local = event => {
    const box = host.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  };
  host.addEventListener('pointerdown', event => {
    if (event.button !== 0 || drag) return;
    const p = local(event), cam = api.camera();
    const x = cam.x + p.x / cam.s, y = cam.y + p.y / cam.s;
    const board = boards.search(rect(x, y, x, y)).map(item => item.value)
      .sort((a, b) => order.get(b.id) - order.get(a.id))[0];
    drag = { pointer: event.pointerId, p, cam, board, x: board?.x, y: board?.y, moved: false };
    host.setPointerCapture(event.pointerId);
  });
  host.addEventListener('pointermove', event => {
    if (drag?.pointer !== event.pointerId) return;
    const p = local(event), dx = p.x - drag.p.x, dy = p.y - drag.p.y;
    if (!drag.moved && Math.hypot(dx, dy) < 4) return;
    drag.moved = true;
    if (drag.board) api.move(drag.board.id, drag.x + dx / drag.cam.s, drag.y + dy / drag.cam.s, false);
    else api.setCamera({ s: drag.cam.s, x: drag.cam.x - dx / drag.cam.s, y: drag.cam.y - dy / drag.cam.s });
  });
  host.addEventListener('pointerup', event => {
    if (drag?.pointer !== event.pointerId) return;
    const { board, moved, cam } = drag;
    drag = undefined;
    if (!board) return;
    if (moved) api.move(board.id, board.x, board.y, true);
    else {
      const p = local(event);
      api.annotate(board.id, cam.x + p.x / cam.s, cam.y + p.y / cam.s);
    }
  });
  host.addEventListener('pointercancel', () => { drag = undefined; });
  host.addEventListener('wheel', event => {
    event.preventDefault();
    const p = local(event);
    const unit = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? host.clientHeight : 1;
    api.zoom(p.x, p.y, Math.exp(-event.deltaY * unit * .002));
  }, { passive: false });

  return {
    moved(b) {
      const item = boardItems.get(b.id);
      boards.remove(item);
      Object.assign(item, boardBox(b));
      boards.insert(item);
      for (const edge of edgesByBoard.get(b.id)) {
        edges.remove(edge);
        edge.value = edgeShape(edge.value);
        Object.assign(edge, edge.value.box);
        edges.insert(edge);
      }
    },
    visible: box => boards.search(box).map(item => item.value).sort((a, b) => order.get(a.id) - order.get(b.id)),
    draw({ camera, size, box, boards, thumbs, marks }) {
      const { w, h, dpr } = size;
      if (canvas.width !== Math.round(w * dpr) || canvas.height !== Math.round(h * dpr)) {
        canvas.width = Math.round(w * dpr);
        canvas.height = Math.round(h * dpr);
        canvas.style.width = w + 'px';
        canvas.style.height = h + 'px';
      }
      g.setTransform(1, 0, 0, 1, 0, 0);
      g.clearRect(0, 0, canvas.width, canvas.height);
      const scale = camera.s * dpr;
      g.setTransform(scale, 0, 0, scale, -camera.x * scale, -camera.y * scale);
      for (const edge of edges.search(box).sort(ordered)) paintEdge(g, edge.value);
      for (const b of boards) paintBoard(g, b, thumbs.get(b.id), marks.get(b.id));
    },
    dispose() { canvas.width = 0; },
  };
}

function paintEdge(g, { pts, arrow, style, label, lx, ly, labelW }) {
  g.strokeStyle = style.color;
  g.lineWidth = 6;
  g.setLineDash(style.dash);
  g.beginPath();
  g.moveTo(pts[0], pts[1]);
  g.bezierCurveTo(...pts.slice(2));
  g.stroke();
  g.setLineDash([]);
  g.fillStyle = style.color;
  g.beginPath();
  g.moveTo(arrow[0], arrow[1]);
  g.lineTo(arrow[2], arrow[3]);
  g.lineTo(arrow[4], arrow[5]);
  g.fill();
  if (!label) return;
  g.fillStyle = '#fffffff2';
  g.fillRect(lx - labelW / 2, ly - 18, labelW, 36);
  g.fillStyle = style.color;
  g.font = '24px system-ui';
  g.textAlign = 'center';
  g.fillText(label, lx, ly + 8);
  g.textAlign = 'start';
}

// 沿用 S1/S1b Canvas2D 的 DPR 变换、圆角板、边框和缩略图绘法。
function paintBoard(g, b, image, marks = []) {
  g.beginPath();
  g.roundRect(b.x, b.y, b.w, b.h, 24);
  g.fillStyle = '#fff';
  g.fill();
  if (image) {
    g.save();
    g.clip();
    g.drawImage(image, b.x + 6, b.y + 6, b.w - 12, b.h - 12);
    g.restore();
  }
  g.lineWidth = 6;
  g.strokeStyle = '#8a8fa3';
  g.stroke();
  g.fillStyle = '#334';
  g.font = '42px system-ui';
  g.fillText(b.title, b.x + 24, b.y + 62);
  g.fillStyle = '#e2642d';
  for (const point of marks) {
    g.beginPath();
    g.arc(b.x + point.x * b.w, b.y + point.y * b.h, 16, 0, 2 * Math.PI);
    g.fill();
  }
}

start('D', canvas2d);
