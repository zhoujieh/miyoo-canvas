import { createHash } from 'node:crypto';
import { stripPublicAnchorFields } from '@miyoo/schema/element-anchor';
import { summarizeIdentities } from './identities.mjs';
import { isValidSlug } from './project-location.mjs';
import { redactHeadersAndSecrets } from './public-proxy-policy.mjs';

export const LOCAL_CAPABILITIES = Object.freeze([
  'canvas:view',
  'canvas:edit',
  'annotation:write',
  'annotation:manage',
  'agent:collaborate',
  'changes:manage',
  'scenarios:manage',
]);

export const PUBLIC_VIEWER_CAPABILITIES = Object.freeze([
  'canvas:view',
]);

export const PUBLIC_COMMENTER_CAPABILITIES = Object.freeze([
  'canvas:view',
  'annotation:write',
]);

const UI_ASSET_RE = /^\/ui\/[\w.-]+\.(?:js|css|svg|png|woff2?|ttf)$/;
const ABSOLUTE_PATH_RE = /(?:\/(?:Users|home|srv|var|tmp|private|etc|opt|root|Volumes)\/[^\s"'`<>)]+|[A-Za-z]:\\[^\s"'`<>)]+)/g;

export function capabilitiesFor({ isPublicReview, role = null }) {
  if (!isPublicReview) return [...LOCAL_CAPABILITIES];
  if (role === 'commenter') return [...PUBLIC_COMMENTER_CAPABILITIES];
  if (role === 'viewer') return [...PUBLIC_VIEWER_CAPABILITIES];
  return [];
}

/**
 * 公网评审模式根路径 Default-Deny 白名单：仅放行静态 UI 资源与合法项目入口 `/<slug>...`。
 */
export function checkPublicRootRoute(method, pathname) {
  if (UI_ASSET_RE.test(pathname)) {
    return method === 'GET'
      ? { allowed: true, kind: 'ui-asset' }
      : { allowed: false, status: 405, allow: 'GET' };
  }
  if (pathname === '/' || pathname === '/api' || pathname.startsWith('/api/')) {
    return { allowed: false, status: pathname.startsWith('/api') ? 403 : 404 };
  }
  const slugMatch = /^\/([^/]+)(\/.*)?$/.exec(pathname);
  if (slugMatch && isValidSlug(slugMatch[1])) {
    return {
      allowed: true,
      kind: 'project',
      slug: slugMatch[1],
      hasTrailing: slugMatch[2] !== undefined,
      subpath: slugMatch[2] || '/',
    };
  }
  return { allowed: false, status: 404 };
}

/**
 * 公网评审模式项目内路由 Default-Deny 白名单：除显式白名单外一律物理拒绝（403/404）。
 */
export function checkPublicProjectRoute(method, subpath) {
  if (subpath === '/') {
    return method === 'GET'
      ? { allowed: true, auth: 'page' }
      : { allowed: false, status: 405, allow: 'GET' };
  }
  if (subpath === '/api/auth') {
    return method === 'POST'
      ? { allowed: true, auth: 'login', rateKey: 'auth' }
      : { allowed: false, status: 405, allow: 'POST' };
  }
  if (subpath === '/api/auth/logout') {
    return method === 'POST'
      ? { allowed: true, auth: 'logout', rateKey: 'auth' }
      : { allowed: false, status: 405, allow: 'POST' };
  }
  if (subpath.startsWith('/assets/')) {
    return method === 'GET' || method === 'HEAD'
      ? { allowed: true, auth: 'view' }
      : { allowed: false, status: 405, allow: 'GET, HEAD' };
  }
  if (subpath === '/api/canvas') {
    return method === 'GET'
      ? { allowed: true, auth: 'view' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/native-surfaces' || subpath === '/api/miniapp-sandbox') {
    return method === 'GET'
      ? { allowed: true, auth: 'view' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/events') {
    return method === 'GET'
      ? { allowed: true, auth: 'view', rateKey: 'sse' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/frame-context') {
    return method === 'POST'
      ? { allowed: true, auth: 'view' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/annotations/media') {
    if (method === 'GET' || method === 'HEAD') {
      return { allowed: true, auth: 'view' };
    }
    if (method === 'POST') {
      return { allowed: true, auth: 'write', rateKey: 'media' };
    }
    return { allowed: false, status: 403 };
  }
  if (subpath === '/api/snapshot-image') {
    return method === 'POST'
      ? { allowed: true, auth: 'view', rateKey: 'snapshot-image' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/snapshot-asset') {
    return method === 'POST'
      ? { allowed: true, auth: 'view', rateKey: 'snapshot-asset' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/voice/summarize') {
    return method === 'POST'
      ? { allowed: true, auth: 'write', rateKey: 'voice' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/voice/stt-browser' || subpath.startsWith('/api/voice/stt-browser/')) {
    return { allowed: false, status: 403 };
  }
  if (subpath === '/api/agent-capabilities' || subpath.startsWith('/api/agent-capabilities/')) {
    return { allowed: false, status: 403 };
  }
  if (subpath === '/api/ask-user' || subpath.startsWith('/api/ask-user/') || subpath === '/api/threads') {
    return { allowed: false, status: 403 };
  }
  if (subpath === '/api/annotations') {
    return method === 'PATCH'
      ? { allowed: true, auth: 'write', rateKey: 'annotations' }
      : { allowed: false, status: 403 };
  }
  if (subpath === '/api/sync/annotations') {
    return method === 'GET' || method === 'PUT'
      ? { allowed: true, auth: 'sync', rateKey: 'sync' }
      : { allowed: false, status: 405, allow: 'GET, PUT' };
  }
  return {
    allowed: false,
    status: subpath === '/api' || subpath.startsWith('/api/') ? 403 : 404,
  };
}

function scrubHostPaths(text, knownDirs = []) {
  if (typeof text !== 'string' || !text) return text;
  let out = text;
  for (const dir of knownDirs) {
    if (typeof dir === 'string' && dir.length > 1) {
      out = out.split(dir).join('<redacted>');
    }
  }
  return out.replace(ABSOLUTE_PATH_RE, '<redacted>');
}

/**
 * 公网评审模式编辑/冲突响应脱敏：递归剥离 `body.data` 中的 `sourceHint`/堆栈/本机目录，
 * 并对 `body.diagnostics` 与错误消息应用宿主机路径与凭据脱敏。
 */
export function sanitizePublicEditResponseBody(body, { knownDirs = [] } = {}) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return body;
  const next = { ...body };
  if (next.data !== undefined && next.data !== null) {
    next.data = stripPublicAnchorFields(next.data, { knownDirs });
  }
  if (Array.isArray(next.diagnostics)) {
    next.diagnostics = next.diagnostics.map(item => (
      item && typeof item === 'object'
        ? {
            ...item,
            ...(typeof item.message === 'string'
              ? { message: redactHeadersAndSecrets(scrubHostPaths(item.message, knownDirs)) }
              : {}),
          }
        : item
    ));
  }
  if (typeof next.message === 'string') {
    next.message = redactHeadersAndSecrets(scrubHostPaths(next.message, knownDirs));
  }
  return next;
}

function deriveViewerScope(session) {
  const visitorKey = typeof session?.visitorKey === 'string' ? session.visitorKey.trim() : '';
  if (!visitorKey) return null;
  return createHash('sha256').update(`miyoo-viewer-scope:${visitorKey}`).digest('hex').slice(0, 16);
}

/**
 * 组装 `/<slug>/api/canvas` 响应体与统一能力门控 runtime 对象，并在公网模式下彻底剔除宿主机路径。
 */
export function buildCanvasApiResponse({
  data,
  routing,
  meta,
  oversizedServices = [],
  layoutExternalChange = null,
  isPublicReview = false,
  session = null,
  sessionSecret = null,
  maxMediaBytes = null,
  voiceSummarizeEnabled = false,
  voiceRuntime = null,
  browserStt = null,
}) {
  const serverMode = isPublicReview ? 'public-review' : 'local';
  const capabilities = capabilitiesFor({ isPublicReview, role: session?.role ?? null });
  const viewerAuthorId = isPublicReview ? (session?.viewerAuthorId ?? null) : null;
  const viewerScope = isPublicReview ? deriveViewerScope(session) : null;
  const mediaLimitField = Number.isInteger(maxMediaBytes) && maxMediaBytes > 0 ? { maxMediaBytes } : {};
  const enabled = voiceRuntime ? Boolean(voiceRuntime.voiceSummarizeEnabled) : Boolean(voiceSummarizeEnabled);
  const voiceCapabilityField = {
    voiceSummarizeEnabled: enabled,
    voiceSummarizeSource: voiceRuntime?.voiceSummarizeSource ?? (enabled ? 'env-voice' : 'none'),
    voiceSummarizeProtocol: enabled ? (voiceRuntime?.voiceSummarizeProtocol ?? null) : null,
    voiceSttSource: voiceRuntime?.voiceSttSource ?? 'none',
    voiceSttNeedsWav: Boolean(voiceRuntime?.voiceSttNeedsWav),
    browserStt: isPublicReview
      ? { enabled: false }
      : (browserStt && typeof browserStt === 'object' ? browserStt : { enabled: false }),
  };

  const baseSummary = routing?.summary ?? null;
  let runtimeInfo;
  if (isPublicReview) {
    const safeServices = (baseSummary?.services ?? []).map(service => ({
      id: service.id,
      proxy: service.proxy !== false,
      proxyOrigin: service.proxyOrigin ?? null,
      ...(typeof service.label === 'string' ? { label: service.label } : {}),
      ...(typeof service.loginPath === 'string' ? { loginPath: service.loginPath, hasLoggedInCookieCheck: Boolean(service.hasLoggedInCookieCheck) } : {}),
      originAgentCluster: service.originAgentCluster !== false,
      safeAreaRewrite: service.safeAreaRewrite !== false,
      shareCookies: false,
      container: service.container ?? null,
      themeVia: service.themeVia ?? null,
      ...(service.themeParam ? { themeParam: service.themeParam } : {}),
      ...(service.configHash ? { configHash: service.configHash } : {}),
    }));
    const safeIdentities = summarizeIdentities(
      data?.canvas?.identities ?? [],
      routing?.profileIdentities ?? {},
      { publicSafe: true, hmacKey: sessionSecret },
    );
    runtimeInfo = {
      id: baseSummary?.id ?? meta.slug,
      slug: meta.slug,
      services: safeServices,
      previews: [],
      identities: safeIdentities,
      mocks: baseSummary?.mocks ?? [],
      policy: baseSummary?.policy ?? { liveBudget: {} },
      oversizedServices,
      serverMode,
      capabilities,
      viewerAuthorId,
      viewerScope,
      ...mediaLimitField,
      ...voiceCapabilityField,
    };
  } else {
    runtimeInfo = {
      ...(baseSummary ?? { id: null, slug: meta.slug, services: [], previews: [], identities: [], mocks: [], policy: { liveBudget: {} } }),
      oversizedServices,
      serverMode,
      capabilities,
      viewerAuthorId,
      viewerScope,
      ...mediaLimitField,
      ...voiceCapabilityField,
    };
  }

  if (!isPublicReview) {
    return {
      ...data,
      slug: meta.slug,
      title: meta.title,
      runtime: runtimeInfo,
      layoutExternalChange,
    };
  }

function stripPublicCanvasTransientFields(doc) {
  if (!doc || typeof doc !== 'object') return doc ?? null;
  if (!Array.isArray(doc.scenes)) return doc;
  let mutated = false;
  const scenes = doc.scenes.map(scene => {
    if (!scene || typeof scene !== 'object') return scene;
    const keys = Object.keys(scene);
    if (!keys.some(key => key === 'x-agent-status' || key.startsWith('x-agent-'))) return scene;
    mutated = true;
    const cleaned = {};
    for (const key of keys) {
      if (key === 'x-agent-status' || key.startsWith('x-agent-')) continue;
      cleaned[key] = scene[key];
    }
    return cleaned;
  });
  return mutated ? { ...doc, scenes } : doc;
}

function sanitizePublicCanvasDoc(doc, knownDirs) {
  if (!doc || typeof doc !== 'object') return doc ?? null;
  return stripPublicAnchorFields(stripPublicCanvasTransientFields(doc), { knownDirs });
}

  const knownDirs = [meta.projectDir, meta.profileDir].filter(Boolean);
  const diagnostics = Array.isArray(data.diagnostics)
    ? data.diagnostics.map(item => ({
      ...item,
      message: redactHeadersAndSecrets(scrubHostPaths(item.message, knownDirs)),
    }))
    : [];

  return {
    canvas: sanitizePublicCanvasDoc(data.canvas ?? null, knownDirs),
    layout: data.layout ?? null,
    annotations: data.annotations
      ? stripPublicAnchorFields(data.annotations, { knownDirs })
      : null,
    view: sanitizePublicCanvasDoc(data.view ?? null, knownDirs),
    devices: data.devices ?? {},
    diagnostics,
    etags: data.etags ? {
      canvas: data.etags.canvas ?? null,
      layout: data.etags.layout ?? null,
      annotations: data.etags.annotations ?? null,
      mocks: data.etags.mocks ?? null,
    } : undefined,
    slug: meta.slug,
    title: meta.title,
    runtime: runtimeInfo,
    layoutExternalChange: null,
  };
}

/**
 * 公网模式空壳 layoutGuard，启动时物理禁用外部直改监听与还原能力。
 */
export function createDisabledLayoutGuard() {
  return {
    prime: async () => {},
    observe: async () => {},
    recordKnownPatch: () => {},
    snapshot: () => null,
  };
}
