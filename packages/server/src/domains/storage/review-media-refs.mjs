// @ts-check
import path from 'node:path';

const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i;
/** @param {unknown} id @returns {id is string} */
const isValidUuid = id => typeof id === 'string' && UUID_RE.test(id);
/** @param {unknown} value @returns {unknown[]} */
const toList = value => (Array.isArray(value) ? value : []);

/** @type {Readonly<Record<string, Readonly<{ kind: string, mime: string, ext: string, defaultName: string }>>>} */
export const MEDIA_MIME_SPECS = Object.freeze({
  'video/mp4': Object.freeze({ kind: 'video', mime: 'video/mp4', ext: 'mp4', defaultName: '视频.mp4' }),
  'audio/webm': Object.freeze({ kind: 'audio', mime: 'audio/webm', ext: 'webm', defaultName: '语音.webm' }),
  'audio/mp4': Object.freeze({ kind: 'audio', mime: 'audio/mp4', ext: 'm4a', defaultName: '语音.m4a' }),
  'image/webp': Object.freeze({ kind: 'crop', mime: 'image/webp', ext: 'webp', defaultName: '落点裁剪.webp' }),
});

export const LIVE_MEDIA_REF_FILES = Object.freeze(['annotations.json', 'changes.json', 'changes.archive.json']);
export const SECONDARY_MEDIA_REF_FILES = Object.freeze(['changes.json', 'changes.archive.json']);

/** @param {unknown} raw @returns {string} */
export function normalizeMediaMime(raw) {
  if (typeof raw !== 'string') return '';
  return raw.split(';', 1)[0].trim().toLowerCase();
}

/**
 * 收集单条评论/修改单/冻结条目内的落点裁剪图与附件媒体引用（兼容 `x-attachments`/`attachments` 与 `x-replies`/`replies`）。
 * @param {unknown} rawItem
 * @param {Map<string, Readonly<{ kind: string, mime: string, ext: string, defaultName: string }>>} refs
 */
function collectItemMediaRefs(rawItem, refs) {
  if (!rawItem || typeof rawItem !== 'object') return;
  const item = /** @type {Record<string, unknown>} */ (rawItem);
  for (const anchorCandidate of [item['x-anchor'], item.anchor]) {
    const anchor = /** @type {{ cropRef?: { id?: unknown } } | null | undefined} */ (anchorCandidate);
    const cropId = anchor?.cropRef?.id;
    if (isValidUuid(cropId)) {
      refs.set(cropId.toLowerCase(), MEDIA_MIME_SPECS['image/webp']);
    }
  }
  const replies = [...toList(item['x-replies']), ...toList(item.replies)];
  for (const entry of [item, ...replies]) {
    const rec = /** @type {Record<string, unknown> | null | undefined} */ (entry);
    const attachments = [...toList(rec?.['x-attachments']), ...toList(rec?.attachments)];
    for (const rawAtt of attachments) {
      const att = /** @type {{ id?: unknown, mime?: unknown, kind?: unknown } | null | undefined} */ (rawAtt);
      if (!isValidUuid(att?.id)) continue;
      const spec = MEDIA_MIME_SPECS[normalizeMediaMime(att.mime)];
      if (spec && att.kind === spec.kind) {
        refs.set(att.id.toLowerCase(), spec);
      }
    }
  }
}

/**
 * 扫描 `annotations.json`、`changes.json` 或 `changes.archive.json` 中全部存活媒体引用（含 `items` 与 `batches[].frozenItems`）。
 * @param {{ items?: unknown, batches?: unknown } | null | undefined} data
 */
export function mediaReferences(data) {
  /** @type {Map<string, Readonly<{ kind: string, mime: string, ext: string, defaultName: string }>>} */
  const refs = new Map();
  for (const item of toList(data?.items)) {
    collectItemMediaRefs(item, refs);
  }
  for (const rawBatch of toList(data?.batches)) {
    const batch = /** @type {{ frozenItems?: unknown } | null | undefined} */ (rawBatch);
    for (const frozenItem of toList(batch?.frozenItems)) {
      collectItemMediaRefs(frozenItem, refs);
    }
  }
  return refs;
}

/**
 * 从指定描述文件清单读取并合并全部存活媒体引用（不存在的文件静默跳过）。
 * @param {string} descDir
 * @param {readonly string[]} fileNames
 * @param {(file: string) => Promise<{ readFile: (enc: BufferEncoding) => Promise<string>, close: () => Promise<void> } | undefined>} openRegular
 */
export async function readMediaRefsFromFiles(descDir, fileNames, openRegular) {
  /** @type {Map<string, Readonly<{ kind: string, mime: string, ext: string, defaultName: string }>>} */
  const refs = new Map();
  for (const fileName of fileNames) {
    const handle = await openRegular(path.join(descDir, fileName));
    if (!handle) continue;
    try {
      const data = JSON.parse(await handle.readFile('utf8'));
      for (const [k, v] of mediaReferences(data)) refs.set(k, v);
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    } finally {
      await handle.close();
    }
  }
  return refs;
}
