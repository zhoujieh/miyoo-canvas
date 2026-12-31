// @ts-check
import { formatErrorMessage } from '@miyoo/schema/errors';

/**
 * @typedef {object} ServiceLifecycleSpec
 * @property {boolean} [lazy]
 * @property {(ctx: any) => any} create
 * @property {((svc: any, meta: any) => any) | null} [onProjectUnload]
 * @property {((svc: any, now: number) => any) | null} [onIdleTick]
 * @property {((svc: any) => any) | null} [dispose]
 */

/**
 * @typedef {object} DomainDefinition
 * @property {string} id
 * @property {Readonly<Record<string, Readonly<Required<ServiceLifecycleSpec>>>>} serverServices
 * @property {Readonly<Record<string, Readonly<Required<ServiceLifecycleSpec>>>>} projectServices
 * @property {((ctx: any) => Record<string, any>) | Record<string, any> | null} projectRoutes
 */

/**
 * @param {string} domainId
 * @param {string} name
 * @param {ServiceLifecycleSpec | ((ctx: any) => any)} raw
 * @returns {Readonly<Required<ServiceLifecycleSpec>>}
 */
function normalizeServiceSpec(domainId, name, raw) {
  if (typeof raw === 'function') {
    return Object.freeze({ lazy: true, create: raw, onProjectUnload: null, onIdleTick: null, dispose: null });
  }
  if (!raw || typeof raw !== 'object' || typeof raw.create !== 'function') {
    throw new TypeError(`领域 "${domainId}" 的服务 "${name}" 必须提供 create(ctx) 工厂函数`);
  }
  return Object.freeze({
    lazy: raw.lazy !== false,
    create: raw.create,
    onProjectUnload: typeof raw.onProjectUnload === 'function' ? raw.onProjectUnload : null,
    onIdleTick: typeof raw.onIdleTick === 'function' ? raw.onIdleTick : null,
    dispose: typeof raw.dispose === 'function' ? raw.dispose : null,
  });
}

/**
 * @param {string} domainId
 * @param {Record<string, ServiceLifecycleSpec | ((ctx: any) => any)> | undefined} rawMap
 */
function normalizeServiceMap(domainId, rawMap) {
  /** @type {Record<string, Readonly<Required<ServiceLifecycleSpec>>>} */
  const out = {};
  for (const [name, spec] of Object.entries(rawMap ?? {})) {
    const trimmed = name.trim();
    if (!trimmed) throw new TypeError(`领域 "${domainId}" 包含空服务名`);
    out[trimmed] = normalizeServiceSpec(domainId, trimmed, spec);
  }
  return Object.freeze(out);
}

/**
 * 定义领域容器描述符（零三方 DI 框架）
 * @param {{
 *   id: string,
 *   serverServices?: Record<string, ServiceLifecycleSpec | ((ctx: any) => any)>,
 *   projectServices?: Record<string, ServiceLifecycleSpec | ((ctx: any) => any)>,
 *   projectRoutes?: ((ctx: any) => Record<string, any>) | Record<string, any> | null,
 * }} spec
 * @returns {DomainDefinition}
 */
export function defineDomain(spec) {
  const id = typeof spec?.id === 'string' ? spec.id.trim() : '';
  if (!id) throw new TypeError('defineDomain 缺少必填字符串字段 id');
  return Object.freeze({
    id,
    serverServices: normalizeServiceMap(id, spec.serverServices),
    projectServices: normalizeServiceMap(id, spec.projectServices),
    projectRoutes: spec.projectRoutes ?? null,
  });
}

/** @param {any} metaOrKey @returns {string} */
function resolveProjectKey(metaOrKey) {
  if (typeof metaOrKey === 'string' && metaOrKey.trim()) return metaOrKey.trim();
  if (metaOrKey && typeof metaOrKey === 'object') {
    if (typeof metaOrKey.projectDir === 'string' && metaOrKey.projectDir.trim()) return `dir:${metaOrKey.projectDir.trim()}`;
    if (typeof metaOrKey.slug === 'string' && metaOrKey.slug.trim()) return `slug:${metaOrKey.slug.trim()}`;
  }
  throw new TypeError('无法解析项目级服务作用域键（需提供 meta.projectDir 或 meta.slug）');
}

/**
 * @param {Array<{ level: number, run: () => any }>} tasks
 * @param {(scope: string, error: unknown) => void} reportError
 * @param {string} scopePrefix
 */
