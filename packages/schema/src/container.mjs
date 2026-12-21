export const CONTAINER_MATCH_VALUES = Object.freeze(['all', 'explicit-app']);
export const FORBIDDEN_PROTOTYPE_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));

export function isForbiddenPrototypeKey(key) {
  return typeof key === 'string' && FORBIDDEN_PROTOTYPE_KEYS.has(key);
}

/**
 * 检查容器配置对象中是否包含原型污染键（__proto__ / constructor / prototype）
 * 或将原型键作为桥全局名 / 原生对象名 / 方法名 / webkitHandler 名写入。
 */
export function findContainerPrototypePollution(container, at = '') {
  const hits = [];
  const walk = (node, pointer) => {
    if (Array.isArray(node)) {
      node.forEach((item, index) => walk(item, `${pointer}/${index}`));
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const key of Object.keys(node)) {
      const childAt = `${pointer}/${key.replaceAll('~', '~0').replaceAll('/', '~1')}`;
      if (isForbiddenPrototypeKey(key)) {
        hits.push({ path: childAt, code: 'PROTOTYPE_POLLUTION_FORBIDDEN', message: `容器配置禁止使用原型链保留键：${key}` });
        continue;
      }
      walk(node[key], childAt);
    }
  };
  walk(container, at);
  const bridge = container?.bridge;
  if (bridge && typeof bridge === 'object' && !Array.isArray(bridge)) {
    const namedProps = [
      ['global', `${at}/bridge/global`, bridge.global],
      ['webkitHandler', `${at}/bridge/legacy/webkitHandler`, bridge.legacy?.webkitHandler],
      ['nativeObject', `${at}/bridge/legacy/nativeObject`, bridge.legacy?.nativeObject],
      ['nativeMethod', `${at}/bridge/legacy/nativeMethod`, bridge.legacy?.nativeMethod],
    ];
    for (const [label, pointer, val] of namedProps) {
      if (isForbiddenPrototypeKey(val)) {
        hits.push({ path: pointer, code: 'PROTOTYPE_POLLUTION_FORBIDDEN', message: `容器桥 ${label} 禁止使用原型链保留名：${val}` });
      }
    }
  }
  return hits;
}

export function isAppHost(host) {
  return host === 'app-ios' || host === 'app-android';
}

export function boardDeclaresAppContext(context) {
  if (!context || typeof context !== 'object' || Array.isArray(context)) return false;
  if (isAppHost(context.host)) return true;
  if (typeof context.clientType === 'string' && context.clientType.trim()) return true;
  if (typeof context.version === 'string' && context.version.trim()) return true;
  return false;
}

/**
 * 判定服务的容器配置是否对当前画板上下文生效。
 * 前后端（proxy containerPayload、board-snapshots、canvas isAdapterApp）统一复用此函数。
 */
export function containerMatchesContext(container, context) {
  if (!container || typeof container !== 'object' || Array.isArray(container)) return false;
  const kind = container.kind === 'app' ? 'app' : 'browser';
  if (kind === 'app' && context?.host === 'browser') return false;
  if (container.match === 'explicit-app') {
    return isAppHost(context?.host);
  }
  return true;
}

export function isAppContainerActive(container, context) {
  return Boolean(container?.kind === 'app' && containerMatchesContext(container, context));
}

/**
 * 合并项目级 canvas.json 的无凭证服务容器声明与本机 profile.json 服务配置。
 * 本机 profile.json 优先：若本机服务显式配置了 container 字段，则以本机为准覆盖项目级声明。
 */
export function mergeProfileServicesWithCanvas(profile, canvas) {
  if (!profile || typeof profile !== 'object' || !Array.isArray(profile.services) || !Array.isArray(canvas?.services) || !canvas.services.length) {
    return profile;
  }
  const projectContainers = new Map();
  for (const svc of canvas.services) {
    if (svc && typeof svc.id === 'string' && svc.container && typeof svc.container === 'object' && !Array.isArray(svc.container)) {
      projectContainers.set(svc.id, svc.container);
    }
  }
  if (!projectContainers.size) return profile;

  let changed = false;
  const services = profile.services.map(service => {
    if (!service || typeof service !== 'object') return service;
    if (Object.hasOwn(service, 'container') && service.container !== undefined) return service;
    const inherited = projectContainers.get(service.id);
    if (!inherited) return service;
    changed = true;
    return { ...service, container: inherited };
  });
  return changed ? { ...profile, services } : profile;
}
