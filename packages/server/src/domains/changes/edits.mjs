// @ts-check
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { formatErrorMessage } from '@miyoo/schema/errors'; import { validateSafeAreaAdapt } from '@miyoo/schema/container';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '../storage/schema-backup.mjs';
import { loadProject } from '../kernel/project.mjs';
import { markAnnotationRemovedInChanges, syncAnnotationStatusEdit, unmarkAnnotationRemovedInChanges } from './changes.mjs';
import { acquireProjectDocsLock } from '../storage/mutation-coordinator.mjs';
import { applyAddLink, applyAddScene, applyEntityDelta, mergeSceneData } from './edits-expand.mjs';
import { applyGroupOp, GROUP_OPS, resolveDefaultsTarget } from './edits-groups.mjs';
import {
  applyAnnotationEdit,
  assertAnnotationBytesQuota,
  assertAnnotationWriteAuth,
  DEFAULT_MAX_ANNOTATION_BYTES,
  DEFAULT_MAX_ANNOTATION_ITEMS,
} from './edits-annotations.mjs';
import { authorizeLocalProtectedRequest } from '../security-public/local-trust-auth.mjs';
import { redactHeadersAndSecrets } from '../security-public/public-proxy-policy.mjs';
import { sanitizePublicEditResponseBody } from '../security-public/public-review-guard.mjs';
import { readJsonBody } from '../kernel/runtime-utils.mjs';

function logEditsError(/** @type {string} */ scope, /** @type {unknown} */ error) {
  console.warn(`[miyoo-edits] ${scope}: ${redactHeadersAndSecrets(formatErrorMessage(error))}`);
}

export const writable = ['canvas', 'layout', 'annotations'];
const MiB = 1024 ** 2;
const idPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const sceneFields = ['title', 'device', 'radius', 'theme', 'status', 'context', 'data', 'x-agent-status'];
const contextFields = ['host', 'safeArea', 'safeAreaMode', 'safeAreaAdapt', 'clientType', 'version', 'orientation', 'statusBarColor', 'navigation', 'tabBar'];
const safeAreaFields = ['top', 'right', 'bottom', 'left'];
const statusBarColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const maxElementTextLength = 20000;
const elementFields = ['id', 'kind', 'scene', 'text', 'fontSize', 'color', 'src', 'alt', 'naturalWidth', 'naturalHeight'];
const elementPatchFields = ['scene', 'text', 'fontSize', 'color', 'src', 'alt', 'naturalWidth', 'naturalHeight'];
const nodeFields = ['x', 'y', 'w', 'h', 'collapsed'];
const object = (/** @type {unknown} */ value) => value !== null && typeof value === 'object' && !Array.isArray(value);

class EditError extends Error {
  constructor(/** @type {number} */ status, /** @type {any[]} */ diagnostics) {
    super(diagnostics[0].message);
    this.status = status;
    if (status === 428) this.code = diagnostics[0].code;
    this.diagnostics = diagnostics;
  }
}

/** @returns {never} */
function reject(/** @type {number} */ status, /** @type {string} */ code, /** @type {string} */ path, /** @type {string} */ message) {
  throw new EditError(status, [{ level: 'error', code, path, message }]);
}

function requireObject(/** @type {any} */ value, /** @type {string[]} */ fields, /** @type {string} */ at, extensions = false) {
  if (!object(value) || Object.keys(value).some(key => !fields.includes(key) && !(extensions && key.startsWith('x-')))) {
    reject(422, 'PATCH_INVALID', at, '补丁字段无效');
  }
}

function requireId(/** @type {any} */ value, /** @type {string} */ at) {
  if (typeof value !== 'string' || !idPattern.test(value)) reject(422, 'PATCH_INVALID', at, 'ID 无效');
}

function requireRadius(/** @type {any} */ value, /** @type {string} */ at) {
  if (value !== null && !(Number.isFinite(value) && value >= 0 && value <= 512)) {
    reject(422, 'STRUCTURE_INVALID', at, '画板圆角必须是 0 到 512 之间的数字');
  }
}

function requireDevice(/** @type {any} */ value, /** @type {string} */ at) {
  requireObject(value, ['w', 'h', 'radius'], at, true);
  for (const key of ['w', 'h']) {
    if (Object.hasOwn(value, key) && !(Number.isFinite(value[key]) && value[key] > 0)) {
      reject(422, 'STRUCTURE_INVALID', at + '/' + key, '设备尺寸必须是正数');
    }
  }
  if (Object.hasOwn(value, 'radius')) requireRadius(value.radius, at + '/radius');
}

