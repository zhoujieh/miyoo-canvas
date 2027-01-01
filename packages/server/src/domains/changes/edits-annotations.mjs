// @ts-check
import { forcePublicAnnotationTrust, normalizeElementAnchor } from '@miyoo/schema/element-anchor';
import { MediaError } from '../storage/review-media.mjs';

const MiB = 1024 ** 2;
export const DEFAULT_MAX_ANNOTATION_ITEMS = 500;
export const DEFAULT_MAX_ANNOTATION_BYTES = 16 * MiB;

const ANNOTATION_FIELDS = [
  'id', 'scene', 'point', 'text', 'author', 'createdAt', 'status',
  'route', 'device', 'scrollY', 'sceneTitle', 'anchor', 'anchorId',
];

export const DELETED_ANNOTATIONS_KEY = 'x-deleted-annotations';
export const DELETED_REPLIES_KEY = 'x-deleted-replies';
export const MAX_TRANSCRIPT_LENGTH = 10_000;

/** @param {any} entry @param {string} at @param {any} reject */
function cleanTranscript(entry, at, reject) {
  if (!Object.hasOwn(entry, 'x-transcript')) return entry;
  const raw = entry['x-transcript'];
  if (raw === null || raw === undefined) {
    const rest = { ...entry };
    delete rest['x-transcript'];
    return rest;
  }
  if (typeof raw !== 'string') {
    reject(422, 'PATCH_INVALID', at + '/x-transcript', '逐字稿必须是字符串');
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    const rest = { ...entry };
    delete rest['x-transcript'];
    return rest;
  }
  if (trimmed.length > MAX_TRANSCRIPT_LENGTH) {
    reject(422, 'PATCH_INVALID', at + '/x-transcript', `逐字稿不能超过 ${MAX_TRANSCRIPT_LENGTH} 字`);
  }
  return { ...entry, 'x-transcript': trimmed };
}

/** @param {any} data @param {string} id @param {string} [deletedAt] */
function recordAnnotationTombstone(data, id, deletedAt = new Date().toISOString()) {
  const existing = Array.isArray(data[DELETED_ANNOTATIONS_KEY])
    ? data[DELETED_ANNOTATIONS_KEY].filter((/** @type {any} */ entry) => entry && typeof entry.id === 'string' && entry.id !== id)
    : [];
  existing.push({ id, deletedAt });
  data[DELETED_ANNOTATIONS_KEY] = existing;
}

/** @param {any} data @param {string} id */
function clearAnnotationTombstone(data, id) {
  if (!Array.isArray(data[DELETED_ANNOTATIONS_KEY])) return;
  const next = data[DELETED_ANNOTATIONS_KEY].filter((/** @type {any} */ entry) => entry && entry.id !== id);
  if (next.length) data[DELETED_ANNOTATIONS_KEY] = next;
  else delete data[DELETED_ANNOTATIONS_KEY];
}

/** @param {any} data @param {string} annotationId @param {string} replyId @param {string} [deletedAt] */
function recordReplyTombstone(data, annotationId, replyId, deletedAt = new Date().toISOString()) {
  const existing = Array.isArray(data[DELETED_REPLIES_KEY])
    ? data[DELETED_REPLIES_KEY].filter(
        (/** @type {any} */ entry) => entry && !(entry.annotationId === annotationId && entry.replyId === replyId),
      )
    : [];
  existing.push({ annotationId, replyId, deletedAt });
  data[DELETED_REPLIES_KEY] = existing;
}

/** @param {any} data @param {string} annotationId @param {string} replyId */
function clearReplyTombstone(data, annotationId, replyId) {
  if (!Array.isArray(data[DELETED_REPLIES_KEY])) return;
  const next = data[DELETED_REPLIES_KEY].filter(
    (/** @type {any} */ entry) => entry && !(entry.annotationId === annotationId && entry.replyId === replyId),
  );
  if (next.length) data[DELETED_REPLIES_KEY] = next;
  else delete data[DELETED_REPLIES_KEY];
}

/**
 * 校验公网评审模式下标注写请求的 X-Miyoo-Page-Token 与同源 Fetch Metadata。
 */
