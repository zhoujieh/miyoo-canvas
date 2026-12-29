// @ts-check
import { BRIDGE_COMMANDS } from '@miyoo/schema/bridge-messages';
import { disposeQuietly } from '@miyoo/schema/errors';

// 仅使用已绑定的页面桥实际报告的地址。恢复记录留在场景内存中，不进入存储、快照参数或日志。
export function trustedRoute(/** @type {any} */ source, /** @type {any} */ state) {
  if (!source?.bridgeOrigin || !state || state.sandboxed || state.loadFailed) return null;
  const { route, url } = state;
  if (typeof route !== 'string' || route.length > 2048 || !/^\/(?!\/)/.test(route)) return null;
  try {
    const decoded = decodeURIComponent(route);
    if (/^\/\/|[\\\x00-\x1f\x7f]|^\/(?:__miyoo|api)(?:[/?#]|$)/i.test(decoded) ||
        /[?&#;](?:[^=&#;]*?(?:token|password|passwd|secret|credential|session|signature|auth|api[_-]?key)|code|key|ticket|__miyoo[^=&#;]*)=/i.test(decoded)) return null;
    const target = new URL(route, source.bridgeOrigin);
    if (target.origin !== source.bridgeOrigin || target.username || target.password ||
        target.href !== url || target.pathname + target.search + target.hash !== route) return null;
    return target.href;
  } catch {
    return null;
  }
}

export function rememberPage(/** @type {any} */ source, /** @type {any} */ entry, /** @type {any} */ state, /** @type {any} */ previous) {
  const href = trustedRoute(source, state);
  if (!href) return { entry };
  // 容器会在首脚本前补充查询参数，入口身份以该层首次握手后的真实地址为准。
  const initial = previous?.entry === entry && previous.initial ? previous.initial : href;
  return { entry, initial, href, route: state.route, x: state.scrollX, y: state.scrollY };
}

export function resumePage(/** @type {any} */ record, /** @type {any} */ entry) {
  return record?.entry === entry && record.href && record.href !== record.initial ? record : null;
}

export function matchesSnapshot(/** @type {any} */ source, /** @type {any} */ entry, /** @type {any} */ record) {
  // 快照服务只接收登记的画板 ID，不接受任意路由。入口图不能代表同层详情。
  if (entry !== source.url || (source.container && !source.bridgeOrigin)) return false;
  if (!record) return true;
  if (record.entry !== entry || !record.href) return false;
  if (record.href === entry) return true;
  if (source.container?.kind !== 'app' || record.href !== record.initial) return false;
  const actual = new URL(record.href), base = new URL(entry);
  for (const name of ['client_type', 'version', source.container.fullscreenParam]) {
    if (name && !base.searchParams.has(name)) actual.searchParams.delete(name);
  }
  return actual.origin === base.origin && actual.pathname === base.pathname && actual.hash === base.hash &&
    actual.searchParams.toString() === base.searchParams.toString();
}

// 一个画板可依次重建多层，甚至多层同址。只消费每个新 iframe 的首次可信状态。
// 原实例弹回栈顶、显式刷新和后续滚动都不能重新触发旧坐标。
export function createLayerRecovery() {
  const pages = new Map();
  const seen = new WeakSet();
  function observe(/** @type {any} */ bridges, /** @type {any} */ id, /** @type {any} */ source) {
    const stack = bridges.getStack(id);
    const layer = stack?.activeLayerId;
    const frame = bridges.get(id);
    if (!frame?.state || (layer && bridges.getLayer(id, layer) !== frame)) return;
    if (stack) {
      for (const key of pages.keys()) if (!stack.layers.some((/** @type {any} */ item) => item.id === key)) pages.delete(key);
    }
    const entry = stack?.layers.at(-1)?.url ?? source.url;
    const prior = pages.get(layer);
    const page = rememberPage(source, entry, frame.state, prior);
    pages.set(layer, page);
    if (seen.has(frame)) return;
    seen.add(frame);
    if (!prior?.href || prior.entry !== entry || prior.href !== page.href) return;
    frame.recoveredDocument = frame.documentKey;
    if (page.x || page.y || !(prior.x || prior.y)) return;
    void disposeQuietly(frame.request(BRIDGE_COMMANDS.SCROLL_TO, { x: prior.x, y: prior.y, restoreRoute: page.route }));
  }
  return { pages, observe };
}
