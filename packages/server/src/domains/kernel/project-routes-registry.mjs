// @ts-check
/**
 * 项目内路由同源双态声明式注册表与 `ProjectRouteContext` 契约（单一真源）。
 *
 * 1. 每条项目路由必须显式声明 `publicPolicy`（`'deny'` 或白名单方法策略），漏写即启动期抛错（物理级 Default-Deny）。
 * 2. `public-review-guard.mjs` 直接由此表编译派生 `checkPublicProjectRoute(method, subpath)`，杜绝路由实现与公网白名单漂移。
 * 3. `server-project-routes.mjs` 通过 `createProjectRouteDispatcher` 将非 `guardOnly` 路由与 Handler 1-to-1 绑定。
 */

/** @typedef {'GET' | 'HEAD' | 'POST' | 'PUT' | 'PATCH' | 'DELETE' | 'OPTIONS'} HttpMethod */
/** @typedef {'page' | 'login' | 'logout' | 'view' | 'write' | 'sync'} PublicAuthKind */
/** @typedef {{ auth: PublicAuthKind, rateKey?: string }} PublicMethodRule */
/** @typedef {{ allow: Partial<Record<HttpMethod, PublicMethodRule>>, mismatchStatus?: 403 | 405, allowHeader?: string }} PublicAllowPolicy */
/** @typedef {'deny' | PublicAllowPolicy} PublicPolicy */
/** @typedef {string | readonly string[] | { prefix: string } | { basePrefix: string | readonly string[] } | RegExp} RoutePattern */
/** @typedef {{ allowed: true, auth: PublicAuthKind, rateKey?: string } | { allowed: false, status: 403 | 404 | 405, allow?: string }} PublicRouteDecision */

/**
 * @typedef {object} ProjectRouteDeps
 * @property {any} network
 * @property {any} cloudConfig
 * @property {{ controlToken: string, validControlToken: (a: any, b: any) => boolean, rateLimiter: any }} security
 * @property {{ hostAdapter: any, directManager: any, voiceSummarizer: any, browserSttManager: any, frames: any, wsRegistry: any }} services
 * @property {{ capturedMiyooHome: string, serverInstanceId: string, runtimes: Map<string, any>, getOrLoadRuntime: (meta: any) => Promise<any>, resolveEffectiveProfileDir: (meta: any) => string | null, getBoundNetwork: () => any, getHost: () => string, getServerPort: () => number | null }} runtime
 * @property {{ serveHtml: (res: any, opts: any) => Promise<any>, send: (res: any, status: number, body?: any, headers?: Record<string, any>) => any, json: (res: any, status: number, body: any, headers?: Record<string, any>) => any, types: Record<string, string> }} http
 * @property {any} [domainContainer]
 * @property {Record<string, any>} [options]
 */

/**
 * @typedef {object} ProjectRouteSharedServices
 * @property {any} sharedNativeLive
 * @property {any} sharedMiniappRuntime
 * @property {any} projectIconResolver
 * @property {() => any} getLocalAsrService
 * @property {() => any} getLocalPolishManager
 * @property {(meta: any) => any} getSurfaceProjectState
 * @property {(meta: any) => any} getCollabProjectState
 * @property {() => any} getFigmaImportManager
 */

/**
 * @typedef {object} ProjectRouteContext
 * @property {any} request
 * @property {any} response
 * @property {any} meta
 * @property {any} rt
 * @property {string} subpath
 * @property {string} rawSearch
 * @property {string} origin
 * @property {any} boundNetwork
 * @property {string} projectBase
 * @property {any} publicSession
 * @property {(() => void) | null} releaseSse
 * @property {RegExpExecArray | null} match
 * @property {ProjectRouteDeps} deps
 * @property {ProjectRouteSharedServices} shared
 */

/** @typedef {(ctx: ProjectRouteContext) => Promise<any> | any} ProjectRouteHandler */

/**
 * @typedef {object} ProjectRouteSpec
 * @property {string} id
 * @property {HttpMethod | readonly HttpMethod[]} [method]
 * @property {readonly HttpMethod[]} [methods]
 * @property {RoutePattern} [pattern]
 * @property {(subpath: string) => boolean | RegExpExecArray | null} [match]
 * @property {PublicPolicy} publicPolicy
 * @property {boolean} [guardOnly]
 * @property {ProjectRouteHandler} [handle]
 */

