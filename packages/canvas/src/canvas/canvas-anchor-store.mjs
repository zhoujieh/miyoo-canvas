// @ts-check
/**
 * 统一世界锚点引擎与 `BridgeAnchorHub`（纯代数模型，零 `getBoundingClientRect` 扫描）。
 *
 * 职责边界：
 * 1) 聚合场景画板世界坐标（`paintedScene` 预览优先，合并 `model` + `layout`）与分组外框 `section.frame`；
 * 2) 提供 `mergeAnchorPoints`、`createFrameAnchorController`、`createBoardAnchorCache` 与 `createBridgeAnchorHub`：
 *    - 解决同一画板上 `comment` / `style` / `prompt` 多类锚点同步互相覆写清空的竞态；
 *    - 在画板缩放到 `< 0.25x` 卸载 `live` iframe 时保留最后有效归一化坐标，防止元素钉突跳左上角；
 * 3) 提供纯代数 `projectWorldToScreen` / `projectBoardRectToScreen` / `resolvePinAnchor` / `resolveElementWorldBox`，
 *    供第二波世界锚点层与随行 AI 入口共同消费。
 */

import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { deriveBoardPointFromAnchor, normalizeAnchorRouteKey } from '@miyoo/schema/element-anchor';
import { tabBarTotalHeight } from '../board/app-stack.mjs';
import { isSectionGroup } from './section-model.mjs';
import { worldRectToScreen, worldToScreen } from './canvas-camera-store.mjs';

export const ANCHOR_PLACEMENTS = Object.freeze({
  ELEMENT: 'element',
  BOARD: 'board',
  SECTION: 'section',
  CANVAS: 'canvas',
});

/** 画板级气泡停靠于画板左上角外侧：顶边与画板顶部齐平（oy=+17），右缘距画板左缘 8px（ox=-(8+17)=-25），不遮挡标题栏与首屏操作区。 */
export const BOARD_CORNER_PIN_OFFSET = Object.freeze({ ox: -25, oy: 17 });
/** 不在当前页面的跨页/深层气泡停靠于画板左上角外侧：顶边与画板顶部齐平（oy=+17），右缘距画板左缘 8px（ox=-(8+17)=-25）。 */
export const BOARD_OFFSCREEN_PIN_OFFSET = Object.freeze({ ox: -25, oy: 17 });
/** 评论水滴指针左下角尖角对准落点，落钉后保持头像原位不位移（中心较落点偏移 +17, -17）。 */
export const PIN_DROP_CENTER_OFFSET = Object.freeze({ ox: 17, oy: -17 });
export const SECTION_TITLE_PIN_GAP_PX = 16;
export const DEFAULT_SECTION_TITLE_CENTER_OFFSET = 22;
export const DEFAULT_SECTION_TITLE_WIDTH = 96;

const clamp01 = (/** @type {any} */ value) => Math.max(0, Math.min(1, value));
const hasFinitePoint = (/** @type {any} */ pt) => Boolean(pt && Number.isFinite(pt.x) && Number.isFinite(pt.y));
const normalizeRoute = normalizeAnchorRouteKey;
const routeOfAnchor = (/** @type {any} */ anchor) => normalizeRoute(anchor?.topology?.route ?? anchor?.route ?? '');

/** 纯代数世界点 → 屏幕坐标投影（零 DOM 查询）。 */
export function projectWorldToScreen(/** @type {any} */ worldPt, /** @type {any} */ camera, /** @type {any} */ planeRect = null, /** @type {any} */ offset = null) {
  return worldToScreen(worldPt, camera, planeRect, offset);
}

/** 纯代数画板/分组世界矩形 → 屏幕矩形投影（零 DOM 查询）。 */
export function projectBoardRectToScreen(/** @type {any} */ boardRect, /** @type {any} */ camera, /** @type {any} */ planeRect = null) {
  return worldRectToScreen(boardRect, camera, planeRect);
}

/** 将世界锚点记录 `{ wx, wy, ox, oy, worldBox }` 一步投影到屏幕坐标。 */
export function projectAnchorRecordToScreen(/** @type {any} */ record, /** @type {any} */ camera, /** @type {any} */ planeRect = null) {
  if (!record || !Number.isFinite(record.wx) || !Number.isFinite(record.wy)) return null;
  const pt = projectWorldToScreen(
    { x: record.wx, y: record.wy },
    camera,
    planeRect,
    { ox: record.ox ?? 0, oy: record.oy ?? 0 },
  );
  if (!pt) return null;
  const rect = record.worldBox ? projectBoardRectToScreen(record.worldBox, camera, planeRect) : null;
  return { x: pt.x, y: pt.y, rect, anchorVisible: record.anchorVisible !== false };
}

