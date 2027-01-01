// @ts-check
import { checkSource } from '@miyoo/schema';

const NEW_SCENE_FIELDS = [
  'id', 'parent', 'title', 'source', 'device', 'radius', 'theme',
  'locale', 'data', 'status', 'context', 'embed', 'variantOf', 'notes', 'x-agent-status',
];
const AGENT_STATUS_VALUES = new Set(['building', 'ready', 'interrupted']);
const SCENE_DATA_FIELDS = ['identity', 'mock', 'note', 'mode'];

/**
 * `PATCH /api/canvas { op: 'addScene' }` 允许新建的画板来源类型策略表：
 * - `url`（画布连线扩板）、`frame`（本地空白 Frame）、`placeholder`（AI/人工占位画板）
 * - `miniapp`、`native-app`、`image` 经 MCP 采集/建板链路写入，此处保持与现网一致显式拦截
 */
export const ADD_SCENE_ALLOWED_SOURCE_KINDS = Object.freeze(['url', 'frame', 'placeholder']);

/** @param {any} target @param {any} patchData @param {string} at @param {any} helpers */
export function mergeSceneData(target, patchData, at, { object, requireObject, requireId, reject, assignFields }) {
  requireObject(patchData, SCENE_DATA_FIELDS, at, false);
  for (const key of ['identity', 'mock']) {
    if (Object.hasOwn(patchData, key) && patchData[key] !== null) {
      requireId(patchData[key], at + '/' + key);
    }
  }
  for (const key of ['note', 'mode']) {
    if (Object.hasOwn(patchData, key) && patchData[key] !== null && typeof patchData[key] !== 'string') {
      reject(422, 'STRUCTURE_INVALID', at + '/' + key, '场景数据字段必须是字符串');
    }
  }
  const next = object(target.data) ? { ...target.data } : {};
  assignFields(next, patchData);
  return Object.keys(next).length ? next : null;
}
const NEW_LINK_FIELDS = ['id', 'kind', 'from', 'to', 'label', 'labelPosition', 'anchor'];
const ANCHOR_FIELDS = ['selector', 'text', 'route', 'side', 'point'];

/** @param {any} anchor @param {string} at @param {any} helpers */
function validateLinkAnchor(anchor, at, helpers) {
  const { object, requireObject, reject } = helpers;
  requireObject(anchor, ANCHOR_FIELDS, at, true);
  for (const field of ['selector', 'text', 'route', 'side']) {
    if (Object.hasOwn(anchor, field) && typeof anchor[field] !== 'string') {
      reject(422, 'STRUCTURE_INVALID', `${at}/${field}`, `${field} 必须是字符串`);
    }
  }
  if (Object.hasOwn(anchor, 'point')) {
    if (!object(anchor.point)) reject(422, 'STRUCTURE_INVALID', at + '/point', '锚点坐标必须是对象');
    requireObject(anchor.point, ['x', 'y'], at + '/point');
    for (const axis of ['x', 'y']) {
      if (!(Number.isFinite(anchor.point[axis]) && anchor.point[axis] >= 0 && anchor.point[axis] <= 1)) {
        reject(422, 'STRUCTURE_INVALID', `${at}/point/${axis}`, '锚点坐标必须在 0 到 1 之间');
      }
    }
  }
}

