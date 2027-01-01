// @ts-check
import { randomUUID } from 'node:crypto';
import { disposeQuietly } from '@miyoo/schema/errors';
import os from 'node:os';
import path from 'node:path';
import { computeCanonicalAnchorId, deriveBoardPointFromAnchor, normalizeElementAnchor, normalizeWorldPoint } from '@miyoo/schema/element-anchor';

export const VALID_TARGET_TYPES = new Set(['element', 'board', 'section', 'scene', 'project']);

function isUnitPoint(/** @type {any} */ raw) {
  if (!raw || typeof raw !== 'object') return false;
  const x = Number(raw.x);
  const y = Number(raw.y);
  return Number.isFinite(x) && Number.isFinite(y) && x >= 0 && x <= 1 && y >= 0 && y <= 1;
}

/** @param {{ selector?: any, point?: any, anchor?: any }} [opts] */
function hasConcreteElementLocator({ selector = null, point = null, anchor = null } = {}) {
  return Boolean(
    (typeof selector === 'string' && selector.trim())
    || isUnitPoint(point)
    || (typeof anchor?.element?.selector === 'string' && anchor.element.selector.trim())
    || (typeof anchor?.target?.css === 'string' && anchor.target.css.trim())
    || isUnitPoint(anchor?.element?.point)
    || anchor?.element?.bbox,
  );
}

function splitNormalizedAndWorldPoint(/** @type {any} */ rawPoint, /** @type {any} */ rawWorldPoint) {
  const explicitWorld = normalizeWorldPoint(rawWorldPoint);
  if (explicitWorld) {
    return {
      point: isUnitPoint(rawPoint)
        ? { x: Math.round(Number(rawPoint.x) * 10000) / 10000, y: Math.round(Number(rawPoint.y) * 10000) / 10000 }
        : null,
      worldPoint: explicitWorld,
    };
  }
  if (rawPoint && typeof rawPoint === 'object' && Number.isFinite(Number(rawPoint.x)) && Number.isFinite(Number(rawPoint.y))) {
    if (rawPoint.space === 'world') {
      const wp = normalizeWorldPoint(rawPoint);
      return {
        point: wp ? { x: wp.x, y: wp.y, space: 'world' } : null,
        worldPoint: wp,
      };
    }
    if (isUnitPoint(rawPoint)) {
      return {
        point: { x: Math.round(Number(rawPoint.x) * 10000) / 10000, y: Math.round(Number(rawPoint.y) * 10000) / 10000 },
        worldPoint: null,
      };
    }
    return { point: null, worldPoint: normalizeWorldPoint(rawPoint) };
  }
  return { point: null, worldPoint: null };
}

function sanitizeLocalCropPath(/** @type {unknown} */ fullPath) {
  if (typeof fullPath !== 'string' || !fullPath) return null;
  const home = os.homedir();
  if (home && fullPath.startsWith(home + path.sep)) {
    return `~/${fullPath.slice(home.length + 1).replace(/\\/g, '/')}`;
  }
  const idx = fullPath.lastIndexOf(`${path.sep}review-media${path.sep}`);
  if (idx >= 0) {
    return `~/.miyoo/${fullPath.slice(idx + 1).replace(/\\/g, '/')}`;
  }
  return fullPath;
}

/**
 * 批量解析修改单/指令项引用的落点裁剪小图 `cropRef.id` 为脱敏本机路径映射，供唤醒信封注入。
 */
/** @param {any[]} [items] @param {{ media?: any }} [opts] */
export async function resolveCropPathsForItems(items = [], { media = null } = {}) {
  if (!media || typeof media.resolveCropPath !== 'function' || !Array.isArray(items) || !items.length) {
    return null;
  }
  const cropIds = new Set();
  for (const item of items) {
    const id = item?.anchor?.cropRef?.id ?? item?.['x-anchor']?.cropRef?.id ?? null;
    if (typeof id === 'string' && id.trim()) cropIds.add(id.trim());
  }
  if (!cropIds.size) return null;
  const out = new Map();
  await Promise.all([...cropIds].map(async id => {
    /** @type {string | null} */
    let resolved = null;
    await disposeQuietly(async () => { resolved = await media.resolveCropPath(id); });
    const display = sanitizeLocalCropPath(resolved);
    if (display) out.set(id, display);
  }));
  return out.size ? out : null;
}
export const CAPABILITY_ID_RE = /^[a-zA-Z0-9._:@/-]{1,64}$/;
export const MAX_PROMPT_TEXT_CHARS = 8000;

