import {
  boardNeedsIsolatedSubdomain,
  buildBoardProxyOrigin,
  effectiveBoardIdentityId,
  effectiveBoardMockId,
} from '@miyoo/schema/board-subdomain';
import { containerMatchesContext } from '@miyoo/schema/container';

export function liveSource(board, services, previews = [], scenarios = null) {
  const source = board.source;
  if (source.kind !== 'url') return null;
  if (source.url) return { url: source.url };
  const service = services.get(source.service);
  if (!service) return null;
  const previewId = typeof board['x-preview'] === 'string' && board['x-preview'] ? board['x-preview'] : null;
  let origin = service.proxy ? service.proxyOrigin : service.origin;
  if (previewId) {
    if (!service.proxy) return { offline: true, previewId };
    const previewList = Array.isArray(previews) ? previews : [...(previews?.values?.() ?? [])];
    const now = Date.now();
    const preview = previewList.find(item =>
      item.previewId === previewId && item.serviceId === source.service && (!item.expiresAt || item.expiresAt > now));
    if (!preview) return { offline: true, previewId };
    origin = preview.proxyOrigin;
  }
  const identityId = effectiveBoardIdentityId(board);
  const mockId = effectiveBoardMockId(board);
  if (service.proxy && boardNeedsIsolatedSubdomain(board)) {
    origin = buildBoardProxyOrigin(origin, board.id) ?? origin;
  }
  // 服务路径已经过 schema 校验。再次限定来源，避免 URL 解析把路径变成主机。
  const url = new URL(origin + source.path);
  if (url.origin !== origin) return null;
  if (service.proxy && service.themeVia === 'query' && service.themeParam) {
    url.searchParams.set(service.themeParam, board.theme);
  }
  let configHash = service.configHash;
  if (service.proxy && (identityId || mockId)) {
    const identityHash = identityId
      ? (scenarios?.identities?.find(item => item.id === identityId)?.configHash ?? '')
      : '';
    const mockHash = mockId
      ? (scenarios?.mocks?.find(item => item.id === mockId)?.configHash ?? '')
      : '';
    configHash = [service.configHash ?? '', identityId ?? '', identityHash, mockId ?? '', mockHash].join('|');
  }
  return {
    url: url.href,
    bridgeOrigin: service.proxy && board.embed?.bridge !== false ? origin : null,
    ...(service.proxy && board.embed?.bridge === false && { disabledBridgeOrigin: origin }),
    themeVia: service.themeVia,
    ...(service.container && containerMatchesContext(service.container, board.context) && { container: service.container }),
    ...(configHash && { configHash }),
    ...(previewId && { previewId }),
    ...(identityId && { identityId }),
    ...(mockId && { mockId }),
  };
}

export const liveZoom = 0.25;
export const liveZoomExit = 0.22;
export const liveZoomEnter = 0.28;

export function nextOverviewState(wasOverview, zoom) {
  if (wasOverview === undefined || wasOverview === null) return zoom < liveZoom;
  return wasOverview ? zoom < liveZoomEnter : zoom < liveZoomExit;
}

export function capacity({ hardwareConcurrency = 4, deviceMemory = Infinity }, policy) {
  const cores = Math.max(2, hardwareConcurrency * 2);
  const memory = Math.max(1, Math.floor(deviceMemory * 2));
  return Math.min(14, cores, memory, policy?.maxFrames ?? Infinity);
}

export function liveFrames(boards, sources, viewport, camera, selected, budget, previous, priority = viewport, plan) {
  const { areaRatio, maxFrames } = budget;
  const displays = new Map();
  const width = priority.right - priority.left;
  const height = priority.bottom - priority.top;
  const centerX = priority.left + width / 2, centerY = priority.top + height / 2;
  const { x, y, zoom } = camera;
  const candidates = [];
  let ahead;
  for (const board of boards) {
    const source = typeof sources.get === 'function' ? sources.get(board.id) : sources.has(board.id);
    if (!source || source.offline) continue;
    const left = x + board.x * zoom;
    const top = y + board.y * zoom;
    const w = board.w * zoom;
    const h = board.h * zoom;
    const visibleW = Math.min(left + w, viewport.right) - Math.max(left, viewport.left);
    const visibleH = Math.min(top + h, viewport.bottom) - Math.max(top, viewport.top);
    const visible = visibleW > 0 && visibleH > 0;
    const id = board.id;
    const prior = plan && previous.get(id);
    // 缩小进入概览态时直接锁定 snapshot，避免移动中反复在 deferred 与 snapshot 间闪烁。
    if (visible) displays.set(id, plan?.moving && !plan?.overview ? 'deferred' : 'snapshot');
    if (!maxFrames || areaRatio === 0) continue;
    const predictive = plan?.direction && (!plan.moving || plan.prefetched === id);
    if (!visible && !prior && !predictive) continue;
    const dx = left + w / 2 - centerX, dy = top + h / 2 - centerY;
    const distance = Math.hypot(dx, dy);
    if (!visible && !prior && predictive) {
      // 只预读前方一块的缓存，禁止为预测路径访问业务页面。
      const { x, y } = plan.direction;
      if (visibleW > -width && visibleH > -height && dx * x + dy * y > distance * Math.hypot(x, y) * 0.7 &&
          (!ahead || distance < ahead.distance)) ahead = { id, distance };
    }
    const exposed = Math.max(0, Math.min(left + w, priority.right) - Math.max(left, priority.left)) *
      Math.max(0, Math.min(top + h, priority.bottom) - Math.max(top, priority.top));
    const liveAllowed = plan?.overview !== undefined ? !plan.overview : zoom >= liveZoom;
    const live = visible && liveAllowed && (exposed > 0 || id === selected);
    if (!live && !(plan?.keep && prior?.expires > plan.now)) continue;
    if (plan?.moving && !prior) continue;
    candidates.push({
      id, live, distance, area: live ? exposed : w * h, selected: live && id === selected,
      retained: previous.get(id) === 'live', dirty: Boolean(prior && plan?.drafts?.has(id)),
      used: prior?.used ?? 0, expires: prior?.expires ?? 0,
    });
  }
  if (plan) {
    // 为视野内目标留出入口，再保护已有草稿和最近交互。其余实例按离屏顺序释放。
    const center = candidates.filter(item => item.live).sort((a, b) => a.distance - b.distance)[0];
    candidates.sort((a, b) => Number(b.selected) - Number(a.selected) ||
      Number(b === center) - Number(a === center) || Number(b.dirty) - Number(a.dirty) ||
      b.used - a.used || Number(b.live) - Number(a.live) ||
      (a.live ? a.distance - b.distance : b.expires - a.expires));
  } else {
    candidates.sort((a, b) => Number(b.selected) - Number(a.selected) ||
      Number(b.retained) - Number(a.retained) || a.distance - b.distance);
  }
  let remaining = areaRatio === undefined ? Infinity : width * height * areaRatio;
  let count = 0, warm = 0;
  for (const board of candidates) {
    if (count === maxFrames) break;
    if (!board.live && warm >= plan.keepLimit) continue;
    // 显式配置的面积上限仍保留一个选中页供交互。离屏按完整投影面积计费。
    if (board.area > remaining && !board.selected) continue;
    displays.set(board.id, board.live ? 'live' : 'warm');
    if (!board.live) warm++;
    remaining -= board.area;
    count++;
  }
  if (ahead && count < maxFrames && remaining > 0) displays.set(ahead.id, 'prefetch');
  return displays;
}