/** 校验并规整单个桥接锚点测量值 `{ x, y, width, height }`。 */
export function normalizeAnchorPoint(/** @type {any} */ raw) {
  if (raw === null) return null;
  if (!raw || typeof raw !== 'object') return undefined;
  const { x, y, width, height } = raw;
  if (![x, y, width, height].every(Number.isFinite) || width <= 0 || height <= 0) return undefined;
  return { x, y, width, height };
}

function sameAnchorPointsMap(/** @type {any} */ a, /** @type {any} */ b) {
  const keysA = Object.keys(a);
  if (keysA.length !== Object.keys(b).length) return false;
  for (const key of keysA) {
    if (!Object.hasOwn(b, key)) return false;
    const va = a[key];
    const vb = b[key];
    if (va === vb) continue;
    if (!va || !vb || va.x !== vb.x || va.y !== vb.y || va.width !== vb.width || va.height !== vb.height) return false;
  }
  return true;
}

/**
 * 合并画板桥接 `anchorPoints`（按 key 增量合入，禁止全量覆写）：
 * - `incomingPoints` 中显式出现的合法坐标或 `null` 更新对应 key；
 * - 未出现在本次回包中的已有 key：仍在活跃同步集合且未跨路由时保留，彻底消灭 `comment`/`style`/`prompt` 互覆竞态；
 * - 已从全部同步桶移除或路由已失配的旧 key 自动清理。
 */
export function mergeAnchorPoints(/** @type {any} */ prevPoints = {}, /** @type {any} */ incomingPoints = {}, /** @type {any} */ { activeNotesById = null, route = null } = {}) {
  const prev = prevPoints && typeof prevPoints === 'object' ? prevPoints : {};
  const incoming = incomingPoints && typeof incomingPoints === 'object' ? incomingPoints : {};
  const normalizedRoute = normalizeRoute(route);
  const hasTrackedSet = activeNotesById instanceof Map;
  const next = /** @type {Record<string, any>} */ ({});

  for (const [key, value] of Object.entries(prev)) {
    if (Object.hasOwn(incoming, key) && normalizeAnchorPoint(incoming[key]) !== undefined) continue;
    if (hasTrackedSet) {
      if (!activeNotesById.has(key)) continue;
      const trackedRoute = routeOfAnchor(activeNotesById.get(key)?.anchor);
      if (normalizedRoute && trackedRoute && trackedRoute !== normalizedRoute) continue;
    }
    next[key] = value;
  }

  for (const [key, rawValue] of Object.entries(incoming)) {
    const normalized = normalizeAnchorPoint(rawValue);
    if (normalized !== undefined) next[key] = normalized;
  }

  return next;
}

/**
 * 画板级持久归一化锚点缓存（挂于 `bridges`，在画板缩放到 `< 0.25x` 卸载 `live` iframe 时完整保留最后有效坐标）。
 */
export function createBoardAnchorCache() {
  const byBoard = new Map();

  function recordAnchorPoints(/** @type {any} */ boardId, /** @type {any} */ points, /** @type {any} */ route = null) {
    if (!boardId || !points || typeof points !== 'object') return false;
    const normalizedRoute = normalizeRoute(route);
    let boardMap = byBoard.get(boardId);
    let changed = false;
    for (const [key, rawValue] of Object.entries(points)) {
      const pt = normalizeAnchorPoint(rawValue);
      if (!pt) continue;
      const nx = clamp01(pt.x / pt.width);
      const ny = clamp01(pt.y / pt.height);
      const prev = boardMap?.get(key);
      if (prev && prev.nx === nx && prev.ny === ny && prev.route === normalizedRoute && prev.width === pt.width && prev.height === pt.height) {
        continue;
      }
      if (!boardMap) {
        boardMap = new Map();
        byBoard.set(boardId, boardMap);
      }
      boardMap.set(key, Object.freeze({ nx, ny, x: pt.x, y: pt.y, width: pt.width, height: pt.height, route: normalizedRoute }));
      changed = true;
    }
    return changed;
  }

  function clearLastKnownAnchors(/** @type {any} */ boardId, /** @type {any} */ key = null) {
    if (!boardId) { byBoard.clear(); return; }
    if (!key) { byBoard.delete(boardId); return; }
    const boardMap = byBoard.get(boardId);
    if (!boardMap) return;
    boardMap.delete(key);
    if (!boardMap.size) byBoard.delete(boardId);
  }

  return {
    recordAnchorPoints,
    getLastKnownAnchor: (/** @type {any} */ boardId, /** @type {any} */ key) => (boardId && key ? byBoard.get(boardId)?.get(key) ?? null : null),
    getLastKnownAnchors: (/** @type {any} */ boardId) => (byBoard.get(boardId)?.size ? Object.fromEntries(byBoard.get(boardId).entries()) : {}),
    clearLastKnownAnchors,
  };
}

/**
 * 单个 iframe 桥实例的锚点多源复用与增量合并控制器（供 `board-bridge.jsx` 消费）。
 */