export function sanitizeCapabilityIds(/** @type {unknown} */ raw, maxCount = 12) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  /** @type {string[]} */
  const out = [];
  for (const entry of raw) {
    if (typeof entry !== 'string') continue;
    const trimmed = entry.trim();
    if (
      !trimmed
      || trimmed.includes('..')
      || trimmed.startsWith('.')
      || trimmed.startsWith('/')
      || !CAPABILITY_ID_RE.test(trimmed)
      || seen.has(trimmed)
    ) continue;
    seen.add(trimmed);
    out.push(trimmed);
    if (out.length >= maxCount) break;
  }
  return out;
}

export function promptItemKey(/** @type {unknown} */ id = null) {
  if (typeof id === 'string' && id.trim()) return id.trim();
  return `prompt:${randomUUID().slice(0, 12)}`;
}

/**
 * 为任意条目（comment / style / prompt）补齐统一四维索引（`anchorId / itemId / targetType`）。
 */
/** @param {any} item @param {Record<string, any>} [fallback] */
export function enrichChangeItemFourDimensions(item, fallback = {}) {
  if (!item || typeof item !== 'object') return item;
  const rawAnchor = item.anchor && typeof item.anchor === 'object' ? item.anchor : null;
  const { point: safePoint, worldPoint: safeWorldPoint } = splitNormalizedAndWorldPoint(
    item.point ?? fallback.point,
    item.worldPoint ?? item.anchor?.worldPoint ?? item.anchor?.element?.worldPoint ?? fallback.worldPoint,
  );
  const anchor = rawAnchor
    ? normalizeElementAnchor(rawAnchor, {
        boardId: item.sceneId ?? fallback.sceneId,
        serviceId: item.serviceId ?? fallback.serviceId,
        route: item.route ?? fallback.route,
        selector: item.selector ?? fallback.selector,
        tag: item.tag ?? fallback.tag,
        elementText: item.elementText ?? fallback.elementText,
        point: safePoint,
        worldPoint: safeWorldPoint,
      })
    : null;
  const resolvedWorldPoint = safeWorldPoint ?? anchor?.worldPoint ?? anchor?.element?.worldPoint ?? null;
  const anchorId = item.anchorId
    ?? anchor?.anchorId
    ?? computeCanonicalAnchorId({ ...item, ...(resolvedWorldPoint ? { worldPoint: resolvedWorldPoint } : {}) }, fallback);
  const hasElem = hasConcreteElementLocator({ selector: item.selector ?? fallback.selector, point: safePoint, anchor });
  const targetType = VALID_TARGET_TYPES.has(item.targetType) && (item.targetType !== 'element' || hasElem)
    ? item.targetType
    : (hasElem ? 'element' : (resolvedWorldPoint ? 'scene' : 'board'));
  return {
    ...item,
    itemId: item.itemId ?? item.id,
    anchorId,
    targetType,
    ...(resolvedWorldPoint ? { worldPoint: resolvedWorldPoint } : {}),
    ...(anchor ? { anchor } : {}),
    turnId: item.turnId ?? null,
    sessionId: item.sessionId ?? null,
    beforeSnapshotKey: item.beforeSnapshotKey ?? null,
    agentReplyExcerpt: typeof item.agentReplyExcerpt === 'string' ? item.agentReplyExcerpt : (item.agentSummary ?? ''),
  };
}

