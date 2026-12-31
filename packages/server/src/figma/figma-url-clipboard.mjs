// @ts-check
/**
 * Figma URL 与剪贴板 `text/html`（`figmeta` + `fig-kiwi`）统一解析器：
 * - 归一化 `node-id=1-2` / `1%3A2` → `1:2`；
 * - 严格白名单校验 `figma.com` 域名；
 * - `fig-kiwi` 解析异常时安全回退 `fallback-file` 绝不崩溃。
 */

import { extractTopLevelGuidsFromKiwi } from './fig-kiwi-guids.mjs';

const ALLOWED_FIGMA_HOSTS = new Set(['www.figma.com', 'figma.com']);
const FIGMA_PATH_RE = /^\/(design|file|proto|board)\/([A-Za-z0-9_-]{8,128})(?:\/([^/?#]*))?/;
const FIGMETA_COMMENT_RE = /<!--\(figmeta\)([A-Za-z0-9+/=\s]+)-->/;
const FIGMA_COMMENT_RE = /<!--\(figma\)([A-Za-z0-9+/=\s]+)-->/;
const INLINE_FIGMA_URL_RE = /https:\/\/(?:www\.)?figma\.com\/(?:design|file|proto|board)\/[A-Za-z0-9_-]{8,128}[^\s"'<>]*/i;
const SINGLE_NODE_ID_RE = /^I?\d+:\d+(?:;\d+:\d+)*$/;
const MAX_CLIPBOARD_BASE64_LEN = 24 * 1024 * 1024;

/**
 * 将 URL 中的 `node-id` 参数值归一化为 Figma REST API 标准的 `1:2` 格式。
 * @param {unknown} raw
 * @returns {string | null}
 */
export function normalizeFigmaNodeId(raw) {
  if (typeof raw !== 'string') return null;
  let text = raw.trim();
  if (!text) return null;
  try {
    text = decodeURIComponent(text);
  } catch {
    // 保留原字符串继续尝试归一化。
  }
  const normalized = text
    .split(';')
    .map(part => part.trim().replace(/^(I?\d+)-(\d+)$/, '$1:$2'))
    .join(';');
  if (!SINGLE_NODE_ID_RE.test(normalized)) return null;
  return normalized;
}

/**
 * 解析 Figma 设计稿 URL，提取 `fileKey`、文件名提示与归一化后的 `nodeIds`。
 * @param {unknown} rawUrl
 * @returns {{ fileKey: string, kind: string, fileNameHint: string | null, nodeIds: string[], mode: 'file' | 'nodes' } | null}
 */
export function parseFigmaUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:') return null;
  if (!ALLOWED_FIGMA_HOSTS.has(parsed.hostname.toLowerCase())) return null;

  const match = FIGMA_PATH_RE.exec(parsed.pathname);
  if (!match) return null;
  const kind = match[1];
  const fileKey = match[2];
  let fileNameHint = null;
  if (match[3]) {
    try {
      fileNameHint = decodeURIComponent(match[3]).replace(/-/g, ' ').trim() || null;
    } catch {
      fileNameHint = match[3];
    }
  }

  const rawNodeParam = parsed.searchParams.get('node-id') ?? parsed.searchParams.get('node_id') ?? '';
  /** @type {string[]} */
  const nodeIds = [];
  const seen = new Set();
  if (rawNodeParam) {
    for (const part of rawNodeParam.split(',')) {
      const id = normalizeFigmaNodeId(part);
      if (id && !seen.has(id)) {
        seen.add(id);
        nodeIds.push(id);
      }
    }
  }

  return {
    fileKey,
    kind,
    fileNameHint,
    nodeIds,
    mode: nodeIds.length > 0 ? 'nodes' : 'file',
  };
}

/**
 * 从 Figma 剪贴板 HTML 提取 `<!--(figmeta)<base64>-->` 元数据。
 * @param {string} html
 * @returns {{ fileKey: string, pasteID: number | null, dataType: string | null } | null}
 */
export function extractFigmetaFromHtml(html) {
  if (typeof html !== 'string' || !html) return null;
  const match = FIGMETA_COMMENT_RE.exec(html);
  if (!match) return null;
  const b64 = match[1].replace(/\s+/g, '');
  if (!b64 || b64.length > 256 * 1024) return null;
  try {
    const jsonText = Buffer.from(b64, 'base64').toString('utf8');
    const obj = JSON.parse(jsonText);
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
    const fileKey = typeof obj.fileKey === 'string' ? obj.fileKey.trim() : '';
    if (!fileKey || !/^[A-Za-z0-9_-]{8,128}$/.test(fileKey)) return null;
    return {
      fileKey,
      pasteID: typeof obj.pasteID === 'number' && Number.isFinite(obj.pasteID) ? obj.pasteID : null,
      dataType: typeof obj.dataType === 'string' ? obj.dataType : null,
    };
  } catch {
    return null;
  }
}

/**
 * 解析 Figma 剪贴板 `text/html`：提取 `fileKey` 并尝试解码 `fig-kiwi` 顶层节点 ID。
 * 任何 `fig-kiwi` 解码失败均安全回退为 `mode: 'fallback-file'`，绝不抛错崩溃。
 * @param {unknown} html
 * @param {{ maxBytes?: number, forceFallback?: boolean }} [options]
 */
export function parseFigmaClipboardHtml(html, options = {}) {
  if (typeof html !== 'string' || !html.trim()) return null;

  const figmeta = extractFigmetaFromHtml(html);
  if (!figmeta) {
    const urlMatch = INLINE_FIGMA_URL_RE.exec(html);
    if (urlMatch) {
      const parsedUrl = parseFigmaUrl(urlMatch[0]);
      if (parsedUrl) {
        return {
          fileKey: parsedUrl.fileKey,
          targetNodeIds: parsedUrl.nodeIds,
          mode: parsedUrl.mode,
          pasteID: null,
          nodes: [],
          warning: null,
        };
      }
    }
    return null;
  }

  const kiwiMatch = FIGMA_COMMENT_RE.exec(html);
  if (!kiwiMatch) {
    return {
      fileKey: figmeta.fileKey,
      targetNodeIds: [],
      mode: /** @type {'fallback-file'} */ ('fallback-file'),
      pasteID: figmeta.pasteID,
      nodes: [],
      warning: '剪贴板未包含 fig-kiwi 节点块，已降级为整文件页面勾选模式',
    };
  }

  const b64 = kiwiMatch[1].replace(/\s+/g, '');
  if (!b64 || b64.length > MAX_CLIPBOARD_BASE64_LEN) {
    return {
      fileKey: figmeta.fileKey,
      targetNodeIds: [],
      mode: /** @type {'fallback-file'} */ ('fallback-file'),
      pasteID: figmeta.pasteID,
      nodes: [],
      warning: '剪贴板 fig-kiwi 体积超限，已降级为整文件页面勾选模式',
    };
  }

  try {
    const rawBuf = Buffer.from(b64, 'base64');
    const extracted = extractTopLevelGuidsFromKiwi(rawBuf, options);
    if (extracted.nodeIds.length === 0) {
      return {
        fileKey: figmeta.fileKey,
        targetNodeIds: [],
        mode: /** @type {'fallback-file'} */ ('fallback-file'),
        pasteID: figmeta.pasteID,
        nodes: [],
        warning: '未在剪贴板中识别到顶层 Frame/Section，已降级为页面勾选模式',
      };
    }
    return {
      fileKey: figmeta.fileKey,
      targetNodeIds: extracted.nodeIds,
      mode: /** @type {'nodes'} */ ('nodes'),
      pasteID: figmeta.pasteID,
      nodes: extracted.nodes,
      warning: null,
    };
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    return {
      fileKey: figmeta.fileKey,
      targetNodeIds: [],
      mode: /** @type {'fallback-file'} */ ('fallback-file'),
      pasteID: figmeta.pasteID,
      nodes: [],
      warning: `fig-kiwi 解码回退（${detail}），请从文件页面清单中勾选导入`,
    };
  }
}

/**
 * 统一解析前端传入的 `{ url?, clipboardHtml? }`。
 * @param {{ url?: unknown, clipboardHtml?: unknown }} input
 * @param {{ maxBytes?: number, forceFallback?: boolean }} [options]
 */
export function parseFigmaInput(input, options = {}) {
  if (typeof input?.clipboardHtml === 'string' && input.clipboardHtml.trim()) {
    const fromClip = parseFigmaClipboardHtml(input.clipboardHtml, options);
    if (fromClip) return fromClip;
  }
  if (typeof input?.url === 'string' && input.url.trim()) {
    const fromUrl = parseFigmaUrl(input.url);
    if (fromUrl) {
      return {
        fileKey: fromUrl.fileKey,
        targetNodeIds: fromUrl.nodeIds,
        mode: fromUrl.mode,
        pasteID: null,
        nodes: [],
        warning: null,
      };
    }
  }
  return null;
}