export function createFrameAnchorController(/** @type {any} */ { onRecord = null } = {}) {
  const syncBuckets = new Map();
  /** @type {any} */
  let activeNotesById = null;
  let anchorPoints = /** @type {Record<string, any>} */ ({});

  function prepareSyncPayload(/** @type {any} */ payload) {
    const sourceKey = typeof payload?.source === 'string' && payload.source.trim() ? payload.source.trim() : 'default';
    const cleaned = (Array.isArray(payload?.notes) ? payload.notes : [])
      .filter((/** @type {any} */ entry) => entry && typeof entry.id === 'string' && entry.id);
    if (cleaned.length) syncBuckets.set(sourceKey, cleaned);
    else syncBuckets.delete(sourceKey);

    const merged = new Map();
    for (const notes of syncBuckets.values()) {
      for (const entry of notes) merged.set(entry.id, entry);
    }
    activeNotesById = merged;

    if (Object.keys(anchorPoints).length) {
      const pruned = /** @type {Record<string, any>} */ ({});
      for (const [key, value] of Object.entries(anchorPoints)) {
        if (activeNotesById.has(key)) pruned[key] = value;
      }
      anchorPoints = pruned;
    }
    return { notes: [...merged.values()] };
  }

  function applyIncoming(/** @type {any} */ incomingPoints, /** @type {any} */ route = null) {
    if (!incomingPoints || typeof incomingPoints !== 'object') return false;
    const next = mergeAnchorPoints(anchorPoints, incomingPoints, { activeNotesById, route });
    if (typeof onRecord === 'function') onRecord(incomingPoints, route);
    if (sameAnchorPointsMap(anchorPoints, next)) return false;
    anchorPoints = next;
    return true;
  }

  function onRouteChange(/** @type {any} */ nextRoute) {
    const normalizedRoute = normalizeRoute(nextRoute);
    if (!Object.keys(anchorPoints).length) return false;
    if (!activeNotesById) {
      anchorPoints = {};
      return true;
    }
    const next = /** @type {Record<string, any>} */ ({});
    for (const [key, value] of Object.entries(anchorPoints)) {
      const tracked = activeNotesById.get(key);
      if (!tracked) continue;
      const trackedRoute = routeOfAnchor(tracked.anchor);
      if (normalizedRoute && trackedRoute && trackedRoute !== normalizedRoute) continue;
      next[key] = value;
    }
    if (sameAnchorPointsMap(anchorPoints, next)) return false;
    anchorPoints = next;
    return true;
  }

  function reset() {
    syncBuckets.clear();
    activeNotesById = null;
    anchorPoints = {};
  }

  return {
    get anchorPoints() { return anchorPoints; },
    getActiveNotes: () => (activeNotesById ? [...activeNotesById.values()] : []),
    prepareSyncPayload,
    applyIncoming,
    onRouteChange,
    reset,
  };
}

/**
 * 全局唯一 `BridgeAnchorHub`：按画板聚合全部元素锚点并以单通道 `SYNC_ANCHORS` 去重下发。
 */
export function createBridgeAnchorHub(/** @type {any} */ { source = 'anchor-hub' } = {}) {
  const syncedByBoard = new Map();

  function sync(/** @type {any} */ bridges, /** @type {any} */ entriesByBoard) {
    if (!bridges || typeof bridges.get !== 'function') return 0;
    const grouped = entriesByBoard instanceof Map ? entriesByBoard : new Map();
    const touchedBoards = new Set([...syncedByBoard.keys(), ...grouped.keys()]);
    let dispatched = 0;

    for (const boardId of touchedBoards) {
      const bridge = bridges.get(boardId);
      if (!bridge?.ready) {
        syncedByBoard.delete(boardId);
        continue;
      }
      const deduped = new Map();
      for (const entry of grouped.get(boardId) ?? []) {
        if (entry && typeof entry.id === 'string' && entry.id && entry.anchor) {
          deduped.set(entry.id, { id: entry.id, anchor: entry.anchor });
        }
      }
      const notes = [...deduped.values()];
      if (!notes.length && !syncedByBoard.has(boardId)) continue;
      const signature = `${bridge.documentKey ?? ''}:${JSON.stringify(notes)}`;
      if (syncedByBoard.get(boardId) === signature) continue;
      syncedByBoard.set(boardId, signature);
      dispatched += 1;
      void bridge.request(BRIDGE_COMMANDS.SYNC_ANCHORS, { notes, source }).catch(() => {
        if (syncedByBoard.get(boardId) === signature) syncedByBoard.delete(boardId);
      });
    }
    return dispatched;
  }

  return {
    sync,
    clearBoard: (/** @type {any} */ boardId) => syncedByBoard.delete(boardId),
    reset: () => syncedByBoard.clear(),
  };
}

