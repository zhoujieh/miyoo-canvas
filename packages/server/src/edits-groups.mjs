// @ts-check
import { isValidSceneNavIcon } from '@miyoo/schema/layout';

const GROUP_FIELDS = ['id', 'title', 'kind', 'radius', 'fill', 'stroke', 'parent', 'nav', 'navIcon', 'category'];
const GROUP_PATCH_FIELDS = ['title', 'kind', 'radius', 'fill', 'stroke', 'parent', 'nav', 'navIcon', 'category'];
const GROUP_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\([0-9.,\s%]+\)|transparent)$/;
const GROUP_KINDS = new Set(['flow', 'state', 'free', 'section']);
const MAX_TITLE_LENGTH = 200;
const MAX_CATEGORY_LENGTH = 64;
const MIN_GROUP_RADIUS = 0;
const MAX_GROUP_RADIUS = 64;

export const GROUP_OPS = new Set([
  'addGroup',
  'updateGroup',
  'deleteGroup',
  'restoreGroup',
  'deleteGroups',
  'restoreGroups',
  'updateGroupsCategory',
  'moveSceneToCategory',
  'dissolveGroup',
  'reparentScenes',
  'reorderGroups',
]);

function validateGroupTitle(/** @type {any} */ title, /** @type {string} */ at, /** @type {any} */ reject) {
  if (title !== null && (typeof title !== 'string' || title.length > MAX_TITLE_LENGTH)) {
    reject(422, 'STRUCTURE_INVALID', at, `分组标题必须是字符串且不超过 ${MAX_TITLE_LENGTH} 字`);
  }
}

function validateGroupKind(/** @type {any} */ kind, /** @type {string} */ at, /** @type {any} */ reject) {
  if (kind !== null && (typeof kind !== 'string' || !GROUP_KINDS.has(kind))) {
    reject(422, 'STRUCTURE_INVALID', at, '分组类型必须是 flow、state、free 或 section');
  }
}

function validateGroupRadius(/** @type {any} */ radius, /** @type {string} */ at, /** @type {any} */ reject) {
  if (radius !== null && (typeof radius !== 'number' || !Number.isFinite(radius) || radius < MIN_GROUP_RADIUS || radius > MAX_GROUP_RADIUS)) {
    reject(422, 'STRUCTURE_INVALID', at, `分组圆角必须是 ${MIN_GROUP_RADIUS} 到 ${MAX_GROUP_RADIUS} 的数字`);
  }
}

function validateGroupColor(/** @type {any} */ value, /** @type {string} */ at, /** @type {any} */ reject) {
  if (value === null) return;
  if (typeof value !== 'string' || value.length > 64 || !GROUP_COLOR_RE.test(value.trim())) {
    reject(422, 'STRUCTURE_INVALID', at, '分组颜色格式无效，仅支持 #hex、rgb/rgba 或 transparent');
  }
}

function validateGroupNav(/** @type {any} */ nav, /** @type {string} */ at, /** @type {any} */ reject) {
  if (nav !== null && typeof nav !== 'boolean') {
    reject(422, 'STRUCTURE_INVALID', at, '分组导航标记必须是布尔值');
  }
}

function validateGroupNavIcon(/** @type {any} */ navIcon, /** @type {string} */ at, /** @type {any} */ reject) {
  if (navIcon !== null && (typeof navIcon !== 'string' || !isValidSceneNavIcon(navIcon))) {
    reject(422, 'STRUCTURE_INVALID', at, '不支持该场景图标，请重新选择或恢复默认');
  }
}

function validateGroupCategory(/** @type {any} */ category, /** @type {any} */ effectiveKind, /** @type {any} */ effectiveParent, /** @type {string} */ at, /** @type {any} */ reject) {
  if (category === null || category === undefined) return;
  if (typeof category !== 'string' || !category.trim() || category !== category.trim() || category.length > MAX_CATEGORY_LENGTH) {
    reject(422, 'STRUCTURE_INVALID', at, `场景分组 category 必须是 1–${MAX_CATEGORY_LENGTH} 字且无首尾空白的非空字符串`);
  }
  if (effectiveKind === 'section' || effectiveParent) {
    reject(422, 'PARENT_INVALID', at, '画布 Section 不支持设置导航分组 category');
  }
}

