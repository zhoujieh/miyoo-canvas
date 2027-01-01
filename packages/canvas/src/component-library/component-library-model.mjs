// @ts-check
import { WORKSPACE_PANE_IDS, buildPaneThreadKey } from '@miyoo/schema/surface-model';
import { projectUrl } from '../lib/project-path.mjs';

export const COMPONENT_LIBRARY_PANE_KIND = WORKSPACE_PANE_IDS.COMPONENT_LIBRARY;
export const COMPONENT_LIBRARY_TITLE = '组件库';
export const COMPONENT_LIBRARY_THREAD_KEY = buildPaneThreadKey(WORKSPACE_PANE_IDS.COMPONENT_LIBRARY);
export const COMPONENT_LIBRARY_DEFAULT_WIDTH = 680;
export const COMPONENT_LIBRARY_MIN_WIDTH = 420;
export const COMPONENT_LIBRARY_MAX_WIDTH = 1120;

const HIDDEN_KEY_PREFIX = 'miyoo:component-library-hidden:';
const REC_KEY_PREFIX = 'miyoo:comp-rec:';

export const COMPONENT_LIBRARY_PROMPTS = Object.freeze({
  syncLatest: '请同步当前项目最新基准组件库：名称精炼简短，摘要与场景要点一句话说清（≤ 20 字）、段尾不加句号、不写空泛套话',
  bindRepo: '请协助绑定当前项目的组件库源码仓路径（localMount.repoPath），然后刷新组件库清单',
});

/** @param {string} [slug] */
const hiddenStorageKey = (slug = 'default') => `${HIDDEN_KEY_PREFIX}${slug || 'default'}`;

/** @param {string} [slug] */
const recStorageKey = (slug = 'default') => `${REC_KEY_PREFIX}${slug || 'default'}`;

/** @param {Storage | null | undefined} storage @param {string} [slug] */
export function readComponentLibraryHidden(storage, slug = 'default') {
  try {
    return storage?.getItem?.(hiddenStorageKey(slug)) === '1';
  } catch {
    return false;
  }
}

/** @param {Storage | null | undefined} storage @param {string} slug @param {boolean} hidden */
export function writeComponentLibraryHidden(storage, slug, hidden) {
  try {
    if (hidden) storage?.setItem?.(hiddenStorageKey(slug), '1');
    else storage?.removeItem?.(hiddenStorageKey(slug));
  } catch { /* 忽略受限存储环境写入失败 */ }
}

/**
 * 读取浏览器 sessionStorage 中的 AI 瞬态选型推荐缓存。
 * @param {Storage | null | undefined} sessionStorage
 * @param {string} [slug]
 */
export function readComponentRecommendation(sessionStorage, slug = 'default') {
  try {
    const raw = sessionStorage?.getItem?.(recStorageKey(slug));
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.items)) return null;
    const items = parsed.items
      .filter((/** @type {any} */ item) => item && typeof item.componentId === 'string' && item.componentId.trim())
      .map((/** @type {any} */ item) => ({
        componentId: item.componentId.trim(),
        ...(typeof item.reason === 'string' && item.reason.trim() ? { reason: item.reason.trim() } : {}),
      }));
    if (items.length === 0) return null;
    return {
      query: typeof parsed.query === 'string' ? parsed.query.trim() : '',
      items,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
    };
  } catch {
    return null;
  }
}

/**
 * 写入 AI 瞬态选型推荐缓存到 sessionStorage。
 * @param {Storage | null | undefined} sessionStorage
 * @param {string} slug
 * @param {any} rec
 */
export function writeComponentRecommendation(sessionStorage, slug, rec) {
  try {
    if (!rec || !Array.isArray(rec.items) || rec.items.length === 0) {
      sessionStorage?.removeItem?.(recStorageKey(slug));
      return;
    }
    sessionStorage?.setItem?.(recStorageKey(slug), JSON.stringify({
      query: typeof rec.query === 'string' ? rec.query.trim() : '',
      items: rec.items,
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
    }));
  } catch { /* 忽略受限存储环境写入失败 */ }
}

/** @param {Storage | null | undefined} sessionStorage @param {string} [slug] */
export function clearComponentRecommendation(sessionStorage, slug = 'default') {
  try {
    sessionStorage?.removeItem?.(recStorageKey(slug));
  } catch { /* 忽略受限存储环境删除失败 */ }
}