/** @param {any} item @param {Map<string, any>} hydratedAnnotationsById @param {{ sanitizeAttachmentSummary?: (att: any) => any }} [opts] */
export function buildFrozenSnapshotItem(item, hydratedAnnotationsById, { sanitizeAttachmentSummary } = {}) {
  const enriched = enrichChangeItemFourDimensions(item);
  const base = {
    id: enriched.id,
    kind: enriched.kind,
    revision: enriched.revision ?? 1,
    sceneId: enriched.sceneId,
    sceneTitle: enriched.sceneTitle ?? enriched.sceneId,
    route: enriched.route ?? '/',
    serviceId: enriched.serviceId ?? null,
    selector: enriched.selector ?? null,
    elementText: enriched.elementText ?? null,
    point: enriched.point ?? null,
    ...(enriched.worldPoint ? { worldPoint: enriched.worldPoint } : {}),
    anchor: enriched.anchor ?? null,
    anchorId: enriched.anchorId ?? null,
    targetType: enriched.targetType ?? null,
    ...(Array.isArray(enriched.skills) && enriched.skills.length ? { skills: enriched.skills } : {}),
    ...(Array.isArray(enriched.preferredMcps) && enriched.preferredMcps.length ? { preferredMcps: enriched.preferredMcps } : {}),
  };
  if (item.kind === 'style') {
    return {
      ...base,
      prop: item.prop,
      label: item.label ?? item.prop,
      before: item.before ?? null,
      after: item.after ?? null,
      token: item.token ?? null,
      note: item.note ?? '',
      ...(item.scopeMode != null && { scopeMode: item.scopeMode }),
      ...(item.ruleSelector != null && { ruleSelector: item.ruleSelector }),
      ...(item.fallbackSignature != null && { fallbackSignature: item.fallbackSignature }),
      ...(item.affectedCount != null && { affectedCount: item.affectedCount }),
      ...(item.affectedScenes != null && { affectedScenes: item.affectedScenes }),
    };
  }
  if (item.kind === 'comment') {
    const note = hydratedAnnotationsById.get(item.annotationId);
    const rawReplies = Array.isArray(note?.['x-replies']) ? note['x-replies'] : [];
    const rawAtts = Array.isArray(note?.['x-attachments']) ? note['x-attachments'] : [];
    const cleanAtt = sanitizeAttachmentSummary ?? ((/** @type {any} */ x) => x);
    return {
      ...base,
      annotationId: item.annotationId,
      text: note?.text ?? '',
      author: note?.author ?? null,
      attachments: rawAtts.map(cleanAtt).filter(Boolean),
      replyCount: rawReplies.length,
      replies: rawReplies.map((/** @type {any} */ reply) => ({
        id: reply.id,
        author: reply.author ?? null,
        text: reply.text ?? '',
        createdAt: reply.createdAt ?? null,
        attachments: (Array.isArray(reply['x-attachments']) ? reply['x-attachments'] : [])
          .map(cleanAtt)
          .filter(Boolean),
      })),
    };
  }
  return {
    ...base,
    ...(item.text ? { text: item.text } : {}),
    note: item.note ?? '',
    customPayload: item.customPayload && typeof item.customPayload === 'object' && !Array.isArray(item.customPayload)
      ? structuredClone(item.customPayload)
      : null,
  };
}

/**
 * 在 `changes.json` 统一台账中处理 `kind: 'prompt'` 随行 AI 指令的创建/更新与撤销删除。
 */
