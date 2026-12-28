// @ts-check
const LINKS_STORAGE_PREFIX = 'miyoo-docs-browser-links-v1:';
const MAX_SAVED_LINKS = 15;

export const DOCS_BROWSER_PANE_KIND = 'docs-browser';
export const DOCS_BROWSER_DEFAULT_TITLE = '网页文档';

/**
 * 规范化用户输入的网页地址：
 * - 自动补齐 https://（localhost / 127.0.0.1 默认补齐 http://）；
 * - 拒绝非 http(s) 危险协议（如 javascript:、file:、data:）。
 * @param {unknown} rawInput
 * @returns {string | null}
 */
export function normalizeBrowserUrl(rawInput) {
  if (typeof rawInput !== 'string') return null;
  const trimmed = rawInput.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;

  let candidate = trimmed;
  if (!/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(candidate)) {
    if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(candidate) && !/^(?:localhost|\d{1,3}(?:\.\d{1,3}){3}):\d+/.test(candidate)) {
      return null;
    }
    const isLocal = /^(?:localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(?:\/|$)/i.test(candidate);
    candidate = `${isLocal ? 'http' : 'https'}://${candidate}`;
  }

  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.href;
  } catch {
    return null;
  }
}

/**
 * 按页面真实标题或域名派生右侧 Tab 标题。
 * @param {unknown} title
 * @param {unknown} url
 * @param {string} [fallback]
 * @returns {string}
 */
export function deriveTabTitle(title, url, fallback = DOCS_BROWSER_DEFAULT_TITLE) {
  const cleanTitle = typeof title === 'string' ? title.trim() : '';
  if (cleanTitle && cleanTitle !== 'about:blank') {
    return cleanTitle.length > 24 ? `${cleanTitle.slice(0, 23)}…` : cleanTitle;
  }
  const normalized = normalizeBrowserUrl(url);
  if (normalized) {
    try {
      const parsed = new URL(normalized);
      return parsed.hostname.replace(/^www\./, '');
    } catch { /* 回退默认标题 */ }
  }
  return fallback;
}

/**
 * 按当前项目 slug 在 localStorage 持久化记住最近/常用网页链接（如飞书 PRD / 接口文档）。
 * @param {Storage | null | undefined} storage
 * @param {string} [projectSlug]
 */
