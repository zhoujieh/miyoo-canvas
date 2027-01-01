import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PROJECT_ROUTE_REGISTRY,
  ROUTE_PASS_THROUGH,
  createProjectRouteDispatcher,
  createPublicProjectRouteChecker,
  defineProjectRoute,
} from '../src/domains/kernel/project-routes-registry.mjs';
import { checkPublicProjectRoute } from '../src/domains/security-public/public-review-guard.mjs';
import { createProjectRequestHandler } from '../src/domains/kernel/server-project-routes.mjs';

const ALL_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'];

/**
 * 为注册表中每条路由的 pattern 派生代表性测试路径（覆盖精确路径、多路径数组、前缀、basePrefix 与动态段正则）。
 */
function sampleSubpathsForRoute(route) {
  const { pattern, id } = route;
  if (typeof pattern === 'string') return [pattern];
  if (Array.isArray(pattern)) return [...pattern];
  if (pattern instanceof RegExp) {
    if (id === 'board-reload-epoch') return ['/api/boards/board-1/reload-epoch'];
    if (id === 'connect-proxy') return ['/api/boards/board-1/connect-proxy'];
    if (id === 'service-login-config') return ['/api/services/web/login-config'];
    throw new Error(`未为正则路由 "${id}" 配置采样路径`);
  }
  if (pattern && typeof pattern === 'object') {
    if ('prefix' in pattern) return [`${pattern.prefix}sample.png`];
    if ('basePrefix' in pattern) {
      const bases = Array.isArray(pattern.basePrefix) ? pattern.basePrefix : [pattern.basePrefix];
      return bases.flatMap(base => [base, `${base}/nested/item`]);
    }
  }
  throw new Error(`无法为路由 "${id}" 派生采样路径`);
}

test('[鉴权] 防漂移反向测试：漏写或非法 publicPolicy 在启动期必须同步抛错拒绝', () => {
  assert.throws(
    () => defineProjectRoute({ id: 'missing-policy', pattern: '/api/new-feature' }),
    /缺少必填字段 publicPolicy/,
  );
  assert.throws(
    () => defineProjectRoute({ id: 'null-policy', pattern: '/api/new-feature', publicPolicy: null }),
    /缺少必填字段 publicPolicy/,
  );
  assert.throws(
    () => defineProjectRoute({ id: 'empty-allow', pattern: '/api/new-feature', publicPolicy: { allow: {} } }),
    /不能为空/,
  );
  assert.throws(
    () => defineProjectRoute({
      id: 'bad-auth',
      pattern: '/api/new-feature',
      publicPolicy: { allow: { GET: { auth: 'admin' } } },
    }),
    /缺少合法 publicPolicy\.auth/,
  );
  assert.throws(
    () => defineProjectRoute({
      id: 'bad-method',
      pattern: '/api/new-feature',
      publicPolicy: { allow: { TRACE: { auth: 'view' } } },
    }),
    /非法 HTTP 方法/,
  );
  assert.throws(
    () => defineProjectRoute({
      id: 'bad-mismatch',
      pattern: '/api/new-feature',
      publicPolicy: { allow: { GET: { auth: 'view' } }, mismatchStatus: 401 },
    }),
    /仅支持 403 或 405/,
  );
  assert.throws(
    () => createPublicProjectRouteChecker([
      { id: 'raw-without-policy', pattern: '/api/raw', match: s => s === '/api/raw' },
    ]),
    /缺少必填字段 publicPolicy/,
  );
  assert.throws(
    () => createPublicProjectRouteChecker([
      defineProjectRoute({ id: 'dup', pattern: '/api/a', publicPolicy: 'deny' }),
      defineProjectRoute({ id: 'dup', pattern: '/api/b', publicPolicy: 'deny' }),
    ]),
    /重复 id/,
  );
});

test('[路由] 防漂移反向测试：分发器启动期强制 1-to-1 校验缺绑、孤立处理器与 guardOnly 越界', () => {
  const routes = [
    defineProjectRoute({
      id: 'guard-only-auth',
      pattern: '/api/auth',
      guardOnly: true,
      publicPolicy: { allow: { POST: { auth: 'login', rateKey: 'auth' } }, mismatchStatus: 405, allowHeader: 'POST' },
    }),
    defineProjectRoute({
      id: 'biz-route',
      pattern: '/api/biz',
      publicPolicy: 'deny',
    }),
  ];

  assert.throws(
    () => createProjectRouteDispatcher(routes, {}),
    /缺少对应的处理器实现/,
  );
  assert.throws(
    () => createProjectRouteDispatcher(routes, {
      'biz-route': () => {},
      'orphan-route': () => {},
    }),
    /孤立处理器/,
  );
  assert.throws(
    () => createProjectRouteDispatcher(routes, {
      'guard-only-auth': () => {},
      'biz-route': () => {},
    }),
    /guardOnly 路由/,
  );
});