function mergeContext(/** @type {any} */ target, /** @type {any} */ patch, /** @type {string} */ at) {
  requireObject(patch, contextFields, at, true);
  for (const key of ['host', 'clientType', 'version']) {
    if (Object.hasOwn(patch, key) && patch[key] !== null && typeof patch[key] !== 'string') {
      reject(422, 'STRUCTURE_INVALID', at + '/' + key, '上下文字段必须是字符串');
    }
  }
  if (Object.hasOwn(patch, 'orientation') && patch.orientation !== null &&
      !['portrait', 'landscape'].includes(patch.orientation)) {
    reject(422, 'PATCH_INVALID', at + '/orientation', '屏幕方向必须是 portrait 或 landscape');
  }
  if (Object.hasOwn(patch, 'navigation') && patch.navigation !== null &&
      !['stack', 'single'].includes(patch.navigation)) {
    reject(422, 'PATCH_INVALID', at + '/navigation', '导航模式必须是 stack 或 single');
  }
  if (Object.hasOwn(patch, 'safeAreaMode') && patch.safeAreaMode !== null && !['auto', 'inset', 'cover'].includes(patch.safeAreaMode)) reject(422, 'PATCH_INVALID', at + '/safeAreaMode', '安全区模式必须是 auto、inset 或 cover');
  if (Object.hasOwn(patch, 'safeAreaAdapt') && patch.safeAreaAdapt !== null) { const c = validateSafeAreaAdapt(patch.safeAreaAdapt, at + '/safeAreaAdapt'); if (!c.ok) reject(422, 'PATCH_INVALID', c.issues[0].path, c.issues[0].message); }
  if (Object.hasOwn(patch, 'tabBar') && patch.tabBar !== null) {
    const tabAt = at + '/tabBar';
    requireObject(patch.tabBar, ['items', 'active'], tabAt, true);
    if (!Array.isArray(patch.tabBar.items) || patch.tabBar.items.length < 2 || patch.tabBar.items.length > 5) {
      reject(422, 'STRUCTURE_INVALID', tabAt + '/items', 'tabBar.items 必须包含 2 到 5 项');
    }
    if (Object.hasOwn(patch.tabBar, 'active') && typeof patch.tabBar.active !== 'string') {
      reject(422, 'STRUCTURE_INVALID', tabAt + '/active', 'tabBar.active 必须是字符串');
    }
    for (const [index, entry] of patch.tabBar.items.entries()) {
      const entryAt = tabAt + '/items/' + index;
      requireObject(entry, ['id', 'label', 'icon', 'path'], entryAt, true);
      for (const field of ['id', 'label', 'icon']) {
        if (typeof entry[field] !== 'string' || !entry[field].length) {
          reject(422, 'STRUCTURE_INVALID', entryAt + '/' + field, 'Tab 项缺少有效字符串字段 ' + field);
        }
      }
      if (Object.hasOwn(entry, 'path') && typeof entry.path !== 'string') {
        reject(422, 'STRUCTURE_INVALID', entryAt + '/path', 'Tab 项 path 必须是字符串');
      }
    }
  }
  if (Object.hasOwn(patch, 'statusBarColor') && patch.statusBarColor !== null &&
      (typeof patch.statusBarColor !== 'string' || !statusBarColorPattern.test(patch.statusBarColor))) {
    reject(422, 'STRUCTURE_INVALID', at + '/statusBarColor', '状态栏颜色必须是 #RGB 或 #RRGGBB');
  }
  if (Object.hasOwn(patch, 'safeArea') && patch.safeArea !== null) {
    requireObject(patch.safeArea, safeAreaFields, at + '/safeArea', false);
    for (const edge of safeAreaFields) {
      const value = patch.safeArea[edge];
      if (Object.hasOwn(patch.safeArea, edge) && value !== null && !(Number.isFinite(value) && value >= 0)) {
        reject(422, 'STRUCTURE_INVALID', at + '/safeArea/' + edge, '安全区边距必须是非负数');
      }
    }
  }
  const next = object(target.context) ? { ...target.context } : {};
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'safeArea') {
      if (value === null) delete next.safeArea;
      else {
        const merged = object(next.safeArea) ? { ...next.safeArea } : {};
        assignFields(merged, value);
        if (Object.keys(merged).length) next.safeArea = merged;
        else delete next.safeArea;
      }
    } else if (value === null) delete next[key];
    else next[key] = value;
  }
  return Object.keys(next).length ? next : null;
}

function requireText(/** @type {any} */ value, /** @type {string} */ at, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) reject(422, 'PATCH_INVALID', at, '评论内容不能为空');
}

function assignFields(/** @type {any} */ target, /** @type {any} */ changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete target[key];
    else target[key] = value;
  }
}

function validateDeviceChange(/** @type {any} */ value, /** @type {string} */ at) {
  if (value !== undefined && value !== null && (typeof value !== 'string' || value === '')) {
    requireDevice(value, at);
  }
}

function applySceneChanges(/** @type {any} */ target, /** @type {any} */ rawChanges, /** @type {string} */ at) {
  requireObject(rawChanges, sceneFields, at);
  // 自定义设备尺寸的局部修改保留该设备对象里的扩展字段。
  const changes = { ...rawChanges };
  if (Object.hasOwn(changes, 'x-agent-status') && ![null, 'building', 'ready', 'interrupted'].includes(changes['x-agent-status'])) {
    reject(422, 'PATCH_INVALID', at, '画板构建状态无效');
  }
  validateDeviceChange(changes.device, at + '/device');
  if (Object.hasOwn(changes, 'radius')) requireRadius(changes.radius, at + '/radius');
  if (object(target.device) && object(changes.device)) {
    const merged = { ...target.device, ...changes.device };
    if (changes.device.radius === null) delete merged.radius;
    changes.device = merged;
  }
  if (Object.hasOwn(changes, 'context') && changes.context !== null) {
    changes.context = mergeContext(target, changes.context, at + '/context');
  }
  if (Object.hasOwn(changes, 'data') && changes.data !== null) {
    changes.data = mergeSceneData(target, changes.data, at + '/data', { object, requireObject, requireId, reject, assignFields });
  }
  assignFields(target, changes);
}

