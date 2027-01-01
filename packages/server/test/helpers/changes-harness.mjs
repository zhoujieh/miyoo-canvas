import http from 'node:http';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SCHEMA_VERSION } from '@miyoo/schema';
import { projectIdFor } from '../../src/domains/kernel/project-location.mjs';

export async function setupIsolatedProject(t, { profileOverrides, annotations } = {}) {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'miyoo-changes-srv-')));
  const projectDir = path.join(root, 'repo');
  const descDir = path.join(projectDir, 'canvas');
  const miyooHome = path.join(root, 'miyoo-home');
  const projectId = projectIdFor(projectDir);
  const profileDir = path.join(miyooHome, 'projects', projectId);

  await mkdir(descDir, { recursive: true });
  await mkdir(profileDir, { recursive: true });

  await writeFile(path.join(descDir, 'canvas.json'), JSON.stringify({
    schema: SCHEMA_VERSION,
    title: '测试修改单项目',
    scenes: [
      {
        id: 'home',
        title: '首页',
        source: { kind: 'url', service: 'shop-web', path: '/' },
      },
      {
        id: 'cart',
        title: '购物车',
        source: { kind: 'url', service: 'cart-web', path: '/cart' },
      },
    ],
  }, null, 2));

  if (annotations) {
    await writeFile(path.join(descDir, 'annotations.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      items: annotations,
    }, null, 2));
  }

  if (profileOverrides !== null) {
    await writeFile(path.join(profileDir, 'profile.json'), JSON.stringify({
      schema: SCHEMA_VERSION,
      id: projectId,
      name: '测试商城',
      services: [
        { id: 'shop-web', origin: 'http://127.0.0.1:4173' },
        { id: 'cart-web', origin: 'http://127.0.0.1:4174' },
      ],
      'x-agent-bindings': {
        defaultAgent: {
          agentId: 'agent-shop',
          label: '商城前端 Agent',
          host: 'orca',
          sessionId: 'orca_session_id:11111111-2222-4333-8444-555555555555',
        },
        services: {
          'cart-web': {
            agentId: 'agent-cart',
            label: '购物车 Agent',
            host: 'orca',
            sessionId: 'orca_session_id:aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
          },
        },
      },
      ...profileOverrides,
    }, null, 2));
  }

  t.after(() => rm(root, { recursive: true, force: true }));
  return { root, projectDir, descDir, miyooHome, profileDir, projectId };
}

const trackedControlTokens = new Map();

export function httpJson(origin, pathname, { method = 'GET', headers = {}, body, originHeader, hostHeader } = {}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(origin);
    const resolvedOriginHeader = originHeader === undefined ? parsed.origin : originHeader;
    const basePath = parsed.pathname.replace(/\/$/, '');
    const lowerKeys = new Set(Object.keys(headers).map(k => k.toLowerCase()));
    const hasExplicitAuthOrBrowser = lowerKeys.has('x-miyoo-control-token')
      || lowerKeys.has('x-miyoo-agent-token')
      || lowerKeys.has('x-miyoo-page-token')
      || lowerKeys.has('sec-fetch-site')
      || lowerKeys.has('sec-fetch-mode')
      || lowerKeys.has('referer')
      || lowerKeys.has('x-miyoo-agent')
      || lowerKeys.has('x-miyoo-mcp')
      || originHeader !== undefined
      || hostHeader !== undefined;
    const autoControlToken = method !== 'GET' && !hasExplicitAuthOrBrowser
      ? trackedControlTokens.get(parsed.origin)
      : null;
    const reqHeaders = {
      Host: hostHeader ?? parsed.host,
      Connection: 'close',
      ...(resolvedOriginHeader !== null && method !== 'GET' ? { Origin: resolvedOriginHeader } : {}),
      ...(autoControlToken ? { 'X-Miyoo-Control-Token': autoControlToken } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    };
    const req = http.request({
      host: '127.0.0.1',
      port: Number(parsed.port),
      path: basePath + pathname,
      method,
      agent: false,
      headers: reqHeaders,
    }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch { /* 非 JSON */ }
        resolve({ status: res.statusCode, json, text });
      });
    });
    req.on('error', reject);
    req.end(body !== undefined ? JSON.stringify(body) : undefined);
  });
}

export function trackApp(t, initialApp) {
  let current = initialApp;
  const register = app => {
    if (app?.origin && app?.controlToken) trackedControlTokens.set(app.origin, app.controlToken);
  };
  const unregister = app => {
    if (app?.origin) trackedControlTokens.delete(app.origin);
  };
  register(current);
  t.after(async () => {
    if (current) {
      unregister(current);
      current.server.closeAllConnections();
      await current.close();
      current = null;
    }
  });
  return {
    get: () => current,
    async replace(nextApp) {
      if (current) {
        unregister(current);
        current.server.closeAllConnections();
        await current.close();
      }
      current = nextApp;
      register(current);
      return current;
    },
  };
}