test('[鉴权] 同源一致性穷举测试：遍历 PROJECT_ROUTE_REGISTRY 全量路由核验 Default-Deny、白名单与 405 Allow 头', () => {
  assert.ok(PROJECT_ROUTE_REGISTRY.length >= 40, '注册表应覆盖全部项目内路由');
  const compiledChecker = createPublicProjectRouteChecker(PROJECT_ROUTE_REGISTRY);

  for (const route of PROJECT_ROUTE_REGISTRY) {
    const samples = sampleSubpathsForRoute(route);
    assert.ok(samples.length > 0, `路由 ${route.id} 必须有采样路径`);

    for (const subpath of samples) {
      assert.ok(route.match(subpath), `采样路径 ${subpath} 必须命中路由 ${route.id}`);

      for (const method of ALL_METHODS) {
        const fromGuard = checkPublicProjectRoute(method, subpath);
        const fromCompiled = compiledChecker(method, subpath);
        assert.deepEqual(fromGuard, fromCompiled, `路由 ${route.id} (${method} ${subpath}) 守卫与编译结果必须完全一致`);

        if (route.publicPolicy === 'deny') {
          const expectedStatus = subpath === '/api' || subpath.startsWith('/api/') ? 403 : 404;
          assert.deepEqual(
            fromGuard,
            { allowed: false, status: expectedStatus },
            `deny 路由 ${route.id} (${method} ${subpath}) 必须物理返回 ${expectedStatus}`,
          );
          continue;
        }

        const rule = route.publicPolicy.allow[method];
        if (rule) {
          const expected = rule.rateKey
            ? { allowed: true, auth: rule.auth, rateKey: rule.rateKey }
            : { allowed: true, auth: rule.auth };
          assert.deepEqual(
            fromGuard,
            expected,
            `白名单路由 ${route.id} (${method} ${subpath}) 必须返回精确 auth/rateKey`,
          );
        } else if (route.publicPolicy.mismatchStatus === 405) {
          assert.deepEqual(
            fromGuard,
            { allowed: false, status: 405, allow: route.publicPolicy.allowHeader },
            `白名单路由 ${route.id} 方法错配 (${method} ${subpath}) 必须返回 405 + 精确 Allow 头`,
          );
        } else {
          assert.deepEqual(
            fromGuard,
            { allowed: false, status: 403 },
            `白名单路由 ${route.id} 方法错配 (${method} ${subpath}) 必须返回 403`,
          );
        }
      }
    }
  }

  // 未登记路径物理 Default-Deny
  assert.deepEqual(checkPublicProjectRoute('GET', '/api'), { allowed: false, status: 403 });
  assert.deepEqual(checkPublicProjectRoute('GET', '/api/unregistered-endpoint'), { allowed: false, status: 403 });
  assert.deepEqual(checkPublicProjectRoute('POST', '/unregistered-page'), { allowed: false, status: 404 });
});

test('[路由] 分发器支持 ROUTE_PASS_THROUGH 顺延匹配，且分层 ProjectRouteDeps 正常工作', async () => {
  const routes = [
    defineProjectRoute({ id: 'first', pattern: '/api/items', publicPolicy: 'deny' }),
    defineProjectRoute({ id: 'fallback', pattern: { basePrefix: '/api/items' }, publicPolicy: 'deny' }),
  ];
  const calls = [];
  const dispatch = createProjectRouteDispatcher(routes, {
    first: () => {
      calls.push('first');
      return ROUTE_PASS_THROUGH;
    },
    fallback: () => {
      calls.push('fallback');
    },
  });
  const handled = await dispatch({ subpath: '/api/items' });
  assert.equal(handled, true);
  assert.deepEqual(calls, ['first', 'fallback']);

  // 验证分层 ProjectRouteDeps 可正常构造并处理未知路径 404/405
  let captured = null;
  const handler = createProjectRequestHandler({
    network: { isPublicReview: false },
    cloudConfig: { projects: new Map(), sessionSecret: '' },
    security: { controlToken: 'tok', validControlToken: (a, b) => a === b, rateLimiter: null },
    services: {
      hostAdapter: null,
      directManager: null,
      voiceSummarizer: null,
      browserSttManager: null,
      frames: null,
      wsRegistry: null,
    },
    runtime: {
      capturedMiyooHome: '',
      serverInstanceId: 'srv-test',
      runtimes: new Map(),
      getOrLoadRuntime: async meta => meta.rt,
      resolveEffectiveProfileDir: () => null,
      getBoundNetwork: () => ({ origin: 'http://miyoo.localhost:47640' }),
      getHost: () => 'miyoo.localhost:47640',
      getServerPort: () => 47640,
    },
    http: {
      serveHtml: async () => {},
      send: (_res, status, body, headers) => { captured = { status, body, headers }; },
      json: (_res, status, body, headers) => { captured = { status, body, headers }; },
      types: {},
    },
    options: {},
  });
  const meta = { slug: 'demo', projectDir: '/tmp/demo', rt: { lastActivity: 0 } };
  await handler({ method: 'GET', headers: {} }, {}, meta, '/api/non-existent');
  assert.deepEqual(captured, { status: 404, body: '路径不存在', headers: undefined });

  await handler({ method: 'DELETE', headers: {} }, {}, meta, '/api/non-existent');
  assert.deepEqual(captured, { status: 405, body: '请求方法不受支持', headers: { Allow: 'GET, PATCH' } });
  handler.dispose();
});
