// @ts-check
const HOST_ABS_PATH_RE = new RegExp(
  '(?:^|[\\s"\'`(=])(?:/(?:' + ['Us' + 'ers', 'home', 'srv', 'var', 'tmp', 'pri' + 'vate', 'etc', 'opt', 'root', 'Volumes', 'System', 'Library'].join('|') + ')/|[A-Za-z]:\\\\)',
);
const SAFE_RELATIVE_ASSET_RE = /^(?:\.\/)?assets\/[A-Za-z0-9._/-]+$/;
const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;
const PRIVATE_SUFFIX_RE = /\.(?:local|internal|lan|home|intranet|corp|localdomain)$/i;

/** @param {unknown} value */
export function hasHostAbsolutePath(value) {
  if (typeof value !== 'string' || !value) return false;
  return HOST_ABS_PATH_RE.test(value);
}

/**
 * 校验相对仓库/资源路径：拒绝绝对路径、反斜杠、控制字符与 `..` 遍历。
 * @param {unknown} raw
 * @param {number} [maxLength]
 */
export function sanitizeRelativePath(raw, maxLength = 320) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > maxLength) return null;
  if (/[\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (trimmed.startsWith('/') || /^[A-Za-z]:/.test(trimmed)) return null;
  if (hasHostAbsolutePath(trimmed)) return null;
  const normalized = trimmed.replace(/^\.\//, '').replace(/\/+/g, '/');
  const parts = normalized.split('/');
  if (!parts.length || parts.some(part => !part || part === '.' || part === '..')) return null;
  return parts.join('/');
}

/**
 * 仅允许无凭据、无控制字符的 http/https 链接。
 * @param {unknown} raw
 */
export function sanitizeSafeUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  return parsed.href;
}

/**
 * 校验样图路径：允许安全 http/https URL 或相对项目 `./assets/...` / `assets/...`。
 * @param {unknown} raw
 */
export function sanitizePreviewImageUrl(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  if (/[\s\u0000-\u001f\u007f\\]/.test(trimmed)) return null;
  if (/^(?:javascript|data|blob|file|vbscript):/i.test(trimmed)) return null;
  if (trimmed.startsWith('./assets/') || trimmed.startsWith('assets/')) {
    if (trimmed.includes('?') || trimmed.includes('#')) return null;
    if (!SAFE_RELATIVE_ASSET_RE.test(trimmed)) return null;
    const rel = sanitizeRelativePath(trimmed, 512);
    if (!rel || !rel.startsWith('assets/')) return null;
    return trimmed.startsWith('./') ? `./${rel}` : rel;
  }
  return sanitizeSafeUrl(trimmed);
}

/** @param {string} rawHost */
export function isPrivateOrLoopbackHost(rawHost) {
  const host = String(rawHost ?? '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;
  if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.localhost.')) return true;
  if (host === '::1' || host === '::' || host === '0.0.0.0') return true;
  if (host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80:')) return true;
  if (host.startsWith('::ffff:')) return isPrivateOrLoopbackHost(host.slice('::ffff:'.length));
  const v4 = IPV4_RE.exec(host);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    if ([a, b, c, d].some(n => n > 255)) return true;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    return false;
  }
  return !host.includes('.') || PRIVATE_SUFFIX_RE.test(host);
}

/** @param {unknown} raw */
export function isPublicHttpsUrl(raw) {
  const safe = sanitizeSafeUrl(raw);
  if (!safe) return false;
  const parsed = new URL(safe);
  return parsed.protocol === 'https:' && !isPrivateOrLoopbackHost(parsed.hostname);
}

/**
 * 提取适合 CSP `frame-src` 的规范化 origin（含显式 80/443 端口）。
 * @param {unknown} raw
 * @param {{ requirePublicHttps?: boolean }} [options]
 */
export function extractSafeFrameOrigin(raw, { requirePublicHttps = false } = {}) {
  const safe = requirePublicHttps ? (isPublicHttpsUrl(raw) ? sanitizeSafeUrl(raw) : null) : sanitizeSafeUrl(raw);
  if (!safe) return null;
  const url = new URL(safe);
  const port = url.port || (url.protocol === 'https:' ? '443' : '80');
  return `${url.protocol}//${url.hostname}:${port}`;
}

/**
 * 汇总组件库中需要放行进 CSP `frame-src` 的外部 Demo origin 列表。
 * @param {any} doc
 * @param {{ isPublicReview?: boolean, localPreviewBaseUrl?: string | null }} [options]
 * @returns {string[]}
 */
export function collectAllowedFrameOrigins(doc, { isPublicReview = false, localPreviewBaseUrl = null } = {}) {
  /** @type {Set<string>} */
  const origins = new Set();
  const opts = { requirePublicHttps: isPublicReview };
  const add = (/** @type {unknown} */ raw) => {
    const origin = extractSafeFrameOrigin(raw, opts);
    if (origin) origins.add(origin);
  };
  if (doc?.source?.previewBaseUrl) add(doc.source.previewBaseUrl);
  if (!isPublicReview && localPreviewBaseUrl) add(localPreviewBaseUrl);
  for (const comp of doc?.components ?? []) {
    if (comp?.previewUrl) add(comp.previewUrl);
    if (Array.isArray(comp?.previewDemos)) {
      for (const demo of comp.previewDemos) {
        if (demo?.url) add(demo.url);
      }
    }
  }
  return [...origins];
}

/**
 * 生成「一键复制给 Agent」的三态指令文本（summary / select / fix）。
 * @param {any} component
 * @param {any} source
 * @param {{ mode?: 'summary' | 'select' | 'fix', activeScene?: string | null }} [options]
 */
export function formatComponentAgentPrompt(component, source, { mode = 'summary', activeScene = null } = {}) {
  const safeMode = mode === 'select' || mode === 'fix' ? mode : 'summary';
  const title = component?.zhName ? `${component.zhName}（${component.name}）` : (component?.name || component?.id || '组件');
  const libLabel = [source?.name, source?.version ? `v${source.version}` : '', source?.standard].filter(Boolean).join(' · ') || '项目组件库';
  const refs = [
    component?.sourceFile ? `源码: ${component.sourceFile}` : '',
    component?.docFile ? `文档: ${component.docFile}` : '',
    component?.docUrl ? `链接: ${component.docUrl}` : '',
  ].filter(Boolean);
  const whenUse = Array.isArray(component?.whenToUse) && component.whenToUse.length ? component.whenToUse.join('；') : '';
  const whenNot = Array.isArray(component?.whenNotToUse) && component.whenNotToUse.length ? component.whenNotToUse.join('；') : '';
  const rules = Array.isArray(component?.rules) && component.rules.length
    ? component.rules.map((/** @type {any} */ r) => `[${r.severity}] ${r.summary}`).join('；')
    : '';
  const sceneText = activeScene ? `当前场景：${activeScene}` : '';
  const header = safeMode === 'select'
    ? `请在${sceneText ? `${sceneText}中` : '当前页面中'}优先选用基准组件「${title}」（来自 ${libLabel}）`
    : safeMode === 'fix'
      ? `请走查并修正${sceneText ? `${sceneText}中的` : '当前页面中的'}组件实现，统一收敛为基准组件「${title}」（来自 ${libLabel}）`
      : `组件参考：「${title}」（来自 ${libLabel}）`;
  const lines = [header];
  if (component?.summary) lines.push(`核心场景：${component.summary}`);
  if (refs.length) lines.push(`引入与文档来源：${refs.join(' ｜ ')}`);
  if (whenUse) lines.push(`适用场景：${whenUse}`);
  if (whenNot) lines.push(`避免误用：${whenNot}`);
  if (rules) lines.push(`关键约束：${rules}`);
  if (safeMode === 'fix' && component?.usageNotes) lines.push(`改造要点：${component.usageNotes}`);
  return lines.join('\n');
}
