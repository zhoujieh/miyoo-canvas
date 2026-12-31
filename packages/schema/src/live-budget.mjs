import {
  BOARD_SUBDOMAIN_PREFIX,
  BUILTIN_FRAMES_SERVICE_ID,
  boardNeedsIsolatedSubdomain,
  buildBoardProxyOrigin,
  effectiveBoardIdentityId,
  effectiveBoardMockId,
} from './board-subdomain.mjs';
import { containerMatchesContext } from './container.mjs';

export const ISOLATED_SUBDOMAIN_BUDGET_WEIGHT = 1.8;

/**
 * 判断画板来源是否使用独立隔离 `b--` 子域（用于 OOPIF 内存预算 1.8x 折算）。
 * @param {any} source
 */
export function isIsolatedSubdomainSource(source) {
  if (!source || typeof source !== 'object') return false;
  if (source.isolatedSubdomain === true) return true;
  const candidate = source.bridgeOrigin || source.disabledBridgeOrigin || source.url;
  if (typeof candidate !== 'string' || !candidate) return false;
  try {
    const hostname = new URL(candidate).hostname.toLowerCase();
    return hostname.startsWith(BOARD_SUBDOMAIN_PREFIX) || hostname.includes('.' + BOARD_SUBDOMAIN_PREFIX);
  } catch {
    return false;
  }
}

/**
 * @param {any} board
 * @param {Map<string, any>} services
 * @param {any} [previews]
 * @param {any} [scenarios]
 */
export function liveSource(board, services, previews = [], scenarios = null) {
  const source = board?.source;
  if (!source || (source.kind !== 'url' && source.kind !== 'miniapp' && source.kind !== 'frame')) return null;
  if (source.kind === 'frame') {
    if (typeof source.path !== 'string' || !source.path) return null;
    const service = services.get(BUILTIN_FRAMES_SERVICE_ID);
    if (!service) return null;
    const origin = service.proxy ? service.proxyOrigin : service.origin;
    if (!origin) return null;
    const framePath = source.path.startsWith('/') ? source.path : `/${source.path}`;
    const url = new URL(origin + framePath);
    if (url.origin !== origin) return null;
    return {
      url: url.href,
      bridgeOrigin: service.proxy && board.embed?.bridge !== false ? origin : null,
      ...(service.proxy && board.embed?.bridge === false && { disabledBridgeOrigin: origin }),
      ...(service.configHash && { configHash: service.configHash }),
    };
  }
  if (source.kind === 'miniapp' && !source.url && !(source.service && source.path)) return null;
  if (source.url) return { url: source.url };
  const service = services.get(source.service);
  if (!service) return null;
  const previewId = typeof board['x-preview'] === 'string' && board['x-preview'] ? board['x-preview'] : null;
  let origin = service.proxy ? service.proxyOrigin : service.origin;
  if (previewId) {
    if (!service.proxy) return { offline: true, previewId };
    const previewList = Array.isArray(previews) ? previews : [...(previews?.values?.() ?? [])];
    const now = Date.now();
    const preview = previewList.find(/** @param {any} item */ item =>
      item.previewId === previewId && item.serviceId === source.service && (!item.expiresAt || item.expiresAt > now));
    if (!preview) return { offline: true, previewId };
    origin = preview.proxyOrigin;
  }
  const identityId = effectiveBoardIdentityId(board);
  const mockId = effectiveBoardMockId(board);
  const isolatedSubdomain = Boolean(service.proxy && boardNeedsIsolatedSubdomain(board));
  if (isolatedSubdomain) {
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
      ? (scenarios?.identities?.find(/** @param {any} item */ item => item.id === identityId)?.configHash ?? '')
      : '';
    const mockHash = mockId
      ? (scenarios?.mocks?.find(/** @param {any} item */ item => item.id === mockId)?.configHash ?? '')
      : '';
    configHash = [service.configHash ?? '', identityId ?? '', identityHash, mockId ?? '', mockHash].join('|');
  }
  return {
    url: url.href,
    bridgeOrigin: service.proxy && board.embed?.bridge !== false ? origin : null,
    ...(service.proxy && board.embed?.bridge === false && { disabledBridgeOrigin: origin }),
    themeVia: service.themeVia,
    ...(service.safeAreaMode && { safeAreaMode: service.safeAreaMode }),
    ...(service.container && containerMatchesContext(service.container, board.context) && { container: service.container }),
    ...(configHash && { configHash }),
    ...(previewId && { previewId }),
    ...(identityId && { identityId }),
    ...(mockId && { mockId }),
    ...(isolatedSubdomain && { isolatedSubdomain: true }),
  };
}

export const liveZoom = 0.16;
export const liveZoomExit = 0.14;
export const liveZoomEnter = 0.18;
export const snapshotLiveZoom = 0.40;
export const snapshotLiveZoomExit = 0.38;
export const snapshotLiveZoomEnter = 0.42;