function resolveRestoredItems(/** @type {any} */ entries, /** @type {any[]} */ list, /** @type {Set<string>} */ existingIds, /** @type {string} */ at) {
  if (!Array.isArray(entries)) reject(422, 'PATCH_INVALID', at, '恢复列表格式无效');
  const sorted = [...entries].sort((a, b) => (a?.index ?? 0) - (b?.index ?? 0));
  for (const entry of sorted) {
    if (!object(entry) || !object(entry.item) || !Number.isInteger(entry.index) || entry.index < 0) {
      reject(422, 'PATCH_INVALID', at, '恢复条目格式无效');
    }
    requireId(entry.item.id, at + '/id');
    if (existingIds.has(entry.item.id)) {
      reject(422, 'ID_DUPLICATE', at, '恢复的目标 ID 已存在');
    }
    existingIds.add(entry.item.id);
  }
  for (const entry of sorted) {
    const index = Math.min(entry.index, list.length);
    list.splice(index, 0, structuredClone(entry.item));
  }
}

function validateElement(/** @type {any} */ element, /** @type {string} */ at) {
  requireObject(element, elementFields, at, true);
  requireId(element.id, at + '/id');
  if (element.kind !== 'text' && element.kind !== 'image') {
    reject(422, 'PATCH_INVALID', at + '/kind', '自由元素类型必须是 text 或 image');
  }
  if (element.kind === 'text') {
    if (typeof element.text !== 'string') {
      reject(422, 'PATCH_INVALID', at + '/text', '文本元素缺少 text 字段');
    }
    if (element.text.length > maxElementTextLength) {
      reject(422, 'PATCH_INVALID', at + '/text', `文本内容不能超过 ${maxElementTextLength} 字`);
    }
  }
  if (element.kind === 'image' && (typeof element.src !== 'string' || !element.src)) {
    reject(422, 'PATCH_INVALID', at + '/src', '图片元素缺少 src 字段');
  }
  if (Object.hasOwn(element, 'fontSize') && !(Number.isFinite(element.fontSize) && element.fontSize >= 8 && element.fontSize <= 256)) {
    reject(422, 'STRUCTURE_INVALID', at + '/fontSize', '字号必须在 8 到 256 之间');
  }
  for (const dim of ['naturalWidth', 'naturalHeight']) {
    if (Object.hasOwn(element, dim) && !(Number.isFinite(element[dim]) && element[dim] > 0)) {
      reject(422, 'STRUCTURE_INVALID', `${at}/${dim}`, '图片原始尺寸必须大于 0');
    }
  }
}

function collectCanvasIds(/** @type {any} */ data) {
  const existingIds = new Set();
  for (const type of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    for (const entry of data[type] ?? []) {
      if (entry?.id) existingIds.add(entry.id);
    }
  }
  return existingIds;
}

