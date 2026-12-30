// @ts-check
import {
  isValidProjectStage,
  normalizeProjectStage,
  updateRecentProjectStage,
} from './control.mjs';
import { isValidSlug } from './project-location.mjs';
import { verifySameOriginAndPageToken } from './security-gateway.mjs';

/** @param {Record<string, any>} ctx */
export async function handlePatchProject(ctx) {
  const {
    request, response, send, json, readJsonBody,
    slug: rawSlug, origin, isPublicReview,
    capturedMiyooHome, projectsBySlug, syncRegistry, listProjectsPayload,
  } = ctx;
  if (request.method !== 'PATCH') return send(response, 405, '请求方法不受支持', { Allow: 'PATCH' });
  if (isPublicReview) {
    return json(response, 403, { ok: false, message: '公网评审模式禁止修改项目阶段' });
  }
  const originErr = verifySameOriginAndPageToken(request, origin, {
    allowFetchSiteNone: true,
    crossSiteMessage: '禁止跨站修改项目阶段',
  });
  if (originErr) return json(response, originErr.status, originErr.body);

  let slug;
  try {
    slug = decodeURIComponent(rawSlug);
  } catch {
    return json(response, 400, { ok: false, message: '项目短名编码无效' });
  }
  if (!isValidSlug(slug)) {
    return json(response, 400, { ok: false, message: '项目短名无效' });
  }

  let body;
  try {
    body = await readJsonBody(request);
  } catch (error) {
    if (error instanceof SyntaxError) {
      return json(response, 400, { ok: false, message: '请求体不是有效 JSON' });
    }
    throw error;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return json(response, 400, { ok: false, message: '请求体格式无效' });
  }
  if (!isValidProjectStage(body.stage)) {
    return json(response, 400, { ok: false, message: '项目阶段参数无效' });
  }
  if (body.orderedSlugs !== undefined && (!Array.isArray(body.orderedSlugs) || !body.orderedSlugs.every((/** @type {unknown} */ item) => typeof item === 'string'))) {
    return json(response, 400, { ok: false, message: 'orderedSlugs 必须是字符串数组' });
  }

  await syncRegistry();
  const targetMeta = projectsBySlug.get(slug);
  if (!targetMeta) {
    return json(response, 404, { ok: false, message: '项目不存在' });
  }

  const result = await updateRecentProjectStage({
    slug,
    stage: body.stage,
    orderedSlugs: body.orderedSlugs,
    miyooHomeDir: capturedMiyooHome,
    fallbackEntry: targetMeta,
  });
  if (!result) {
    return json(response, 404, { ok: false, message: '项目不存在' });
  }

  for (const item of result.projects) {
    if (!item?.slug) continue;
    const meta = projectsBySlug.get(item.slug);
    if (!meta) continue;
    meta.stage = normalizeProjectStage(item.stage);
    meta.stageOrder = typeof item.stageOrder === 'number' && Number.isFinite(item.stageOrder) ? item.stageOrder : null;
  }
  return json(response, 200, { ok: true, projects: await listProjectsPayload() });
}