/** @param {any} parent @param {string} groupId @param {any} effectiveKind @param {any} data @param {string} at @param {any} helpers */
function validateGroupParent(parent, groupId, effectiveKind, data, at, { requireId, reject }) {
  if (parent === null || parent === undefined) return;
  requireId(parent, at);
  if (effectiveKind !== 'section') {
    reject(422, 'PARENT_INVALID', at, '仅画布 Section（kind=section）可挂载到场景下');
  }
  if (parent === groupId) {
    reject(422, 'PARENT_INVALID', at, 'Section 不能以自身为父节点');
  }
  const parentGroup = (data.groups ?? []).find((/** @type {any} */ item) => item?.id === parent);
  if (!parentGroup) {
    reject(422, 'PATCH_TARGET_MISSING', at, '目标父场景不存在');
  }
  if (parentGroup.kind === 'section' || parentGroup.parent) {
    reject(422, 'PARENT_INVALID', at, 'Section 仅支持挂载在顶层场景下');
  }
}

/** @param {any} parent @param {any} data @param {string} at @param {any} helpers @param {boolean} [allowPages] */
function validateParentRef(parent, data, at, { requireId, reject }, allowPages = true) {
  if (parent === null || parent === undefined) return;
  requireId(parent, at);
  const inGroups = (data.groups ?? []).some((/** @type {any} */ item) => item?.id === parent);
  const inPages = allowPages && (data.pages ?? []).some((/** @type {any} */ item) => item?.id === parent);
  if (!inGroups && !inPages) {
    reject(422, 'PATCH_TARGET_MISSING', at, '目标父容器不存在');
  }
}

