const GROUP_FIELDS = ['id', 'title', 'kind', 'radius'];
const GROUP_PATCH_FIELDS = ['title', 'kind', 'radius'];
const GROUP_KINDS = new Set(['flow', 'state', 'free', 'section']);
const MAX_TITLE_LENGTH = 200;
const MIN_GROUP_RADIUS = 0;
const MAX_GROUP_RADIUS = 64;

export const GROUP_OPS = new Set([
  'addGroup',
  'updateGroup',
  'deleteGroup',
  'restoreGroup',
  'dissolveGroup',
  'reparentScenes',
]);

function validateGroupTitle(title, at, reject) {
  if (title !== null && (typeof title !== 'string' || title.length > MAX_TITLE_LENGTH)) {
    reject(422, 'STRUCTURE_INVALID', at, `分组标题必须是字符串且不超过 ${MAX_TITLE_LENGTH} 字`);
  }
}

function validateGroupKind(kind, at, reject) {
  if (kind !== null && (typeof kind !== 'string' || !GROUP_KINDS.has(kind))) {
    reject(422, 'STRUCTURE_INVALID', at, '分组类型必须是 flow、state、free 或 section');
  }
}

function validateGroupRadius(radius, at, reject) {
  if (radius !== null && (typeof radius !== 'number' || !Number.isFinite(radius) || radius < MIN_GROUP_RADIUS || radius > MAX_GROUP_RADIUS)) {
    reject(422, 'STRUCTURE_INVALID', at, `分组圆角必须是 ${MIN_GROUP_RADIUS} 到 ${MAX_GROUP_RADIUS} 的数字`);
  }
}

function validateParentRef(parent, data, at, { requireId, reject }, allowPages = true) {
  if (parent === null || parent === undefined) return;
  requireId(parent, at);
  const inGroups = (data.groups ?? []).some(item => item?.id === parent);
  const inPages = allowPages && (data.pages ?? []).some(item => item?.id === parent);
  if (!inGroups && !inPages) {
    reject(422, 'PATCH_TARGET_MISSING', at, '目标父容器不存在');
  }
}

function applyParentOverrides(list, overrides, data, at, helpers, allowPages) {
  if (overrides === undefined) return;
  const { object, requireId, reject } = helpers;
  if (!Array.isArray(overrides)) reject(422, 'PATCH_INVALID', at, '父级恢复列表格式无效');
  const byId = new Map((list ?? []).map(item => [item?.id, item]));
  for (const [index, entry] of overrides.entries()) {
    const entryAt = `${at}/${index}`;
    if (!object(entry)) reject(422, 'PATCH_INVALID', entryAt, '父级条目格式无效');
    requireId(entry.id, `${entryAt}/id`);
    const target = byId.get(entry.id);
    if (!target) reject(422, 'PATCH_TARGET_MISSING', entryAt, '目标不存在');
    if (entry.parent === null || entry.parent === undefined) {
      delete target.parent;
    } else {
      validateParentRef(entry.parent, data, `${entryAt}/parent`, helpers, allowPages);
      target.parent = entry.parent;
    }
  }
}

