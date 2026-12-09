export const edgeStyles = {
  navigation: { name: '导航', color: '#2958a8', dash: [] },
  state: { name: '状态', color: '#7d4294', dash: [22, 10] },
  data: { name: '数据', color: '#13795b', dash: [3, 12] },
  event: { name: '事件', color: '#ac541a', dash: [22, 9, 4, 9] },
};
const types = Object.keys(edgeStyles);

export function synthetic(count) {
  const cols = Math.round(Math.sqrt(count * 1.4));
  const boards = [];
  for (let i = 0, x = 0; i < count; i++) {
    if (i % cols === 0) x = 0;
    const mix = i * 17 % 20;
    const [w, h, device] = mix < 14 ? [390, 844, 'mobile']
      : mix < 17 ? [768, 1024, 'tablet'] : [1440, 900, 'desktop'];
    boards.push({ id: 'b' + i, x, y: Math.floor(i / cols) * 1100, w, h,
      title: '页面 ' + (i + 1), device, thumb: i % 60,
      url: 'http://p.canvas.localhost:47720/page/' + i });
    x += w + 75;
  }
  const edges = Array.from({ length: count * 2 }, (_, i) => {
    const step = i < count ? 1 + i * 7 % 5 : cols * (1 + i % 3) + i % 5 - 2;
    const type = types[i % types.length];
    return { from: boards[i % count].id, to: boards[(i + step) % count].id,
      type, label: i % 6 === 0 ? edgeStyles[type].name + ' ' + (i + 1) : '' };
  });
  return { boards, edges };
}

// 示例：传入分组相对坐标的页面与关联，转换为全局坐标与探针场景。
export function convertGrouped({ groups, links }) {
  return {
    boards: groups.flatMap(({ x, y, pages }) => pages.map(
      ({ key, left, top, width, height, name, device, preview, href }) => ({
        id: key, x: x + left, y: y + top, w: width, h: height,
        title: name, device, thumb: preview, url: href,
      }))),
    edges: links.map(({ source, target, kind, text }) => ({
      from: source, to: target, type: kind, label: text ?? '',
    })),
  };
}

export function example() {
  const { boards, edges } = synthetic(300);
  const groups = Array.from({ length: 6 }, (_, i) => {
    const x = 300 * i, y = 50 * i;
    return { x, y, pages: boards.slice(i * 50, (i + 1) * 50).map(b => ({
      key: b.id, left: b.x, top: b.y, width: b.w, height: b.h, name: b.title,
      device: b.device, preview: b.thumb, href: b.url,
    })) };
  });
  return convertGrouped({ groups, links: edges.map(e => ({
    source: e.from, target: e.to, kind: e.type, text: e.label,
  })) });
}

export function validateScene({ boards, edges }) {
  if (!Array.isArray(boards) || !boards.length || !Array.isArray(edges)) throw new Error('场景须包含板与连线数组');
  const ids = new Set();
  for (const b of boards) {
    if (typeof b.id !== 'string' || ids.has(b.id) || ![b.x, b.y, b.w, b.h].every(Number.isFinite)
      || b.w <= 0 || b.h <= 0 || typeof b.title !== 'string') throw new Error('画板字段无效：' + b.id);
    ids.add(b.id);
  }
  for (const e of edges) {
    if (!ids.has(e.from) || !ids.has(e.to) || !Object.hasOwn(edgeStyles, e.type)) {
      throw new Error('连线字段无效：' + e.from + ' → ' + e.to);
    }
  }
  return { boards, edges };
}

export const rect = (minX, minY, maxX, maxY) => ({ minX, minY, maxX, maxY });
export const boardBox = b => rect(b.x, b.y, b.x + b.w, b.y + b.h);
export const intersects = (a, b) => a.minX <= b.maxX && b.minX <= a.maxX && a.minY <= b.maxY && b.minY <= a.maxY;

export function extent(boards) {
  const bounds = rect(Infinity, Infinity, -Infinity, -Infinity);
  for (const b of boards) {
    bounds.minX = Math.min(bounds.minX, b.x);
    bounds.minY = Math.min(bounds.minY, b.y);
    bounds.maxX = Math.max(bounds.maxX, b.x + b.w);
    bounds.maxY = Math.max(bounds.maxY, b.y + b.h);
  }
  return bounds;
}

export function geometry(from, to, edge) {
  const ax = from.x + from.w, ay = from.y + from.h / 2;
  const bx = to.x, by = to.y + to.h / 2;
  const bend = Math.min(650, 100 + Math.abs(bx - ax) * .4);
  const pts = [ax, ay, ax + bend, ay, bx - bend, by, bx, by];
  const lx = (ax + bx) / 2, ly = (ay + by) / 2;
  const labelW = Math.max(126, (edge.label?.length ?? 0) * 20 + 16);
  const arrow = [bx, by, bx - 20, by - 10, bx - 20, by + 10];
  const box = rect(Math.min(ax, bx - bend, lx - labelW / 2) - 6, Math.min(ay, by) - 22,
    Math.max(ax + bend, bx, lx + labelW / 2) + 6, Math.max(ay, by) + 22);
  return { ...edge, pts, arrow, lx, ly, labelW, style: edgeStyles[edge.type], box };
}
