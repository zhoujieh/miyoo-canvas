import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '@miyoo/schema';
import { loadProject } from './project.mjs';
import { markAnnotationRemovedInChanges, syncAnnotationStatusEdit } from './changes.mjs';
import { applyAddLink, applyAddScene, mergeSceneData } from './edits-expand.mjs';
import { applyGroupOp, GROUP_OPS, resolveDefaultsTarget } from './edits-groups.mjs';
import { MediaError } from './review-media.mjs';

export const writable = ['canvas', 'layout', 'annotations'];
const MiB = 1024 ** 2;
const idPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const sceneFields = ['title', 'device', 'radius', 'theme', 'status', 'context', 'data', 'x-agent-status'];
const contextFields = ['host', 'safeArea', 'clientType', 'version', 'orientation', 'statusBarColor', 'navigation', 'tabBar'];
const safeAreaFields = ['top', 'right', 'bottom', 'left'];
const statusBarColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;
const maxElementTextLength = 20000;
const elementFields = ['id', 'kind', 'scene', 'text', 'fontSize', 'color', 'src', 'alt', 'naturalWidth', 'naturalHeight'];
const elementPatchFields = ['scene', 'text', 'fontSize', 'color', 'src', 'alt', 'naturalWidth', 'naturalHeight'];
const nodeFields = ['x', 'y', 'w', 'h', 'collapsed'];
const annotationFields = ['id', 'scene', 'point', 'text', 'author', 'createdAt', 'status',
  'route', 'device', 'scrollY', 'sceneTitle'];
const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

class EditError extends Error {
  constructor(status, diagnostics) {
    super(diagnostics[0].message);
    this.status = status;
    if (status === 428) this.code = diagnostics[0].code;
    this.diagnostics = diagnostics;
  }
}

function reject(status, code, path, message) {
  throw new EditError(status, [{ level: 'error', code, path, message }]);
}

function requireObject(value, fields, at, extensions = false) {
  if (!object(value) || Object.keys(value).some(key => !fields.includes(key) && !(extensions && key.startsWith('x-')))) {
    reject(422, 'PATCH_INVALID', at, '补丁字段无效');
  }
}

function requireId(value, at) {
  if (typeof value !== 'string' || !idPattern.test(value)) reject(422, 'PATCH_INVALID', at, 'ID 无效');
}

function requireRadius(value, at) {
  if (value !== null && !(Number.isFinite(value) && value >= 0 && value <= 512)) {
    reject(422, 'STRUCTURE_INVALID', at, '画板圆角必须是 0 到 512 之间的数字');
  }
}

function requireDevice(value, at) {
  requireObject(value, ['w', 'h', 'radius'], at, true);
  for (const key of ['w', 'h']) {
    if (Object.hasOwn(value, key) && !(Number.isFinite(value[key]) && value[key] > 0)) {
      reject(422, 'STRUCTURE_INVALID', at + '/' + key, '设备尺寸必须是正数');
    }
  }
  if (Object.hasOwn(value, 'radius')) requireRadius(value.radius, at + '/radius');
}

function mergeContext(target, patch, at) {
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

function requireText(value, at, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim())) reject(422, 'PATCH_INVALID', at, '评论内容不能为空');
}

function assignFields(target, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete target[key];
    else target[key] = value;
  }
}

function validateDeviceChange(value, at) {
  if (value !== undefined && value !== null && (typeof value !== 'string' || value === '')) {
    requireDevice(value, at);
  }
}