/** @param {any} doc @param {any} body @param {any} ctx */
export function applyPromptDraftOperation(doc, body, {
  projectId,
  canvas,
  now,
  reject,
  CHANGE_STATUS,
  sceneIdPattern,
}) {
  const op = body?.op;
  const items = [...(doc.items ?? [])];

  if (op === 'upsertPrompt') {
    const sceneId = typeof body.sceneId === 'string' ? body.sceneId.trim() : '';
    const isOverview = sceneId === ':overview';
    if (!isOverview && !sceneIdPattern.test(sceneId)) {
      reject(422, 'PATCH_INVALID', '随行指令缺少合法 sceneId');
    }
    const text = typeof body.text === 'string' ? body.text.trim() : '';
    if (!text) reject(422, 'PATCH_INVALID', '随行指令内容不能为空');
    if (text.length > MAX_PROMPT_TEXT_CHARS) {
      reject(422, 'PATCH_INVALID', `随行指令不能超过 ${MAX_PROMPT_TEXT_CHARS} 字`);
    }

    const isBoardScene = Boolean((canvas?.scenes ?? []).some((/** @type {any} */ s) => s?.id === sceneId));
    const isGroupScene = Boolean(!isBoardScene && (canvas?.groups ?? []).some((/** @type {any} */ g) => g?.id === sceneId));
    const scene = (canvas?.scenes ?? []).find((/** @type {any} */ s) => s?.id === sceneId)
      ?? (canvas?.groups ?? []).find((/** @type {any} */ g) => g?.id === sceneId)
      ?? null;
    const { point: normalizedUnitPoint, worldPoint: normalizedWorldPoint } = splitNormalizedAndWorldPoint(
      body.point,
      body.worldPoint ?? body.anchor?.worldPoint ?? body.anchor?.element?.worldPoint,
    );
    const hasElem = !isGroupScene && hasConcreteElementLocator({
      selector: body.selector,
      point: normalizedUnitPoint,
      anchor: body.anchor,
    });
    const fallbackContainerTarget = isOverview ? 'project' : ((normalizedWorldPoint || isGroupScene) ? 'scene' : 'board');
    const targetType = VALID_TARGET_TYPES.has(body.targetType) && (body.targetType !== 'element' || hasElem)
      ? (isGroupScene && body.targetType === 'board' ? 'scene' : body.targetType)
      : (hasElem ? 'element' : fallbackContainerTarget);

    const normalizedAnchor = body.anchor && typeof body.anchor === 'object'
      ? normalizeElementAnchor(body.anchor, {
          boardId: sceneId,
          serviceId: body.serviceId ?? scene?.source?.service ?? null,
          route: body.route ?? scene?.source?.url ?? null,
          selector: body.selector ?? null,
          elementText: body.elementText ?? null,
          point: normalizedUnitPoint,
          worldPoint: normalizedWorldPoint,
        })
      : null;

    const resolvedPoint = normalizedUnitPoint ?? deriveBoardPointFromAnchor(normalizedAnchor) ?? normalizedAnchor?.element?.point ?? null;
    const resolvedWorldPoint = normalizedWorldPoint ?? normalizedAnchor?.worldPoint ?? normalizedAnchor?.element?.worldPoint ?? null;

    const id = promptItemKey(body.id);
    const anchorId = (typeof body.anchorId === 'string' && body.anchorId.trim())
      ? body.anchorId.trim().slice(0, 128)
      : (normalizedAnchor?.anchorId ?? computeCanonicalAnchorId({
          sceneId,
          route: body.route ?? normalizedAnchor?.topology?.route ?? '/',
          selector: body.selector ?? normalizedAnchor?.element?.selector ?? null,
          tag: body.tag ?? normalizedAnchor?.element?.tag ?? null,
          elementText: body.elementText ?? normalizedAnchor?.element?.text ?? null,
          point: resolvedPoint,
          worldPoint: resolvedWorldPoint,
        }));

    const skills = sanitizeCapabilityIds(body.skills);
    const preferredMcps = sanitizeCapabilityIds(body.preferredMcps);
    const beforeSnapshotKey = typeof body.beforeSnapshotKey === 'string' && body.beforeSnapshotKey.trim()
      ? body.beforeSnapshotKey.trim().slice(0, 256)
      : null;

    const existingIdx = items.findIndex(item => item.id === id);
    if (existingIdx >= 0) {
      const prev = items[existingIdx];
      if (prev.status === CHANGE_STATUS.NOTIFIED || prev.status === CHANGE_STATUS.ACKED) {
        reject(409, 'IN_FLIGHT', '执行中的指令不可编辑');
      }
      items[existingIdx] = {
        ...prev,
        text,
        note: text,
        point: resolvedPoint ?? prev.point ?? null,
        ...(resolvedWorldPoint ? { worldPoint: resolvedWorldPoint } : {}),
        anchor: normalizedAnchor ?? prev.anchor ?? null,
        anchorId,
        targetType,
        skills,
        preferredMcps,
        beforeSnapshotKey: beforeSnapshotKey ?? prev.beforeSnapshotKey ?? null,
        status: CHANGE_STATUS.PENDING,
        revision: (prev.revision ?? 1) + 1,
        updatedAt: now,
      };
      return { ...doc, items };
    }

    items.push({
      id,
      itemId: id,
      kind: 'prompt',
      projectId,
      sceneId,
      sceneTitle: (typeof body.sceneTitle === 'string' && body.sceneTitle.trim()) ? body.sceneTitle.trim() : (scene?.title ?? null),
      route: normalizedAnchor?.topology?.route ?? (typeof body.route === 'string' ? body.route : null),
      serviceId: body.serviceId ?? normalizedAnchor?.topology?.serviceId ?? scene?.source?.service ?? null,
      selector: normalizedAnchor?.element?.selector ?? (typeof body.selector === 'string' ? body.selector : null),
      elementText: normalizedAnchor?.element?.text ?? (typeof body.elementText === 'string' ? body.elementText : null),
      tag: normalizedAnchor?.element?.tag ?? (typeof body.tag === 'string' ? body.tag : null),
      point: resolvedPoint,
      ...(resolvedWorldPoint ? { worldPoint: resolvedWorldPoint } : {}),
      anchor: normalizedAnchor,
      anchorId,
      turnId: null,
      sessionId: typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : null,
      targetType,
      beforeSnapshotKey,
      agentReplyExcerpt: '',
      text,
      note: text,
      skills,
      preferredMcps,
      status: CHANGE_STATUS.PENDING,
      revision: 1,
      deliveredRevision: 0,
      pendingDeliveredRevision: null,
      deliveredReplyCount: 0,
      hasUnverifiedFollowUp: false,
      activeBatchId: null,
      handledBy: null,
      agentSummary: '',
      createdAt: now,
      updatedAt: now,
      verifiedAt: null,
      verifiedBy: null,
    });
    return { ...doc, items };
  }

  if (op === 'deletePromptDraft') {
    if (typeof body.id !== 'string' || !body.id) reject(422, 'PATCH_INVALID', '缺少条目 id');
    const idx = items.findIndex(item => item.id === body.id);
    if (idx < 0) reject(404, 'ITEM_NOT_FOUND', '待删除指令不存在');
    const target = items[idx];
    if (target.kind !== 'prompt' || target.status === CHANGE_STATUS.NOTIFIED || target.status === CHANGE_STATUS.ACKED) {
      reject(409, 'DRAFT_LOCKED', '仅非执行中的随行指令草稿可删除');
    }
    items.splice(idx, 1);
    return { ...doc, items, selectedItemId: doc.selectedItemId === body.id ? null : doc.selectedItemId };
  }

  if (op === 'attachAnchorCrop') {
    const anchorId = typeof body.anchorId === 'string' ? body.anchorId.trim() : '';
    const rawCrop = body.cropRef && typeof body.cropRef === 'object' && !Array.isArray(body.cropRef) ? body.cropRef : null;
    if (!anchorId || !rawCrop || typeof rawCrop.id !== 'string' || !rawCrop.id.trim()) {
      reject(422, 'PATCH_INVALID', 'attachAnchorCrop 缺少合法 anchorId 或 cropRef');
    }
    let mutated = false;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      if (!item || (item.anchorId !== anchorId && item.anchor?.anchorId !== anchorId)) continue;
      const baseAnchor = item.anchor && typeof item.anchor === 'object' ? item.anchor : {
        version: 2,
        anchorId,
        topology: { boardId: item.sceneId ?? null, serviceId: item.serviceId ?? null, route: item.route ?? '/' },
        element: { selector: item.selector ?? null, tag: item.tag ?? null, text: item.elementText ?? '', point: item.point ?? null },
      };
      const normalized = normalizeElementAnchor({ ...baseAnchor, cropRef: rawCrop }, {
        boardId: item.sceneId ?? null,
        serviceId: item.serviceId ?? null,
        route: item.route ?? '/',
        selector: item.selector ?? null,
        tag: item.tag ?? null,
        elementText: item.elementText ?? null,
        point: item.point ?? null,
      });
      items[i] = { ...item, anchor: normalized, updatedAt: now };
      mutated = true;
    }
    return mutated ? { ...doc, items } : doc;
  }

  return null;
}