/**
 * @param {boolean | null | undefined} wasOverview
 * @param {number} zoom
 */
export function nextOverviewState(wasOverview, zoom) {
  if (wasOverview === undefined || wasOverview === null) return zoom < liveZoom;
  return wasOverview ? zoom < liveZoomEnter : zoom < liveZoomExit;
}

/**
 * @param {boolean | null | undefined} wasOverview
 * @param {number} zoom
 */
export function nextSnapshotOverviewState(wasOverview, zoom) {
  if (wasOverview === undefined || wasOverview === null) return zoom < snapshotLiveZoom;
  return wasOverview ? zoom < snapshotLiveZoomEnter : zoom < snapshotLiveZoomExit;
}

/**
 * @param {{ deviceMemory?: number }} [env]
 * @param {any} [policy]
 */
export function capacity({ deviceMemory } = {}, policy) {
  let tier = 22;
  if (Number.isFinite(deviceMemory) && /** @type {number} */ (deviceMemory) > 0) {
    if (/** @type {number} */ (deviceMemory) <= 4) tier = 10;
    else if (/** @type {number} */ (deviceMemory) <= 8) tier = 16;
    else tier = 22;
  }
  const maxPolicy = Number.isFinite(policy?.maxFrames) ? Math.max(0, policy.maxFrames) : Infinity;
  return Math.min(tier, maxPolicy);
}

/**
 * @param {any} source
 * @param {any} [board]
 */
export function boardSourceSignature(source, board = null) {
  if (!source) return '';
  const device = board?.device;
  const devicePart = device
    ? `${device.kind ?? ''}:${device.w ?? ''}x${device.h ?? ''}:${device.top ?? 0},${device.right ?? 0},${device.bottom ?? 0},${device.left ?? 0}`
    : '';
  const contextPart = board?.context ? JSON.stringify(board.context) : '';
  return [
    source.url ?? '',
    source.configHash ?? '',
    source.bridgeOrigin ?? '',
    source.disabledBridgeOrigin ?? '',
    source.previewId ?? '',
    source.themeVia ?? '',
    board?.theme ?? '',
    devicePart,
    contextPart,
  ].join('\0');
}

/** @param {any} input */
function toIdPredicate(input) {
  if (typeof input === 'function') return /** @param {string} id */ id => Boolean(input(id));
  if (input instanceof Set) return /** @param {string} id */ id => input.has(id);
  return null;
}

/**
 * @param {any[]} boards
 * @param {any} sources
 * @param {any} viewport
 * @param {any} camera
 * @param {string | null | undefined} selected
 * @param {any} budget
 * @param {any} previous
 * @param {any} [priority]
 * @param {any} [plan]
 */