/** 解析画板内容区世界矩形（App 首页启用底部 TabBar 时与 `.device-layer-body` 严格对齐）。 */
export function resolveBoardContentWorldRect(/** @type {any} */ board, /** @type {any} */ stack = null) {
  if (!board || ![board.x, board.y, board.w, board.h].every(Number.isFinite)) return null;
  let height = board.h;
  if (stack?.hasTabBar && stack.activeLayerIndex === 0) {
    const tabHeight = tabBarTotalHeight(board.device);
    if (height > tabHeight) height -= tabHeight;
  }
  return { x: board.x, y: board.y, w: board.w, h: height };
}

/** 将画板 iframe 内的元素像素框 `{ x, y, w, h }` 纯代数映射为世界坐标矩形（零 DOM 查询）。 */
export function resolveElementWorldBox(/** @type {any} */ { board, elementRect, viewport, stack = null } = {}) {
  const contentWorld = resolveBoardContentWorldRect(board, stack);
  if (!contentWorld || !elementRect || !viewport) return null;
  const vw = Number(viewport.w ?? viewport.width);
  const vh = Number(viewport.h ?? viewport.height);
  const ex = Number(elementRect.x ?? elementRect.left);
  const ey = Number(elementRect.y ?? elementRect.top);
  const ew = Number(elementRect.w ?? elementRect.width);
  const eh = Number(elementRect.h ?? elementRect.height);
  if (![vw, vh, ex, ey, ew, eh].every(Number.isFinite) || vw <= 0 || vh <= 0 || ew < 0 || eh < 0) return null;
  return {
    x: contentWorld.x + (ex / vw) * contentWorld.w,
    y: contentWorld.y + (ey / vh) * contentWorld.h,
    w: (ew / vw) * contentWorld.w,
    h: (eh / vh) * contentWorld.h,
  };
}

function extractBoardRecord(/** @type {any} */ rawBoard, /** @type {any} */ layoutNode = null) {
  if (!rawBoard?.id) return null;
  const x = Number.isFinite(rawBoard.x) ? rawBoard.x : layoutNode?.x;
  const y = Number.isFinite(rawBoard.y) ? rawBoard.y : layoutNode?.y;
  const w = Number.isFinite(rawBoard.w) ? rawBoard.w : (layoutNode?.w ?? rawBoard.device?.w);
  const h = Number.isFinite(rawBoard.h) ? rawBoard.h : (layoutNode?.h ?? rawBoard.device?.h);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  const entryRoute = normalizeRoute(rawBoard.url ?? rawBoard.source?.url ?? rawBoard.source?.path ?? '');
  return {
    id: rawBoard.id, x, y, w, h, title: rawBoard.title ?? rawBoard.id, device: rawBoard.device ?? null,
    ...(entryRoute ? { entryRoute } : {}),
  };
}

function extractSectionRecord(/** @type {any} */ rawSection, /** @type {any} */ layoutNode = null) {
  if (!rawSection?.id) return null;
  const frame = rawSection.frame ?? null;
  const x = Number.isFinite(frame?.x) ? frame.x : (Number.isFinite(rawSection.x) ? rawSection.x : layoutNode?.x);
  const y = Number.isFinite(frame?.y) ? frame.y : (Number.isFinite(rawSection.y) ? rawSection.y : layoutNode?.y);
  const w = Number.isFinite(frame?.w) ? frame.w : (Number.isFinite(rawSection.w) ? rawSection.w : layoutNode?.w);
  const h = Number.isFinite(frame?.h) ? frame.h : (Number.isFinite(rawSection.h) ? rawSection.h : layoutNode?.h);
  if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) return null;
  return { id: rawSection.id, x, y, w, h, title: rawSection.title ?? rawSection.id, empty: Boolean(frame?.empty) };
}

function lookupAnchorValue(/** @type {any} */ map, /** @type {any} */ keys) {
  if (!map || typeof map !== 'object') return { found: false, value: undefined };
  for (const key of keys) {
    if (key && Object.hasOwn(map, key)) return { found: true, value: map[key] };
  }
  return { found: false, value: undefined };
}

function lookupCachedAnchor(/** @type {any} */ bridges, /** @type {any} */ boardId, /** @type {any} */ keys) {
  if (!bridges || typeof bridges.getLastKnownAnchor !== 'function' || !boardId) return null;
  for (const key of keys) {
    if (!key) continue;
    const cached = bridges.getLastKnownAnchor(boardId, key);
    if (cached) return cached;
  }
  return null;
}

function makeAnchorRecord(/** @type {any} */ {
  id = null,
  placement,
  boardId = null,
  sectionId = null,
  wx,
  wy,
  ox = 0,
  oy = 0,
  nx = null,
  ny = null,
  worldBox = null,
  anchorVisible = true,
  route = null,
}) {
  return { id, placement, boardId, sectionId, wx, wy, ox, oy, nx, ny, worldBox, anchorVisible, route };
}