/** @param {any} request @param {{ verifyPageToken?: any, requirePageToken?: boolean, reject: any }} opts */
export function assertAnnotationWriteAuth(request, { verifyPageToken, requirePageToken, reject }) {
  if (!requirePageToken) return;
  const fetchSite = request.headers['sec-fetch-site'];
  if (fetchSite !== undefined && fetchSite !== 'same-origin') {
    reject(403, 'CROSS_SITE_FORBIDDEN', '', '禁止跨站修改标注');
  }
  const pageToken = request.headers['x-miyoo-page-token'];
  if (typeof pageToken !== 'string' || !pageToken || typeof verifyPageToken !== 'function' || !verifyPageToken(pageToken)) {
    reject(403, 'PAGE_TOKEN_INVALID', '', '可信画布页面令牌缺失或无效');
  }
}

/**
 * 执行标注文档变更（支持公网评审匿名作者签名凭证收窄与单项目条数/体积配额护栏）。
 */
/** @param {any} data @param {any} body @param {any} media @param {any} helpers */
export async function applyAnnotationEdit(
  data,
  body,
  media,
  {
    requireObject,
    requireId,
    requireText,
    requireDevice,
    reject,
    publicActor = null,
    maxAnnotationItems = DEFAULT_MAX_ANNOTATION_ITEMS,
  },
) {
  requireObject(body, ['op', 'id', 'item', 'changes', 'reply', 'replyId', 'text', 'index'], '/annotations.json');
  if (data.items !== undefined && !Array.isArray(data.items)) {
    reject(422, 'STRUCTURE_INVALID', '/annotations.json/items', '现有标注列表格式无效');
  }
  data.items ??= [];

  /** @param {any} entry @param {string} at */
  async function cleanAttachments(entry, at) {
    if (!Object.hasOwn(entry, 'x-attachments')) return entry;
    try {
      return { ...entry, 'x-attachments': await media.sanitize(entry['x-attachments']) };
    } catch (error) {
      if (!(error instanceof MediaError)) throw error;
      reject(422, 'PATCH_INVALID', at + '/x-attachments', error.message);
    }
  }

  if (body.op === 'add' || body.op === 'restore') {
    const isRestore = body.op === 'restore';
    const insertAt = isRestore && Number.isInteger(body.index)
      ? Math.max(0, Math.min(body.index, data.items.length))
      : data.items.length;
    const at = '/annotations.json/items/' + insertAt;
    requireObject(body.item, ANNOTATION_FIELDS, at, true);
    requireId(body.item.id, at + '/id');
    requireText(body.item.text, at + '/text');
    if (Object.hasOwn(body.item, 'device')) requireDevice(body.item.device, at + '/device');
    if (publicActor) {
      if (Object.hasOwn(body.item, 'status') && body.item.status !== 'open') {
        reject(403, 'PUBLIC_FORBIDDEN', at + '/status', '公网评审访客无权创建或恢复非 open 状态标注');
      }
      if (isRestore) {
        if (body.item['x-reviewer-id'] !== publicActor.viewerAuthorId) {
          reject(403, 'PUBLIC_FORBIDDEN', at, '仅可恢复本人创建的标注');
        }
      } else if (Object.hasOwn(body.item, 'x-replies') && body.item['x-replies'] !== undefined) {
        reject(403, 'PUBLIC_FORBIDDEN', at + '/x-replies', '公网评审访客不能在创建标注时附带回复');
      }
    }
    if (data.items.some((/** @type {any} */ item) => item?.id === body.item.id)) {
      reject(422, 'ID_DUPLICATE', '/annotations.json/items', '标注 ID 已存在');
    }
    if (Number.isInteger(maxAnnotationItems) && maxAnnotationItems > 0 && data.items.length >= maxAnnotationItems) {
      reject(413, 'QUOTA_EXCEEDED', '/annotations.json/items', `单项目标注数量已达上限（${maxAnnotationItems} 条）`);
    }
    let item = await cleanAttachments(body.item, at);
    item = cleanTranscript(item, at, reject);
    if (Object.hasOwn(item, 'x-replies') && item['x-replies'] !== undefined) {
      if (!Array.isArray(item['x-replies'])) {
        reject(422, 'PATCH_INVALID', at + '/x-replies', '回复列表必须是数组');
      }
      const seenReplyIds = new Set();
      const validatedReplies = [];
      for (let replyIdx = 0; replyIdx < item['x-replies'].length; replyIdx += 1) {
        const rawReply = item['x-replies'][replyIdx];
        const replyAt = at + '/x-replies/' + replyIdx;
        requireObject(rawReply, ['id', 'text', 'author', 'createdAt'], replyAt, true);
        requireId(rawReply.id, replyAt + '/id');
        if (seenReplyIds.has(rawReply.id)) {
          reject(422, 'ID_DUPLICATE', replyAt + '/id', '回复 ID 重复');
        }
        seenReplyIds.add(rawReply.id);
        if (publicActor && rawReply['x-reviewer-id'] !== publicActor.viewerAuthorId) {
          reject(403, 'PUBLIC_FORBIDDEN', replyAt, '仅可恢复本人发表的回复');
        }
        let cleaned = await cleanAttachments(rawReply, replyAt);
        cleaned = cleanTranscript(cleaned, replyAt, reject);
        requireText(cleaned.text, replyAt + '/text', Boolean(cleaned['x-attachments']?.length));
        if (!(typeof cleaned.author === 'string' &&
              typeof cleaned.createdAt === 'string' && Number.isFinite(Date.parse(cleaned.createdAt)))) {
          reject(422, 'PATCH_INVALID', replyAt, '回复需要内容、作者和时间');
        }
        if (publicActor) {
          cleaned['x-reviewer-id'] = publicActor.viewerAuthorId;
        }
        validatedReplies.push(cleaned);
      }
      item['x-replies'] = validatedReplies;
    }
    if (item['x-anchor'] && typeof item['x-anchor'] === 'object') {
      const normalizedAnchor = normalizeElementAnchor(item['x-anchor'], {
        sceneId: item.scene,
        route: item.route,
        point: item.point,
        scrollY: item.scrollY,
        trustDomain: publicActor ? 'public' : (item['x-trust-domain'] === 'public' ? 'public' : 'local'),
      });
      item['x-anchor'] = normalizedAnchor;
      item.anchorId = normalizedAnchor.anchorId;
    } else if (item.anchor && typeof item.anchor === 'object') {
      const normalizedAnchor = normalizeElementAnchor(item.anchor, {
        sceneId: item.scene,
        route: item.route,
        point: item.point,
        scrollY: item.scrollY,
        trustDomain: publicActor ? 'public' : (item['x-trust-domain'] === 'public' ? 'public' : 'local'),
      });
      item.anchor = normalizedAnchor;
      item.anchorId = normalizedAnchor.anchorId;
    }
    if (publicActor) {
      item['x-reviewer-id'] = publicActor.viewerAuthorId;
      item = forcePublicAnnotationTrust(item);
    }
    clearAnnotationTombstone(data, item.id);
    if (isRestore && Array.isArray(item['x-replies'])) {
      for (const reply of item['x-replies']) {
        clearReplyTombstone(data, item.id, reply.id);
      }
    }
    if (isRestore) data.items.splice(insertAt, 0, item);
    else data.items.push(item);
    return;
  }

  requireId(body.id, '/annotations.json/items');
  const index = data.items.findIndex((/** @type {any} */ item) => item?.id === body.id);
  if (index < 0) reject(422, 'PATCH_TARGET_MISSING', '/annotations.json/items', '标注已不存在');
  const at = '/annotations.json/items/' + index;
  const item = data.items[index];
  const key = 'x-replies';
  const repliesAt = at + '/' + key;

  switch (body.op) {
    case 'update':
      requireObject(body.changes, ['text', 'status'], at);
      if (publicActor) {
        if (Object.hasOwn(body.changes, 'status')) {
          reject(403, 'PUBLIC_FORBIDDEN', at + '/status', '公网评审访客无权修改标注状态');
        }
        if (item['x-reviewer-id'] !== publicActor.viewerAuthorId) {
          reject(403, 'PUBLIC_FORBIDDEN', at, '仅可编辑本人创建的标注');
        }
      }
      if (Object.hasOwn(body.changes, 'text')) requireText(body.changes.text, at + '/text');
      Object.assign(item, body.changes);
      break;
    case 'delete':
      if (publicActor && item['x-reviewer-id'] !== publicActor.viewerAuthorId) {
        reject(403, 'PUBLIC_FORBIDDEN', at, '仅可删除本人创建的标注');
      }
      data.items.splice(index, 1);
      recordAnnotationTombstone(data, body.id);
      break;
    case 'reply':
    case 'restoreReply': {
      const isRestoreReply = body.op === 'restoreReply';
      requireObject(body.reply, ['id', 'text', 'author', 'createdAt'], repliesAt, true);
      const { id, text, author, createdAt } = body.reply;
      requireId(id, repliesAt);
      if (isRestoreReply && publicActor && body.reply['x-reviewer-id'] !== publicActor.viewerAuthorId) {
        reject(403, 'PUBLIC_FORBIDDEN', repliesAt, '仅可恢复本人发表的回复');
      }
      let reply = await cleanAttachments(body.reply, repliesAt);
      reply = cleanTranscript(reply, repliesAt, reject);
      requireText(text, repliesAt + '/text', Boolean(reply['x-attachments']?.length));
      if (!(typeof author === 'string' &&
            typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)))) {
        reject(422, 'PATCH_INVALID', at + '/' + key, '回复需要内容、作者和时间');
      }
      if (item[key] !== undefined && !Array.isArray(item[key])) {
        reject(422, 'PATCH_INVALID', at + '/' + key, '现有回复格式无效');
      }
      item[key] ??= [];
      if (item[key].some((/** @type {any} */ entry) => entry?.id === id)) {
        reject(422, 'ID_DUPLICATE', at + '/' + key, '回复 ID 已存在');
      }
      if (publicActor) {
        reply['x-reviewer-id'] = publicActor.viewerAuthorId;
      }
      clearReplyTombstone(data, body.id, id);
      if (isRestoreReply && Number.isInteger(body.index)) {
        const insertAt = Math.max(0, Math.min(body.index, item[key].length));
        item[key].splice(insertAt, 0, reply);
      } else {
        item[key].push(reply);
      }
      break;
    }
    case 'editReply':
    case 'deleteReply': {
      requireId(body.replyId, repliesAt);
      const replies = item[key];
      const target = Array.isArray(replies) ? replies.findIndex((/** @type {any} */ reply) => reply?.id === body.replyId) : -1;
      if (target < 0) reject(422, 'PATCH_TARGET_MISSING', repliesAt, '回复已不存在');
      const targetReply = replies[target];
      if (publicActor && targetReply['x-reviewer-id'] !== publicActor.viewerAuthorId) {
        reject(
          403,
          'PUBLIC_FORBIDDEN',
          repliesAt + '/' + target,
          body.op === 'deleteReply' ? '仅可删除本人发表的回复' : '仅可编辑本人发表的回复',
        );
      }
      if (body.op === 'deleteReply') {
        replies.splice(target, 1);
        recordReplyTombstone(data, body.id, body.replyId);
      } else {
        const attachments = targetReply['x-attachments'];
        requireText(body.text, repliesAt + '/' + target + '/text', Array.isArray(attachments) && attachments.length > 0);
        targetReply.text = body.text;
      }
      break;
    }
    default:
      reject(422, 'PATCH_INVALID', at, '标注操作无效');
  }
}

/** @param {any} nextData @param {number} maxAnnotationBytes @param {any} reject */
export function assertAnnotationBytesQuota(nextData, maxAnnotationBytes, reject) {
  if (!Number.isInteger(maxAnnotationBytes) || maxAnnotationBytes <= 0) return;
  const serializedBytes = Buffer.byteLength(JSON.stringify(nextData, null, 2), 'utf8');
  if (serializedBytes > maxAnnotationBytes) {
    reject(413, 'QUOTA_EXCEEDED', '/annotations.json', '单项目标注文件体积已达上限');
  }
}