/**
 * 将异步回传的 `cropRef` 同步补写到 `annotations.json` 中匹配 `anchorId` 的标注条目，
 * 避免裁剪小图晚于或早于 `changes.json` 入单而永久丢失 `cropRef`。
 */
/** @param {any} annotationsDoc @param {{ anchorId?: string, cropRef?: any }} [opts] */
export function attachCropRefToAnnotations(annotationsDoc, { anchorId, cropRef } = {}) {
  if (!annotationsDoc || !Array.isArray(annotationsDoc.items) || !anchorId || !cropRef?.id) {
    return { changed: false, doc: annotationsDoc };
  }
  let changed = false;
  const nextItems = annotationsDoc.items.map((/** @type {any} */ note) => {
    if (!note || typeof note !== 'object') return note;
    const noteAnchorId = note['x-anchor']?.anchorId ?? note.anchorId ?? null;
    if (noteAnchorId !== anchorId) return note;
    const baseAnchor = note['x-anchor'] && typeof note['x-anchor'] === 'object'
      ? note['x-anchor']
      : {
          version: 2,
          anchorId,
          topology: { boardId: note.scene ?? null, route: note.route ?? '/' },
          element: { point: note.point ?? null },
        };
    const normalized = normalizeElementAnchor({ ...baseAnchor, cropRef }, {
      boardId: note.scene ?? null,
      route: note.route ?? '/',
      point: note.point ?? null,
      trustDomain: note['x-trust-domain'] === 'public' ? 'public' : 'local',
    });
    changed = true;
    return { ...note, 'x-anchor': normalized };
  });
  return changed ? { changed: true, doc: { ...annotationsDoc, items: nextItems } } : { changed: false, doc: annotationsDoc };
}