function sameBoxMap(/** @type {any} */ a, /** @type {any} */ b, /** @type {any} */ extraKeys = []) {
  if (a.size !== b.size) return false;
  for (const [id, ra] of a) {
    const rb = b.get(id);
    if (!rb) return false;
    if (ra.x !== rb.x || ra.y !== rb.y || ra.w !== rb.w || ra.h !== rb.h) return false;
    for (const key of extraKeys) {
      if (ra[key] !== rb[key]) return false;
    }
  }
  return true;
}

/** 创建统一世界锚点注册表，供第二波世界锚点层与随行 AI 入口共享。 */
export function createCanvasAnchorStore(/** @type {any} */ { hubSource = 'anchor-hub' } = {}) {
  let boardsById = new Map();
  let sceneBoardsById = new Map();
  let sectionsById = new Map();
  let sceneSectionsById = new Map();
  let freeElementsById = new Map();
  const sectionTitleMetrics = new Map();
  let pinAvoidanceOffsets = new Map();
  let planeDockedPins = new Map();
  /** @type {any[]} */
  let visiblePinEntries = [];
  const listeners = new Set();
  const hub = createBridgeAnchorHub({ source: hubSource });
  let version = 0;
  let snapshot = Object.freeze({ version, boards: boardsById, sceneBoards: sceneBoardsById, sections: sectionsById, sceneSections: sceneSectionsById, elements: freeElementsById });

  function emit() {
    version += 1;
    snapshot = Object.freeze({ version, boards: boardsById, sceneBoards: sceneBoardsById, sections: sectionsById, sceneSections: sceneSectionsById, elements: freeElementsById });
    for (const listener of listeners) listener();
  }

  function syncScene(/** @type {any} */ { scene = null, model = null, layout = null } = {}) {
    const layoutNodes = layout?.nodes && typeof layout.nodes === 'object' ? layout.nodes : {};
    const nextBoards = new Map();
    const nextSceneBoards = new Map();
    const nextSections = new Map();
    const nextSceneSections = new Map();
    const nextElements = new Map();

    // 先合入 model 基础世界坐标，再用当前 scene（含拖动/缩放预览态）覆盖
    const modelBoards = model?.boards instanceof Map ? model.boards.values() : (Array.isArray(model?.boards) ? model.boards : []);
    for (const board of modelBoards) {
      const record = extractBoardRecord(board, layoutNodes[board?.id]);
      if (record) nextBoards.set(record.id, record);
    }
    const hasSceneBoards = Array.isArray(scene?.boards);
    for (const board of scene?.boards ?? []) {
      const record = extractBoardRecord(board, layoutNodes[board?.id]);
      if (record) {
        nextBoards.set(record.id, record);
        nextSceneBoards.set(record.id, record);
      }
    }
    if (!hasSceneBoards) {
      for (const [id, record] of nextBoards) nextSceneBoards.set(id, record);
    }

    const modelSections = model?.sections instanceof Map ? model.sections.values() : (Array.isArray(model?.sections) ? model.sections : []);
    for (const section of modelSections) {
      const record = extractSectionRecord(section, layoutNodes[section?.id]);
      if (record) nextSections.set(record.id, record);
    }
    const hasSceneCaptions = Array.isArray(scene?.captions);
    for (const caption of scene?.captions ?? []) {
      if (!isSectionGroup(caption)) continue;
      const record = extractSectionRecord(caption, layoutNodes[caption?.id]);
      if (record) {
        nextSections.set(record.id, record);
        nextSceneSections.set(record.id, record);
      }
    }
    if (!hasSceneCaptions) {
      for (const [id, record] of nextSections) nextSceneSections.set(id, record);
    }

    for (const element of scene?.elements ?? []) {
      if (!element?.id || ![element.x, element.y, element.w, element.h].every(Number.isFinite)) continue;
      nextElements.set(element.id, { id: element.id, kind: element.kind ?? 'element', x: element.x, y: element.y, w: element.w, h: element.h });
    }

    const unchanged = version > 0
      && sameBoxMap(boardsById, nextBoards, ['title'])
      && sameBoxMap(sceneBoardsById, nextSceneBoards, ['title'])
      && sameBoxMap(sectionsById, nextSections, ['title', 'empty'])
      && sameBoxMap(sceneSectionsById, nextSceneSections, ['title', 'empty'])
      && sameBoxMap(freeElementsById, nextElements, ['kind']);
    if (unchanged) return snapshot;

    boardsById = nextBoards;
    sceneBoardsById = nextSceneBoards;
    sectionsById = nextSections;
    sceneSectionsById = nextSceneSections;
    freeElementsById = nextElements;
    emit();
    return snapshot;
  }

  function setSectionTitleMetrics(/** @type {any} */ sectionId, /** @type {any} */ metrics) {
    if (!sectionId) return;
    if (!metrics) {
      if (sectionTitleMetrics.delete(sectionId)) emit();
      return;
    }
    const width = Number.isFinite(metrics.width) && metrics.width > 0 ? metrics.width : DEFAULT_SECTION_TITLE_WIDTH;
    const centerOffset = Number.isFinite(metrics.centerOffset) ? metrics.centerOffset : DEFAULT_SECTION_TITLE_CENTER_OFFSET;
    const prev = sectionTitleMetrics.get(sectionId);
    if (prev && prev.width === width && prev.centerOffset === centerOffset) return;
    sectionTitleMetrics.set(sectionId, { width, centerOffset });
    emit();
  }

  function setPinAvoidanceOffsets(/** @type {any} */ nextMap) {
    pinAvoidanceOffsets = nextMap instanceof Map ? new Map(nextMap) : new Map();
  }

  function getPinAvoidanceOffset(/** @type {any} */ pinId) {
    return (pinId && pinAvoidanceOffsets.get(pinId)) || { ox: 0, oy: 0 };
  }

  function setPlaneDockedPins(/** @type {any} */ nextMap) {
    planeDockedPins = nextMap instanceof Map ? new Map(nextMap) : new Map();
  }

  function getPlaneDockedPin(/** @type {any} */ pinId) {
    return (pinId && planeDockedPins.get(pinId)) || null;
  }

  function setVisiblePinEntries(/** @type {any} */ nextEntries) {
    visiblePinEntries = Array.isArray(nextEntries) ? nextEntries : [];
  }

  function projectVisiblePinPoints(/** @type {any} */ camera, /** @type {any} */ planeRect) {
    if (!visiblePinEntries.length || !planeRect) return [];
    const points = [];
    for (const entry of visiblePinEntries) {
      if (!entry) continue;
      if (entry.space === 'plane') {
        points.push({ x: (planeRect.left ?? 0) + (entry.ox ?? 0), y: (planeRect.top ?? 0) + (entry.oy ?? 0) });
      } else if (camera) {
        const pt = worldToScreen({ x: entry.wx ?? 0, y: entry.wy ?? 0 }, camera, planeRect, { ox: entry.ox ?? 0, oy: entry.oy ?? 0 });
        if (pt && Number.isFinite(pt.x) && Number.isFinite(pt.y)) points.push(pt);
      }
    }
    return points;
  }

  function getBoardContentRect(/** @type {any} */ boardId, /** @type {any} */ bridges = null) {
    const board = boardsById.get(boardId);
    return board ? resolveBoardContentWorldRect(board, bridges?.getStack?.(boardId) ?? null) : null;
  }

  /** 纯代数解析统一气泡（`CANVAS` / `BOARD` / `SECTION` / `ELEMENT`）的世界坐标 `(wx, wy)` 与屏幕偏移 `(ox, oy)`。 */
  function resolvePinAnchor(/** @type {any} */ pin, /** @type {any} */ bridges = null, /** @type {any} */ { activeSceneOnly = false, includeAvoidance = false } = {}) {
    if (!pin || typeof pin !== 'object') return null;
    const placement = pin.placement ?? ANCHOR_PLACEMENTS.BOARD;
    const avoid = includeAvoidance && pin.id ? getPinAvoidanceOffset(pin.id) : { ox: 0, oy: 0 };
    const withAvoid = (/** @type {any} */ record) => (record && (avoid.ox || avoid.oy)
      ? { ...record, ox: (record.ox ?? 0) + avoid.ox, oy: (record.oy ?? 0) + avoid.oy }
      : record);

    if (placement === ANCHOR_PLACEMENTS.CANVAS) {
      const wp = pin.worldPoint ?? pin.point;
      return hasFinitePoint(wp)
        ? withAvoid(makeAnchorRecord({
          id: pin.id ?? null,
          placement,
          wx: wp.x,
          wy: wp.y,
          ox: PIN_DROP_CENTER_OFFSET.ox,
          oy: PIN_DROP_CENTER_OFFSET.oy,
        }))
        : null;
    }

    if (placement === ANCHOR_PLACEMENTS.SECTION) {
      const sectionId = pin.sectionId ?? pin.sceneId;
      const section = (activeSceneOnly ? sceneSectionsById : sectionsById).get(sectionId);
      if (!section) return null;
      const metrics = sectionTitleMetrics.get(sectionId);
      return withAvoid(makeAnchorRecord({
        id: pin.id ?? null,
        placement,
        sectionId,
        wx: section.x,
        wy: section.y,
        ox: (metrics?.width ?? DEFAULT_SECTION_TITLE_WIDTH) + SECTION_TITLE_PIN_GAP_PX,
        oy: -(metrics?.centerOffset ?? DEFAULT_SECTION_TITLE_CENTER_OFFSET),
        worldBox: { x: section.x, y: section.y, w: section.w, h: section.h },
      }));
    }

    const boardId = pin.boardId ?? pin.sceneId;
    const board = (activeSceneOnly ? sceneBoardsById : boardsById).get(boardId);
    if (!board) return null;
    const boardWorldBox = { x: board.x, y: board.y, w: board.w, h: board.h };
    const boardCorner = (/** @type {any} */ anchorVisible, /** @type {any} */ route = null) => withAvoid(makeAnchorRecord({
      id: pin.id ?? null,
      placement,
      boardId,
      wx: board.x,
      wy: board.y,
      ox: BOARD_CORNER_PIN_OFFSET.ox,
      oy: BOARD_CORNER_PIN_OFFSET.oy,
      worldBox: boardWorldBox,
      anchorVisible,
      route,
    }));
    const offscreenCorner = (/** @type {any} */ route = null, isCrossRoute = false, /** @type {any} */ meta = null) => ({
      ...makeAnchorRecord({
        id: pin.id ?? null,
        placement,
        boardId,
        wx: board.x,
        wy: board.y,
        ox: BOARD_OFFSCREEN_PIN_OFFSET.ox,
        oy: BOARD_OFFSCREEN_PIN_OFFSET.oy,
        worldBox: boardWorldBox,
        anchorVisible: false,
        route,
      }),
      isCrossRoute,
      ...(meta ?? {}),
    });

    if (placement === ANCHOR_PLACEMENTS.BOARD) return boardCorner(true);

    const contentWorld = getBoardContentRect(boardId, bridges) ?? boardWorldBox;
    const elementAtRatio = (/** @type {any} */ nxRaw, /** @type {any} */ nyRaw, /** @type {any} */ route) => {
      const nx = clamp01(nxRaw);
      const ny = clamp01(nyRaw);
      return withAvoid(makeAnchorRecord({
        id: pin.id ?? null,
        placement,
        boardId,
        wx: contentWorld.x + nx * contentWorld.w,
        wy: contentWorld.y + ny * contentWorld.h,
        ox: PIN_DROP_CENTER_OFFSET.ox,
        oy: PIN_DROP_CENTER_OFFSET.oy,
        nx,
        ny,
        worldBox: boardWorldBox,
        anchorVisible: true,
        route,
      }));
    };

    const bridge = bridges?.get?.(boardId) ?? null;
    const liveReady = Boolean(bridge?.ready);
    const liveRoute = normalizeRoute(bridge?.state?.route);
    const boardEntryRoute = board.entryRoute || normalizeRoute(pin.anchor?.topology?.entryRoute);
    const effectiveRoute = liveReady ? liveRoute : (liveRoute || boardEntryRoute);
    const anchorRoute = normalizeRoute(pin.anchor?.topology?.route ?? pin.anchor?.route);
    const explicitRoute = normalizeRoute(pin.route);
    const pinRoute = (anchorRoute && (!explicitRoute || explicitRoute === '/')) ? anchorRoute : (explicitRoute || anchorRoute);
    const routeMatches = !pinRoute || !effectiveRoute || pinRoute === effectiveRoute;
    const offscreenMeta = { liveRoute: effectiveRoute || null, boardEntryRoute: boardEntryRoute || null };
    const candidateKeys = [pin.id, pin.anchorId, pin.anchor?.anchorId, pin.annotationIds?.[0]].filter(Boolean);
    const hasDeepDisclosure = Boolean(pin.anchor?.overlay || pin.anchor?.trail?.some((/** @type {any} */ step) => step?.replayable === true));

    if (liveReady && routeMatches) {
      const liveHit = lookupAnchorValue(bridge.anchorPoints, candidateKeys);
      if (liveHit.found) {
        if (liveHit.value === null) {
          // 仅未打开弹窗/深层步骤元素上报 null 时退回左上角待下钻；普通当前页元素在热更新瞬态不可见时穿透到缓存/回退坐标
          if (hasDeepDisclosure) return offscreenCorner(pinRoute || liveRoute || null, false, offscreenMeta);
        } else {
          const pt = normalizeAnchorPoint(liveHit.value);
          if (pt) return elementAtRatio(pt.x / pt.width, pt.y / pt.height, liveRoute || pinRoute || null);
        }
      }
    }

    // live iframe 已卸载（如缩放 < 0.25x）或尚未回报首次 ANCHOR_POINTS 时，保持最后有效归一化坐标不跳离原位
    if (routeMatches) {
      const cached = lookupCachedAnchor(bridges, boardId, candidateKeys);
      if (cached && (!cached.route || !effectiveRoute || cached.route === effectiveRoute) && Number.isFinite(cached.nx) && Number.isFinite(cached.ny)) {
        return elementAtRatio(cached.nx, cached.ny, cached.route || pinRoute || null);
      }
      if (!liveReady && hasDeepDisclosure) {
        return offscreenCorner(pinRoute || effectiveRoute || null, false, offscreenMeta);
      }
      const fallbackPoint = pin.point ?? deriveBoardPointFromAnchor(pin.anchor) ?? null;
      if (hasFinitePoint(fallbackPoint)) {
        return elementAtRatio(fallbackPoint.x, fallbackPoint.y, pinRoute || null);
      }
    }

    return offscreenCorner(pinRoute || null, !routeMatches, offscreenMeta);
  }

  function syncBridgeAnchors(/** @type {any} */ bridges, /** @type {any} */ pinsOrByBoard) {
    if (pinsOrByBoard instanceof Map) return hub.sync(bridges, pinsOrByBoard);
    const grouped = new Map();
    for (const pin of pinsOrByBoard ?? []) {
      if (!pin || pin.placement !== ANCHOR_PLACEMENTS.ELEMENT) continue;
      const boardId = pin.boardId ?? pin.sceneId;
      if (!boardId || !pin.id || !pin.anchor) continue;
      const list = grouped.get(boardId) ?? [];
      list.push({ id: pin.id, anchor: pin.anchor });
      grouped.set(boardId, list);
    }
    return hub.sync(bridges, grouped);
  }

  function projectPinToScreen(/** @type {any} */ pin, /** @type {any} */ camera, /** @type {any} */ planeRect = null, /** @type {any} */ bridges = null, /** @type {any} */ options = undefined) {
    const record = resolvePinAnchor(pin, bridges, options);
    if (record) return projectAnchorRecordToScreen(record, camera, planeRect);
    const docked = pin?.id ? getPlaneDockedPin(pin.id) : null;
    if (docked && Number.isFinite(docked.ox) && Number.isFinite(docked.oy)) {
      const planeLeft = Number.isFinite(planeRect?.left ?? planeRect?.x) ? (planeRect.left ?? planeRect.x) : 0;
      const planeTop = Number.isFinite(planeRect?.top ?? planeRect?.y) ? (planeRect.top ?? planeRect.y) : 0;
      return { x: planeLeft + docked.ox, y: planeTop + docked.oy, rect: null, anchorVisible: docked.anchorVisible !== false };
    }
    return null;
  }

  return {
    syncScene,
    setSectionTitleMetrics,
    setPinAvoidanceOffsets,
    getPinAvoidanceOffset,
    setPlaneDockedPins,
    getPlaneDockedPin,
    setVisiblePinEntries,
    projectVisiblePinPoints,
    getBoardRect: (/** @type {any} */ boardId) => boardsById.get(boardId) ?? null,
    getAllBoardRects: () => [...boardsById.values()],
    getSceneBoardRect: (/** @type {any} */ boardId) => sceneBoardsById.get(boardId) ?? null,
    getSceneBoardRects: () => [...sceneBoardsById.values()],
    getSectionRect: (/** @type {any} */ sectionId) => sectionsById.get(sectionId) ?? null,
    getAllSectionRects: () => [...sectionsById.values()],
    getSceneSectionRect: (/** @type {any} */ sectionId) => sceneSectionsById.get(sectionId) ?? null,
    getSceneSectionRects: () => [...sceneSectionsById.values()],
    getBoardContentRect,
    resolvePinAnchor,
    resolvePins(/** @type {any} */ pins, /** @type {any} */ bridges = null, /** @type {any} */ options = undefined) {
      const resolved = new Map();
      for (const pin of pins ?? []) {
        const record = resolvePinAnchor(pin, bridges, options);
        if (record && pin?.id) resolved.set(pin.id, record);
      }
      return resolved;
    },
    resolveElementWorldBox(/** @type {any} */ { boardId, elementRect, viewport, bridges = null } = {}) {
      const board = boardsById.get(boardId);
      return board ? resolveElementWorldBox({ board, elementRect, viewport, stack: bridges?.getStack?.(boardId) ?? null }) : null;
    },
    syncBridgeAnchors,
    projectBoardToScreen: (/** @type {any} */ boardId, /** @type {any} */ camera, /** @type {any} */ planeRect = null) => (boardsById.has(boardId) ? projectBoardRectToScreen(boardsById.get(boardId), camera, planeRect) : null),
    projectSectionToScreen: (/** @type {any} */ sectionId, /** @type {any} */ camera, /** @type {any} */ planeRect = null) => (sectionsById.has(sectionId) ? projectBoardRectToScreen(sectionsById.get(sectionId), camera, planeRect) : null),
    projectPinToScreen,
    getSnapshot: () => snapshot,
    subscribe(/** @type {any} */ listener) {
      if (typeof listener !== 'function') return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    reset() {
      boardsById = new Map();
      sceneBoardsById = new Map();
      sectionsById = new Map();
      sceneSectionsById = new Map();
      freeElementsById = new Map();
      sectionTitleMetrics.clear();
      pinAvoidanceOffsets = new Map();
      planeDockedPins = new Map();
      visiblePinEntries = [];
      hub.reset();
      emit();
    },
  };
}

export const canvasAnchorStore = createCanvasAnchorStore();