async function settleReverseByLevel(tasks, reportError, scopePrefix) {
  if (!tasks.length) return;
  const maxLevel = Math.max(...tasks.map(t => t.level));
  for (let lvl = maxLevel; lvl >= 0; lvl -= 1) {
    const group = tasks.filter(t => t.level === lvl).reverse();
    if (!group.length) continue;
    const settled = await Promise.allSettled(group.map(item => Promise.resolve().then(item.run)));
    for (const res of settled) {
      if (res.status === 'rejected') reportError(scopePrefix, res.reason);
    }
  }
}

/** @param {readonly DomainDefinition[]} domains */
function indexRegisteredDomains(domains) {
  /** @type {Map<string, { domainId: string, spec: Readonly<Required<ServiceLifecycleSpec>> }>} */
  const serverSpecs = new Map();
  /** @type {Map<string, { domainId: string, spec: Readonly<Required<ServiceLifecycleSpec>> }>} */
  const projectSpecs = new Map();
  /** @type {DomainDefinition[]} */
  const normalizedDomains = [];
  const seenDomains = new Set();

  for (const rawDomain of domains) {
    const domain = rawDomain?.serverServices && rawDomain?.projectServices ? rawDomain : defineDomain(rawDomain);
    if (seenDomains.has(domain.id)) throw new TypeError(`重复注册领域 "${domain.id}"`);
    seenDomains.add(domain.id);
    normalizedDomains.push(domain);
    for (const [name, spec] of Object.entries(domain.serverServices)) {
      if (serverSpecs.has(name)) throw new TypeError(`重复注册全局服务 "${name}"（领域 "${domain.id}"）`);
      serverSpecs.set(name, { domainId: domain.id, spec });
    }
    for (const [name, spec] of Object.entries(domain.projectServices)) {
      if (projectSpecs.has(name)) throw new TypeError(`重复注册项目级服务 "${name}"（领域 "${domain.id}"）`);
      projectSpecs.set(name, { domainId: domain.id, spec });
    }
  }
  return { serverSpecs, projectSpecs, normalizedDomains };
}

/** @param {Record<string, any>} state @param {string} name @returns {{ instance: any, level: number }} */
function activateServerServiceEntry(state, name) {
  if (state.isDisposed()) throw new Error(`领域服务容器已销毁，禁止访问服务 "${name}"`);
  const hit = state.serverActive.get(name);
  if (hit) return hit;
  const reg = state.serverSpecs.get(name);
  if (!reg) throw new Error(`未注册的全局领域服务: "${name}"`);
  if (state.serverResolving.has(name)) throw new Error(`检测到全局领域服务循环依赖: "${name}"`);
  state.serverResolving.add(name);
  let maxDepLevel = -1;
  try {
    const instance = reg.spec.create({
      ...state.baseContext,
      container: state.getContainer(),
      /** @param {string} depName */
      get(depName) {
        const dep = activateServerServiceEntry(state, depName);
        if (dep.level > maxDepLevel) maxDepLevel = dep.level;
        return dep.instance;
      },
    });
    const entry = { instance, level: maxDepLevel + 1 };
    state.serverActive.set(name, entry);
    state.serverOrder.push(name);
    return entry;
  } finally {
    state.serverResolving.delete(name);
  }
}

/** @param {Record<string, any>} state @param {any} metaOrKey @param {string} name */
function activateProjectServiceEntry(state, metaOrKey, name) {
  if (state.isDisposed()) throw new Error(`领域服务容器已销毁，禁止访问项目服务 "${name}"`);
  const key = resolveProjectKey(metaOrKey);
  const meta = typeof metaOrKey === 'object' && metaOrKey ? metaOrKey : { projectDir: key };
  let bucket = state.projectBuckets.get(key);
  if (!bucket) {
    bucket = { meta, active: new Map(), order: [], resolving: new Set() };
    state.projectBuckets.set(key, bucket);
  } else if (typeof metaOrKey === 'object' && metaOrKey) {
    bucket.meta = metaOrKey;
  }
  const hit = bucket.active.get(name);
  if (hit) return hit;
  const reg = state.projectSpecs.get(name);
  if (!reg) throw new Error(`未注册的项目级领域服务: "${name}"`);
  if (bucket.resolving.has(name)) throw new Error(`检测到项目级领域服务循环依赖: "${name}"`);
  bucket.resolving.add(name);
  let maxDepLevel = -1;
  try {
    const instance = reg.spec.create({
      ...state.baseContext,
      meta: bucket.meta,
      container: state.getContainer(),
      /** @param {string} serverSvc */
      get: serverSvc => activateServerServiceEntry(state, serverSvc).instance,
      /** @param {string} depProjSvc */
      getProjectService(depProjSvc) {
        const dep = activateProjectServiceEntry(state, metaOrKey, depProjSvc);
        if (dep.level > maxDepLevel) maxDepLevel = dep.level;
        return dep.instance;
      },
    });
    const entry = { instance, level: maxDepLevel + 1 };
    bucket.active.set(name, entry);
    bucket.order.push(name);
    return entry;
  } finally {
    bucket.resolving.delete(name);
  }
}