function resolveDeleteIds(/** @type {any} */ ids, /** @type {any[]} */ existingList, /** @type {string} */ at, /** @type {string} */ missingMessage) {
  if (!Array.isArray(ids) || !ids.length) reject(422, 'PATCH_INVALID', at, missingMessage);
  const deletedIds = new Set();
  for (const id of ids) {
    requireId(id, at);
    deletedIds.add(id);
  }
  const existing = new Set((existingList ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
  for (const id of deletedIds) {
    if (!existing.has(id)) reject(422, 'PATCH_TARGET_MISSING', at, '目标已不存在');
  }
  return deletedIds;
}

function removeScenesById(/** @type {any} */ data, /** @type {Set<string>} */ deletedIds) {
  data.scenes = (data.scenes ?? []).filter((/** @type {any} */ item) => !deletedIds.has(item?.id));
  for (const item of data.scenes) {
    if (item?.variantOf && deletedIds.has(item.variantOf)) delete item.variantOf;
  }
  if (Array.isArray(data.links)) {
    data.links = data.links.filter((/** @type {any} */ link) => !deletedIds.has(link?.from) && !deletedIds.has(link?.to));
  }
}

function restoreScenesPayload(/** @type {any} */ data, /** @type {any} */ body, /** @type {Set<string>} */ existingIds) {
  if (data.scenes !== undefined && !Array.isArray(data.scenes)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/scenes', '现有场景列表格式无效');
  }
  if (data.links !== undefined && !Array.isArray(data.links)) {
    reject(422, 'STRUCTURE_INVALID', '/canvas.json/links', '现有连线列表格式无效');
  }
  data.scenes ??= [];
  resolveRestoredItems(body.scenes, data.scenes, existingIds, '/canvas.json/scenes');
  if (Object.hasOwn(body, 'links')) {
    data.links ??= [];
    resolveRestoredItems(body.links, data.links, existingIds, '/canvas.json/links');
  }
  if (Object.hasOwn(body, 'variants')) {
    if (!Array.isArray(body.variants)) reject(422, 'PATCH_INVALID', '/canvas.json/scenes', '变体关联格式无效');
    for (const entry of body.variants) {
      if (!object(entry)) reject(422, 'PATCH_INVALID', '/canvas.json/scenes', '变体关联格式无效');
      requireId(entry.id, '/canvas.json/scenes');
      requireId(entry.variantOf, '/canvas.json/scenes');
      const target = data.scenes.find((/** @type {any} */ item) => item?.id === entry.id);
      if (target) target.variantOf = entry.variantOf;
    }
  }
}

function editCanvas(/** @type {any} */ data, /** @type {any} */ body) {
  if (object(body) && typeof body.op === 'string' && GROUP_OPS.has(body.op)) {
    applyGroupOp(data, body, { object, reject, requireObject, requireId, assignFields, collectCanvasIds, removeScenesById, resolveRestoredItems, restoreScenesPayload });
    return;
  }
  requireObject(body, ['scene', 'link', 'changes', 'defaults', 'defaultsGroup', 'scenes', 'op', 'ids', 'sceneIds', 'elementIds', 'links', 'variants', 'element', 'elements', 'id', 'collections'], '/canvas.json');
  const hasScene = Object.hasOwn(body, 'scene'), hasLink = Object.hasOwn(body, 'link');
  const hasDefaults = Object.hasOwn(body, 'defaults'), hasScenes = Object.hasOwn(body, 'scenes'), hasOp = Object.hasOwn(body, 'op');
  if (Object.hasOwn(body, 'defaultsGroup') && !hasDefaults) reject(422, 'PATCH_INVALID', '/canvas.json/defaultsGroup', 'defaultsGroup 必须与 defaults 一起提供');
  if (hasOp && body.op === 'applyEntityDelta') { applyEntityDelta(data, body, { object, requireObject, requireId, reject }); return; }

  if (hasOp) {
    const allowScene = body.op === 'addScene';
    const allowLink = body.op === 'addLink' || body.op === 'addScene';
    if ((hasScene && !allowScene) || (hasLink && !allowLink) || hasDefaults || (Object.hasOwn(body, 'changes') && body.op !== 'updateElement')) {
      reject(422, 'PATCH_INVALID', '/canvas.json', '批量操作不能与单目标修改混用');
    }
    if (body.op === 'addLink' || body.op === 'addScene') {
      const helpers = { object, reject, requireObject, requireId, requireDevice, requireRadius, collectCanvasIds };
      if (body.op === 'addLink') applyAddLink(data, body, helpers);
      else applyAddScene(data, body, helpers);
      return;
    }
    if (body.op === 'deleteScenes') {
      requireObject(body, ['op', 'ids'], '/canvas.json');
      if (data.scenes !== undefined && !Array.isArray(data.scenes)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/scenes', '现有场景列表格式无效');
      }
      const deletedIds = resolveDeleteIds(body.ids, data.scenes, '/canvas.json/scenes', '请指定要删除的画板 ID');
      removeScenesById(data, deletedIds);
      return;
    }
    if (body.op === 'restoreScenes') {
      requireObject(body, ['op', 'scenes', 'links', 'variants'], '/canvas.json');
      if (!Array.isArray(body.scenes) || !body.scenes.length) {
        reject(422, 'PATCH_INVALID', '/canvas.json/scenes', '请指定要恢复的画板列表');
      }
      restoreScenesPayload(data, body, collectCanvasIds(data));
      return;
    }
    if (body.op === 'deleteMixed') {
      requireObject(body, ['op', 'sceneIds', 'elementIds'], '/canvas.json');
      const hasSceneIds = Array.isArray(body.sceneIds) && body.sceneIds.length > 0;
      const hasElementIds = Array.isArray(body.elementIds) && body.elementIds.length > 0;
      if (!hasSceneIds && !hasElementIds) {
        reject(422, 'PATCH_INVALID', '/canvas.json', '请指定要删除的画板或元素 ID');
      }
      if (hasSceneIds && data.scenes !== undefined && !Array.isArray(data.scenes)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/scenes', '现有场景列表格式无效');
      }
      if (hasElementIds && data.elements !== undefined && !Array.isArray(data.elements)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements', '现有元素列表格式无效');
      }
      // 先全量校验两类目标均存在，再原子更新，避免半成品删除。
      const deletedSceneIds = hasSceneIds ? resolveDeleteIds(body.sceneIds, data.scenes, '/canvas.json/scenes', '请指定要删除的画板 ID') : null;
      const deletedElementIds = hasElementIds ? resolveDeleteIds(body.elementIds, data.elements, '/canvas.json/elements', '请指定要删除的元素 ID') : null;
      if (deletedSceneIds) removeScenesById(data, deletedSceneIds);
      if (deletedElementIds) {
        data.elements = (data.elements ?? []).filter((/** @type {any} */ item) => !deletedElementIds.has(item?.id));
      }
      return;
    }
    if (body.op === 'restoreMixed') {
      requireObject(body, ['op', 'scenes', 'links', 'variants', 'elements'], '/canvas.json');
      const hasRestoreScenes = Array.isArray(body.scenes) && body.scenes.length > 0;
      const hasRestoreElements = Array.isArray(body.elements) && body.elements.length > 0;
      if (!hasRestoreScenes && !hasRestoreElements) {
        reject(422, 'PATCH_INVALID', '/canvas.json', '请指定要恢复的画板或元素列表');
      }
      if (hasRestoreElements && data.elements !== undefined && !Array.isArray(data.elements)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements', '现有元素列表格式无效');
      }
      const existingIds = collectCanvasIds(data);
      if (hasRestoreScenes) restoreScenesPayload(data, body, existingIds);
      if (hasRestoreElements) {
        data.elements ??= [];
        resolveRestoredItems(body.elements, data.elements, existingIds, '/canvas.json/elements');
      }
      return;
    }
    if (body.op === 'addElement') {
      requireObject(body, ['op', 'element'], '/canvas.json');
      if (data.elements !== undefined && !Array.isArray(data.elements)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements', '现有元素列表格式无效');
      }
      validateElement(body.element, '/canvas.json/elements');
      const existingIds = collectCanvasIds(data);
      if (existingIds.has(body.element.id)) {
        reject(422, 'ID_DUPLICATE', '/canvas.json/elements/id', '内容 ID 重复');
      }
      data.elements ??= [];
      data.elements.push(structuredClone(body.element));
      return;
    }
    if (body.op === 'updateElement') {
      requireObject(body, ['op', 'id', 'changes'], '/canvas.json');
      requireId(body.id, '/canvas.json/elements');
      requireObject(body.changes, elementPatchFields, '/canvas.json/elements', true);
      if (data.elements !== undefined && !Array.isArray(data.elements)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements', '现有元素列表格式无效');
      }
      const target = data.elements?.find((/** @type {any} */ item) => item?.id === body.id);
      if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/elements', '目标已不存在');
      if (target.kind === 'text' && Object.hasOwn(body.changes, 'text')) {
        if (typeof body.changes.text !== 'string') {
          reject(422, 'PATCH_INVALID', '/canvas.json/elements/text', '文本元素缺少 text 字段');
        }
        if (body.changes.text.length > maxElementTextLength) {
          reject(422, 'PATCH_INVALID', '/canvas.json/elements/text', `文本内容不能超过 ${maxElementTextLength} 字`);
        }
      }
      if (Object.hasOwn(body.changes, 'fontSize') && body.changes.fontSize !== null &&
          !(Number.isFinite(body.changes.fontSize) && body.changes.fontSize >= 8 && body.changes.fontSize <= 256)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements/fontSize', '字号必须在 8 到 256 之间');
      }
      for (const dim of ['naturalWidth', 'naturalHeight']) {
        if (Object.hasOwn(body.changes, dim) && body.changes[dim] !== null &&
            !(Number.isFinite(body.changes[dim]) && body.changes[dim] > 0)) {
          reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements/' + dim, '图片原始尺寸必须大于 0');
        }
      }
      assignFields(target, body.changes);
      return;
    }
    if (body.op === 'deleteElements') {
      requireObject(body, ['op', 'ids'], '/canvas.json');
      if (!Array.isArray(body.ids) || !body.ids.length) {
        reject(422, 'PATCH_INVALID', '/canvas.json/elements', '请指定要删除的元素 ID');
      }
      if (data.elements !== undefined && !Array.isArray(data.elements)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements', '现有元素列表格式无效');
      }
      const deletedIds = new Set();
      for (const id of body.ids) {
        requireId(id, '/canvas.json/elements');
        deletedIds.add(id);
      }
      const existing = new Set((data.elements ?? []).map((/** @type {any} */ item) => item?.id).filter(Boolean));
      for (const id of deletedIds) {
        if (!existing.has(id)) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/elements', '目标已不存在');
      }
      data.elements = (data.elements ?? []).filter((/** @type {any} */ item) => !deletedIds.has(item?.id));
      return;
    }
    if (body.op === 'restoreElements') {
      requireObject(body, ['op', 'elements'], '/canvas.json');
      if (!Array.isArray(body.elements) || !body.elements.length) {
        reject(422, 'PATCH_INVALID', '/canvas.json/elements', '请指定要恢复的元素列表');
      }
      if (data.elements !== undefined && !Array.isArray(data.elements)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/elements', '现有元素列表格式无效');
      }
      data.elements ??= [];
      const existingIds = collectCanvasIds(data);
      resolveRestoredItems(body.elements, data.elements, existingIds, '/canvas.json/elements');
      return;
    }
    if (body.op === 'deleteLinks') {
      requireObject(body, ['op', 'ids'], '/canvas.json');
      if (data.links !== undefined && !Array.isArray(data.links)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/links', '现有连线列表格式无效');
      }
      const deletedIds = resolveDeleteIds(body.ids, data.links, '/canvas.json/links', '请指定要删除的连线 ID');
      data.links = (data.links ?? []).filter((/** @type {any} */ item) => !deletedIds.has(item?.id));
      return;
    }
    if (body.op === 'restoreLinks') {
      requireObject(body, ['op', 'links'], '/canvas.json');
      if (!Array.isArray(body.links) || !body.links.length) {
        reject(422, 'PATCH_INVALID', '/canvas.json/links', '请指定要恢复的连线列表');
      }
      if (data.links !== undefined && !Array.isArray(data.links)) {
        reject(422, 'STRUCTURE_INVALID', '/canvas.json/links', '现有连线列表格式无效');
      }
      data.links ??= [];
      resolveRestoredItems(body.links, data.links, collectCanvasIds(data), '/canvas.json/links');
      return;
    }
    reject(422, 'PATCH_INVALID', '/canvas.json', '画布操作无效');
  }

  if (hasScenes) {
    requireObject(body, ['scenes'], '/canvas.json');
    if (!Array.isArray(body.scenes) || !body.scenes.length) {
      reject(422, 'PATCH_INVALID', '/canvas.json/scenes', '请提供批量修改的场景列表');
    }
    if (data.scenes !== undefined && !Array.isArray(data.scenes)) {
      reject(422, 'STRUCTURE_INVALID', '/canvas.json/scenes', '目标列表格式无效');
    }
    const seen = new Set();
    for (const [index, entry] of body.scenes.entries()) {
      const at = '/canvas.json/scenes/' + index;
      requireObject(entry, ['scene', 'changes'], at);
      requireId(entry.scene, at + '/scene');
      if (seen.has(entry.scene)) reject(422, 'PATCH_INVALID', at + '/scene', '批量修改包含重复场景 ID');
      seen.add(entry.scene);
      const sceneIndex = data.scenes?.findIndex((/** @type {any} */ item) => item?.id === entry.scene) ?? -1;
      const target = data.scenes?.[sceneIndex];
      if (!target) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/scenes', '目标已不存在');
      applySceneChanges(target, entry.changes, '/canvas.json/scenes/' + sceneIndex);
    }
    return;
  }

  if (!hasScene && !hasLink && !hasDefaults) {
    reject(422, 'PATCH_INVALID', '/canvas.json', '请指定要修改的画布目标');
  }
  if (hasScene && hasLink) {
    reject(422, 'PATCH_INVALID', '/canvas.json', '每次只能修改一个目标');
  }
  if ((hasScene || hasLink) && !Object.hasOwn(body, 'changes')) {
    reject(422, 'PATCH_INVALID', '/canvas.json', '补丁缺少 changes 字段');
  }
  if (!hasScene && !hasLink && Object.hasOwn(body, 'changes')) {
    reject(422, 'PATCH_INVALID', '/canvas.json', '补丁字段无效');
  }

  if (hasDefaults) {
    const { holder: defaultsHolder, at: defaultsAt } = resolveDefaultsTarget(data, body, { requireId, reject });
    requireObject(body.defaults, ['device', 'orientation', 'radius'], defaultsAt, true);
    if (defaultsHolder.defaults !== undefined && !object(defaultsHolder.defaults)) {
      reject(422, 'STRUCTURE_INVALID', defaultsAt, '现有默认值格式无效');
    }
    const defaultsChanges = { ...body.defaults };
    validateDeviceChange(defaultsChanges.device, defaultsAt + '/device');
    if (Object.hasOwn(defaultsChanges, 'radius')) requireRadius(defaultsChanges.radius, defaultsAt + '/radius');
    if (Object.hasOwn(defaultsChanges, 'orientation') && defaultsChanges.orientation !== null &&
        !['portrait', 'landscape'].includes(defaultsChanges.orientation)) {
      reject(422, 'PATCH_INVALID', defaultsAt + '/orientation', '屏幕方向必须是 portrait 或 landscape');
    }
    if (object(defaultsHolder.defaults?.device) && object(defaultsChanges.device)) {
      defaultsChanges.device = { ...defaultsHolder.defaults.device, ...defaultsChanges.device };
    }
    defaultsHolder.defaults ??= {};
    assignFields(defaultsHolder.defaults, defaultsChanges);
    if (!Object.keys(defaultsHolder.defaults).length) delete defaultsHolder.defaults;
  }

  if (!hasScene && !hasLink) return;
  const scene = hasScene;
  const list = scene ? 'scenes' : 'links';
  const id = scene ? body.scene : body.link;
  const at = '/canvas.json/' + list;
  requireId(id, at);
  requireObject(body.changes, scene ? sceneFields : ['label', 'labelPosition'], at);
  if (data[list] !== undefined && !Array.isArray(data[list])) reject(422, 'STRUCTURE_INVALID', at, '目标列表格式无效');
  const index = data[list]?.findIndex((/** @type {any} */ item) => item?.id === id) ?? -1;
  const target = data[list]?.[index];
  if (!target) reject(422, 'PATCH_TARGET_MISSING', at, '目标已不存在');
  if (scene) applySceneChanges(target, body.changes, at + '/' + index);
  else {
    if (Object.hasOwn(body.changes, 'label') && body.changes.label !== null && typeof body.changes.label !== 'string') {
      reject(422, 'STRUCTURE_INVALID', at + '/' + index + '/label', '连线文字必须为字符串或 null');
    }
    if (Object.hasOwn(body.changes, 'labelPosition') && body.changes.labelPosition !== null &&
        !(Number.isFinite(body.changes.labelPosition) && body.changes.labelPosition >= 0 && body.changes.labelPosition <= 1)) {
      reject(422, 'STRUCTURE_INVALID', at + '/' + index + '/labelPosition', '连线文字位置必须在 0 到 1 之间');
    }
    assignFields(target, body.changes);
  }
}

function editLayout(/** @type {any} */ data, /** @type {any} */ body) {
  requireObject(body, ['nodes'], '/layout.json');
  if (!object(body.nodes)) reject(422, 'PATCH_INVALID', '/layout.json/nodes', '请提供布局节点补丁');
  if (data.nodes !== undefined && !object(data.nodes)) reject(422, 'STRUCTURE_INVALID', '/layout.json/nodes', '现有节点格式无效');
  data.nodes ??= {};
  for (const [id, changes] of Object.entries(body.nodes)) {
    const at = '/layout.json/nodes/' + id;
    requireId(id, at);
    if (changes === null) delete data.nodes[id];
    else {
      requireObject(changes, nodeFields, at);
      if (!Object.hasOwn(data.nodes, id)) data.nodes[id] = {};
      if (!object(data.nodes[id])) reject(422, 'STRUCTURE_INVALID', at, '现有节点格式无效');
      assignFields(data.nodes[id], changes);
      for (const dim of ['w', 'h']) {
        if (Object.hasOwn(changes, dim) && changes[dim] !== null &&
            !(Number.isFinite(changes[dim]) && changes[dim] > 0)) {
          reject(422, 'STRUCTURE_INVALID', at + '/' + dim, '节点宽高必须大于 0');
        }
      }
    }
  }
}

async function editAnnotations(/** @type {any} */ data, /** @type {any} */ body, /** @type {any} */ media, /** @type {any} */ options = {}) {
  return applyAnnotationEdit(data, body, media, {
    requireObject,
    requireId,
    requireText,
    requireDevice,
    reject,
    publicActor: options.publicActor ?? null,
    maxAnnotationItems: options.maxAnnotationItems ?? DEFAULT_MAX_ANNOTATION_ITEMS,
  });
}

/** @type {Record<string, any>} */
const edit = { canvas: editCanvas, layout: editLayout, annotations: editAnnotations };

async function safeTarget(/** @type {string} */ descDir, /** @type {string} */ name) {
  const file = path.join(descDir, name + '.json');
  const directory = await lstat(descDir);
  if (!directory.isDirectory() || await realpath(descDir) !== descDir) {
    reject(403, 'PATH_FORBIDDEN', '', '描述目录必须位于项目内');
  }
  let entry;
  try { entry = await lstat(file); } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code !== 'ENOENT') throw error;
  }
  if (entry && !entry.isFile()) reject(403, 'PATH_FORBIDDEN', '', '描述文件必须是普通文件');
  return file;
}

