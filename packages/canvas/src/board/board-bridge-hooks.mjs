// @ts-check
import { createContext, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';
import { createBackBoundaryHub } from './back-boundary.mjs';
import { createOpenNativeHub } from './native-live-model.mjs';
import { createBoardSnapshotController } from './snapshot-controller.mjs';
import {
  clearExitingLayer, createStackState, markStackUnloaded, MAX_STACK_DEPTH,
  popStackLayer, pushStackLayer, switchStackTab, syncStackConfig,
} from './app-stack.mjs';
import { createBoardAnchorCache } from '../canvas/canvas-anchor-store.mjs';
import { defaultShellSnapshot } from './board-bridge-connect.mjs';

/**
 * @typedef {import('./board-bridge-connect.mjs').BridgeFrameController} BridgeFrameController
 */

export const PageRecovery = createContext(null);

const noopSubscribe = () => () => {};

function toStackSnapshot(/** @type {any} */ stack) {
  if (!stack) return null;
  const activeLayer = stack.layers[stack.layers.length - 1] ?? null;
  return {
    ...stack,
    depth: stack.layers.length,
    maxDepth: MAX_STACK_DEPTH,
    activeLayerId: activeLayer?.id ?? null,
    activeLayerIndex: Math.max(0, stack.layers.length - 1),
  };
}

/**
 * @param {{
 *   frames: Map<string, BridgeFrameController>,
 *   layerFrames: Map<string, Map<string, BridgeFrameController>>,
 *   stacks: Map<string, any>,
 *   exitTimers: Map<string, any>,
 *   snapshotFor: (stack: any) => any,
 *   clearExitTimer: (id: string) => void,
 *   changed: () => void,
 * }} ctx
 */
function createBoardStackActions(ctx) {
  const { frames, layerFrames, stacks, exitTimers, snapshotFor, clearExitTimer, changed } = ctx;
  const stackApi = {
    peekOrInitStack(/** @type {string} */ id, /** @type {any} */ baseUrl, /** @type {any} */ tabBar, /** @type {any} */ stackActive) {
      let current = stacks.get(id);
      if (!current) {
        current = createStackState(baseUrl, tabBar, { stackActive });
        stacks.set(id, current);
      }
      return snapshotFor(current);
    },
    syncStack(/** @type {string} */ id, /** @type {any} */ baseUrl, /** @type {any} */ tabBar, /** @type {any} */ stackActive) {
      const prev = stacks.get(id);
      const next = prev ? syncStackConfig(prev, { baseUrl, tabBar, stackActive }) : createStackState(baseUrl, tabBar, { stackActive });
      if (next !== prev) {
        if (prev && next.layers.length === 1 && prev.baseUrl !== next.baseUrl) clearExitTimer(id);
        stacks.set(id, next);
        changed();
      }
      return snapshotFor(next);
    },
    getStack: (/** @type {string} */ id) => snapshotFor(stacks.get(id)),
    pushPage(/** @type {string} */ id, /** @type {any} */ payload) {
      const prev = stacks.get(id);
      if (!prev) return { pushed: false };
      const next = pushStackLayer(prev, payload);
      if (next === prev) return { pushed: false, depth: prev.layers.length };
      if (next.layers.length > prev.layers.length) clearExitTimer(id);
      stacks.set(id, next);
      changed();
      return { pushed: next.layers.length > prev.layers.length, depth: next.layers.length };
    },
    popPage(/** @type {string} */ id) {
      const prev = stacks.get(id);
      if (!prev || prev.layers.length <= 1) return false;
      const next = popStackLayer(prev);
      if (next === prev) return false;
      stacks.set(id, next);
      const topLayerId = next.layers[next.layers.length - 1]?.id;
      const nextFrame = topLayerId ? layerFrames.get(id)?.get(topLayerId) : undefined;
      if (nextFrame) frames.set(id, nextFrame);
      else frames.delete(id);
      clearExitTimer(id);
      const reduced = typeof window !== 'undefined' && window.matchMedia?.('(prefers-reduced-motion: reduce)')?.matches;
      exitTimers.set(id, setTimeout(() => stackApi.clearExit(id), reduced ? 16 : 360));
      changed();
      return true;
    },
    // 统一的「返回」：画板右键菜单、App 标题栏返回键、桥的 back / close 都走这一处——先消费当前页自己的历史，用尽后弹栈。
    back(/** @type {string} */ id) {
      const frame = frames.get(id);
      const stack = stacks.get(id);
      // 实际回收重建的同层详情没有原浏览历史，先退到该层入口，再按原栈处理。
      if (frame?.resumedRoute && !frame.canGoBack) { frame.returnToEntry(); return true; }
      if (stack && stack.layers.length > 1 && !frame?.ready) return stackApi.popPage(id);
      if (frame?.ready) { void disposeQuietly(frame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'back' })); return true; }
      return false;
    },
    forward(/** @type {string} */ id) {
      const frame = frames.get(id);
      if (frame?.ready) { void disposeQuietly(frame.request(BRIDGE_COMMANDS.NAVIGATE, { action: 'forward' })); return true; }
      return false;
    },
    selectTab(/** @type {string} */ id, /** @type {any} */ item, /** @type {any} */ source) {
      const prev = stacks.get(id);
      if (!prev) return;
      const next = switchStackTab(prev, item, source);
      if (next !== prev) {
        clearExitTimer(id);
        stacks.set(id, next);
        changed();
      }
    },
    markStackUnloaded(/** @type {string} */ id) {
      const prev = stacks.get(id);
      if (!prev) return;
      const next = markStackUnloaded(prev);
      if (next !== prev) {
        clearExitTimer(id);
        stacks.set(id, next);
        changed();
      }
    },
    clearExit(/** @type {string} */ id) {
      clearExitTimer(id);
      const prev = stacks.get(id);
      const next = clearExitingLayer(prev);
      if (next && next !== prev) {
        stacks.set(id, next);
        changed();
      }
    },
    clearStack(/** @type {string} */ id) {
      clearExitTimer(id);
      if (stacks.delete(id)) changed();
    },
  };
  return stackApi;
}