/** @param {any} library */
export function hasComponentLibraryContent(library) {
  if (!library || typeof library !== 'object') return false;
  if (Array.isArray(library.components) && library.components.length > 0) return true;
  if (Array.isArray(library.categories) && library.categories.length > 0) return true;
  return Boolean(typeof library.source?.name === 'string' && library.source.name.trim());
}

/** @param {{ isPublicReview?: boolean, hidden?: boolean, hasContent?: boolean }} params */
export function shouldShowComponentLibraryEntry({ isPublicReview = false, hidden = false, hasContent = false } = {}) {
  if (isPublicReview) return Boolean(hasContent);
  return !hidden;
}

/** @param {string} rawOrigin */
function normalizeOriginWithPort(rawOrigin) {
  try {
    const url = new URL(rawOrigin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    return `${url.protocol}//${url.hostname}:${port}`;
  } catch {
    return null;
  }
}

/**
 * 从当前文档 `<meta name="miyoo-csp-frame-origins">` 读取真实生效的 CSP `frame-src` token 列表
 * @param {Document | null | undefined} [doc]
 * @returns {string[] | null}
 */
export function readDocumentCspFrameSources(doc = typeof document !== 'undefined' ? document : null) {
  if (!doc || typeof doc.querySelector !== 'function') return null;
  const meta = doc.querySelector('meta[name="miyoo-csp-frame-origins"]');
  const content = meta?.getAttribute?.('content');
  if (typeof content !== 'string' || !content.trim()) return null;
  const tokens = content.trim().split(/\s+/).filter(Boolean);
  return tokens.length > 0 ? tokens : null;
}

/** @param {URL} parsed @param {string} normalizedOrigin @param {string[]} tokens */
function matchesCspFrameSources(parsed, normalizedOrigin, tokens) {
  for (const rawToken of tokens) {
    const token = String(rawToken).trim().toLowerCase();
    if (!token || token === "'none'") continue;
    if (token === 'https:' && parsed.protocol === 'https:') return true;
    if (token === 'http:' && parsed.protocol === 'http:') return true;
    const normToken = normalizeOriginWithPort(token);
    if (normToken && normToken === normalizedOrigin) return true;
  }
  return false;
}

/**
 * 校验并解析组件 Demo 预览地址（严守 P0-2）：
 * - 拒绝非 http/https 协议
 * - 拒绝与宿主页同源（防止 iframe 窃取 miyoo-page-token）
 * - 校验 origin 是否已在 `allowedFrameOrigins` 中，且当存在 `documentFrameSources` 时进一步核对真实生效 CSP，未放行则返回 `csp_pending`
 * @param {unknown} rawUrl
 * @param {{ windowOrigin?: string | null, allowedFrameOrigins?: string[] | null, documentFrameSources?: string[] | null }} [options]
 * @returns {{ status: 'embeddable' | 'csp_pending' | 'same_origin_rejected' | 'invalid', url: string | null, origin: string | null }}
 */
export function resolveSafeComponentPreviewUrl(
  rawUrl,
  { windowOrigin = null, allowedFrameOrigins = null, documentFrameSources = undefined } = {},
) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return { status: 'invalid', url: null, origin: null };
  }
  const trimmed = rawUrl.trim();
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) {
    return { status: 'invalid', url: null, origin: null };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { status: 'invalid', url: null, origin: null };
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { status: 'invalid', url: null, origin: null };
  }
  if (parsed.username || parsed.password) {
    return { status: 'invalid', url: null, origin: null };
  }
  const currentOrigin = windowOrigin
    ?? (typeof window !== 'undefined' && window.location?.origin ? window.location.origin : null);
  if (currentOrigin) {
    const normCurrent = normalizeOriginWithPort(currentOrigin);
    const normTarget = normalizeOriginWithPort(parsed.origin);
    if (normCurrent && normTarget && normCurrent === normTarget) {
      return { status: 'same_origin_rejected', url: null, origin: normTarget };
    }
  }
  const normalizedTargetOrigin = normalizeOriginWithPort(parsed.origin);
  if (!normalizedTargetOrigin) {
    return { status: 'invalid', url: null, origin: null };
  }
  const allowedSet = new Set(
    (Array.isArray(allowedFrameOrigins) ? allowedFrameOrigins : [])
      .map(item => normalizeOriginWithPort(String(item)))
      .filter(Boolean),
  );
  if (!allowedSet.has(normalizedTargetOrigin)) {
    return { status: 'csp_pending', url: parsed.href, origin: normalizedTargetOrigin };
  }
  const effectiveDocSources = documentFrameSources === undefined
    ? readDocumentCspFrameSources()
    : (Array.isArray(documentFrameSources) ? documentFrameSources : null);
  if (effectiveDocSources && !matchesCspFrameSources(parsed, normalizedTargetOrigin, effectiveDocSources)) {
    return { status: 'csp_pending', url: parsed.href, origin: normalizedTargetOrigin };
  }
  return { status: 'embeddable', url: parsed.href, origin: normalizedTargetOrigin };
}

