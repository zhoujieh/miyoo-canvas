export const CONTAINER_MATCH_VALUES = Object.freeze(['all', 'explicit-app']);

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
