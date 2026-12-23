export const CONTAINER_MATCH_VALUES = Object.freeze(['all', 'explicit-app']);
export const FORBIDDEN_PROTOTYPE_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']));
export const BUILTIN_CONTAINER_TEMPLATE_VARS = Object.freeze(new Set(['top', 'right', 'bottom', 'left']));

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

/**
 * 按画板设备预设或几何信息推断 App 容器客户端类型（ios / android）。
 * PC 桌面设备返回 undefined，不强行注入 App 参数。
 */
export function inferClientTypeFromDevice(device) {
  if (!device) return undefined;
  if (typeof device === 'string') {
    const id = device.trim().toLowerCase();
    if (!id) return undefined;
    if (id === 'desktop' || id.startsWith('desktop-') || id === 'pc') return undefined;
    if (id.startsWith('iphone-') || id === 'iphone' || id.startsWith('ipad-') || id === 'ipad') return 'ios';
    if (id.startsWith('pixel-') || id === 'pixel' || id.startsWith('galaxy-') || id === 'galaxy') return 'android';
    if (id === 'phone' || id === 'phone-small' || id === 'phone-compact' || id === 'tablet') return 'ios';
    return undefined;
  }
  if (typeof device !== 'object') return undefined;
  if (device.isPc === true || device.kind === 'pc' || device.category === 'pc') return undefined;
  if (typeof device.presetId === 'string' && device.presetId.trim()) {
    const byPreset = inferClientTypeFromDevice(device.presetId);
    if (byPreset) return byPreset;
  }
  if (device.kind === 'phone' || device.kind === 'tablet' || device.category === 'mobile' || device.category === 'tablet') {
    return 'ios';
  }
  return undefined;
}

/**
 * 解析 App 容器生效的 clientType（服务端首帧与画布运行态切机型唯一真相源）。
 * 优先级：画板显式 context.clientType > 画板 context.host（app-ios/app-android）
 *       > 服务默认 container.defaults.clientType > 画板设备机型自动推断。
 * 浏览器模式（host: "browser"）与 PC 桌面画板返回 undefined。
 */
export function resolveContainerClientType(container, context, device) {
  if (!isAppContainerActive(container, context)) return undefined;
  if (device && typeof device === 'object' && (device.isPc === true || device.kind === 'pc' || device.category === 'pc')) {
    return undefined;
  }
  if (typeof device === 'string') {
    const id = device.trim().toLowerCase();
    if (id === 'desktop' || id.startsWith('desktop-') || id === 'pc') return undefined;
  }
  if (typeof context?.clientType === 'string' && context.clientType.trim()) {
    return context.clientType.trim();
  }
  if (context?.host === 'app-ios') return 'ios';
  if (context?.host === 'app-android') return 'android';
  const defaultClientType = typeof container?.defaults?.clientType === 'string' && container.defaults.clientType.trim()
    ? container.defaults.clientType.trim()
    : (typeof container?.clientType === 'string' && container.clientType.trim() ? container.clientType.trim() : '');
  if (defaultClientType) return defaultClientType;
  return inferClientTypeFromDevice(device);
}

/**
 * 收集容器模板配置（query / storage / bridge.handlers.*.methods.*.response）中引用的 `${varName}` 变量名。
 */
export function collectContainerTemplateVars(container) {
  const vars = new Set();
  if (!container || typeof container !== 'object' || Array.isArray(container)) return vars;
  const scan = value => {
    if (typeof value === 'string') {
      for (const match of value.matchAll(/\$\{(\w+)\}/g)) {
        vars.add(match[1]);
      }
      return;
    }
    if (Array.isArray(value)) {
      for (const item of value) scan(item);
      return;
    }
    if (value && typeof value === 'object') {
      for (const item of Object.values(value)) scan(item);
    }
  };
  if (container.query && typeof container.query === 'object') scan(container.query);
  if (container.storage && typeof container.storage === 'object') scan(container.storage);
  const handlers = container.bridge?.handlers;
  if (handlers && typeof handlers === 'object' && !Array.isArray(handlers)) {
    for (const handler of Object.values(handlers)) {
      const methods = handler?.methods;
      if (!methods || typeof methods !== 'object' || Array.isArray(methods)) continue;
      for (const spec of Object.values(methods)) {
        if (spec && typeof spec === 'object' && spec.response !== undefined) {
          scan(spec.response);
        }
      }
    }
  }
  return vars;
}