function readBody(/** @type {any} */ request, /** @type {number} */ size) {
  return readJsonBody(request, /** @type {any} */ ({
    maxBytes: size * MiB,
    tooLargeMessage: '请求体超过 ' + size + ' MiB',
    onError: (/** @type {number} */ status, /** @type {string} */ message, /** @type {string} */ kind) => {
      reject(status, kind === 'too_large' ? 'BODY_TOO_LARGE' : 'PATCH_INVALID', '', message);
    },
  }));
}

async function latest(/** @type {string} */ file) {
  try {
    const { data, etag } = await read(file);
    return { data, etag };
  } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT' || error instanceof StoreError) return { data: null, etag: null };
    throw error;
  }
}

/** @param {any} request @param {{ projectDir: string, profileDir: string | null | undefined, descDir: string, name: string, origin: string, media: any, verifyPageToken?: any, verifyControlToken?: ((token: string) => boolean) | null, authedByAgentToken?: boolean, requirePageToken?: boolean, isPublicReview?: boolean, publicActor?: any, skipChangesSync?: boolean, withInternalWrite?: any, events?: any, maxAnnotationItems?: number, maxAnnotationBytes?: number }} opts */
export async function editDocument(request, {
  projectDir, profileDir, descDir, name, origin, media, verifyPageToken = null, verifyControlToken = null,
  authedByAgentToken = false, requirePageToken = true, isPublicReview = false,
  publicActor = null, skipChangesSync = false, withInternalWrite = null, events = null,
  maxAnnotationItems = DEFAULT_MAX_ANNOTATION_ITEMS, maxAnnotationBytes = DEFAULT_MAX_ANNOTATION_BYTES,
}) {
  let file;
  const internalWrite = typeof withInternalWrite === 'function' ? withInternalWrite : (events?.withInternalWrite ?? events?.stateEngine?.withInternalWrite ?? null);
  try {
    if (!writable.includes(name)) reject(403, 'PATH_FORBIDDEN', '', '不能写入此路径');
    if (isPublicReview) {
      if (request.headers.origin !== origin) reject(403, 'ORIGIN_FORBIDDEN', '', 'Origin 不匹配');
      if (name === 'annotations') assertAnnotationWriteAuth(request, { verifyPageToken, requirePageToken, reject });
    } else {
      const auth = authorizeLocalProtectedRequest(request, origin, { verifyControlToken, authedByAgentToken, verifyPageToken, requirePageToken, requireOrigin: true });
      if (!auth.ok) reject(auth.status, auth.body.code, '', auth.body.message);
    }
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers['content-type'] ?? '')) {
      reject(415, 'CONTENT_TYPE_UNSUPPORTED', '', '请求体必须是 application/json');
    }
    const match = /^(?:"([a-f0-9]{64}|missing)")$/.exec(request.headers['if-match'] ?? '');
    if (!match) reject(428, 'ETAG_REQUIRED', '', 'If-Match 必须带文件 etag');
    const expectedEtag = match[1] === 'missing' ? null : match[1];
    const body = await readBody(request, name === 'annotations' ? 6 : 1);
    async function save() {
      file = await safeTarget(descDir, name);
      /** @type {any} */ let diagnostics = null;
      /** @type {any} */ let previous = null;
      const mutate = async (/** @type {any} */ data) => {
        await safeTarget(descDir, name);
        previous = data;
        const next = structuredClone(data);
        await edit[name](next, body, media, { publicActor, maxAnnotationItems });
        if (name === 'annotations') {
          assertAnnotationBytesQuota(next, maxAnnotationBytes, reject);
        }
        const result = await loadProject(projectDir, profileDir, { name, data: next, original: data, originalEtag: expectedEtag });
        const errorKey = (/** @type {any} */ issue) => JSON.stringify([issue.path.split('/')[1], issue.path, issue.code]);
        const existing = new Set(result.previousDiagnostics.filter((/** @type {any} */ issue) => issue.level === 'error').map(errorKey));
        const added = result.diagnostics.filter((/** @type {any} */ issue) => issue.level === 'error' && !existing.has(errorKey(issue)));
        if (added.length) throw new EditError(422, added);
        diagnostics = result.diagnostics;
        return next;
      };
      let result;
      if (expectedEtag === null && name !== 'canvas') {
        const current = await latest(file ?? path.join(descDir, name + '.json'));
        if (current.etag !== null) return { status: 409, body: { code: 'ETAG_CONFLICT', ...current } };
        result = await write(file, await mutate({ schema: SCHEMA_VERSION }), { expectedEtag });
      } else {
        result = await patch(file, mutate, { expectedEtag, ensureProjectUuid: name === 'canvas' });
      }
      let finalStat = result.stat ?? null;
      if (name === 'annotations' && ['delete', 'deleteReply'].includes(body.op)) {
        // 延迟媒体 GC：删评论/删回复时不立即删除刚脱引的媒体文件（供 ⌘Z 撤销后完整回放），仅清理 24h TTL 过期孤儿与临时文件
        try {
          let etag = result.etag;
          for (;;) {
            try {
              const gcRes = await patch(file, async current => {
                await safeTarget(descDir, name);
                await media.collect(current, previous, { deferRemoved: true });
              }, { expectedEtag: etag });
              if (gcRes.etag === result.etag && gcRes.stat) finalStat = gcRes.stat;
              break;
            } catch (error) {
              const e = /** @type {any} */ (error);
              if (e?.code !== 'ETAG_CONFLICT' || !e.currentEtag) throw error;
              etag = e.currentEtag;
            }
          }
        } catch (error) {
          console.error('[miyoo-edits] 无法清理过期未引用媒体', formatErrorMessage(error));
        }
      }
      const targets = name === 'canvas'
        ? (typeof body.scene === 'string' ? [body.scene]
          : typeof body.scene?.id === 'string' ? [body.scene.id]
          : Array.isArray(body.scenes) ? body.scenes.map((/** @type {any} */ item) => item?.scene ?? item?.item?.id).filter(Boolean)
          : undefined)
        : name === 'layout' ? Object.keys(body.nodes).filter(id => body.nodes[id] !== null) : undefined;
      const deletedNote = name === 'annotations' && body.op === 'delete'
        ? /** @type {any} */ (previous)?.items?.find((/** @type {any} */ entry) => entry?.id === body.id) ?? null
        : null;
      const statusEdit = !skipChangesSync && name === 'annotations' && body.op === 'update' && ['open', 'resolved'].includes(body.changes.status);
      const changesMetaHolder = /** @type {{ current: { etag: string | null, stat: any } | null }} */ ({ current: null });
      const changesMutated = statusEdit && await syncAnnotationStatusEdit(projectDir, {
        id: body.id, status: body.changes.status, etag: result.etag,
        previousStatus: /** @type {any} */ (previous)?.items?.find((/** @type {any} */ item) => item.id === body.id)?.status,
        withInternalWrite: internalWrite,
        onChangesSaved: (/** @type {any} */ meta) => { changesMetaHolder.current = meta; },
      });
      return {
        status: 200,
        body: { data: result.data, etag: result.etag, diagnostics },
        stat: finalStat,
        changesMutated,
        changesEtag: changesMetaHolder.current?.etag ?? null,
        changesStat: changesMetaHolder.current?.stat ?? null,
        targets,
        deletedNote,
        appliedPatch: body,
      };
    }
    const knownPublicDirs = [projectDir, profileDir].filter(/** @type {(v: string | null | undefined) => v is string} */ (v => Boolean(v)));
    const finalize = (/** @type {any} */ res) => (publicActor && res?.body
      ? { ...res, body: sanitizePublicEditResponseBody(res.body, { knownDirs: knownPublicDirs }) }
      : res);
    const targetDocs = name === 'annotations' && !skipChangesSync ? ['annotations', 'changes'] : [name];
    const runSaveAndSync = async () => {
      const saved = await (name === 'annotations' ? media.transaction(save) : save());
      if (!skipChangesSync && saved.status === 200 && name === 'annotations' && body.op === 'delete') {
        const removal = await markAnnotationRemovedInChanges(/** @type {any} */ ({
          projectDir, annotationId: body.id, noteText: saved.deletedNote?.text, withInternalWrite: internalWrite,
        })).catch(error => {
          logEditsError('markAnnotationRemovedInChanges', error);
          return { changed: false, etag: null, stat: null };
        });
        if (removal.changed) { saved.changesMutated = true; saved.changesEtag = removal.etag; saved.changesStat = removal.stat; }
      }
      if (!skipChangesSync && saved.status === 200 && name === 'annotations' && body.op === 'restore' && body.item?.id) {
        const restored = await unmarkAnnotationRemovedInChanges(/** @type {any} */ ({
          projectDir, annotationId: body.item.id, withInternalWrite: internalWrite,
        })).catch(error => {
          logEditsError('unmarkAnnotationRemovedInChanges', error);
          return { changed: false, etag: null, stat: null };
        });
        if (restored.changed) { saved.changesMutated = true; saved.changesEtag = restored.etag; saved.changesStat = restored.stat; }
      }
      return saved;
    };
    const saved = await acquireProjectDocsLock(projectDir, targetDocs, () => (
      typeof internalWrite === 'function' ? internalWrite(targetDocs, runSaveAndSync) : runSaveAndSync()
    ));
    return finalize(saved);
  } catch (error) {
    const knownPublicDirs = [projectDir, profileDir].filter(/** @type {(v: string | null | undefined) => v is string} */ (v => Boolean(v)));
    const finalizeErr = (/** @type {any} */ res) => (publicActor && res?.body
      ? { ...res, body: sanitizePublicEditResponseBody(res.body, { knownDirs: knownPublicDirs }) }
      : res);
    if (error instanceof EditError) {
      const { status, code, diagnostics } = error;
      return finalizeErr({ status, body: { ...(code && { code }), diagnostics } });
    }
    const err = /** @type {any} */ (error);
    if (err?.code === 'ETAG_CONFLICT') {
      const targetFile = await safeTarget(descDir, name);
      const current = await latest(file ?? targetFile);
      return finalizeErr({ status: 409, body: { code: 'ETAG_CONFLICT', ...current, etag: current.etag ?? err.currentEtag } });
    }
    if (error instanceof StoreError && error.code !== 'LOCK_TIMEOUT') {
      return finalizeErr({ status: 422, body: { diagnostics: [{
        level: 'error', path: '/' + name + '.json', code: error.code, message: error.message,
      }] } });
    }
    throw error;
  }
}