export function useBoardBridges(/** @type {any} */ { isPublicReview = false } = {}) {
  const isPublicReviewRef = useRef(isPublicReview);
  isPublicReviewRef.current = isPublicReview;
  const [bridges] = useState(() => {
    /** @type {Map<string, BridgeFrameController>} */
    const frames = new Map();
    /** @type {Map<string, Map<string, BridgeFrameController>>} */
    const layerFrames = new Map();
    const stacks = new Map();
    const stackSnapshots = new WeakMap();
    const exitTimers = new Map();
    const listeners = new Set();
    const backBoundary = createBackBoundaryHub();
    const openNative = createOpenNativeHub();
    let version = 0;
    const changed = () => {
      version += 1;
      for (const listener of listeners) listener();
    };
    const snapshotCtrl = createBoardSnapshotController({ isPublicReviewRef, changed });
    const anchorCache = createBoardAnchorCache();
    const clearExitTimer = (/** @type {string} */ id) => {
      const timer = exitTimers.get(id);
      if (timer) {
        clearTimeout(timer);
        exitTimers.delete(id);
      }
    };
    const snapshotFor = (/** @type {any} */ stack) => {
      if (!stack) return null;
      let snap = stackSnapshots.get(stack);
      if (!snap) {
        snap = toStackSnapshot(stack);
        stackSnapshots.set(stack, snap);
      }
      return snap;
    };
    const stackActions = createBoardStackActions({
      frames,
      layerFrames,
      stacks,
      exitTimers,
      snapshotFor,
      clearExitTimer,
      changed,
    });
    const api = {
      get: (/** @type {string} */ id) => frames.get(id),
      entries: () => frames.entries(),
      getLayer: (/** @type {string} */ id, /** @type {string} */ layerId) => layerFrames.get(id)?.get(layerId),
      version: () => version,
      subscribe(/** @type {any} */ listener) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      // 页面在层内无历史可退且处于首层时发出的边界事件（原生返回已被桥拦截，画布保持不动）。
      onBackBoundary: backBoundary.subscribe,
      emitBackBoundary: backBoundary.emit,
      onOpenNative: openNative.subscribe,
      emitOpenNative: openNative.emit,
      mount(/** @type {string} */ id, /** @type {BridgeFrameController} */ frame) {
        frames.set(id, frame);
        changed();
        return () => {
          if (frames.get(id) === frame) {
            frames.delete(id);
            changed();
          }
        };
      },
      mountLayer(/** @type {string} */ id, /** @type {string} */ layerId, /** @type {boolean} */ isTop, /** @type {BridgeFrameController} */ frame) {
        let boardLayers = layerFrames.get(id);
        if (!boardLayers) {
          boardLayers = new Map();
          layerFrames.set(id, boardLayers);
        }
        boardLayers.set(layerId, frame);
        if (isTop) frames.set(id, frame);
        else if (frames.get(id) === frame) frames.delete(id);
        changed();
        return () => {
          const current = layerFrames.get(id);
          if (current?.get(layerId) === frame) {
            current.delete(layerId);
            if (!current.size) layerFrames.delete(id);
          }
          if (frames.get(id) === frame) frames.delete(id);
          changed();
        };
      },
      ...stackActions,
      ...snapshotCtrl,
      ...anchorCache,
      get isPublicReview() { return Boolean(isPublicReviewRef.current); },
      changed,
    };
    return api;
  });
  useEffect(() => () => bridges.clearSnapshots(), [bridges]);
  return bridges;
}