function applyAddGroup(data, body, helpers) {
  const { requireObject, requireId, collectCanvasIds, reject } = helpers;
  requireObject(body, ['op', 'group', 'index', 'sceneIds', 'pageIds'], '/canvas.json');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const groupAt = '/canvas.json/groups';
  requireObject(body.group, GROUP_FIELDS, groupAt, true);
  requireId(body.group.id, `${groupAt}/id`);
  const existingIds = collectCanvasIds(data);
  if (existingIds.has(body.group.id)) {
    reject(422, 'ID_DUPLICATE', `${groupAt}/id`, '分组 ID 已存在');
  }
  if (Object.hasOwn(body.group, 'title') && body.group.title !== undefined) {
    validateGroupTitle(body.group.title, `${groupAt}/title`, reject);
  }
  if (Object.hasOwn(body.group, 'kind') && body.group.kind !== undefined) {
    validateGroupKind(body.group.kind, `${groupAt}/kind`, reject);
  }
  if (Object.hasOwn(body.group, 'radius') && body.group.radius !== undefined) {
    validateGroupRadius(body.group.radius, `${groupAt}/radius`, reject);
  }
  if (Object.hasOwn(body, 'index') && (!Number.isInteger(body.index) || body.index < 0)) {
    reject(422, 'PATCH_INVALID', '/canvas.json/index', '分组插入位置必须是非负整数');
  }

  const sceneTargets = [];
  if (Object.hasOwn(body, 'sceneIds')) {
    if (!Array.isArray(body.sceneIds)) reject(422, 'PATCH_INVALID', '/canvas.json/sceneIds', '画板列表格式无效');
    const scenesById = new Map((data.scenes ?? []).map(item => [item?.id, item]));
    for (const id of body.sceneIds) {
      requireId(id, '/canvas.json/sceneIds');
      const target = scenesById.get(id);
      if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/sceneIds', '要编组的画板不存在');
      sceneTargets.push(target);
    }
  }
  const pageTargets = [];
  if (Object.hasOwn(body, 'pageIds')) {
    if (!Array.isArray(body.pageIds)) reject(422, 'PATCH_INVALID', '/canvas.json/pageIds', '页面列表格式无效');
    const pagesById = new Map((data.pages ?? []).map(item => [item?.id, item]));
    for (const id of body.pageIds) {
      requireId(id, '/canvas.json/pageIds');
      const target = pagesById.get(id);
      if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/pageIds', '要编组的页面不存在');
      pageTargets.push(target);
    }
  }

  const created = structuredClone(body.group);
  for (const key of ['title', 'kind', 'radius']) {
    if (created[key] === null) delete created[key];
  }
  data.groups ??= [];
  if (Object.hasOwn(body, 'index')) {
    data.groups.splice(Math.min(body.index, data.groups.length), 0, created);
  } else {
    data.groups.push(created);
  }
  for (const scene of sceneTargets) scene.parent = created.id;
  for (const page of pageTargets) page.parent = created.id;
}

function applyUpdateGroup(data, body, helpers) {
  const { requireObject, requireId, assignFields, reject } = helpers;
  requireObject(body, ['op', 'id', 'changes'], '/canvas.json');
  requireId(body.id, '/canvas.json/groups');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const index = (data.groups ?? []).findIndex(item => item?.id === body.id);
  const target = data.groups?.[index];
  if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/groups', '分组已不存在');
  const at = `/canvas.json/groups/${index}`;
  requireObject(body.changes, GROUP_PATCH_FIELDS, at, true);
  if (Object.hasOwn(body.changes, 'title')) validateGroupTitle(body.changes.title, `${at}/title`, reject);
  if (Object.hasOwn(body.changes, 'kind')) validateGroupKind(body.changes.kind, `${at}/kind`, reject);
  if (Object.hasOwn(body.changes, 'radius')) validateGroupRadius(body.changes.radius, `${at}/radius`, reject);
  assignFields(target, body.changes);
}

function applyDeleteGroup(data, body, helpers) {
  const { requireObject, requireId, removeScenesById, reject } = helpers;
  requireObject(body, ['op', 'id'], '/canvas.json');
  requireId(body.id, '/canvas.json/groups');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const exists = (data.groups ?? []).some(item => item?.id === body.id);
  if (!exists) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/groups', '分组已不存在');

  const deletedPageIds = new Set(
    (data.pages ?? []).filter(page => page?.parent === body.id).map(page => page.id),
  );
  const deletedSceneIds = new Set(
    (data.scenes ?? [])
      .filter(scene => scene?.parent === body.id || deletedPageIds.has(scene?.parent))
      .map(scene => scene.id),
  );
  data.groups = (data.groups ?? []).filter(item => item?.id !== body.id);
  if (deletedPageIds.size && Array.isArray(data.pages)) {
    data.pages = data.pages.filter(item => !deletedPageIds.has(item?.id));
  }
  if (deletedSceneIds.size) {
    removeScenesById(data, deletedSceneIds);
  }
  if (Array.isArray(data.links)) {
    data.links = data.links.filter(
      link => link?.from !== body.id && link?.to !== body.id
        && !deletedPageIds.has(link?.from) && !deletedPageIds.has(link?.to),
    );
  }
}