function applySceneChanges(target, rawChanges, at) {
  requireObject(rawChanges, sceneFields, at);
  // 自定义设备尺寸的局部修改保留该设备对象里的扩展字段。
  const changes = { ...rawChanges };
  if (Object.hasOwn(changes, 'x-agent-status') && ![null, 'building', 'ready'].includes(changes['x-agent-status'])) {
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

function resolveRestoredItems(entries, list, existingIds, at) {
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

function validateElement(element, at) {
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

function collectCanvasIds(data) {
  const existingIds = new Set();
  for (const type of ['groups', 'pages', 'scenes', 'links', 'elements']) {
    for (const entry of data[type] ?? []) {
      if (entry?.id) existingIds.add(entry.id);
    }
  }
  return existingIds;
}

function resolveDeleteIds(ids, existingList, at, missingMessage) {
  if (!Array.isArray(ids) || !ids.length) reject(422, 'PATCH_INVALID', at, missingMessage);
  const deletedIds = new Set();
  for (const id of ids) {
    requireId(id, at);
    deletedIds.add(id);
  }
  const existing = new Set((existingList ?? []).map(item => item?.id).filter(Boolean));
  for (const id of deletedIds) {
    if (!existing.has(id)) reject(422, 'PATCH_TARGET_MISSING', at, '目标已不存在');
  }
  return deletedIds;
}

function removeScenesById(data, deletedIds) {
  data.scenes = (data.scenes ?? []).filter(item => !deletedIds.has(item?.id));
  for (const item of data.scenes) {
    if (item?.variantOf && deletedIds.has(item.variantOf)) delete item.variantOf;
  }
  if (Array.isArray(data.links)) {
    data.links = data.links.filter(link => !deletedIds.has(link?.from) && !deletedIds.has(link?.to));
  }
}

function restoreScenesPayload(data, body, existingIds) {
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
      const target = data.scenes.find(item => item?.id === entry.id);
      if (target) target.variantOf = entry.variantOf;
    }
  }
}

function editCanvas(data, body) {
  if (object(body) && typeof body.op === 'string' && GROUP_OPS.has(body.op)) {
    applyGroupOp(data, body, { object, reject, requireObject, requireId, assignFields, collectCanvasIds, removeScenesById, resolveRestoredItems, restoreScenesPayload });
    return;
  }
  requireObject(body, ['scene', 'link', 'changes', 'defaults', 'defaultsGroup', 'scenes', 'op', 'ids', 'sceneIds', 'elementIds', 'links', 'variants', 'element', 'elements', 'id'], '/canvas.json');
  const hasScene = Object.hasOwn(body, 'scene'), hasLink = Object.hasOwn(body, 'link');
  const hasDefaults = Object.hasOwn(body, 'defaults'), hasScenes = Object.hasOwn(body, 'scenes'), hasOp = Object.hasOwn(body, 'op');
  if (Object.hasOwn(body, 'defaultsGroup') && !hasDefaults) {
    reject(422, 'PATCH_INVALID', '/canvas.json/defaultsGroup', 'defaultsGroup 必须与 defaults 一起提供');
  }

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
        data.elements = (data.elements ?? []).filter(item => !deletedElementIds.has(item?.id));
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
      const target = data.elements?.find(item => item?.id === body.id);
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
      const existing = new Set((data.elements ?? []).map(item => item?.id).filter(Boolean));
      for (const id of deletedIds) {
        if (!existing.has(id)) reject(422, 'PATCH_TARGET_MISSING', '/canvas.json/elements', '目标已不存在');
      }
      data.elements = (data.elements ?? []).filter(item => !deletedIds.has(item?.id));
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
      data.links = (data.links ?? []).filter(item => !deletedIds.has(item?.id));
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
      const sceneIndex = data.scenes?.findIndex(item => item?.id === entry.scene) ?? -1;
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
  const index = data[list]?.findIndex(item => item?.id === id) ?? -1;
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

function editLayout(data, body) {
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

async function editAnnotations(data, body, media) {
  requireObject(body, ['op', 'id', 'item', 'changes', 'reply', 'replyId', 'text'], '/annotations.json');
  if (data.items !== undefined && !Array.isArray(data.items)) {
    reject(422, 'STRUCTURE_INVALID', '/annotations.json/items', '现有标注列表格式无效');
  }
  data.items ??= [];
  async function cleanAttachments(entry, at) {
    if (!Object.hasOwn(entry, 'x-attachments')) return entry;
    try {
      return { ...entry, 'x-attachments': await media.sanitize(entry['x-attachments']) };
    } catch (error) {
      if (!(error instanceof MediaError)) throw error;
      reject(422, 'PATCH_INVALID', at + '/x-attachments', error.message);
    }
  }
  if (body.op === 'add') {
    const at = '/annotations.json/items/' + data.items.length;
    requireObject(body.item, annotationFields, at, true);
    requireId(body.item.id, at + '/id');
    requireText(body.item.text, at + '/text');
    if (Object.hasOwn(body.item, 'device')) requireDevice(body.item.device, at + '/device');
    if (data.items.some(item => item?.id === body.item.id)) {
      reject(422, 'ID_DUPLICATE', '/annotations.json/items', '标注 ID 已存在');
    }
    const item = await cleanAttachments(body.item, at);
    if (Array.isArray(item['x-replies'])) {
      item['x-replies'] = await Promise.all(item['x-replies'].map((reply, index) =>
        object(reply) ? cleanAttachments(reply, at + '/x-replies/' + index) : reply));
    }
    data.items.push(item);
    return;
  }
  requireId(body.id, '/annotations.json/items');
  const index = data.items.findIndex(item => item?.id === body.id);
  if (index < 0) reject(422, 'PATCH_TARGET_MISSING', '/annotations.json/items', '标注已不存在');
  const at = '/annotations.json/items/' + index;
  const item = data.items[index];
  const key = 'x-replies';
  const repliesAt = at + '/' + key;
  switch (body.op) {
    case 'update':
      requireObject(body.changes, ['text', 'status'], at);
      if (Object.hasOwn(body.changes, 'text')) requireText(body.changes.text, at + '/text');
      Object.assign(item, body.changes);
      break;
    case 'delete':
      data.items.splice(index, 1);
      break;
    case 'reply': {
      requireObject(body.reply, ['id', 'text', 'author', 'createdAt'], repliesAt, true);
      const { id, text, author, createdAt } = body.reply;
      requireId(id, repliesAt);
      const reply = await cleanAttachments(body.reply, repliesAt);
      requireText(text, repliesAt + '/text', Boolean(reply['x-attachments']?.length));
      if (!(typeof author === 'string' &&
            typeof createdAt === 'string' && Number.isFinite(Date.parse(createdAt)))) {
        reject(422, 'PATCH_INVALID', at + '/' + key, '回复需要内容、作者和时间');
      }
      if (item[key] !== undefined && !Array.isArray(item[key])) {
        reject(422, 'PATCH_INVALID', at + '/' + key, '现有回复格式无效');
      }
      item[key] ??= [];
      if (item[key].some(reply => reply?.id === id)) {
        reject(422, 'ID_DUPLICATE', at + '/' + key, '回复 ID 已存在');
      }
      item[key].push(reply);
      break;
    }
    case 'editReply':
    case 'deleteReply': {
      requireId(body.replyId, repliesAt);
      const replies = item[key];
      const target = Array.isArray(replies) ? replies.findIndex(reply => reply?.id === body.replyId) : -1;
      if (target < 0) reject(422, 'PATCH_TARGET_MISSING', repliesAt, '回复已不存在');
      if (body.op === 'deleteReply') replies.splice(target, 1);
      else {
        const reply = replies[target];
        const attachments = reply['x-attachments'];
        requireText(body.text, repliesAt + '/' + target + '/text', Array.isArray(attachments) && attachments.length > 0);
        reply.text = body.text;
      }
      break;
    }
    default:
      reject(422, 'PATCH_INVALID', at, '标注操作无效');
  }
}

const edit = { canvas: editCanvas, layout: editLayout, annotations: editAnnotations };

async function safeTarget(descDir, name) {
  const file = path.join(descDir, name + '.json');
  const directory = await lstat(descDir);
  if (!directory.isDirectory() || await realpath(descDir) !== descDir) {
    reject(403, 'PATH_FORBIDDEN', '', '描述目录必须位于项目内');
  }
  let entry;
  try { entry = await lstat(file); } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (entry && !entry.isFile()) reject(403, 'PATH_FORBIDDEN', '', '描述文件必须是普通文件');
  return file;
}

async function readBody(request, size) {
  const limit = size * MiB;
  const tooLarge = () => reject(413, 'BODY_TOO_LARGE', '', '请求体超过 ' + size + ' MiB');
  if (Number(request.headers['content-length']) > limit) tooLarge();
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) tooLarge();
    chunks.push(chunk);
  }
  try {
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks));
    return JSON.parse(raw);
  } catch {
    reject(422, 'PATCH_INVALID', '', '请求体不是有效的 UTF-8 JSON');
  }
}

