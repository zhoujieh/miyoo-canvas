// @ts-check
import { useRef, useSyncExternalStore } from 'react';

/**
 * 浅比较两个值是否等价（原始值走 Object.is，普通对象逐键 Object.is）。
 * @param {unknown} a
 * @param {unknown} b
 * @returns {boolean}
 */
export function shallowEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (typeof a !== 'object' || a === null || typeof b !== 'object' || b === null) {
    return false;
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  const objA = /** @type {Record<string, unknown>} */ (a);
  const objB = /** @type {Record<string, unknown>} */ (b);
  for (const key of keysA) {
    if (!Object.prototype.hasOwnProperty.call(objB, key) || !Object.is(objA[key], objB[key])) {
      return false;
    }
  }
  return true;
}

/**
 * @template T
 * @typedef {object} ExternalStore
 * @property {() => T} getState
 * @property {(partial: Partial<T> | T | ((prev: T) => Partial<T> | T | undefined), replace?: boolean) => void} setState
 * @property {(listener: () => void) => () => void} subscribe
 * @property {(nextState?: T) => void} reset
 */

/**
 * 零依赖外部状态容器：支持局部合并、浅比较去重通知与跨 scope 独立实例化。
 * @template T
 * @param {T | (() => T)} initialState
 * @returns {ExternalStore<T>}
 */
export function createStore(initialState) {
  const createInitial = typeof initialState === 'function'
    ? /** @type {() => T} */ (initialState)
    : () => initialState;
  let state = createInitial();
  /** @type {Set<() => void>} */
  const listeners = new Set();

  const notify = () => {
    for (const listener of [...listeners]) listener();
  };

  return {
    getState() {
      return state;
    },
    setState(partial, replace = false) {
      const nextPartial = typeof partial === 'function'
        ? /** @type {(prev: T) => Partial<T> | T | undefined} */ (partial)(state)
        : partial;
      if (nextPartial === undefined || Object.is(nextPartial, state)) return;
      const nextState = (replace
        || nextPartial === null
        || typeof nextPartial !== 'object'
        || state === null
        || typeof state !== 'object')
        ? /** @type {T} */ (nextPartial)
        : /** @type {T} */ ({ ...state, ...nextPartial });
      if (Object.is(nextState, state) || (!replace && shallowEqual(state, nextState))) return;
      state = nextState;
      notify();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    reset(nextState) {
      const resolved = arguments.length > 0 ? /** @type {T} */ (nextState) : createInitial();
      if (Object.is(resolved, state) || shallowEqual(state, resolved)) return;
      state = resolved;
      notify();
    },
  };
}

/**
 * 基于 React 19 `useSyncExternalStore` + `shallowEqual` 的细粒度状态订阅 Hook。
 * @template T
 * @template S
 * @param {ExternalStore<T>} store
 * @param {(state: T) => S} selector
 * @param {(a: S, b: S) => boolean} [equalityFn]
 * @returns {S}
 */
export function useStoreSelector(store, selector, equalityFn = shallowEqual) {
  /** @type {import('react').MutableRefObject<{ hasValue: boolean, value: S }>} */
  const cacheRef = useRef({ hasValue: false, value: /** @type {S} */ (undefined) });
  const getSnapshot = () => {
    const next = selector(store.getState());
    if (cacheRef.current.hasValue && equalityFn(cacheRef.current.value, next)) {
      return cacheRef.current.value;
    }
    cacheRef.current = { hasValue: true, value: next };
    return next;
  };
  return useSyncExternalStore(store.subscribe, getSnapshot, getSnapshot);
}