/** @param {Record<string, any>} state @param {string} key @param {any} [overrideMeta] */
async function unloadProjectBucket(state, key, overrideMeta = null) {
  const bucket = state.projectBuckets.get(key);
  if (!bucket) return;
  state.projectBuckets.delete(key);
  const meta = overrideMeta ?? bucket.meta;
  const tasks = bucket.order.map((/** @type {string} */ name) => {
    const entry = /** @type {{ instance: any, level: number }} */ (bucket.active.get(name));
    const spec = /** @type {{ spec: Readonly<Required<ServiceLifecycleSpec>> }} */ (state.projectSpecs.get(name)).spec;
    return {
      level: entry.level,
      run: async () => {
        try { if (spec.onProjectUnload) await spec.onProjectUnload(entry.instance, meta); }
        finally { if (spec.dispose) await spec.dispose(entry.instance); }
      },
    };
  });
  await settleReverseByLevel(tasks, state.reportError, `projectUnload(${key})`);
}

/** @param {Record<string, any>} state @param {number} now */
async function runContainerIdleTick(state, now) {
  /** @type {Promise<any>[]} */
  const jobs = [];
  for (const bucket of [...state.projectBuckets.values()].reverse()) {
    for (const name of [...bucket.order].reverse()) {
      const entry = bucket.active.get(name);
      const spec = state.projectSpecs.get(name)?.spec;
      if (entry && spec?.onIdleTick) jobs.push(Promise.resolve().then(() => spec.onIdleTick?.(entry.instance, now)));
    }
  }
  for (const name of [...state.serverOrder].reverse()) {
    const entry = state.serverActive.get(name);
    const spec = state.serverSpecs.get(name)?.spec;
    if (entry && spec?.onIdleTick) jobs.push(Promise.resolve().then(() => spec.onIdleTick?.(entry.instance, now)));
  }
  const settled = await Promise.allSettled(jobs);
  for (const res of settled) {
    if (res.status === 'rejected') state.reportError('idleTick', res.reason);
  }
}

/** @param {{ domains: readonly DomainDefinition[], baseContext: Record<string, any>, routeCtx: Record<string, any>, container: any }} opts */
function collectDomainProjectRoutes({ domains, baseContext, routeCtx, container }) {
  /** @type {Record<string, any>} */
  const merged = {};
  for (const d of domains) {
    if (!d.projectRoutes) continue;
    const map = typeof d.projectRoutes === 'function' ? d.projectRoutes({ ...baseContext, ...routeCtx, container }) : d.projectRoutes;
    for (const [routeId, handler] of Object.entries(map ?? {})) {
      if (Object.hasOwn(merged, routeId)) throw new TypeError(`项目路由 "${routeId}" 在多个领域重复声明`);
      merged[routeId] = handler;
    }
  }
  return merged;
}

/**
 * 创建统一领域服务生命周期容器（管理 create / onProjectUnload / onIdleTick / dispose）
 * @param {readonly DomainDefinition[]} domains
 * @param {Record<string, any>} [baseContext]
 */
