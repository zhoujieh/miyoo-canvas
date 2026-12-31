// @ts-check
const NEW_SCENE_FIELDS = [
  'id', 'parent', 'title', 'source', 'device', 'radius', 'theme',
  'locale', 'data', 'status', 'context', 'embed', 'variantOf', 'notes', 'x-agent-status',
];
const AGENT_STATUS_VALUES = new Set(['building', 'ready', 'interrupted']);
const SCENE_DATA_FIELDS = ['identity', 'mock', 'note', 'mode'];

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

const FRAME_SOURCE_ID_RE = /^frame-[a-z0-9][a-z0-9_-]{1,56}$/;
const FRAME_ORIGINS = new Set(['manual', 'figma']);

/** @param {any} source @param {string} at @param {any} helpers */
function validateFrameSceneSource(source, at, { object, requireObject, reject }) {
  requireObject(source, ['kind', 'frameId', 'path', 'origin', 'figma'], at, false);
  if (typeof source.frameId !== 'string' || !FRAME_SOURCE_ID_RE.test(source.frameId)) {
    reject(422, 'STRUCTURE_INVALID', at + '/frameId', 'frameId 格式无效');
  }
  if (source.path !== `frames/${source.frameId}.html`) {
    reject(422, 'STRUCTURE_INVALID', at + '/path', 'path 必须与 frameId 严格匹配');
  }
  if (Object.hasOwn(source, 'origin') && (typeof source.origin !== 'string' || !FRAME_ORIGINS.has(source.origin))) {
    reject(422, 'STRUCTURE_INVALID', at + '/origin', 'origin 必须是 manual 或 figma');
  }
  if (Object.hasOwn(source, 'figma') && !object(source.figma)) {
    reject(422, 'STRUCTURE_INVALID', at + '/figma', 'figma 元数据必须是对象');
  }
}

/** @param {any} source @param {string} at @param {any} helpers */
function validateSceneSource(source, at, helpers) {
  const { object, requireObject, reject } = helpers;
  if (!object(source)) reject(422, 'STRUCTURE_INVALID', at, '场景来源必须是对象');
  if (source.kind === 'placeholder') {
    requireObject(source, ['kind', 'reason'], at, false);
    if (Object.hasOwn(source, 'reason') && typeof source.reason !== 'string') {
      reject(422, 'STRUCTURE_INVALID', at + '/reason', 'reason 必须是字符串');
    }
    return;
  }
  if (source.kind === 'frame') {
    validateFrameSceneSource(source, at, helpers);
    return;
  }
  if (source.kind !== 'url') {
    reject(422, 'STRUCTURE_INVALID', at + '/kind', '场景来源 kind 必须是 url、frame 或 placeholder');
  }
  const hasService = Object.hasOwn(source, 'service');
  const hasUrl = Object.hasOwn(source, 'url');
  if (hasService === hasUrl) {
    reject(422, 'SOURCE_BOTH_FORMS', at, '场景来源必须在 service/path 与 url 中二选一');
  }
  if (hasService) {
    if (typeof source.service !== 'string' || !source.service.trim()) {
      reject(422, 'STRUCTURE_INVALID', at + '/service', 'service 必须是非空字符串');
    }
    if (Object.hasOwn(source, 'path') && (
      typeof source.path !== 'string'
      || !source.path.startsWith('/')
      || /^\/[/\\]/.test(source.path)
      || source.path.split(/[?#]/, 1)[0].includes('\\')
    )) {
      reject(422, 'STRUCTURE_INVALID', at + '/path', 'path 必须是以 / 开头的安全站内路径');
    }
    return;
  }
  if (typeof source.url !== 'string' || !/^https?:\/\//i.test(source.url.trim())) {
    reject(422, 'STRUCTURE_INVALID', at + '/url', 'url 必须是合法的 http(s) 地址');
  }
}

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
  validateSceneSource(scene.source, at + '/source', helpers);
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