export function createProjectLinksStore(storage, projectSlug = 'default') {
  const slug = typeof projectSlug === 'string' && projectSlug.trim() ? projectSlug.trim() : 'default';
  const key = `${LINKS_STORAGE_PREFIX}${slug}`;

  /** @returns {Array<{ url: string, title: string, updatedAt: number }>} */
  function list() {
    if (!storage || typeof storage.getItem !== 'function') return [];
    try {
      const raw = storage.getItem(key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter(item => item && typeof item.url === 'string' && normalizeBrowserUrl(item.url))
        .map(item => ({
          url: /** @type {string} */ (normalizeBrowserUrl(item.url)),
          title: typeof item.title === 'string' && item.title.trim() ? item.title.trim() : deriveTabTitle('', item.url),
          updatedAt: Number(item.updatedAt) || 0,
        }))
        .slice(0, MAX_SAVED_LINKS);
    } catch {
      return [];
    }
  }

  /** @param {Array<{ url: string, title: string, updatedAt: number }>} entries */
  function save(entries) {
    if (!storage || typeof storage.setItem !== 'function') return;
    try {
      storage.setItem(key, JSON.stringify(entries.slice(0, MAX_SAVED_LINKS)));
    } catch {
      // 存储不可写时忽略。
    }
  }

  /** @param {{ url: string, title?: string }} entry */
  function record({ url, title = '' }) {
    const safeUrl = normalizeBrowserUrl(url);
    if (!safeUrl) return list();
    const existing = list().filter(item => item.url !== safeUrl);
    const next = [
      {
        url: safeUrl,
        title: deriveTabTitle(title, safeUrl),
        updatedAt: Date.now(),
      },
      ...existing,
    ].slice(0, MAX_SAVED_LINKS);
    save(next);
    return next;
  }

  /** @param {string} url */
  function remove(url) {
    const safeUrl = normalizeBrowserUrl(url) || url;
    const next = list().filter(item => item.url !== safeUrl);
    save(next);
    return next;
  }

  return { key, list, record, remove };
}

/**
 * 计算 CDP 修饰键位掩码（Alt=1, Ctrl=2, Meta=4, Shift=8）。
 * @param {{ altKey?: boolean, ctrlKey?: boolean, metaKey?: boolean, shiftKey?: boolean } | null | undefined} event
 */
export function computeCdpModifiers(event) {
  let modifiers = 0;
  if (event?.altKey) modifiers |= 1;
  if (event?.ctrlKey) modifiers |= 2;
  if (event?.metaKey) modifiers |= 4;
  if (event?.shiftKey) modifiers |= 8;
  return modifiers;
}

/**
 * 将 DOM WheelEvent 映射为 CDP Input.dispatchMouseEvent(mouseWheel) 载荷，
 * 保留 macOS 触控板双指滚动的细腻像素增量并处理行/页模式。
 * @param {any} event
 * @param {{ left?: number, top?: number, height?: number } | null | undefined} rect
 */
export function mapWheelEventToCdp(event, rect) {
  const factor = event?.deltaMode === 1 ? 32 : (event?.deltaMode === 2 ? Math.max(240, rect?.height || 600) : 1);
  const x = Math.max(0, Math.round((Number(event?.clientX) || 0) - (Number(rect?.left) || 0)));
  const y = Math.max(0, Math.round((Number(event?.clientY) || 0) - (Number(rect?.top) || 0)));
  return {
    type: 'mouseWheel',
    x,
    y,
    deltaX: (Number(event?.deltaX) || 0) * factor,
    deltaY: (Number(event?.deltaY) || 0) * factor,
    modifiers: computeCdpModifiers(event),
  };
}

/** @type {Readonly<Record<string, number>>} */
const KEY_CODE_MAP = Object.freeze({
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Escape: 27,
  Space: 32,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
});

/** @type {Readonly<Record<string, string>>} */
const MAC_EDIT_COMMANDS = Object.freeze({
  a: 'selectAll',
  c: 'copy',
  v: 'paste',
  x: 'cut',
  z: 'undo',
});

/**
 * 将 DOM KeyboardEvent 映射为 CDP Input.dispatchKeyEvent 载荷，
 * 支持 macOS Cmd+C/V/A/Z/X 编辑命令透传与常规控制键。
 * @param {any} event
 * @param {string} [type]
 */
export function mapKeyEventToCdp(event, type = 'rawKeyDown') {
  const key = typeof event?.key === 'string' ? event.key : '';
  const code = typeof event?.code === 'string' ? event.code : '';
  const modifiers = computeCdpModifiers(event);
  const lowerKey = key.toLowerCase();
  const isPrintable = key.length === 1 && !event?.metaKey && !event?.ctrlKey && !event?.altKey;
  const windowsVirtualKeyCode =
    Number(event?.keyCode)
    || KEY_CODE_MAP[key]
    || (key.length === 1 ? key.toUpperCase().charCodeAt(0) : 0);

  const commands = [];
  if (type === 'rawKeyDown' && (event?.metaKey || event?.ctrlKey) && !event?.altKey) {
    if (lowerKey === 'z' && event?.shiftKey) {
      commands.push('redo');
    } else if (Object.hasOwn(MAC_EDIT_COMMANDS, lowerKey)) {
      commands.push(MAC_EDIT_COMMANDS[lowerKey]);
    }
  }

  return {
    type,
    key,
    code,
    modifiers,
    windowsVirtualKeyCode,
    ...(isPrintable ? { text: key, unmodifiedText: key } : {}),
    ...(commands.length > 0 ? { commands } : {}),
  };
}

/**
 * 将鼠标按钮编号映射为 CDP button 名称。
 * @param {number} button
 */
export function mapMouseButtonToCdp(button) {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}