/** @param {any[]} list @param {any} overrides @param {any} data @param {string} at @param {any} helpers @param {boolean} allowPages */
function applyParentOverrides(list, overrides, data, at, helpers, allowPages) {
  if (overrides === undefined) return;
  const { object, requireId, reject } = helpers;
  if (!Array.isArray(overrides)) reject(422, 'PATCH_INVALID', at, '父级恢复列表格式无效');
  const byId = new Map((list ?? []).map((/** @type {any} */ item) => [item?.id, item]));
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

/** @param {any} data @param {any} body @param {any} helpers */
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
  if (Object.hasOwn(body.group, 'fill') && body.group.fill !== undefined) {
    validateGroupColor(body.group.fill, `${groupAt}/fill`, reject);
  }
  if (Object.hasOwn(body.group, 'stroke') && body.group.stroke !== undefined) {
    validateGroupColor(body.group.stroke, `${groupAt}/stroke`, reject);
  }
  if (Object.hasOwn(body.group, 'nav') && body.group.nav !== undefined) {
    validateGroupNav(body.group.nav, `${groupAt}/nav`, reject);
  }
  if (Object.hasOwn(body.group, 'navIcon') && body.group.navIcon !== undefined) {
    validateGroupNavIcon(body.group.navIcon, `${groupAt}/navIcon`, reject);
  }
  if (Object.hasOwn(body.group, 'category') && body.group.category !== undefined) {
    validateGroupCategory(body.group.category, body.group.kind, body.group.parent, `${groupAt}/category`, reject);
  }
  if (Object.hasOwn(body.group, 'parent') && body.group.parent !== undefined) {
    validateGroupParent(body.group.parent, body.group.id, body.group.kind, data, `${groupAt}/parent`, helpers);
  }
  if (Object.hasOwn(body, 'index') && (!Number.isInteger(body.index) || body.index < 0)) {
    reject(422, 'PATCH_INVALID', '/canvas.json/index', '分组插入位置必须是非负整数');
  }

  /** @type {any[]} */
  const sceneTargets = [];
  if (Object.hasOwn(body, 'sceneIds')) {
    if (!Array.isArray(body.sceneIds)) reject(422, 'PATCH_INVALID', '/canvas.json/sceneIds', '画板列表格式无效');
    const scenesById = new Map((data.scenes ?? []).map((/** @type {any} */ item) => [item?.id, item]));
    for (const id of body.sceneIds) {
      requireId(id, '/canvas.json/sceneIds');
      const target = scenesById.get(id);
      if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/sceneIds', '要编组的画板不存在');
      sceneTargets.push(target);
    }
  }
  /** @type {any[]} */
  const pageTargets = [];
  if (Object.hasOwn(body, 'pageIds')) {
    if (!Array.isArray(body.pageIds)) reject(422, 'PATCH_INVALID', '/canvas.json/pageIds', '页面列表格式无效');
    const pagesById = new Map((data.pages ?? []).map((/** @type {any} */ item) => [item?.id, item]));
    for (const id of body.pageIds) {
      requireId(id, '/canvas.json/pageIds');
      const target = pagesById.get(id);
      if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/pageIds', '要编组的页面不存在');
      pageTargets.push(target);
    }
  }

  const created = structuredClone(body.group);
  for (const key of ['title', 'kind', 'radius', 'fill', 'stroke', 'parent', 'nav', 'navIcon', 'category']) {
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

/** @param {any} data @param {any} body @param {any} helpers */
function applyUpdateGroup(data, body, helpers) {
  const { requireObject, requireId, assignFields, reject } = helpers;
  requireObject(body, ['op', 'id', 'changes'], '/canvas.json');
  requireId(body.id, '/canvas.json/groups');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const index = (data.groups ?? []).findIndex((/** @type {any} */ item) => item?.id === body.id);
  const target = data.groups?.[index];
  if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/groups', '分组已不存在');
  const at = `/canvas.json/groups/${index}`;
  requireObject(body.changes, GROUP_PATCH_FIELDS, at, true);
  if (Object.hasOwn(body.changes, 'title')) validateGroupTitle(body.changes.title, `${at}/title`, reject);
  if (Object.hasOwn(body.changes, 'kind')) validateGroupKind(body.changes.kind, `${at}/kind`, reject);
  if (Object.hasOwn(body.changes, 'radius')) validateGroupRadius(body.changes.radius, `${at}/radius`, reject);
  if (Object.hasOwn(body.changes, 'fill')) validateGroupColor(body.changes.fill, `${at}/fill`, reject);
  if (Object.hasOwn(body.changes, 'stroke')) validateGroupColor(body.changes.stroke, `${at}/stroke`, reject);
  if (Object.hasOwn(body.changes, 'nav')) validateGroupNav(body.changes.nav, `${at}/nav`, reject);
  if (Object.hasOwn(body.changes, 'navIcon')) validateGroupNavIcon(body.changes.navIcon, `${at}/navIcon`, reject);
  const nextKind = Object.hasOwn(body.changes, 'kind') ? body.changes.kind : target.kind;
  const nextParent = Object.hasOwn(body.changes, 'parent') ? body.changes.parent : target.parent;
  if (Object.hasOwn(body.changes, 'category')) {
    validateGroupCategory(body.changes.category, nextKind, nextParent, `${at}/category`, reject);
  }
  if (Object.hasOwn(body.changes, 'parent') || (Object.hasOwn(body.changes, 'kind') && nextParent)) {
    validateGroupParent(nextParent, target.id, nextKind, data, `${at}/parent`, helpers);
  }
  if (nextKind === 'section' && (data.groups ?? []).some((/** @type {any} */ item) => item?.parent === target.id)) {
    reject(422, 'PARENT_INVALID', `${at}/kind`, '包含子 Section 的场景不能改为 Section');
  }
  assignFields(target, body.changes);
  // P2 收口：将分组类型改为 section 时主动清除遗留 category 字段，防止与导航分组语义混用。
  if (nextKind === 'section' && Object.hasOwn(target, 'category')) {
    delete target.category;
  }
}

/** @param {any} data @param {Iterable<string>} rootIds @param {any} helpers */
function deleteGroupsCascade(data, rootIds, { removeScenesById }) {
  const deletedGroupIds = new Set(rootIds);
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const group of data.groups ?? []) {
      if (group?.id && group.parent && deletedGroupIds.has(group.parent) && !deletedGroupIds.has(group.id)) {
        deletedGroupIds.add(group.id);
        expanded = true;
      }
    }
  }
  const deletedPageIds = new Set(
    (data.pages ?? []).filter((/** @type {any} */ page) => deletedGroupIds.has(page?.parent)).map((/** @type {any} */ page) => page.id),
  );
  const deletedSceneIds = new Set(
    (data.scenes ?? [])
      .filter((/** @type {any} */ scene) => deletedGroupIds.has(scene?.parent) || deletedPageIds.has(scene?.parent))
      .map((/** @type {any} */ scene) => scene.id),
  );
  data.groups = (data.groups ?? []).filter((/** @type {any} */ item) => !deletedGroupIds.has(item?.id));
  if (deletedPageIds.size && Array.isArray(data.pages)) {
    data.pages = data.pages.filter((/** @type {any} */ item) => !deletedPageIds.has(item?.id));
  }
  if (deletedSceneIds.size) {
    removeScenesById(data, deletedSceneIds);
  }
  if (Array.isArray(data.elements)) {
    data.elements = data.elements.filter((/** @type {any} */ item) => !(item?.scene && deletedGroupIds.has(item.scene)));
  }
  if (Array.isArray(data.links)) {
    data.links = data.links.filter(
      (/** @type {any} */ link) => !deletedGroupIds.has(link?.from) && !deletedGroupIds.has(link?.to)
        && !deletedPageIds.has(link?.from) && !deletedPageIds.has(link?.to),
    );
  }
}

