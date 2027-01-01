// @ts-check
import { resolveBoardRuntimeContext } from '@miyoo/schema/container';
import {
  NATIVE_PLATFORMS,
  normalizeBoardSurface,
  normalizeNativePlatform,
} from '@miyoo/schema/surface-model';
import {
  DEFAULT_UI_TREE_CELL_SIZE,
  createUiTreeSpatialIndex,
  hitTestUiNodeTree,
  normalizeUiNodeTree,
  validateUiNodeTree,
} from '@miyoo/schema/ui-node-tree';

const VALID_PLATFORMS = new Set(NATIVE_PLATFORMS);

/** @param {unknown} platform */
function assertNativePlatform(platform) {
  const normalized = normalizeNativePlatform(platform, '');
  if (!VALID_PLATFORMS.has(normalized)) {
    throw new RangeError(`不支持的原生平台: ${String(platform)}`);
  }
  return normalized;
}

/**
 * 原生 App（iOS / Android / HarmonyOS）画板 `UiNodeTree` 缓存与空间索引注册表。
 */
export function createNativeSurfaceRegistry({ maxCachedTrees = 64, cellSize = DEFAULT_UI_TREE_CELL_SIZE } = {}) {
  const limit = Number.isInteger(maxCachedTrees) && maxCachedTrees > 0 ? maxCachedTrees : 64;
  /** @type {Map<string, any>} */
  const cache = new Map();

  /**
   * @param {string} boardId
   * @param {any} entry
   */
  function touch(boardId, entry) {
    cache.delete(boardId);
    cache.set(boardId, entry);
  }

  function evictIfNeeded() {
    while (cache.size > limit) {
      const oldest = cache.keys().next().value;
      if (oldest === undefined) break;
      cache.delete(oldest);
    }
  }

  /**
   * @param {string} boardId
   * @param {any} rawTree
   * @param {Record<string, any>} [options]
   */
  function setUiTree(boardId, rawTree, options = {}) {
    if (typeof boardId !== 'string' || !boardId.trim()) {
      throw new TypeError('boardId 必须为非空字符串');
    }
    const id = boardId.trim();
    const validation = options.validate ? validateUiNodeTree(rawTree, options) : null;
    if (validation && !validation.valid) {
      /** @type {Error & { code?: string, errors?: any }} */
      const error = new Error('UiNodeTree 校验失败');
      error.code = 'UI_TREE_INVALID';
      error.errors = validation.errors;
      throw error;
    }
    const tree = validation?.tree ?? normalizeUiNodeTree(rawTree, options);
    const index = createUiTreeSpatialIndex(tree, {
      cellSize: options.cellSize ?? cellSize,
      unit: options.unit ?? null,
      viewport: options.viewport ?? null,
      includeHidden: Boolean(options.includeHidden),
    });
    const entry = {
      boardId: id,
      tree,
      index,
      updatedAt: Date.now(),
      version: typeof options.version === 'string' || typeof options.version === 'number' ? String(options.version) : null,
    };
    touch(id, entry);
    evictIfNeeded();
    return entry;
  }

  /** @param {string} boardId */
  function getEntry(boardId) {
    const entry = cache.get(boardId);
    if (!entry) return null;
    touch(boardId, entry);
    return entry;
  }

  return {
    setUiTree,
    getUiTree: (/** @type {string} */ boardId) => getEntry(boardId)?.tree ?? null,
    getSpatialIndex: (/** @type {string} */ boardId) => getEntry(boardId)?.index ?? null,
    /** @param {string} boardId */
    getMeta(boardId) {
      const entry = getEntry(boardId);
      if (!entry) return null;
      return {
        boardId: entry.boardId,
        nodeCount: entry.tree.nodes.length,
        unit: entry.tree.unit,
        platform: entry.tree.platform,
        updatedAt: entry.updatedAt,
        version: entry.version,
      };
    },
    /**
     * @param {string} boardId
     * @param {number} x
     * @param {number} y
     * @param {Record<string, any>} [options]
     */
    hitTest(boardId, x, y, options = undefined) {
      const entry = getEntry(boardId);
      if (!entry) return null;
      return hitTestUiNodeTree(entry.index, x, y, options);
    },
    /**
     * @param {any} board
     * @param {Record<string, any>} [options]
     */
    describeBoard(board, options = {}) {
      const runtimeCtx = resolveBoardRuntimeContext({
        service: options.service ?? null,
        board,
        device: options.device,
        isPc: options.isPc,
      });
      const surface = normalizeBoardSurface(board ?? {}, { viewport: runtimeCtx.viewport });
      return {
        boardId: runtimeCtx.boardId,
        surfaceKind: runtimeCtx.surfaceKind,
        platform: runtimeCtx.platform,
        unit: runtimeCtx.unit,
        viewport: runtimeCtx.viewport,
        safeArea: runtimeCtx.safeArea,
        liveAttach: surface.liveAttach,
        hasCachedTree: Boolean(cache.has(runtimeCtx.boardId)),
      };
    },
    deleteUiTree: (/** @type {string} */ boardId) => cache.delete(boardId),
    clear: () => cache.clear(),
    stats: () => ({ cachedTrees: cache.size, maxCachedTrees: limit }),
  };
}

