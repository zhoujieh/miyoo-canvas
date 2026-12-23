import { isForbiddenPrototypeKey } from '@miyoo/schema/container';

/**
 * 同步 App 容器旧通道桥接（iOS webkitHandler / Android nativeObject）。
 * 支持首帧挂载与运行态切换设备机型（ios <-> android）时自动卸载旧通道并挂载新通道。
 */
export function createLegacyBridgeSync({ isAppContainer, container, getClientType, runNativeAction, traceNative }) {
  let mountedIos = false;
  let mountedAndroid = false;
  let hadWebkitBeforeMount = false;
  let hadNativeObjBeforeMount = false;

  return function syncLegacyBridge() {
    if (!isAppContainer) return;
    const config = container?.bridge;
    const legacy = config && typeof config === 'object' && config.legacy && typeof config.legacy === 'object' ? config.legacy : null;
    if (!legacy) return;
    const clientType = getClientType();
    const target = clientType === 'ios' ? 'ios' : (clientType === 'android' ? 'android' : null);
    if ((target === 'ios' && mountedIos) || (target === 'android' && mountedAndroid) || (!target && !mountedIos && !mountedAndroid)) {
      return;
    }
    const dispatch = (type, data) => {
      const key = String(type);
      const spec = legacy.calls && Object.hasOwn(legacy.calls, key) ? legacy.calls[key] : null;
      if (spec) { runNativeAction(spec, data); traceNative('legacy', key + (spec.label ? ' ' + spec.label : ''), true); }
      else traceNative('legacy', key, false);
    };
    try {
      if (mountedIos && target !== 'ios' && legacy.webkitHandler && !isForbiddenPrototypeKey(legacy.webkitHandler)) {
        if (window.webkit?.messageHandlers && Object.hasOwn(window.webkit.messageHandlers, legacy.webkitHandler)) {
          const restHandlers = { ...window.webkit.messageHandlers };
          delete restHandlers[legacy.webkitHandler];
          if (!hadWebkitBeforeMount && Object.keys(restHandlers).length === 0) {
            try { delete window.webkit; } catch { Object.defineProperty(window, 'webkit', { configurable: true, value: undefined }); }
          } else {
            Object.defineProperty(window, 'webkit', { configurable: true, value: { ...window.webkit, messageHandlers: restHandlers } });
          }
        }
        mountedIos = false;
      }
      if (mountedAndroid && target !== 'android' && legacy.nativeObject && legacy.nativeMethod && !isForbiddenPrototypeKey(legacy.nativeObject) && !isForbiddenPrototypeKey(legacy.nativeMethod)) {
        if (window[legacy.nativeObject] && typeof window[legacy.nativeObject] === 'object') {
          const restObj = { ...window[legacy.nativeObject] };
          delete restObj[legacy.nativeMethod];
          if (!hadNativeObjBeforeMount && Object.keys(restObj).length === 0) {
            try { delete window[legacy.nativeObject]; } catch { window[legacy.nativeObject] = undefined; }
          } else {
            window[legacy.nativeObject] = restObj;
          }
        }
        mountedAndroid = false;
      }
      if (target === 'ios' && !mountedIos && legacy.webkitHandler && !isForbiddenPrototypeKey(legacy.webkitHandler)) {
        hadWebkitBeforeMount = Object.hasOwn(window, 'webkit') && window.webkit !== undefined;
        const handlers = { ...(window.webkit?.messageHandlers ?? {}), [legacy.webkitHandler]: { postMessage: message => dispatch(message?.type, message?.shareData) } };
        Object.defineProperty(window, 'webkit', { configurable: true, value: { ...(window.webkit ?? {}), messageHandlers: handlers } });
        mountedIos = true;
      } else if (
        target === 'android' &&
        !mountedAndroid &&
        legacy.nativeObject && legacy.nativeMethod &&
        !isForbiddenPrototypeKey(legacy.nativeObject) && !isForbiddenPrototypeKey(legacy.nativeMethod)
      ) {
        hadNativeObjBeforeMount = Object.hasOwn(window, legacy.nativeObject) && window[legacy.nativeObject] !== undefined;
        window[legacy.nativeObject] = { ...(window[legacy.nativeObject] ?? {}), [legacy.nativeMethod]: (type, data) => dispatch(type, data) };
        mountedAndroid = true;
      }
    } catch { /* 运行环境不允许时跳过。 */ }
  };
}