/** @param {any} link @param {any} data @param {Set<string>} existingIds @param {string} at @param {any} helpers */
function validateNewLink(link, data, existingIds, at, helpers) {
  const { requireObject, requireId, reject } = helpers;
  requireObject(link, NEW_LINK_FIELDS, at, true);
  requireId(link.id, at + '/id');
  if (existingIds.has(link.id)) {
    reject(422, 'ID_DUPLICATE', at + '/id', '连线 ID 重复');
  }
  requireId(link.from, at + '/from');
  requireId(link.to, at + '/to');
  if (link.from === link.to) {
    reject(422, 'PATCH_INVALID', at, '连线起点与终点不能为同一画板');
  }
  const sceneIds = new Set((data.scenes ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  if (!sceneIds.has(link.from) || !sceneIds.has(link.to)) {
    reject(422, 'PATCH_TARGET_MISSING', at, '连线端点对应的画板不存在');
  }
  if (Object.hasOwn(link, 'kind') && typeof link.kind !== 'string') {
    reject(422, 'STRUCTURE_INVALID', at + '/kind', '连线类型必须是字符串');
  }
  if (Object.hasOwn(link, 'label') && (typeof link.label !== 'string' || link.label.length > 200)) {
    reject(422, 'STRUCTURE_INVALID', at + '/label', '连线文字无效');
  }
  if (Object.hasOwn(link, 'labelPosition') && !(Number.isFinite(link.labelPosition) && link.labelPosition >= 0 && link.labelPosition <= 1)) {
    reject(422, 'STRUCTURE_INVALID', at + '/labelPosition', '标签位置必须在 0 到 1 之间');
  }
  if (Object.hasOwn(link, 'anchor')) {
    validateLinkAnchor(link.anchor, at + '/anchor', helpers);
  }
}

/** @param {any} scene @param {any} data @param {Set<string>} existingIds @param {string} at @param {any} helpers */
function validateNewScene(scene, data, existingIds, at, helpers) {
  const { requireObject, requireId, requireDevice, requireRadius, reject } = helpers;
  requireObject(scene, NEW_SCENE_FIELDS, at, true);
  requireId(scene.id, at + '/id');
  if (existingIds.has(scene.id)) {
    reject(422, 'ID_DUPLICATE', at + '/id', '画板 ID 重复');
  }
  if (Object.hasOwn(scene, 'title') && typeof scene.title !== 'string') {
    reject(422, 'STRUCTURE_INVALID', at + '/title', '画板标题必须是字符串');
  }
  const sourceCheck = checkSource(scene.source, {
    at: at + '/source',
    allowedKinds: ADD_SCENE_ALLOWED_SOURCE_KINDS,
    rejectUnknownFields: true,
  });
  if (!sourceCheck.ok) {
    const first = sourceCheck.errors[0];
    reject(422, first.code, first.path, first.message);
  }
  if (Object.hasOwn(scene, 'device') && typeof scene.device !== 'string') {
    requireDevice(scene.device, at + '/device');
  }
  if (Object.hasOwn(scene, 'radius')) requireRadius(scene.radius, at + '/radius');
  if (Object.hasOwn(scene, 'theme') && scene.theme !== null && typeof scene.theme !== 'string') {
    reject(422, 'STRUCTURE_INVALID', at + '/theme', '画板主题必须是字符串');
  }
  if (Object.hasOwn(scene, 'parent')) {
    requireId(scene.parent, at + '/parent');
    const parentExists = (data.groups ?? []).some((/** @type {any} */ group) => group?.id === scene.parent)
      || (data.pages ?? []).some((/** @type {any} */ page) => page?.id === scene.parent);
    if (!parentExists) reject(422, 'PATCH_TARGET_MISSING', at + '/parent', '所属分组或页面不存在');
  }
  if (Object.hasOwn(scene, 'variantOf')) {
    requireId(scene.variantOf, at + '/variantOf');
    if (!(data.scenes ?? []).some((/** @type {any} */ item) => item?.id === scene.variantOf)) {
      reject(422, 'PATCH_TARGET_MISSING', at + '/variantOf', '主画板不存在');
    }
  }
  if (Object.hasOwn(scene, 'x-agent-status') && !AGENT_STATUS_VALUES.has(scene['x-agent-status'])) {
    reject(422, 'STRUCTURE_INVALID', at + '/x-agent-status', 'x-agent-status 仅允许 building、ready 或 interrupted');
  }
}

/** @param {any} data @param {any} body @param {any} helpers */
export function applyAddLink(data, body, helpers) {
  const { requireObject, collectCanvasIds, reject } = helpers;
  requireObject(body, ['op', 'link'], '/canvas.json');
  if (data.links !== undefined && !Array.isArray(data.links)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/links', '现有连线列表格式无效');
  }
  const existingIds = collectCanvasIds(data);
  validateNewLink(body.link, data, existingIds, '/canvas.json/links', helpers);
  data.links ??= [];
  data.links.push(structuredClone(body.link));
}

/** @param {any} data @param {any} body @param {any} helpers */
export function applyAddScene(data, body, helpers) {
  const { requireObject, collectCanvasIds, reject } = helpers;
  requireObject(body, ['op', 'scene', 'link'], '/canvas.json');
  if (data.scenes !== undefined && !Array.isArray(data.scenes)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/scenes', '现有场景列表格式无效');
  }
  if (Object.hasOwn(body, 'link') && data.links !== undefined && !Array.isArray(data.links)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/links', '现有连线列表格式无效');
  }
  const existingIds = collectCanvasIds(data);
  validateNewScene(body.scene, data, existingIds, '/canvas.json/scenes', helpers);
  data.scenes ??= [];
  data.scenes.push(structuredClone(body.scene));
  existingIds.add(body.scene.id);
  if (Object.hasOwn(body, 'link')) {
    validateNewLink(body.link, data, existingIds, '/canvas.json/links', helpers);
    data.links ??= [];
    data.links.push(structuredClone(body.link));
  }
}

const ENTITY_DELTA_COLLECTIONS = ['groups', 'pages', 'scenes', 'links', 'elements'];

/**
 * 原子应用多集合实体级差量恢复（供撤销/重做 Agent 改动使用，完整 Schema 校验由 `editDocument` 兜底）。
 * @param {Record<string, unknown>} data
 * @param {Record<string, unknown>} body
 * @param {{ object: (v: unknown) => boolean, requireObject: (v: unknown, fields: string[], at: string) => void, requireId: (v: unknown, at: string) => void, reject: (status: number, code: string, at: string, msg: string) => never }} helpers
 */
export function applyEntityDelta(data, body, helpers) {
  const { object, requireObject, requireId, reject } = helpers;
  requireObject(body, ['op', 'collections'], '/canvas.json');
  if (!object(body.collections)) reject(422, 'PATCH_INVALID', '/canvas.json/collections', 'collections 必须是对象');
  const collections = /** @type {Record<string, unknown>} */ (body.collections);
  requireObject(collections, ENTITY_DELTA_COLLECTIONS, '/canvas.json/collections');
  const keys = Object.keys(collections);
  if (!keys.length) reject(422, 'PATCH_INVALID', '/canvas.json/collections', 'collections 不能为空');

  for (const col of keys) {
    const rawEntries = collections[col];
    if (!Array.isArray(rawEntries)) reject(422, 'PATCH_INVALID', `/canvas.json/${col}`, '集合差量必须是数组');
    const entries = /** @type {unknown[]} */ (rawEntries);
    if (data[col] !== undefined && !Array.isArray(data[col])) {
      reject(422, 'STRUCTURE_INVALID', `/canvas.json/${col}`, '现有集合格式无效');
    }
    const list = /** @type {Array<{ id?: string }>} */ (Array.isArray(data[col]) ? data[col] : (data[col] = []));
    const toRemove = new Set();
    /** @type {Array<{ id: string, index: number | null, item: Record<string, unknown> }>} */
    const toUpsert = [];
    for (const rawEntry of entries) {
      if (!object(rawEntry)) reject(422, 'PATCH_INVALID', `/canvas.json/${col}`, '差量条目必须是对象');
      const entry = /** @type {Record<string, unknown>} */ (rawEntry);
      requireObject(entry, ['id', 'index', 'item'], `/canvas.json/${col}`);
      requireId(entry.id, `/canvas.json/${col}/id`);
      const entryId = /** @type {string} */ (entry.id);
      if (entry.item === null) {
        toRemove.add(entryId);
      } else {
        const entryItem = /** @type {Record<string, unknown>} */ (entry.item);
        if (!object(entryItem) || entryItem.id !== entryId) {
          reject(422, 'PATCH_INVALID', `/canvas.json/${col}`, '差量条目 item 必须是与 id 匹配的对象');
        }
        const idx = typeof entry.index === 'number' && Number.isInteger(entry.index) && entry.index >= 0 ? entry.index : null;
        toUpsert.push({ id: entryId, index: idx, item: structuredClone(entryItem) });
      }
    }
    if (toRemove.size) {
      data[col] = list.filter(item => !toRemove.has(item?.id));
    }
    const targetList = /** @type {Array<{ id?: string }>} */ (data[col]);
    toUpsert.sort((a, b) => (a.index ?? Number.MAX_SAFE_INTEGER) - (b.index ?? Number.MAX_SAFE_INTEGER));
    for (const entry of toUpsert) {
      const existingIdx = targetList.findIndex(item => item?.id === entry.id);
      if (existingIdx >= 0) targetList[existingIdx] = entry.item;
      else targetList.splice(entry.index === null ? targetList.length : Math.min(entry.index, targetList.length), 0, entry.item);
    }
  }
}