const STAGE_TONE_IDS = new Set(['default', 'pure', 'soft', 'warm', 'cool', 'sage']);

/**
 * 安全向舞台预览 URL 写入 `theme=light|dark` 与可选 `tone=<preset>` 查询参数，完整保留既有 query 与 `#hash`；非法 URL 原样返回。
 * @param {string} rawUrl
 * @param {string | null | undefined} theme
 * @param {string | null | undefined} [tone]
 * @returns {string}
 */
export function appendStageThemeParam(rawUrl, theme, tone = null) {
  if (typeof rawUrl !== 'string' || !rawUrl) return rawUrl;
  const hasTheme = theme === 'light' || theme === 'dark';
  const hasTone = typeof tone === 'string' && STAGE_TONE_IDS.has(tone);
  if (!hasTheme && !hasTone) return rawUrl;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return rawUrl;
    if (hasTheme) parsed.searchParams.set('theme', theme);
    if (hasTone) parsed.searchParams.set('tone', tone);
    return parsed.href;
  } catch {
    return rawUrl;
  }
}

const EXPIRED_DOC_IMAGE_RE = /(?:feishu\.cn|larkoffice\.com)\/space\/api\/box\/stream\/download\/asynccode/i;
const MARKDOWN_IMAGE_RE = /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
const HTML_IMG_TAG_RE = /<img\b[^>]*>/gi;

/**
 * 清洗仓内组件 Markdown 文档：
 * - 剥离已知过期的飞书临时下载图片，避免露出浏览器裂图
 * - 将仓内相对路径 `./assets/...` 或 `assets/...` 安全重写为受控资产代理 URL
 * @param {unknown} markdown
 * @param {{ urlBuilder?: (path: string) => string }} [options]
 * @returns {string}
 */
