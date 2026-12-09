import { boardLayer, measure, panCamera, record, smallThumbs, vue, zoomCamera } from './s1b.js';

const styles = [
  { label: '导航', color: '#2958a8', dash: [] },
  { label: '状态', color: '#7d4294', dash: [22, 10] },
  { label: '数据', color: '#13795b', dash: [3, 12] },
  { label: '事件', color: '#ac541a', dash: [22, 9, 4, 9] },
];

function bounds(x, y, padding) {
  return { x0: Math.min(...x) - padding, x1: Math.max(...x) + padding,
    y0: Math.min(...y) - padding, y1: Math.max(...y) + padding };
}

function cubic(p, t) {
  const u = 1 - t;
  return u ** 3 * p[0] + 3 * u ** 2 * t * p[1] + 3 * u * t ** 2 * p[2] + t ** 3 * p[3];
}

function edgeData(boards) {
  const edges = Array.from({ length: 600 }, (_, i) => {
    const a = boards.arr[i % 300];
    const step = i < 300 ? 1 + (i * 7 % 5) : boards.cols * (1 + i % 3) + (i % 5) - 2;
    const b = boards.arr[(i + step) % 300];
    const direction = a.x <= b.x ? 1 : -1;
    const ax = a.x + (direction > 0 ? a.w : 0);
    const bx = b.x + (direction > 0 ? 0 : b.w);
    const bend = Math.min(650, 100 + Math.abs(bx - ax) * .4);
    const x = [ax, ax + direction * bend, bx - direction * bend, bx];
    const y = [a.y + a.h * .42, a.y + a.h * .42, b.y + b.h * .52, b.y + b.h * .52];
    const style = styles[i % styles.length];
    const arrow = 20;
    const label = i % 6 === 0 ? style.label + ' ' + (i + 1) : '';
    const lx = cubic(x, .5), ly = cubic(y, .5);
    const box = bounds(x, y, arrow);
    if (label) {
      box.x0 = Math.min(box.x0, lx - 63);
      box.x1 = Math.max(box.x1, lx + 63);
      box.y0 = Math.min(box.y0, ly - 20);
      box.y1 = Math.max(box.y1, ly + 20);
    }
    return { x, y, style, arrow, direction, label, lx, ly, box };
  });
  const points = Array.from({ length: 50 }, (_, i) => {
    const b = boards.arr[(i * 53) % 300];
    return { x: b.x + b.w - 20, y: b.y + 30, radius: 16 };
  });
  return { edges, points };
}

function paintEdges(g, edges, box) {
  let count = 0, labels = 0;
  for (const edge of edges) {
    const b = edge.box;
    if (b.x1 < box.x0 || b.x0 > box.x1 || b.y1 < box.y0 || b.y0 > box.y1) continue;
    count++;
    const { x, y, style, arrow, direction, label, lx, ly } = edge;
    g.lineWidth = 6;
    g.strokeStyle = style.color;
    g.setLineDash(style.dash);
    g.beginPath();
    g.moveTo(x[0], y[0]);
    g.bezierCurveTo(x[1], y[1], x[2], y[2], x[3], y[3]);
    g.stroke();
    g.fillStyle = style.color;
    g.beginPath();
    g.moveTo(x[3], y[3]);
    g.lineTo(x[3] - direction * arrow, y[3] - arrow * .52);
    g.lineTo(x[3] - direction * arrow, y[3] + arrow * .52);
    g.fill();
    if (label && lx + 63 > box.x0 && lx - 63 < box.x1 && ly + 20 > box.y0 && ly - 20 < box.y1) {
      labels++;
      g.fillStyle = '#fffffff2';
      g.fillRect(lx - 63, ly - 18, 126, 36);
      g.fillStyle = style.color;
      g.font = '24px system-ui';
      g.textAlign = 'center';
      g.fillText(label, lx, ly + 8, 114);
      g.textAlign = 'start';
    }
  }
  g.setLineDash([]);
  return { count, labels };
}

function paintPoints(g, points, box) {
  for (const { x, y, radius } of points) {
    if (x + radius < box.x0 || x - radius > box.x1 || y + radius < box.y0 || y - radius > box.y1) continue;
    g.fillStyle = '#e2642d';
    g.beginPath();
    g.arc(x, y, radius, 0, Math.PI * 2);
    g.fill();
    g.fillStyle = '#fff';
    g.fillRect(x - 2, y - 7, 4, 14);
  }
}

export async function edges() {
  const boards = makeBoards(300);
  const thumbs = await smallThumbs();
  const data = edgeData(boards);
  const { w, h } = vue();
  try {
    for (const band of ['overview', 'page']) for (const motion of ['pan', 'zoom']) {
      const overview = band === 'overview';
      const camera = u => motion === 'pan'
        ? panCamera(boards, w, h, overview ? .1 : .35, u)
        : zoomCamera(boards, w, h, overview ? .07 : .22, overview ? .115 : .7, u);
      for (const enabled of [false, true]) {
        const label = 'edges/' + band + '/' + motion + '/' + (enabled ? 'edges' : 'no-edges');
        await record(label, () => measure(label, async () => {
          const layer = boardLayer(boards, thumbs);
          let maxEdges = 0, maxLabels = 0;
          return {
            draw(u) {
              const box = layer.draw(camera(u));
              if (enabled) {
                const { count, labels } = paintEdges(layer.g, data.edges, box);
                maxEdges = Math.max(maxEdges, count);
                maxLabels = Math.max(maxLabels, labels);
              }
              paintPoints(layer.g, data.points, box);
            },
            dispose: layer.dispose,
            result: () => ({ boards: 300, edges: data.edges.length, labels: 100, points: data.points.length,
              maxEdges, maxLabels, backing: layer.dimensions }),
          };
        }));
      }
    }
  } finally { for (const image of thumbs) image.close(); }
}
