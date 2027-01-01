// @ts-check
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { forcePublicAnnotationTrust } from '@miyoo/schema/element-anchor';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '../storage/schema-backup.mjs';
import {
  DEFAULT_MAX_ANNOTATION_BYTES,
  DEFAULT_MAX_ANNOTATION_ITEMS,
  DELETED_ANNOTATIONS_KEY,
  DELETED_REPLIES_KEY,
} from '../changes/edits-annotations.mjs';
import { loadProject, within } from '../kernel/project.mjs';

const ETAG_HEADER_RE = /^"([a-f0-9]{64}|missing)"$/;
/** @param {unknown} value @returns {value is Record<string, any>} */
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

/** @param {any} doc */
function collectTombstoneSets(doc) {
  /** @type {Set<string>} */
  const deletedAnnotationIds = new Set();
  /** @type {Set<string>} */
  const deletedReplyKeys = new Set();
  for (const entry of Array.isArray(doc?.[DELETED_ANNOTATIONS_KEY]) ? doc[DELETED_ANNOTATIONS_KEY] : []) {
    if (entry && typeof entry.id === 'string' && entry.id) deletedAnnotationIds.add(entry.id);
  }
  for (const entry of Array.isArray(doc?.[DELETED_REPLIES_KEY]) ? doc[DELETED_REPLIES_KEY] : []) {
    if (
      entry
      && typeof entry.annotationId === 'string' && entry.annotationId
      && typeof entry.replyId === 'string' && entry.replyId
    ) {
      deletedReplyKeys.add(`${entry.annotationId}\0${entry.replyId}`);
    }
  }
  return { deletedAnnotationIds, deletedReplyKeys };
}

/**
 * 识别远端（currentDoc）相对于待写入文档（incomingDoc）尚未被拉取的新增标注、追评与删评墓碑。
 * 若 incomingDoc 已携带对应墓碑，说明调用方明确删除该条目，不视为未拉取增量。
 * @param {any} incomingDoc
 * @param {any} currentDoc
 */
export function findUnpulledAnnotations(incomingDoc, currentDoc) {
  const incomingItems = Array.isArray(incomingDoc?.items) ? incomingDoc.items : [];
  const currentItems = Array.isArray(currentDoc?.items) ? currentDoc.items : [];
  const incomingById = new Map();
  for (const item of incomingItems) {
    if (item && typeof item.id === 'string') incomingById.set(item.id, item);
  }
  const incomingTombstones = collectTombstoneSets(incomingDoc);
  const currentTombstones = collectTombstoneSets(currentDoc);

  /** @type {string[]} */
  const missingAnnotationIds = [];
  /** @type {Array<{ annotationId: string, replyId: string }>} */
  const missingReplies = [];
  /** @type {string[]} */
  const missingDeletedAnnotationIds = [];
  /** @type {Array<{ annotationId: string, replyId: string }>} */
  const missingDeletedReplies = [];

  for (const currentItem of currentItems) {
    if (!currentItem || typeof currentItem.id !== 'string') continue;
    if (incomingTombstones.deletedAnnotationIds.has(currentItem.id)) continue;
    const incomingItem = incomingById.get(currentItem.id);
    if (!incomingItem) {
      missingAnnotationIds.push(currentItem.id);
      continue;
    }
    const incomingReplyIds = new Set(
      (Array.isArray(incomingItem['x-replies']) ? incomingItem['x-replies'] : [])
        .filter(/** @param {any} reply */ reply => reply && typeof reply.id === 'string')
        .map(/** @param {any} reply */ reply => reply.id),
    );
    for (const currentReply of Array.isArray(currentItem['x-replies']) ? currentItem['x-replies'] : []) {
      if (!currentReply || typeof currentReply.id !== 'string') continue;
      if (incomingTombstones.deletedReplyKeys.has(`${currentItem.id}\0${currentReply.id}`)) continue;
      if (!incomingReplyIds.has(currentReply.id)) {
        missingReplies.push({ annotationId: currentItem.id, replyId: currentReply.id });
      }
    }
  }

  for (const id of currentTombstones.deletedAnnotationIds) {
    if (!incomingTombstones.deletedAnnotationIds.has(id)) {
      missingDeletedAnnotationIds.push(id);
    }
  }
  for (const key of currentTombstones.deletedReplyKeys) {
    if (!incomingTombstones.deletedReplyKeys.has(key)) {
      const [annotationId, replyId] = key.split('\0');
      missingDeletedReplies.push({ annotationId, replyId });
    }
  }

  return {
    hasUnpulled: missingAnnotationIds.length > 0
      || missingReplies.length > 0
      || missingDeletedAnnotationIds.length > 0
      || missingDeletedReplies.length > 0,
    missingAnnotationIds,
    missingReplies,
    missingDeletedAnnotationIds,
    missingDeletedReplies,
  };
}