export function liveFrames(boards, sources, viewport, camera, selected, budget, previous, priority = viewport, plan) {
  const { areaRatio, maxFrames } = budget;
  const displays = new Map();
  const width = priority.right - priority.left;
  const height = priority.bottom - priority.top;
  const centerX = priority.left + width / 2, centerY = priority.top + height / 2;
  const { x, y, zoom } = camera;
  const candidates = [];
  const inSceneIds = new Set();
  const hasSnapshot = toIdPredicate(plan?.hasSnapshot);
  const hasFreshSnapshot = toIdPredicate(plan?.hasFreshSnapshot) ?? hasSnapshot;
  const hasGoodSnapshot = toIdPredicate(plan?.hasGoodSnapshot) ?? hasFreshSnapshot;
  const canKeepWarm = toIdPredicate(plan?.isSettled);
  let ahead;
  for (const board of boards) {
    inSceneIds.add(board.id);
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
    const boardHasSnapshot = hasSnapshot ? hasSnapshot(id) : false;
    const boardHasGoodSnapshot = hasGoodSnapshot ? hasGoodSnapshot(id) : boardHasSnapshot;
    const snapshotOverviewActive = !prior?.live && boardHasGoodSnapshot && (
      plan?.snapshotOverview !== undefined ? plan.snapshotOverview : zoom < snapshotLiveZoom
    );
    const isBoardOverview = Boolean(plan?.overview) || snapshotOverviewActive;
    // 缩小进入概览态时直接锁定 snapshot，避免移动中反复在 deferred 与 snapshot 间闪烁。
    if (visible) displays.set(id, plan?.moving && !isBoardOverview ? 'deferred' : 'snapshot');
    if (!maxFrames) continue;
    const predictive = areaRatio !== 0 && plan?.direction && (!plan.moving || plan.prefetched === id);
    if (!visible && !prior && !predictive) continue;
    const dx = left + w / 2 - centerX, dy = top + h / 2 - centerY;
    const distance = Math.hypot(dx, dy);
    if (!visible && !prior && predictive) {
      // 只预读前方一块的缓存，禁止为预测路径访问业务页面。
      const { x: dirX, y: dirY } = plan.direction;
      if (visibleW > -width && visibleH > -height && dx * dirX + dy * dirY > distance * Math.hypot(dirX, dirY) * 0.7 &&
          (!ahead || distance < ahead.distance)) ahead = { id, distance };
    }
    const exposed = Math.max(0, Math.min(left + w, priority.right) - Math.max(left, priority.left)) *
      Math.max(0, Math.min(top + h, priority.bottom) - Math.max(top, priority.top));
    const baseLiveAllowed = plan?.overview !== undefined ? !plan.overview : zoom >= liveZoom;
    const liveAllowed = areaRatio !== 0 && baseLiveAllowed && !snapshotOverviewActive;
    const live = visible && liveAllowed && (exposed > 0 || id === selected);
    const keepBoard = snapshotOverviewActive
      ? (plan?.keepSnapshotOverview !== undefined ? plan.keepSnapshotOverview : plan?.keep)
      : plan?.keep;
    const warmAllowed = Boolean(keepBoard && prior?.expires > plan.now && (!canKeepWarm || canKeepWarm(id)));
    if (!live && !warmAllowed) continue;
    if (plan?.moving && !prior) continue;
    candidates.push({
      id,
      live,
      inScene: true,
      distance,
      area: live ? exposed : 0,
      weight: isIsolatedSubdomainSource(source) ? ISOLATED_SUBDOMAIN_BUDGET_WEIGHT : 1,
      hasSnapshot: boardHasSnapshot,
      selected: live && id === selected,
      retained: previous.get(id) === 'live',
      dirty: Boolean(prior && plan?.drafts?.has(id)),
      used: prior?.used ?? 0,
      expires: prior?.expires ?? 0,
    });
  }
  if (plan && maxFrames && plan.keepBackground !== false && previous?.size) {
    for (const [id, prior] of previous) {
      if (inSceneIds.has(id)) continue;
      const source = typeof sources.get === 'function' ? sources.get(id) : sources.has(id);
      if (!source || source.offline) continue;
      if (!(prior?.expires > plan.now)) continue;
      if (canKeepWarm && !canKeepWarm(id)) continue;
      candidates.push({
        id,
        live: false,
        inScene: false,
        distance: Infinity,
        area: 0,
        weight: isIsolatedSubdomainSource(source) ? ISOLATED_SUBDOMAIN_BUDGET_WEIGHT : 1,
        hasSnapshot: hasSnapshot ? hasSnapshot(id) : false,
        selected: false,
        retained: false,
        dirty: Boolean(plan.drafts?.has(id)),
        used: prior.used ?? 0,
        expires: prior.expires ?? 0,
      });
    }
  }
  if (plan) {
    // 当前激活场景视口画板优先于后台停泊；超限淘汰时优先休眠已有持久化快照的最老后台画板。
    const center = candidates.filter(item => item.live).sort((a, b) => a.distance - b.distance)[0];
    /** @param {any} item */
    const tierOf = item => {
      if (item.selected) return 4;
      if (item === center) return 3;
      if (item.inScene && item.dirty) return 2;
      if (item.inScene && item.live) return 1;
      return 0;
    };
    candidates.sort((a, b) => {
      const tierDiff = tierOf(b) - tierOf(a);
      if (tierDiff) return tierDiff;
      if (a.live && b.live) return a.distance - b.distance;
      return Number(b.dirty) - Number(a.dirty)
        || Number(a.hasSnapshot) - Number(b.hasSnapshot)
        || b.used - a.used
        || b.expires - a.expires
        || Number(b.inScene) - Number(a.inScene);
    });
  } else {
    candidates.sort((a, b) => Number(b.selected) - Number(a.selected) ||
      Number(b.retained) - Number(a.retained) || a.distance - b.distance);
  }
  let remaining = areaRatio === undefined ? Infinity : width * height * areaRatio;
  let usedBudget = 0, warm = 0;
  const budgetEps = 1e-9;
  for (const board of candidates) {
    if (usedBudget >= maxFrames - budgetEps) break;
    if (!board.live && warm >= plan.keepLimit) continue;
    const weight = board.weight ?? 1;
    if (usedBudget + weight > maxFrames + budgetEps && !(usedBudget === 0 && maxFrames >= 1 && board.live)) {
      continue;
    }
    // 显式配置的面积上限仅对当前视口 live 画板扣减（仍保留选中页供交互）；后台停泊画板绝不扣 areaRatio。
    if (board.live && board.area > remaining && !board.selected) continue;
    displays.set(board.id, board.live ? 'live' : 'warm');
    if (board.live) remaining -= board.area;
    else warm++;
    usedBudget += weight;
  }
  if (ahead && usedBudget + 1 <= maxFrames + budgetEps && remaining > 0) displays.set(ahead.id, 'prefetch');
  return displays;
}