export function sanitizeComponentDocMarkdown(markdown, { urlBuilder = projectUrl } = {}) {
  if (typeof markdown !== 'string' || !markdown) return '';
  let result = markdown.replace(HTML_IMG_TAG_RE, tag => (EXPIRED_DOC_IMAGE_RE.test(tag) ? '' : tag));
  result = result.replace(MARKDOWN_IMAGE_RE, (full, alt, rawSrc) => {
    const cleanSrc = String(rawSrc || '').trim();
    if (EXPIRED_DOC_IMAGE_RE.test(cleanSrc)) return '';
    if (cleanSrc.startsWith('./assets/') || cleanSrc.startsWith('assets/')) {
      const proxied = resolveComponentPreviewImageSrc(cleanSrc, { urlBuilder });
      return proxied ? `![${alt}](${proxied})` : '';
    }
    return full;
  });
  return result.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 解析组件预览样图地址：允许安全 http/https 或相对 `./assets/...` / `assets/...`（走受控资产代理）。
 * @param {unknown} rawUrl
 * @param {{ urlBuilder?: (path: string) => string }} [options]
 */
export function resolveComponentPreviewImageSrc(rawUrl, { urlBuilder = projectUrl } = {}) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('./assets/') || trimmed.startsWith('assets/')) {
    const cleanRel = trimmed.replace(/^\.\//, '');
    if (cleanRel.includes('..') || cleanRel.includes('?') || cleanRel.includes('#')) return null;
    return urlBuilder(`/api/component-library/asset?path=${encodeURIComponent(cleanRel)}`);
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * 按组件库条目构建大小写不敏感索引，用于将 AI 回复中的反引号组件名识别为可点击芯片。
 * @param {any[]} [components]
 * @returns {Map<string, any>}
 */
export function buildComponentLookupMap(components = []) {
  /** @type {Map<string, any>} */
  const map = new Map();
  if (!Array.isArray(components)) return map;
  for (const comp of components) {
    if (!comp || !comp.id) continue;
    for (const candidate of [comp.id, comp.name, comp.zhName]) {
      if (typeof candidate === 'string' && candidate.trim()) {
        map.set(candidate.trim().toLowerCase(), comp);
      }
    }
  }
  return map;
}

/**
 * 计算分类胶囊条左右溢出渐隐蒙层状态
 * @param {{ scrollLeft?: number, clientWidth?: number, scrollWidth?: number, threshold?: number }} [metrics]
 * @returns {{ fadeLeft: boolean, fadeRight: boolean }}
 */
export function computeCategoryScrollFade({ scrollLeft = 0, clientWidth = 0, scrollWidth = 0, threshold = 2 } = {}) {
  const left = Number(scrollLeft) || 0;
  const client = Number(clientWidth) || 0;
  const total = Number(scrollWidth) || 0;
  return {
    fadeLeft: left > threshold,
    fadeRight: left + client < total - threshold,
  };
}

/**
 * 计算选中分类胶囊时应滚动到的目标 scrollLeft（保持居中或至少留 margin 余量）
 * @param {{ scrollLeft?: number, clientWidth?: number, scrollWidth?: number, itemLeft?: number, itemWidth?: number, margin?: number }} [metrics]
 * @returns {number}
 */
export function computeCategoryScrollTarget({
  scrollLeft = 0,
  clientWidth = 0,
  scrollWidth = 0,
  itemLeft = 0,
  itemWidth = 0,
  margin = 48,
} = {}) {
  const current = Number(scrollLeft) || 0;
  const client = Number(clientWidth) || 0;
  const total = Number(scrollWidth) || 0;
  const maxScroll = Math.max(0, total - client);
  if (maxScroll <= 0) return 0;
  const start = Number(itemLeft) || 0;
  const width = Number(itemWidth) || 0;
  const end = start + width;
  const safeMargin = Math.max(0, Math.min(Number(margin) || 0, Math.max(0, (client - width) / 2)));
  if (start >= current + safeMargin && end <= current + client - safeMargin) return current;
  const centered = start - (client - width) / 2;
  return Math.max(0, Math.min(maxScroll, Math.round(centered)));
}

/**
 * 解析文本中所有反引号包裹的已知组件名（纯函数，不执行代码或 HTML）。
 * @param {string} text
 * @param {any[] | Map<string, any>} componentsOrMap
 * @returns {Array<{ type: 'text', value: string } | { type: 'chip', label: string, component: any }>}
 */
export function tokenizeInlineComponentChips(text, componentsOrMap) {
  const input = typeof text === 'string' ? text : '';
  if (!input) return [];
  const lookup = componentsOrMap instanceof Map ? componentsOrMap : buildComponentLookupMap(componentsOrMap);
  if (lookup.size === 0) return [{ type: 'text', value: input }];
  /** @type {Array<{ type: 'text', value: string } | { type: 'chip', label: string, component: any }>} */
  const tokens = [];
  const re = /`([^`\n]{1,80})`/g;
  let lastIndex = 0;
  let match;
  while ((match = re.exec(input)) !== null) {
    const raw = match[1].trim();
    const matchedComp = lookup.get(raw.toLowerCase());
    if (!matchedComp) continue;
    if (match.index > lastIndex) {
      tokens.push({ type: 'text', value: input.slice(lastIndex, match.index) });
    }
    tokens.push({ type: 'chip', label: raw, component: matchedComp });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < input.length) {
    tokens.push({ type: 'text', value: input.slice(lastIndex) });
  }
  return tokens;
}

/** @param {any[]} components @param {any[]} categories */
export function buildCategoryCounts(components = [], categories = []) {
  /** @type {Map<string, number>} */
  const counts = new Map();
  for (const comp of Array.isArray(components) ? components : []) {
    const key = typeof comp?.category === 'string' ? comp.category : 'uncategorized';
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const sortedCats = [...(Array.isArray(categories) ? categories : [])].sort(
    (a, b) => (a?.order ?? 999) - (b?.order ?? 999),
  );
  const items = [
    { id: 'all', label: '全部', count: Array.isArray(components) ? components.length : 0 },
    ...sortedCats.map(cat => ({ id: cat.id, label: cat.label, count: counts.get(cat.id) ?? 0 })),
  ];
  return items;
}