class SyncHttpError extends Error {
  /**
   * @param {number} status
   * @param {string} code
   * @param {string} message
   * @param {Record<string, any>} [extra]
   */
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}

/** @param {string} descDir */
async function safeAnnotationsFile(descDir) {
  const dir = await realpath(descDir);
  const file = path.join(dir, 'annotations.json');
  const info = await lstat(file).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (info?.isSymbolicLink() || (info && !info.isFile())) {
    throw new SyncHttpError(403, 'PATH_FORBIDDEN', '标注目标文件无效');
  }
  if (info && !within(dir, await realpath(file))) {
    throw new SyncHttpError(403, 'PATH_FORBIDDEN', '标注目标文件越界');
  }
  return file;
}

/** @param {string} file */
async function readAnnotationsOptional(file) {
  try {
    return await read(file);
  } catch (error) {
    if (/** @type {any} */ (error).code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * @param {any} request
 * @param {number} maxBytes
 * @returns {Promise<any>}
 */
async function readJsonPayload(request, maxBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    total += chunk.length;
    if (total > maxBytes) throw new SyncHttpError(413, 'PAYLOAD_TOO_LARGE', '同步请求体超过允许大小');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    throw new SyncHttpError(400, 'BAD_JSON', '同步请求体不是有效的 JSON');
  }
}

/**
 * 公网评审模式受控同步端点（GET/PUT /<slug>/api/sync/annotations）：
 * 持 store.mjs 文件锁校验 If-Match ETag（CAS）与未拉取增量，落盘后联动清理不再被引用的云端 MP4 附件并触发事件刷新。
 * @param {any} request
 * @param {any} response
 * @param {{ rt: any, projectDir: string, descDir: string, profileDir?: string, maxAnnotationItems?: number, maxAnnotationBytes?: number, json: any }} options
 */
export async function handlePublicSyncAnnotations(request, response, {
  rt,
  projectDir,
  descDir,
  profileDir = undefined,
  maxAnnotationItems = DEFAULT_MAX_ANNOTATION_ITEMS,
  maxAnnotationBytes = DEFAULT_MAX_ANNOTATION_BYTES,
  json,
}) {
  try {
    const file = await safeAnnotationsFile(descDir);
    if (request.method === 'GET') {
      const loaded = await readAnnotationsOptional(file);
      return json(response, 200, {
        ok: true,
        etag: loaded?.etag ?? null,
        data: loaded?.data ?? { schema: SCHEMA_VERSION, items: [] },
      });
    }

    if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers['content-type'] ?? '')) {
      throw new SyncHttpError(415, 'CONTENT_TYPE_UNSUPPORTED', '请求体必须是 application/json');
    }
    const ifMatch = ETAG_HEADER_RE.exec(request.headers['if-match'] ?? '');
    if (!ifMatch) {
      throw new SyncHttpError(428, 'ETAG_REQUIRED', 'If-Match 必须携带期望的 annotations.json 版本 ETag');
    }
    const expectedEtag = ifMatch[1] === 'missing' ? null : ifMatch[1];

    const byteCeiling = Number.isInteger(maxAnnotationBytes) && maxAnnotationBytes > 0
      ? maxAnnotationBytes
      : DEFAULT_MAX_ANNOTATION_BYTES;
    const payload = await readJsonPayload(request, byteCeiling + 64 * 1024);
    const force = payload?.force === true;
    const incomingDoc = isPlainObject(payload?.data) ? payload.data : payload;
    if (!isPlainObject(incomingDoc)) {
      throw new SyncHttpError(422, 'STRUCTURE_INVALID', 'annotations 文档必须是 JSON 对象');
    }
    const nextDoc = {
      ...incomingDoc,
      schema: incomingDoc.schema || SCHEMA_VERSION,
      items: Array.isArray(incomingDoc.items)
        ? incomingDoc.items.map(item => forcePublicAnnotationTrust(item))
        : [],
    };
    if (Number.isInteger(maxAnnotationItems) && maxAnnotationItems > 0 && nextDoc.items.length > maxAnnotationItems) {
      throw new SyncHttpError(413, 'QUOTA_EXCEEDED', `单项目标注数量超过上限（${maxAnnotationItems} 条）`);
    }
    if (Buffer.byteLength(JSON.stringify(nextDoc, null, 2), 'utf8') > byteCeiling) {
      throw new SyncHttpError(413, 'QUOTA_EXCEEDED', '单项目标注文件体积超过上限');
    }

    const result = await rt.media.transaction(async () => {
      /** @type {any} */
      let previous = null;
      /** @param {any} currentData */
      const prepareNext = async currentData => {
        await safeAnnotationsFile(descDir);
        previous = currentData;
        if (!force && currentData) {
          const guard = findUnpulledAnnotations(nextDoc, currentData);
          if (guard.hasUnpulled) {
            throw new SyncHttpError(
              409,
              'UNPULLED_REMOTE_FEEDBACK',
              '远端存在尚未拉取的评论或删除记录，请先执行 scripts/pull-feedback.mjs 拉取合并后再推送',
              { guard },
            );
          }
        }
        const baseline = currentData ?? { schema: SCHEMA_VERSION, items: [] };
        const validated = await loadProject(projectDir, profileDir, {
          name: 'annotations',
          data: nextDoc,
          original: baseline,
        });
        /** @param {any} issue */
        const errorKey = issue => JSON.stringify([issue.path.split('/')[1], issue.path, issue.code]);
        const existing = new Set(validated.previousDiagnostics.filter(/** @param {any} i */ i => i.level === 'error').map(errorKey));
        const added = validated.diagnostics.filter(/** @param {any} i */ i => i.level === 'error' && !existing.has(errorKey(i)));
        if (added.length) {
          throw new SyncHttpError(422, 'VALIDATION_FAILED', '标注文档校验失败', { diagnostics: added });
        }
        return structuredClone(nextDoc);
      };

      let saved;
      if (force) {
        const current = await readAnnotationsOptional(file);
        saved = current
          ? await patch(file, prepareNext, { expectedEtag: current.etag })
          : await write(file, await prepareNext(null), { expectedEtag: null });
      } else if (expectedEtag === null) {
        const current = await readAnnotationsOptional(file);
        if (current) {
          throw new SyncHttpError(
            409,
            'ETAG_CONFLICT',
            '远端已存在较新的 annotations.json，请先执行 scripts/pull-feedback.mjs 拉取合并后再推送',
            { currentEtag: current.etag },
          );
        }
        saved = await write(file, await prepareNext(null), { expectedEtag: null });
      } else {
        saved = await patch(file, prepareNext, { expectedEtag });
      }

      if (previous) {
        let etag = saved.etag;
        for (;;) {
          try {
            await patch(file, /** @param {any} current */ async current => {
              await safeAnnotationsFile(descDir);
              await rt.media.collect(current, previous);
            }, { expectedEtag: etag });
            break;
          } catch (error) {
            const currentEtag = /** @type {any} */ (error)?.currentEtag;
            if (error instanceof StoreError && error.code === 'ETAG_CONFLICT' && currentEtag) {
              etag = currentEtag;
              continue;
            }
            console.error('同步清理未引用视频失败:', /** @type {any} */ (error)?.message ?? error);
            break;
          }
        }
      }
      return saved;
    });

    rt.events.notifyChangesUpdated?.();
    return json(response, 200, {
      ok: true,
      etag: result.etag,
      data: result.data,
    });
  } catch (error) {
    if (error instanceof SyncHttpError) {
      return json(
        response,
        error.status,
        { ok: false, code: error.code, message: error.message, ...error.extra },
        error.status === 413 ? { Connection: 'close' } : undefined,
      );
    }
    if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') {
      return json(response, 409, {
        ok: false,
        code: 'ETAG_CONFLICT',
        message: '远端标注在推送期间已发生变化，请先执行 scripts/pull-feedback.mjs 拉取合并后再推送',
        currentEtag: /** @type {any} */ (error).currentEtag ?? null,
      });
    }
    if (/** @type {any} */ (error)?.code === 'ENOENT') {
      return json(response, 409, {
        ok: false,
        code: 'ETAG_CONFLICT',
        message: '远端标注文件状态已变化，请先重新检查后再推送',
        currentEtag: null,
      });
    }
    throw error;
  }
}