/** @param {any} data @param {any[]} groupsToRestore @param {any} body @param {any} helpers */
function restoreGroupsPayload(data, groupsToRestore, body, { collectCanvasIds, resolveRestoredItems, restoreScenesPayload }) {
  const existingIds = collectCanvasIds(data);
  data.groups ??= [];
  resolveRestoredItems(groupsToRestore, data.groups, existingIds, '/canvas.json/groups');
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
  if (Array.isArray(body.elements) && body.elements.length) {
    data.elements ??= [];
    resolveRestoredItems(body.elements, data.elements, existingIds, '/canvas.json/elements');
  }
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyDeleteGroup(data, body, helpers) {
  const { requireObject, requireId, reject } = helpers;
  requireObject(body, ['op', 'id'], '/canvas.json');
  requireId(body.id, '/canvas.json/groups');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const exists = (data.groups ?? []).some((/** @type {any} */ item) => item?.id === body.id);
  if (!exists) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/groups', '分组已不存在');
  deleteGroupsCascade(data, [body.id], helpers);
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyRestoreGroup(data, body, helpers) {
  const { requireObject, reject } = helpers;
  requireObject(body, ['op', 'group', 'subGroups', 'pages', 'scenes', 'links', 'variants', 'elements'], '/canvas.json');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const groupsToRestore = [body.group, ...(Array.isArray(body.subGroups) ? body.subGroups : [])];
  restoreGroupsPayload(data, groupsToRestore, body, helpers);
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyDeleteGroups(data, body, helpers) {
  const { requireObject, requireId, reject } = helpers;
  requireObject(body, ['op', 'ids'], '/canvas.json');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  if (!Array.isArray(body.ids) || !body.ids.length) {
    reject(422, 'PATCH_INVALID', '/canvas.json/ids', '请指定要删除的分组 ID 列表');
  }
  const existing = new Set((data.groups ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  const ids = new Set();
  for (const [index, id] of body.ids.entries()) {
    requireId(id, `/canvas.json/ids/${index}`);
    if (!existing.has(id)) reject(422, 'PATCH_TARGET_MISSING', `/canvas.json/ids/${index}`, '分组已不存在');
    ids.add(id);
  }
  deleteGroupsCascade(data, ids, helpers);
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyRestoreGroups(data, body, helpers) {
  const { requireObject, reject } = helpers;
  requireObject(body, ['op', 'groups', 'pages', 'scenes', 'links', 'variants', 'elements'], '/canvas.json');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  if (!Array.isArray(body.groups) || !body.groups.length) {
    reject(422, 'PATCH_INVALID', '/canvas.json/groups', '请指定要恢复的分组列表');
  }
  restoreGroupsPayload(data, body.groups, body, helpers);
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyUpdateGroupsCategory(data, body, helpers) {
  const { requireObject, requireId, object, reject } = helpers;
  requireObject(body, ['op', 'items'], '/canvas.json');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  if (!Array.isArray(body.items) || !body.items.length) {
    reject(422, 'PATCH_INVALID', '/canvas.json/items', '请指定要更新分类的场景列表');
  }
  const byId = new Map((data.groups ?? []).map((/** @type {any} */ item) => [item?.id, item]));
  const planned = [];
  const seen = new Set();
  for (const [index, entry] of body.items.entries()) {
    const entryAt = `/canvas.json/items/${index}`;
    if (!object(entry)) reject(422, 'PATCH_INVALID', entryAt, '分类条目格式无效');
    requireObject(entry, ['id', 'category'], entryAt);
    requireId(entry.id, `${entryAt}/id`);
    if (seen.has(entry.id)) reject(422, 'PATCH_INVALID', `${entryAt}/id`, '分类更新场景 ID 不能重复');
    const target = byId.get(entry.id);
    if (!target) reject(422, 'PATCH_TARGET_MISSING', entryAt, '目标场景不存在');
    validateGroupCategory(entry.category, target.kind, target.parent, `${entryAt}/category`, reject);
    seen.add(entry.id);
    planned.push({ target, category: entry.category });
  }
  for (const { target, category } of planned) {
    if (category === null || category === undefined) delete target.category;
    else target.category = category;
  }
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyDissolveGroup(data, body, helpers) {
  const { requireObject, requireId, reject } = helpers;
  requireObject(body, ['op', 'id', 'sceneParents', 'pageParents'], '/canvas.json');
  requireId(body.id, '/canvas.json/groups');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const target = (data.groups ?? []).find((/** @type {any} */ item) => item?.id === body.id);
  if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/groups', '分组已不存在');
  const fallbackParent = target.parent ?? undefined;

  data.groups = (data.groups ?? []).filter((/** @type {any} */ item) => item?.id !== body.id);
  for (const group of data.groups) {
    if (group?.parent === body.id) {
      if (fallbackParent) group.parent = fallbackParent;
      else delete group.parent;
    }
  }
  for (const page of data.pages ?? []) {
    if (page?.parent === body.id) {
      if (fallbackParent) page.parent = fallbackParent;
      else delete page.parent;
    }
  }
  for (const scene of data.scenes ?? []) {
    if (scene?.parent === body.id) {
      if (fallbackParent) scene.parent = fallbackParent;
      else delete scene.parent;
    }
  }
  if (Object.hasOwn(body, 'pageParents')) {
    applyParentOverrides(data.pages, body.pageParents, data, '/canvas.json/pageParents', helpers, false);
  }
  if (Object.hasOwn(body, 'sceneParents')) {
    applyParentOverrides(data.scenes, body.sceneParents, data, '/canvas.json/sceneParents', helpers, true);
  }
}

/** @param {any} data @param {any} body @param {any} helpers */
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
/** @param {any} data @param {any} body @param {any} helpers */
export function resolveDefaultsTarget(data, body, { requireId, reject }) {
  if (!Object.hasOwn(body, 'defaultsGroup') || body.defaultsGroup === null) {
    return { holder: data, at: '/canvas.json/defaults' };
  }
  requireId(body.defaultsGroup, '/canvas.json/defaultsGroup');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const groupIndex = (data.groups ?? []).findIndex((/** @type {any} */ item) => item?.id === body.defaultsGroup);
  const targetGroup = data.groups?.[groupIndex];
  if (!targetGroup) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/defaultsGroup', '目标场景分组不存在');
  if (targetGroup.kind === 'section' || targetGroup.parent) {
    reject(422, 'PATCH_INVALID', '/canvas.json/defaultsGroup', '仅顶层场景分组支持场景级默认配置');
  }
  return { holder: targetGroup, at: `/canvas.json/groups/${groupIndex}/defaults` };
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyMoveSceneToCategory(data, body, helpers) {
  const { requireObject, requireId, reject } = helpers;
  requireObject(body, ['op', 'id', 'category', 'ids'], '/canvas.json');
  requireId(body.id, '/canvas.json/id');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  const byId = new Map((data.groups ?? []).map((/** @type {any} */ item) => [item?.id, item]));
  const target = byId.get(body.id);
  if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/id', '目标场景不存在');
  validateGroupCategory(body.category, target.kind, target.parent, '/canvas.json/category', reject);

  let nextGroups = null;
  if (body.ids !== undefined) {
    if (!Array.isArray(body.ids) || !body.ids.length) {
      reject(422, 'PATCH_INVALID', '/canvas.json/ids', '请指定要排序的分组 ID 列表');
    }
    const seen = new Set();
    for (const [index, id] of body.ids.entries()) {
      requireId(id, `/canvas.json/ids/${index}`);
      if (seen.has(id)) reject(422, 'PATCH_INVALID', `/canvas.json/ids/${index}`, '排序分组 ID 不能重复');
      if (!byId.has(id)) reject(422, 'PATCH_TARGET_MISSING', `/canvas.json/ids/${index}`, '要排序的分组不存在');
      seen.add(id);
    }
    let cursor = 0;
    nextGroups = (data.groups ?? []).map((/** @type {any} */ item) => (seen.has(item?.id) ? byId.get(body.ids[cursor++]) : item));
  }
  if (body.category === null || body.category === undefined) delete target.category;
  else target.category = body.category;
  if (nextGroups) data.groups = nextGroups;
}

/** @param {any} data @param {any} body @param {any} helpers */
function applyReorderGroups(data, body, helpers) {
  const { requireObject, requireId, reject } = helpers;
  requireObject(body, ['op', 'ids'], '/canvas.json');
  if (data.groups !== undefined && !Array.isArray(data.groups)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/groups', '现有分组列表格式无效');
  }
  if (!Array.isArray(body.ids) || !body.ids.length) {
    reject(422, 'PATCH_INVALID', '/canvas.json/ids', '请指定要排序的分组 ID 列表');
  }
  const byId = new Map((data.groups ?? []).map((/** @type {any} */ item) => [item?.id, item]));
  const seen = new Set();
  for (const [index, id] of body.ids.entries()) {
    requireId(id, `/canvas.json/ids/${index}`);
    if (seen.has(id)) {
      reject(422, 'PATCH_INVALID', `/canvas.json/ids/${index}`, '排序分组 ID 不能重复');
    }
    if (!byId.has(id)) {
      reject(422, 'PATCH_TARGET_MISSING', `/canvas.json/ids/${index}`, '要排序的分组不存在');
    }
    seen.add(id);
  }
  // 仅在 ids 占用的槽位内重排，完整保留其余分组/Section 的相对位置。
  let cursor = 0;
  data.groups = (data.groups ?? []).map((/** @type {any} */ item) => (seen.has(item?.id) ? byId.get(body.ids[cursor++]) : item));
}

/** @param {any} data @param {any} body @param {any} helpers */
export function applyGroupOp(data, body, helpers) {
  switch (body.op) {
    case 'addGroup': return applyAddGroup(data, body, helpers);
    case 'updateGroup': return applyUpdateGroup(data, body, helpers);
    case 'deleteGroup': return applyDeleteGroup(data, body, helpers);
    case 'restoreGroup': return applyRestoreGroup(data, body, helpers);
    case 'deleteGroups': return applyDeleteGroups(data, body, helpers);
    case 'restoreGroups': return applyRestoreGroups(data, body, helpers);
    case 'updateGroupsCategory': return applyUpdateGroupsCategory(data, body, helpers);
    case 'moveSceneToCategory': return applyMoveSceneToCategory(data, body, helpers);
    case 'dissolveGroup': return applyDissolveGroup(data, body, helpers);
    case 'reparentScenes': return applyReparentScenes(data, body, helpers);
    case 'reorderGroups': return applyReorderGroups(data, body, helpers);
    default:
      helpers.reject(422, 'PATCH_INVALID', '/canvas.json', '分组操作无效');
  }
}