/**
 * @typedef {object} ProjectRouteDescriptor
 * @property {string} id
 * @property {readonly HttpMethod[]} methods
 * @property {RoutePattern | null} pattern
 * @property {(subpath: string) => boolean | RegExpExecArray | null} match
 * @property {PublicPolicy} publicPolicy
 * @property {boolean} guardOnly
 * @property {ProjectRouteHandler | null} handle
 */

const VALID_METHODS = new Set(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']);
const VALID_AUTH_KINDS = new Set(['page', 'login', 'logout', 'view', 'write', 'sync']);

/** Handler 返回此哨兵时表示条件未命中（如本地模式跳过公网同步路由或子路由器返回 null），交由后续流程处理。 */
export const ROUTE_PASS_THROUGH = Symbol('miyoo.projectRoute.passThrough');

/** @param {string} subpath */
function isApiSubpath(subpath) {
  return subpath === '/api' || subpath.startsWith('/api/');
}

/**
 * @param {RoutePattern} pattern
 * @returns {(subpath: string) => boolean | RegExpExecArray | null}
 */
function compilePatternMatcher(pattern) {
  if (typeof pattern === 'string') return subpath => subpath === pattern;
  if (Array.isArray(pattern)) {
    if (pattern.length === 0 || !pattern.every(item => typeof item === 'string' && item.length > 0)) {
      throw new TypeError('路由 pattern 字符串数组不能为空且必须全为非空字符串');
    }
    const exactSet = new Set(pattern);
    return subpath => exactSet.has(subpath);
  }
  if (pattern instanceof RegExp) return subpath => pattern.exec(subpath);
  if (pattern && typeof pattern === 'object') {
    if ('prefix' in pattern && typeof pattern.prefix === 'string' && pattern.prefix.length > 0) {
      const { prefix } = pattern;
      return subpath => subpath.startsWith(prefix);
    }
    if ('basePrefix' in pattern) {
      const bases = Array.isArray(pattern.basePrefix) ? pattern.basePrefix : [pattern.basePrefix];
      if (bases.length === 0 || !bases.every(base => typeof base === 'string' && base.length > 0)) {
        throw new TypeError('路由 pattern.basePrefix 必须为非空字符串或非空字符串数组');
      }
      const pairs = bases.map(base => ({ base, slash: base.endsWith('/') ? base : `${base}/` }));
      return subpath => pairs.some(item => subpath === item.base || subpath.startsWith(item.slash));
    }
  }
  throw new TypeError('路由 pattern 格式无效');
}

/**
 * 校验并冻结 `publicPolicy`，任何漏写或非法配置均在启动期直接抛错。
 * @param {string} id
 * @param {any} policy
 * @returns {PublicPolicy}
 */
function validatePublicPolicy(id, policy) {
  if (policy === undefined || policy === null) {
    throw new TypeError(`项目路由 "${id}" 缺少必填字段 publicPolicy（必须显式声明 'deny' 或公网白名单策略）`);
  }
  if (policy === 'deny') return 'deny';
  if (typeof policy !== 'object' || Array.isArray(policy)) {
    throw new TypeError(`项目路由 "${id}" 的 publicPolicy 必须为 'deny' 或白名单对象`);
  }
  const allowMap = policy.allow;
  if (!allowMap || typeof allowMap !== 'object' || Array.isArray(allowMap)) {
    throw new TypeError(`项目路由 "${id}" 的 publicPolicy.allow 必须为非空方法映射对象`);
  }
  const entries = Object.entries(allowMap);
  if (entries.length === 0) {
    throw new TypeError(`项目路由 "${id}" 的 publicPolicy.allow 不能为空（拒绝请使用 'deny'）`);
  }
  /** @type {Partial<Record<HttpMethod, PublicMethodRule>>} */
  const normalizedAllow = {};
  for (const [rawMethod, rule] of entries) {
    const method = /** @type {HttpMethod} */ (rawMethod.toUpperCase());
    if (!VALID_METHODS.has(method)) {
      throw new TypeError(`项目路由 "${id}" 的 publicPolicy.allow 包含非法 HTTP 方法: ${rawMethod}`);
    }
    if (!rule || typeof rule !== 'object' || !VALID_AUTH_KINDS.has(rule.auth)) {
      throw new TypeError(`项目路由 "${id}" 的方法 ${method} 缺少合法 publicPolicy.auth`);
    }
    if (rule.rateKey !== undefined && (typeof rule.rateKey !== 'string' || !rule.rateKey.trim())) {
      throw new TypeError(`项目路由 "${id}" 的方法 ${method} 具有非法 rateKey`);
    }
    normalizedAllow[method] = Object.freeze(
      rule.rateKey ? { auth: rule.auth, rateKey: rule.rateKey } : { auth: rule.auth },
    );
  }
  const mismatchStatus = policy.mismatchStatus ?? 403;
  if (mismatchStatus !== 403 && mismatchStatus !== 405) {
    throw new TypeError(`项目路由 "${id}" 的 publicPolicy.mismatchStatus 仅支持 403 或 405`);
  }
  const allowHeader = mismatchStatus === 405
    ? (typeof policy.allowHeader === 'string' && policy.allowHeader.trim()
      ? policy.allowHeader.trim()
      : Object.keys(normalizedAllow).join(', '))
    : undefined;
  return Object.freeze({
    allow: Object.freeze(normalizedAllow),
    mismatchStatus,
    ...(allowHeader ? { allowHeader } : {}),
  });
}

/**
 * 定义并严格校验单条项目内路由描述符。
 * @param {ProjectRouteSpec} spec
 * @returns {ProjectRouteDescriptor}
 */
export function defineProjectRoute(spec) {
  if (!spec || typeof spec !== 'object' || Array.isArray(spec)) {
    throw new TypeError('defineProjectRoute 参数必须为对象');
  }
  const id = typeof spec.id === 'string' ? spec.id.trim() : '';
  if (!id) throw new TypeError('defineProjectRoute 缺少必填字符串字段 id');
  const rawMethods = spec.methods ?? (spec.method ? (Array.isArray(spec.method) ? spec.method : [spec.method]) : []);
  /** @type {HttpMethod[]} */
  const methods = [];
  for (const m of rawMethods) {
    const upper = /** @type {HttpMethod} */ (String(m).toUpperCase());
    if (!VALID_METHODS.has(upper)) throw new TypeError(`项目路由 "${id}" 包含非法 HTTP 方法: ${m}`);
    if (!methods.includes(upper)) methods.push(upper);
  }
  if (spec.pattern === undefined && typeof spec.match !== 'function') {
    throw new TypeError(`项目路由 "${id}" 必须提供 pattern 或 match`);
  }
  const matcher = typeof spec.match === 'function'
    ? spec.match
    : compilePatternMatcher(/** @type {RoutePattern} */ (spec.pattern));
  const publicPolicy = validatePublicPolicy(id, spec.publicPolicy);
  if (spec.handle !== undefined && spec.handle !== null && typeof spec.handle !== 'function') {
    throw new TypeError(`项目路由 "${id}" 的 handle 必须为函数`);
  }
  return Object.freeze({
    id,
    methods: Object.freeze(methods),
    pattern: spec.pattern ?? null,
    match: matcher,
    publicPolicy,
    guardOnly: Boolean(spec.guardOnly),
    handle: spec.handle ?? null,
  });
}

/**
 * 项目内全部路由单一真源注册表（按匹配优先级有序声明：精确/特化路径在前，前缀/通配路径在后）。
 * @type {readonly ProjectRouteDescriptor[]}
 */
export const PROJECT_ROUTE_REGISTRY = Object.freeze([
  // ── 公网评审认证（仅由 public-auth 守卫消费） ──
  defineProjectRoute({
    id: 'public-auth-login', methods: ['POST'], pattern: '/api/auth', guardOnly: true,
    publicPolicy: { allow: { POST: { auth: 'login', rateKey: 'auth' } }, mismatchStatus: 405, allowHeader: 'POST' },
  }),
  defineProjectRoute({
    id: 'public-auth-logout', methods: ['POST'], pattern: '/api/auth/logout', guardOnly: true,
    publicPolicy: { allow: { POST: { auth: 'logout', rateKey: 'auth' } }, mismatchStatus: 405, allowHeader: 'POST' },
  }),

  // ── 公网增量同步 ──
  defineProjectRoute({
    id: 'sync-annotations', methods: ['GET', 'PUT'], pattern: '/api/sync/annotations',
    publicPolicy: {
      allow: { GET: { auth: 'sync', rateKey: 'sync' }, PUT: { auth: 'sync', rateKey: 'sync' } },
      mismatchStatus: 405, allowHeader: 'GET, PUT',
    },
  }),

  // ── 核心基础、画板快照与外部桥接 ──
  defineProjectRoute({
    id: 'frame-context', methods: ['POST'], pattern: '/api/frame-context',
    publicPolicy: { allow: { POST: { auth: 'view' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({ id: 'status', methods: ['GET'], pattern: '/api/status', publicPolicy: 'deny' }),
  defineProjectRoute({
    id: 'project-icon', methods: ['GET', 'HEAD'], pattern: '/api/project-icon',
    publicPolicy: { allow: { GET: { auth: 'view' }, HEAD: { auth: 'view' } }, mismatchStatus: 405, allowHeader: 'GET, HEAD' },
  }),
  defineProjectRoute({ id: 'board-snapshot', methods: ['GET'], pattern: '/api/board-snapshot', publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'board-reload-epoch', methods: ['POST'], pattern: /^\/api\/boards\/([^/]+)\/reload-epoch$/, publicPolicy: 'deny' }),
  defineProjectRoute({
    id: 'snapshot-image', methods: ['POST'], pattern: '/api/snapshot-image',
    publicPolicy: { allow: { POST: { auth: 'view', rateKey: 'snapshot-image' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({
    id: 'snapshot-asset', methods: ['POST'], pattern: '/api/snapshot-asset',
    publicPolicy: { allow: { POST: { auth: 'view', rateKey: 'snapshot-asset' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({ id: 'open-external', methods: ['POST'], pattern: '/api/open-external', publicPolicy: 'deny' }),

  // ── 批注媒体与语音链路 ──
  defineProjectRoute({
    id: 'annotations-media', methods: ['GET', 'HEAD', 'POST'], pattern: '/api/annotations/media',
    publicPolicy: {
      allow: { GET: { auth: 'view' }, HEAD: { auth: 'view' }, POST: { auth: 'write', rateKey: 'media' } },
      mismatchStatus: 403,
    },
  }),
  defineProjectRoute({
    id: 'voice-summarize', methods: ['POST'], pattern: '/api/voice/summarize',
    publicPolicy: { allow: { POST: { auth: 'write', rateKey: 'voice' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({ id: 'voice-stt-browser', methods: ['GET', 'POST', 'DELETE'], pattern: { basePrefix: '/api/voice/stt-browser' }, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'voice-stream', methods: ['GET', 'POST', 'DELETE'], pattern: { basePrefix: '/api/voice/stream' }, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'voice-polish', methods: ['GET', 'POST', 'DELETE'], pattern: { basePrefix: '/api/voice/polish' }, publicPolicy: 'deny' }),

  // ── 项目资源与协作子路由器 ──
  defineProjectRoute({ id: 'assets-api', methods: ['GET', 'POST', 'DELETE'], pattern: ['/api/assets', '/api/assets/cleanup'], publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'presence', methods: ['GET', 'POST', 'DELETE'], pattern: { basePrefix: '/api/presence' }, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'agents-bots', methods: ['GET', 'POST'], pattern: ['/api/agents/bots', '/api/agents/bots/select', '/api/agents/bots/avatar'], publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'agents', methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], pattern: { basePrefix: '/api/agents' }, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'previews', methods: ['GET', 'POST', 'DELETE'], pattern: { basePrefix: '/api/previews' }, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'changes', methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], pattern: { basePrefix: '/api/changes' }, publicPolicy: 'deny' }),
  defineProjectRoute({
    id: 'requirement-board', methods: ['GET', 'PUT'], pattern: '/api/requirement-board',
    publicPolicy: { allow: { GET: { auth: 'view' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({ id: 'requirement-board-metrics', methods: ['GET', 'PUT'], pattern: '/api/requirement-board/metrics', publicPolicy: 'deny' }),
  defineProjectRoute({
    id: 'component-library', methods: ['GET', 'PUT'], pattern: '/api/component-library',
    publicPolicy: { allow: { GET: { auth: 'view' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({ id: 'component-library-recommend', methods: ['POST'], pattern: '/api/component-library/recommend', publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'component-library-doc', methods: ['GET'], pattern: '/api/component-library/doc', publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'component-library-asset', methods: ['GET'], pattern: '/api/component-library/asset', publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'connect-proxy', methods: ['GET', 'POST', 'DELETE'], pattern: /^\/api\/boards\/([^/]+)\/connect-proxy$/, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'service-login-config', methods: ['POST'], pattern: /^\/api\/services\/([^/]+)\/login-config$/, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'scenarios', methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], pattern: { basePrefix: ['/api/identities', '/api/mocks'] }, publicPolicy: 'deny' }),

  // ── v14 零信任协作接口 ──
  defineProjectRoute({ id: 'v14-ask-user', methods: ['GET', 'POST'], pattern: { basePrefix: '/api/ask-user' }, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'v14-threads', methods: ['GET', 'POST'], pattern: '/api/threads', publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'v14-agent-capabilities', methods: ['GET'], pattern: { basePrefix: '/api/agent-capabilities' }, publicPolicy: 'deny' }),

  // ── 多端 Surface、运行时、外部布局守卫与 MCP 快路径 ──
  defineProjectRoute({ id: 'miniapp-runtime', methods: ['GET', 'POST', 'DELETE'], pattern: ['/api/miniapp-runtime', '/miniapp-runtime/health'], publicPolicy: 'deny' }),
  defineProjectRoute({
    id: 'surfaces-native-surfaces', methods: ['GET', 'POST', 'DELETE'], pattern: '/api/native-surfaces',
    publicPolicy: { allow: { GET: { auth: 'view' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({
    id: 'surfaces-miniapp-sandbox', methods: ['GET', 'POST'], pattern: '/api/miniapp-sandbox',
    publicPolicy: { allow: { GET: { auth: 'view' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({
    id: 'surfaces-local', methods: ['GET', 'POST', 'DELETE'],
    pattern: ['/api/native-live', '/api/native-simulators/status', '/api/native-simulators/action', '/api/mock-gateway'],
    publicPolicy: 'deny',
  }),
  defineProjectRoute({ id: 'layout-guard', methods: ['POST'], pattern: ['/api/layout/restore-external', '/api/layout/dismiss-external'], publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'op-log', methods: ['GET'], pattern: '/api/op-log', publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'mcp-fastpath', methods: ['POST'], pattern: '/api/mcp-fastpath', publicPolicy: 'deny' }),

  // ── 本地 HTML Frame 与 Figma 导入（公网评审模式物理禁止） ──
  defineProjectRoute({ id: 'frames-api', methods: ['GET', 'POST', 'PATCH', 'DELETE'], pattern: { basePrefix: '/api/frames' }, publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'figma-token', methods: ['GET', 'PUT', 'DELETE'], pattern: '/api/figma/token', publicPolicy: 'deny' }),
  defineProjectRoute({ id: 'figma-import', methods: ['GET', 'POST'], pattern: { basePrefix: ['/api/figma/inspect', '/api/figma/import'] }, publicPolicy: 'deny' }),

  // ── 核心文档、SSE、静态资源与项目首页 ──
  defineProjectRoute({
    id: 'canvas-doc', methods: ['GET', 'PATCH'], pattern: '/api/canvas',
    publicPolicy: { allow: { GET: { auth: 'view' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({ id: 'layout-doc', methods: ['PATCH'], pattern: '/api/layout', publicPolicy: 'deny' }),
  defineProjectRoute({
    id: 'annotations-doc', methods: ['PATCH'], pattern: '/api/annotations',
    publicPolicy: { allow: { PATCH: { auth: 'write', rateKey: 'annotations' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({
    id: 'events-sse', methods: ['GET'], pattern: '/api/events',
    publicPolicy: { allow: { GET: { auth: 'view', rateKey: 'sse' } }, mismatchStatus: 403 },
  }),
  defineProjectRoute({
    id: 'static-assets', methods: ['GET', 'HEAD'], pattern: { prefix: '/assets/' },
    publicPolicy: { allow: { GET: { auth: 'view' }, HEAD: { auth: 'view' } }, mismatchStatus: 405, allowHeader: 'GET, HEAD' },
  }),
  defineProjectRoute({
    id: 'project-index', methods: ['GET'], pattern: '/',
    publicPolicy: { allow: { GET: { auth: 'page' } }, mismatchStatus: 405, allowHeader: 'GET' },
  }),
]);

/**
 * 校验路由数组唯一性与完整 `publicPolicy`，并返回规范化副本。
 * @param {readonly ProjectRouteDescriptor[]} routes
 * @returns {readonly ProjectRouteDescriptor[]}
 */
function assertValidRouteTable(routes) {
  if (!Array.isArray(routes) || routes.length === 0) {
    throw new TypeError('项目路由表必须为非空数组');
  }
  const seenIds = new Set();
  return routes.map(route => {
    const normalized = defineProjectRoute(/** @type {any} */ (route));
    if (seenIds.has(normalized.id)) {
      throw new TypeError(`项目路由表存在重复 id: "${normalized.id}"`);
    }
    seenIds.add(normalized.id);
    return normalized;
  });
}

/**
 * 由同源路由注册表编译派生公网评审 Default-Deny 判定器。
 * 任何漏写 `publicPolicy` 或未注册路径在启动期抛错或运行期一律物理拒绝（403/404）。
 * @param {readonly ProjectRouteDescriptor[]} [routes]
 * @returns {(method: string, subpath: string) => PublicRouteDecision}
 */
export function createPublicProjectRouteChecker(routes = PROJECT_ROUTE_REGISTRY) {
  const compiled = assertValidRouteTable(routes);
  return function checkPublicProjectRoute(method, subpath) {
    for (const route of compiled) {
      if (!route.match(subpath)) continue;
      if (route.publicPolicy === 'deny') {
        return { allowed: false, status: isApiSubpath(subpath) ? 403 : 404 };
      }
      const rule = route.publicPolicy.allow[/** @type {HttpMethod} */ (method)];
      if (rule) {
        return rule.rateKey
          ? { allowed: true, auth: rule.auth, rateKey: rule.rateKey }
          : { allowed: true, auth: rule.auth };
      }
      if (route.publicPolicy.mismatchStatus === 405) {
        return { allowed: false, status: 405, allow: route.publicPolicy.allowHeader };
      }
      return { allowed: false, status: 403 };
    }
    return { allowed: false, status: isApiSubpath(subpath) ? 403 : 404 };
  };
}

/**
 * 将声明式路由表与具体 Handler 映射绑定，启动期强制校验 1-to-1 覆盖（缺绑或悬空直接抛错）。
 * @param {readonly ProjectRouteDescriptor[]} routes
 * @param {Record<string, ProjectRouteHandler>} handlersById
 * @returns {(ctx: Omit<ProjectRouteContext, 'match'>) => Promise<boolean>}
 */
export function createProjectRouteDispatcher(routes, handlersById) {
  const compiled = assertValidRouteTable(routes);
  if (!handlersById || typeof handlersById !== 'object') {
    throw new TypeError('handlersById 必须为路由处理器映射对象');
  }
  const boundIds = new Set();
  /** @type {Array<{ route: ProjectRouteDescriptor, handle: ProjectRouteHandler }>} */
  const entries = [];

  for (const route of compiled) {
    if (route.guardOnly) {
      if (Object.hasOwn(handlersById, route.id)) {
        throw new TypeError(`guardOnly 路由 "${route.id}" 不应绑定本地业务处理器`);
      }
      continue;
    }
    const handle = handlersById[route.id] ?? route.handle;
    if (typeof handle !== 'function') {
      throw new TypeError(`项目路由 "${route.id}" 缺少对应的处理器实现`);
    }
    boundIds.add(route.id);
    entries.push({ route, handle });
  }

  for (const handlerId of Object.keys(handlersById)) {
    if (!boundIds.has(handlerId)) {
      throw new TypeError(`发现未在 PROJECT_ROUTE_REGISTRY 声明的孤立处理器: "${handlerId}"`);
    }
  }

  return async function dispatchProjectRoute(baseCtx) {
    for (const { route, handle } of entries) {
      const matched = route.match(baseCtx.subpath);
      if (!matched) continue;
      const result = await handle({
        ...baseCtx,
        match: Array.isArray(matched) ? matched : null,
      });
      if (result === ROUTE_PASS_THROUGH) continue;
      return true;
    }
    return false;
  };
}