function useExternal(/** @type {any} */ subscribe, /** @type {any} */ getSnapshot) {
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useAppStackState(/** @type {any} */ bridges, /** @type {any} */ id) {
  return useExternal(bridges?.subscribe ?? noopSubscribe, () => bridges?.getStack?.(id) ?? null);
}

export function useBridgeUpdates(/** @type {any} */ bridges) {
  useExternal(bridges.subscribe, bridges.version);
}

export function useBridgeDocument(/** @type {any} */ bridges, /** @type {any} */ id) {
  return useExternal(bridges.subscribe, () => bridges.get(id)?.documentKey);
}

export function useBridgeShell(/** @type {any} */ bridges, /** @type {any} */ id) {
  return useExternal(bridges.subscribe, () => bridges.get(id)?.shellState ?? defaultShellSnapshot);
}

export function useBridgeViewportFit(/** @type {any} */ bridges, /** @type {any} */ id) {
  return useExternal(bridges?.subscribe ?? noopSubscribe, () => bridges?.get?.(id)?.viewportFit ?? null);
}

/**
 * Subscribe an inspection callback across all currently mounted ready frames
 * and automatically attach/detach as frames mount or unmount.
 */
export function subscribeAllBridgeInspections(/** @type {any} */ bridges, /** @type {any} */ listener) {
  const subscriptions = new Map();
  const sync = () => {
    const liveFrames = new Set();
    for (const [boardId, frame] of bridges.entries()) {
      if (!frame?.documentKey) continue;
      liveFrames.add(frame);
      if (subscriptions.has(frame)) continue;
      subscriptions.set(frame, frame.subscribeInspection((/** @type {any} */ message) => listener(boardId, frame, message)));
    }
    for (const [frame, unsub] of subscriptions) {
      if (!liveFrames.has(frame)) {
        unsub();
        subscriptions.delete(frame);
      }
    }
  };
  sync();
  const stopBridges = bridges.subscribe(sync);
  return () => {
    stopBridges();
    for (const unsub of subscriptions.values()) unsub();
    subscriptions.clear();
  };
}

const linkAnchorChannels = new WeakMap();
function linkChannel(/** @type {any} */ bridges) {
  let entry = linkAnchorChannels.get(bridges);
  if (!entry) {
    entry = { version: 0, listeners: new Set() };
    linkAnchorChannels.set(bridges, entry);
  }
  return entry;
}

export function notifyLinkAnchors(/** @type {any} */ bridges) {
  const entry = linkChannel(bridges);
  entry.version += 1;
  for (const listener of entry.listeners) listener();
}

export function useLinkAnchorUpdates(/** @type {any} */ bridges) {
  return useSyncExternalStore((/** @type {any} */ listener) => {
    const entry = linkChannel(bridges);
    entry.listeners.add(listener);
    const unsubBridge = bridges.subscribe(listener);
    return () => {
      entry.listeners.delete(listener);
      unsubBridge();
    };
  }, () => bridges.version() + ':' + linkChannel(bridges).version);
}
