export function liveSource(board, services) {
  const source = board.source;
  if (source.kind !== 'url') return null;
  if (source.url) return { url: source.url };
  const service = services.get(source.service);
  if (!service) return null;
  // 服务路径已经过 schema 校验。再次限定来源，避免 URL 解析把路径变成主机。
  const origin = service.proxy ? service.proxyOrigin : service.origin;
  const url = new URL(origin + source.path);
  if (url.origin !== origin) return null;
  if (service.proxy && service.themeVia === 'query' && service.themeParam) {
    url.searchParams.set(service.themeParam, board.theme);
  }
  return {
    url: url.href,
    bridgeOrigin: service.proxy && board.embed?.bridge !== false ? origin : null,
    themeVia: service.themeVia,
  };
}

export function liveFrames(boards, sources, viewport, camera, selected, budget) {
  const { areaRatio = 0.14, maxFrames = 4 } = budget ?? {};
  const live = new Set();
  if (!areaRatio || !maxFrames) return live;
  const width = viewport.right - viewport.left;
  const height = viewport.bottom - viewport.top;
  const centerX = viewport.left + width / 2, centerY = viewport.top + height / 2;
  const { x, y, zoom } = camera;
  const candidates = [];
  for (const board of boards) {
    if (!sources.has(board.id)) continue;
    const device = board.device;
    const left = x + (board.x + device.left) * zoom;
    const top = y + (board.y + device.top) * zoom;
    const w = (board.w - device.left - device.right) * zoom;
    const h = (board.h - device.top - device.bottom) * zoom;
    const visibleW = Math.min(left + w, viewport.right) - Math.max(left, viewport.left);
    const visibleH = Math.min(top + h, viewport.bottom) - Math.max(top, viewport.top);
    if (visibleW <= 0 || visibleH <= 0) continue;
    candidates.push({
      id: board.id, area: visibleW * visibleH, selected: board.id === selected,
      distance: Math.hypot(left + w / 2 - centerX, top + h / 2 - centerY),
    });
  }
  candidates.sort((a, b) => Number(b.selected) - Number(a.selected) || a.distance - b.distance);
  let remaining = width * height * areaRatio;
  for (const board of candidates) {
    if (live.size >= maxFrames) break;
    // 选中板单独超过面积上限时，仍保留一个实时页供交互。
    if (board.area > remaining && !board.selected) continue;
    live.add(board.id);
    remaining -= board.area;
  }
  return live;
}