/**
 * 从 upsertStyle 请求体提取规范化 ElementAnchorV2、anchorId 与 point 字段。
 */
/** @param {any} body @param {Record<string, any>} [fallback] */
export function extractStyleAnchorFields(body, fallback = {}) {
  const rawAnchor = body?.anchor && typeof body.anchor === 'object' && !Array.isArray(body.anchor) ? body.anchor : null;
  const point = body?.point && typeof body.point === 'object' && Number.isFinite(body.point.x) && Number.isFinite(body.point.y)
    ? { x: Math.max(0, Math.min(1, Number(body.point.x))), y: Math.max(0, Math.min(1, Number(body.point.y))) }
    : null;
  const anchor = rawAnchor ? normalizeElementAnchor(rawAnchor, { ...fallback, ...(point ? { point } : {}) }) : null;
  const resolvedPoint = point ?? deriveBoardPointFromAnchor(anchor) ?? anchor?.element?.point ?? null;
  const anchorId = (typeof body?.anchorId === 'string' && body.anchorId.trim())
    ? body.anchorId.trim().slice(0, 128)
    : (anchor?.anchorId ?? computeCanonicalAnchorId({ ...fallback, ...(resolvedPoint ? { point: resolvedPoint } : {}) }));
  return {
    ...(anchor ? { anchor } : {}),
    ...(anchorId ? { anchorId } : {}),
    ...(resolvedPoint ? { point: resolvedPoint } : {}),
    targetType: 'element',
  };
}