async function latest(file) {
  try {
    const { data, etag } = await read(file);
    return { data, etag };
  } catch (error) {
    if (error.code === 'ENOENT' || error instanceof StoreError) return { data: null, etag: null };
    throw error;
  }
}

export async function editDocument(request, { projectDir, profileDir, descDir, name, origin, media }) {
  let file;
  try {
    if (request.headers.origin !== origin) reject(403, 'ORIGIN_FORBIDDEN', '', 'Origin 不匹配');
    if (!writable.includes(name)) reject(403, 'PATH_FORBIDDEN', '', '不能写入此路径');
    if (!/^application\/json(?:\s*;\s*charset\s*=\s*(?:utf-8|"utf-8"))?$/i.test(request.headers['content-type'] ?? '')) {
      reject(415, 'CONTENT_TYPE_UNSUPPORTED', '', '请求体必须是 application/json');
    }
    const match = /^(?:"([a-f0-9]{64}|missing)")$/.exec(request.headers['if-match'] ?? '');
    if (!match) reject(428, 'ETAG_REQUIRED', '', 'If-Match 必须带文件 etag');
    const expectedEtag = match[1] === 'missing' ? null : match[1];
    const body = await readBody(request, name === 'annotations' ? 6 : 1);
    async function save() {
      file = await safeTarget(descDir, name);
      let diagnostics, previous;
      const mutate = async data => {
        await safeTarget(descDir, name);
        previous = data;
        const next = structuredClone(data);
        await edit[name](next, body, media);
        const result = await loadProject(projectDir, profileDir, { name, data: next, original: data });
        const errorKey = issue => JSON.stringify([issue.path.split('/')[1], issue.path, issue.code]);
        const existing = new Set(result.previousDiagnostics.filter(issue => issue.level === 'error').map(errorKey));
        const added = result.diagnostics.filter(issue => issue.level === 'error' && !existing.has(errorKey(issue)));
        if (added.length) throw new EditError(422, added);
        diagnostics = result.diagnostics;
        return next;
      };
      let result;
      if (expectedEtag === null && name !== 'canvas') {
        const current = await latest(file);
        if (current.etag !== null) return { status: 409, body: { code: 'ETAG_CONFLICT', ...current } };
        result = await write(file, await mutate({ schema: SCHEMA_VERSION }), { expectedEtag });
      } else {
        result = await patch(file, mutate, { expectedEtag });
      }
      if (name === 'annotations' && ['delete', 'deleteReply'].includes(body.op)) {
        // Recheck references under the same file lock used by other writers.
        try {
          let etag = result.etag;
          for (;;) {
            try {
              await patch(file, async current => {
                await safeTarget(descDir, name);
                await media.collect(current, previous);
              }, { expectedEtag: etag });
              break;
            } catch (error) {
              if (error.code !== 'ETAG_CONFLICT' || !error.currentEtag) throw error;
              etag = error.currentEtag;
            }
          }
        } catch (error) {
          console.error('无法清理未引用的视频', error.message);
        }
      }
      const targets = name === 'canvas'
        ? (typeof body.scene === 'string' ? [body.scene]
          : typeof body.scene?.id === 'string' ? [body.scene.id]
          : Array.isArray(body.scenes) ? body.scenes.map(item => item?.scene ?? item?.item?.id).filter(Boolean)
          : undefined)
        : name === 'layout' ? Object.keys(body.nodes).filter(id => body.nodes[id] !== null) : undefined;
      const deletedNote = name === 'annotations' && body.op === 'delete'
        ? previous?.items?.find(entry => entry?.id === body.id) ?? null
        : null;
      const statusEdit = name === 'annotations' && body.op === 'update' && ['open', 'resolved'].includes(body.changes.status);
      const changesMutated = statusEdit && await syncAnnotationStatusEdit(projectDir, {
        id: body.id, status: body.changes.status, etag: result.etag,
        previousStatus: previous.items?.find(item => item.id === body.id)?.status,
      });
      return {
        status: 200,
        body: { data: result.data, etag: result.etag, diagnostics },
        changesMutated,
        targets,
        deletedNote,
      };
    }
    const saved = await (name === 'annotations' ? media.transaction(save) : save());
    if (saved.status === 200 && name === 'annotations' && body.op === 'delete') {
      const removal = await markAnnotationRemovedInChanges({
        projectDir,
        annotationId: body.id,
        noteText: saved.deletedNote?.text,
      }).catch(() => ({ changed: false }));
      if (removal.changed) saved.changesMutated = true;
    }
    return saved;
  } catch (error) {
    if (error instanceof EditError) {
      const { status, code, diagnostics } = error;
      return { status, body: { ...(code && { code }), diagnostics } };
    }
    if (error.code === 'ETAG_CONFLICT') {
      await safeTarget(descDir, name);
      const current = await latest(file);
      return { status: 409, body: { code: 'ETAG_CONFLICT', ...current, etag: current.etag ?? error.currentEtag } };
    }
    if (error instanceof StoreError && error.code !== 'LOCK_TIMEOUT') {
      return { status: 422, body: { diagnostics: [{
        level: 'error', path: '/' + name + '.json', code: error.code, message: error.message,
      }] } };
    }
    throw error;
  }
}
