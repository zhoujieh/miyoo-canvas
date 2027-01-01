// @ts-check

const FIGMETA_MARKER = '<!--(figmeta)';
const FIGMA_URL_PATH_RE = /^\/(design|file|proto)\/([A-Za-z0-9]+)(?:\/([^/?#]*))?(?:\/.*)?$/;
const FIGMA_ALLOWED_HOSTS = new Set(['figma.com', 'www.figma.com']);
const NORMALIZED_NODE_ID_RE = /^\d+:\d+$/;

/**
 * 归一化 Figma URL 中的 node-id 参数（如 "1-2" 或 "1%3A2" → "1:2"）
 * @param {string | null | undefined} rawNodeId
 * @returns {string | null}
 */
export function normalizeFigmaNodeId(rawNodeId) {
  if (typeof rawNodeId !== 'string') return null;
  let decoded = rawNodeId.trim();
  if (!decoded) return null;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    return null;
  }
  const normalized = decoded.replace(/-/g, ':').trim();
  return NORMALIZED_NODE_ID_RE.test(normalized) ? normalized : null;
}

/**
 * 客户端快速校验 Figma 链接（design / file / proto）并提取 fileKey 与归一化 nodeId
 * @param {unknown} rawUrl
 * @returns {{
 *   valid: true,
 *   url: string,
 *   kind: 'design' | 'file' | 'proto',
 *   fileKey: string,
 *   fileName: string | null,
 *   nodeId: string | null,
 * } | null}
 */
export function parseFigmaUrlPreview(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || /\s/.test(trimmed)) return null;
  /** @type {URL} */
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!FIGMA_ALLOWED_HOSTS.has(parsed.hostname.toLowerCase())) return null;
  const match = FIGMA_URL_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const kind = /** @type {'design' | 'file' | 'proto'} */ (match[1]);
  const fileKey = match[2];
  let fileName = null;
  if (match[3]) {
    try {
      fileName = decodeURIComponent(match[3]).replace(/-/g, ' ').trim() || null;
    } catch {
      fileName = match[3];
    }
  }
  const nodeId = normalizeFigmaNodeId(parsed.searchParams.get('node-id'));
  return {
    valid: true,
    url: parsed.href,
    kind,
    fileKey,
    fileName,
    nodeId,
  };
}

/**
 * 安全读取剪贴板指定 MIME 数据
 * @param {any} clipboardData
 * @param {string} mime
 * @returns {string}
 */
function safeGetClipboardData(clipboardData, mime) {
  if (!clipboardData || typeof clipboardData.getData !== 'function') return '';
  try {
    const value = clipboardData.getData(mime);
    return typeof value === 'string' ? value : '';
  } catch {
    return '';
  }
}

/**
 * 检测剪贴板内容是否为 Figma 复制图层信封或 Figma 链接
 * 优先级：text/html 中的 <!--(figmeta) → 纯文本 Figma 链接 → null（交回现有粘贴链路）
 * @param {any} clipboardData
 * @returns {(
 *   | { kind: 'figma-clipboard', clipboardHtml: string }
 *   | { kind: 'figma-url', url: string, fileKey: string, nodeId: string | null, fileKind: 'design' | 'file' | 'proto' }
 *   | null
 * )}
 */
export function detectFigmaClipboardOrUrl(clipboardData) {
  if (!clipboardData) return null;
  const html = safeGetClipboardData(clipboardData, 'text/html');
  if (html && html.includes(FIGMETA_MARKER)) {
    return { kind: 'figma-clipboard', clipboardHtml: html };
  }
  const text = safeGetClipboardData(clipboardData, 'text/plain');
  const preview = parseFigmaUrlPreview(text);
  if (preview) {
    return {
      kind: 'figma-url',
      url: preview.url,
      fileKey: preview.fileKey,
      nodeId: preview.nodeId,
      fileKind: preview.kind,
    };
  }
  return null;
}