/**
 * 检查 App 容器模板引用的变量是否在 container.defaults 与生效画板 context 中均缺失。
 * 内置安全区变量（top/right/bottom/left）与可由机型自动推断的 clientType 不误报。
 * 返回 [{ name, missingBoardIds }] 列表。
 */
export function findMissingContainerTemplateVars(container, activeBoards = []) {
  if (!container || typeof container !== 'object' || Array.isArray(container) || container.kind !== 'app') {
    return [];
  }
  const referenced = collectContainerTemplateVars(container);
  if (!referenced.size) return [];
  const defaults = container.defaults && typeof container.defaults === 'object' ? container.defaults : {};
  const boards = Array.isArray(activeBoards) ? activeBoards : [];
  const missing = [];
  for (const name of referenced) {
    if (BUILTIN_CONTAINER_TEMPLATE_VARS.has(name)) continue;
    const defaultVal = defaults[name];
    if (typeof defaultVal === 'string' && defaultVal.trim()) continue;
    if (name === 'clientType') {
      if (!boards.length) continue;
      const missingBoardIds = boards
        .filter(item => !resolveContainerClientType(container, item?.context, item?.device))
        .map(item => item?.id)
        .filter(Boolean);
      if (missingBoardIds.length) missing.push({ name, missingBoardIds });
      continue;
    }
    if (!boards.length) {
      missing.push({ name, missingBoardIds: [] });
      continue;
    }
    const missingBoardIds = boards
      .filter(item => !(typeof item?.context?.[name] === 'string' && item.context[name].trim()))
      .map(item => item?.id)
      .filter(Boolean);
    if (missingBoardIds.length) {
      missing.push({ name, missingBoardIds });
    }
  }
  return missing;
}

/**
 * 校验项目与本机服务中所有生效 App 容器的缺省模板变量，返回 warning 诊断列表。
 */
export function diagnoseMissingContainerTemplateVars(canvas, profile, overrides, { deviceGeometry, resolveBoardDefaults, applyOverrides }) {
  const warnings = [];
  const effectiveCanvas = canvas && overrides ? applyOverrides(canvas, overrides) : canvas;
  const containerEntries = new Map();
  for (const [index, service] of (canvas?.services ?? []).entries()) {
    if (service?.id && service.container && typeof service.container === 'object' && !Array.isArray(service.container)) {
      containerEntries.set(service.id, { container: service.container, path: '/canvas.json/services/' + index + '/container' });
    }
  }
  for (const [index, service] of (profile?.services ?? []).entries()) {
    if (service?.id && Object.hasOwn(service, 'container') && service.container !== undefined) {
      if (service.container && typeof service.container === 'object' && !Array.isArray(service.container)) {
        containerEntries.set(service.id, { container: service.container, path: '/profile.json/services/' + index + '/container' });
      } else {
        containerEntries.delete(service.id);
      }
    }
  }
  for (const [serviceId, { container, path: containerPath }] of containerEntries.entries()) {
    if (container.kind !== 'app') continue;
    const activeBoards = [];
    for (const scene of effectiveCanvas?.scenes ?? []) {
      if (scene?.source?.kind !== 'url' || scene.source.service !== serviceId) continue;
      if (!isAppContainerActive(container, scene.context)) continue;
      const geom = deviceGeometry(scene, null, resolveBoardDefaults(scene, effectiveCanvas), profile?.devices);
      if (geom.isPc) continue;
      activeBoards.push({ id: scene.id, context: scene.context, device: geom });
    }
    const missingVars = findMissingContainerTemplateVars(container, activeBoards);
    if (!missingVars.length) continue;
    const varsText = missingVars.map(item => '${' + item.name + '}').join('、');
    const affectedIds = [...new Set(missingVars.flatMap(item => item.missingBoardIds))];
    const sample = affectedIds.length
      ? (affectedIds.length <= 3 ? affectedIds.join('、') : affectedIds.slice(0, 3).join('、') + ` 等 ${affectedIds.length} 个画板`)
      : '';
    const message = sample
      ? `服务「${serviceId}」的 App 容器模板引用了 ${varsText}，但未配置 container.defaults 且画板（${sample}）未在 context 中提供值，请在 container.defaults 或画板 context 中补齐`
      : `服务「${serviceId}」的 App 容器模板引用了 ${varsText}，但未配置 container.defaults，请在 container.defaults 或画板 context 中补齐`;
    warnings.push({ path: containerPath + '/defaults', code: 'CONTAINER_TEMPLATE_VAR_MISSING', message });
  }
  return warnings;
}