function applyRestoreGroup(data, body, helpers) {
  const { requireObject, collectCanvasIds, resolveRestoredItems, restoreScenesPayload, reject } = helpers;
  requireObject(body, ['op', 'group', 'pages', 'scenes', 'links', 'variants'], '/canvas.json');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const existingIds = collectCanvasIds(data);
  data.groups ??= [];
  resolveRestoredItems([body.group], data.groups, existingIds, '/canvas.json/groups');
  if (Array.isArray(body.pages) && body.pages.length) {
    data.pages ??= [];
    resolveRestoredItems(body.pages, data.pages, existingIds, '/canvas.json/pages');
  }
  if (Array.isArray(body.scenes) && body.scenes.length) {
    restoreScenesPayload(data, body, existingIds);
  } else if (Array.isArray(body.links) && body.links.length) {
    data.links ??= [];
    resolveRestoredItems(body.links, data.links, existingIds, '/canvas.json/links');
  }
}

function applyDissolveGroup(data, body, helpers) {
  const { requireObject, requireId, reject } = helpers;
  requireObject(body, ['op', 'id', 'sceneParents', 'pageParents'], '/canvas.json');
  requireId(body.id, '/canvas.json/groups');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const exists = (data.groups ?? []).some(item => item?.id === body.id);
  if (!exists) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/groups', '分组已不存在');

  data.groups = (data.groups ?? []).filter(item => item?.id !== body.id);
  for (const page of data.pages ?? []) {
    if (page?.parent === body.id) delete page.parent;
  }
  for (const scene of data.scenes ?? []) {
    if (scene?.parent === body.id) delete scene.parent;
  }
  if (Object.hasOwn(body, 'pageParents')) {
    applyParentOverrides(data.pages, body.pageParents, data, '/canvas.json/pageParents', helpers, false);
  }
  if (Object.hasOwn(body, 'sceneParents')) {
    applyParentOverrides(data.scenes, body.sceneParents, data, '/canvas.json/sceneParents', helpers, true);
  }
}

function applyReparentScenes(data, body, helpers) {
  const { requireObject, reject } = helpers;
  requireObject(body, ['op', 'items'], '/canvas.json');
  if (!Array.isArray(body.items) || !body.items.length) {
    reject(422, 'PATCH_INVALID', '/canvas.json/items', '请指定要更新归属的画板列表');
  }
  if (data.scenes !== undefined && !Array.isArray(data.scenes)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/scenes', '现有场景列表格式无效');
  }
  applyParentOverrides(data.scenes, body.items, data, '/canvas.json/items', helpers, true);
}

/**
 * 分发并原子应用 canvas.json 的分组（Section）编辑操作。
 */
export function applyGroupOp(data, body, helpers) {
  switch (body.op) {
    case 'addGroup': return applyAddGroup(data, body, helpers);
    case 'updateGroup': return applyUpdateGroup(data, body, helpers);
    case 'deleteGroup': return applyDeleteGroup(data, body, helpers);
    case 'restoreGroup': return applyRestoreGroup(data, body, helpers);
    case 'dissolveGroup': return applyDissolveGroup(data, body, helpers);
    case 'reparentScenes': return applyReparentScenes(data, body, helpers);
    default:
      helpers.reject(422, 'PATCH_INVALID', '/canvas.json', '分组操作无效');
  }
}