export function createDomainServiceContainer(domains, baseContext = {}) {
  if (!Array.isArray(domains)) throw new TypeError('domains 必须为领域定义数组');
  const reportError = typeof baseContext?.onError === 'function'
    ? baseContext.onError
    : (/** @type {string} */ scope, /** @type {unknown} */ err) => {
        console.error(`[miyoo-domain] ${scope}: ${formatErrorMessage(err)}`);
      };

  const { serverSpecs, projectSpecs, normalizedDomains } = indexRegisteredDomains(domains);
  /** @type {Map<string, { instance: any, level: number }>} */
  const serverActive = new Map();
  /** @type {string[]} */
  const serverOrder = [];
  /** @type {Set<string>} */
  const serverResolving = new Set();
  /** @type {Map<string, { meta: any, active: Map<string, { instance: any, level: number }>, order: string[], resolving: Set<string> }>} */
  const projectBuckets = new Map();
  let disposed = false;
  /** @type {any} */
  let container;

  const state = {
    baseContext,
    reportError,
    serverSpecs,
    projectSpecs,
    serverActive,
    serverOrder,
    serverResolving,
    projectBuckets,
    isDisposed: () => disposed,
    getContainer: () => container,
  };

  container = {
    /** @param {string} name */
    get: name => activateServerServiceEntry(state, name).instance,
    /** @param {string} name */
    has: name => serverSpecs.has(name),
    /** @param {string} name */
    isActivated: name => serverActive.has(name),
    /**
     * 动态登记全局领域服务并纳入 `unloadProject` / `idleTick` / `dispose` 统一生命周期。
     * @param {string} name
     * @param {ServiceLifecycleSpec | ((ctx: Record<string, unknown>) => unknown)} rawSpec
     * @param {string} [domainId]
     */
    registerServerService(name, rawSpec, domainId = 'runtime') {
      if (disposed) throw new Error(`领域服务容器已销毁，禁止注册服务 "${name}"`);
      const trimmed = typeof name === 'string' ? name.trim() : '';
      if (!trimmed) throw new TypeError('registerServerService 缺少有效服务名');
      if (serverSpecs.has(trimmed)) return false;
      const spec = normalizeServiceSpec(domainId, trimmed, rawSpec);
      serverSpecs.set(trimmed, { domainId, spec });
      if (!spec.lazy) activateServerServiceEntry(state, trimmed);
      return true;
    },
    /** @param {any} metaOrKey @param {string} name */
    getProjectService: (metaOrKey, name) => activateProjectServiceEntry(state, metaOrKey, name).instance,
    /** @param {any} metaOrKey @param {string} name */
    isProjectServiceActivated(metaOrKey, name) {
      const bucket = projectBuckets.get(resolveProjectKey(metaOrKey));
      return Boolean(bucket?.active.has(name));
    },
    /** @param {any} metaOrKey */
    async unloadProject(metaOrKey) {
      const meta = typeof metaOrKey === 'object' && metaOrKey ? metaOrKey : { projectDir: String(metaOrKey ?? '') };
      const matchedKeys = new Set([resolveProjectKey(metaOrKey)]);
      for (const [k, b] of projectBuckets) {
        if ((meta.projectDir && b.meta?.projectDir === meta.projectDir) || (meta.slug && b.meta?.slug === meta.slug)) {
          matchedKeys.add(k);
        }
      }
      for (const k of matchedKeys) await unloadProjectBucket(state, k, meta);
      for (const name of [...serverOrder].reverse()) {
        const entry = serverActive.get(name);
        const spec = serverSpecs.get(name)?.spec;
        if (!entry || !spec?.onProjectUnload) continue;
        try { await spec.onProjectUnload(entry.instance, meta); }
        catch (err) { reportError(`serverOnProjectUnload(${name})`, err); }
      }
    },
    /** @param {number} [now] */
    async idleTick(now = Date.now()) {
      if (!disposed) await runContainerIdleTick(state, now);
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      for (const key of [...projectBuckets.keys()].reverse()) {
        await unloadProjectBucket(state, key);
      }
      const tasks = serverOrder.map(name => {
        const entry = /** @type {{ instance: any, level: number }} */ (serverActive.get(name));
        const spec = /** @type {{ spec: Readonly<Required<ServiceLifecycleSpec>> }} */ (serverSpecs.get(name)).spec;
        return {
          level: entry.level,
          run: () => (spec.dispose ? spec.dispose(entry.instance) : undefined),
        };
      });
      serverActive.clear();
      serverOrder.length = 0;
      await settleReverseByLevel(tasks, reportError, 'dispose');
    },
    /** @param {any} [routeCtx] */
    collectProjectRoutes: (routeCtx = {}) => collectDomainProjectRoutes({
      domains: normalizedDomains,
      baseContext,
      routeCtx,
      container,
    }),
  };

  for (const [name, { spec }] of serverSpecs) {
    if (!spec.lazy) activateServerServiceEntry(state, name);
  }

  return container;
}