/**
 * 单共享模拟器 / 预览器实时画面流驱动插槽注册表。
 * 同一时间每种平台仅维护一个活跃附着会话，防止多个画板并发拉起多台模拟器打爆内存。
 */
export function createLiveAttachDriverRegistry() {
  /** @type {Map<string, any>} */
  const drivers = new Map();
  /** @type {any} */
  let activeSession = null;

  /**
   * @param {unknown} platform
   * @param {any} driver
   */
  function registerLiveAttachDriver(platform, driver) {
    const key = assertNativePlatform(platform);
    if (!driver || typeof driver !== 'object' || typeof driver.attach !== 'function' || typeof driver.detach !== 'function') {
      throw new TypeError('LiveAttach 驱动必须实现 attach 与 detach 方法');
    }
    const wrapped = {
      platform: key,
      name: typeof driver.name === 'string' && driver.name.trim() ? driver.name.trim() : `${key}-driver`,
      attach: driver.attach.bind(driver),
      detach: driver.detach.bind(driver),
      ...(typeof driver.captureFrame === 'function' ? { captureFrame: driver.captureFrame.bind(driver) } : {}),
      ...(typeof driver.sendInput === 'function' ? { sendInput: driver.sendInput.bind(driver) } : {}),
      ...(typeof driver.getStatus === 'function' ? { getStatus: driver.getStatus.bind(driver) } : {}),
    };
    drivers.set(key, wrapped);
    return wrapped;
  }

  /** @param {unknown} platform */
  function getLiveAttachDriver(platform) {
    const normalized = normalizeNativePlatform(platform, '');
    if (!VALID_PLATFORMS.has(normalized)) return null;
    return drivers.get(normalized) ?? null;
  }

  /** @param {unknown} platform */
  function unregisterLiveAttachDriver(platform) {
    const normalized = normalizeNativePlatform(platform, '');
    if (!VALID_PLATFORMS.has(normalized)) return false;
    if (activeSession?.platform === normalized) {
      activeSession = null;
    }
    return drivers.delete(normalized);
  }

  function listLiveAttachDrivers() {
    return [...drivers.values()].map(driver => ({
      platform: driver.platform,
      name: driver.name,
      capabilities: {
        captureFrame: typeof driver.captureFrame === 'function',
        sendInput: typeof driver.sendInput === 'function',
        getStatus: typeof driver.getStatus === 'function',
      },
    }));
  }

  async function detachActive() {
    if (!activeSession) return null;
    const prev = activeSession;
    activeSession = null;
    const driver = drivers.get(prev.platform);
    if (driver) {
      await driver.detach({ boardId: prev.boardId, sessionId: prev.sessionId });
    }
    return prev;
  }

  /**
   * @param {any} board
   * @param {Record<string, any>} [options]
   */
  async function attachBoard(board, options = {}) {
    const boardId = typeof board?.id === 'string' ? board.id.trim() : '';
    if (!boardId) throw new TypeError('attachBoard 需要非空 board.id');
    const platform = assertNativePlatform(options.platform ?? board?.source?.platform ?? 'ios');
    const driver = drivers.get(platform);
    if (!driver) {
      /** @type {Error & { code?: string }} */
      const error = new Error(`未注册 ${platform} 实时画面流驱动`);
      error.code = 'LIVE_ATTACH_DRIVER_MISSING';
      throw error;
    }
    if (activeSession && activeSession.boardId !== boardId) {
      await detachActive();
    }
    const surface = normalizeBoardSurface(board, { viewport: options.viewport });
    const handle = await driver.attach({
      boardId,
      platform,
      bundleId: surface.bundleId,
      route: surface.route,
      liveAttach: surface.liveAttach,
      options,
    });
    activeSession = {
      boardId,
      platform,
      sessionId: handle?.sessionId ?? `${platform}:${boardId}`,
      streamUrl: handle?.streamUrl ?? null,
      attachedAt: Date.now(),
    };
    return activeSession;
  }

  /** @param {string} [boardId] */
  async function detachBoard(boardId) {
    if (!activeSession || (boardId && activeSession.boardId !== boardId)) return null;
    return detachActive();
  }

  return {
    registerLiveAttachDriver,
    getLiveAttachDriver,
    unregisterLiveAttachDriver,
    listLiveAttachDrivers,
    attachBoard,
    detachBoard,
    getActiveSession: () => (activeSession ? { ...activeSession } : null),
  };
}

const defaultDriverRegistry = createLiveAttachDriverRegistry();

export const registerLiveAttachDriver = defaultDriverRegistry.registerLiveAttachDriver;
export const getLiveAttachDriver = defaultDriverRegistry.getLiveAttachDriver;
export const unregisterLiveAttachDriver = defaultDriverRegistry.unregisterLiveAttachDriver;
/** @public */
export const listLiveAttachDrivers = defaultDriverRegistry.listLiveAttachDrivers;
