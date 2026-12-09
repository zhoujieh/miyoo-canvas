import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { patch, read, SCHEMA_VERSION, StoreError, write } from '@miyoo/schema';
import { loadProject } from './project.mjs';

export const writable = ['canvas', 'layout', 'annotations'];
const limit = 1024 * 1024;
const idPattern = /^[a-z][a-z0-9_-]{1,63}$/;
const sceneFields = ['title', 'device', 'theme', 'status'];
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

function requireDevice(value, at) {
  requireObject(value, ['w', 'h'], at, true);
  for (const key of ['w', 'h']) {
    if (Object.hasOwn(value, key) && !(Number.isFinite(value[key]) && value[key] > 0)) {
      reject(422, 'STRUCTURE_INVALID', at + '/' + key, '设备尺寸必须是正数');
    }
  }
}

function requireText(value, at) {
  if (typeof value !== 'string' || !value.trim()) reject(422, 'PATCH_INVALID', at, '评论内容不能为空');
}

function assignFields(target, changes) {
  for (const [key, value] of Object.entries(changes)) {
    if (value === null) delete target[key];
    else target[key] = value;
  }
}

function editCanvas(data, body) {
  requireObject(body, ['scene', 'link', 'changes'], '/canvas.json');
  const scene = Object.hasOwn(body, 'scene');
  const list = scene ? 'scenes' : 'links';
  const id = scene ? body.scene : body.link;
  const at = '/canvas.json/' + list;
  requireId(id, at);
  if (scene && Object.hasOwn(body, 'link')) reject(422, 'PATCH_INVALID', at, '每次只能修改一个目标');
  requireObject(body.changes, scene ? sceneFields : ['label'], at);
  if (data[list] !== undefined && !Array.isArray(data[list])) reject(422, 'STRUCTURE_INVALID', at, '目标列表格式无效');
  const index = data[list]?.findIndex(item => item?.id === id) ?? -1;
  const target = data[list]?.[index];
  if (!target) reject(422, 'PATCH_TARGET_MISSING', at, '目标已不存在');
  // 自定义设备尺寸的局部修改保留该设备对象里的扩展字段。
  const changes = { ...body.changes };
  if (changes.device !== undefined && changes.device !== null &&
      (typeof changes.device !== 'string' || changes.device === '')) {
    requireDevice(changes.device, at + '/' + index + '/device');
  }
  if (object(target.device) && object(changes.device)) {
    changes.device = { ...target.device, ...changes.device };
  }
  assignFields(target, changes);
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
    }
  }
}

function editAnnotations(data, body) {
  requireObject(body, ['op', 'id', 'item', 'changes', 'reply'], '/annotations.json');
  if (data.items !== undefined && !Array.isArray(data.items)) {
    reject(422, 'STRUCTURE_INVALID', '/annotations.json/items', '现有标注列表格式无效');
  }
  data.items ??= [];
  if (body.op === 'add') {
    const at = '/annotations.json/items/' + data.items.length;
    requireObject(body.item, annotationFields, at, true);
    requireId(body.item.id, at + '/id');
    requireText(body.item.text, at + '/text');
    if (Object.hasOwn(body.item, 'device')) requireDevice(body.item.device, at + '/device');
    if (data.items.some(item => item?.id === body.item.id)) {
      reject(422, 'ID_DUPLICATE', '/annotations.json/items', '标注 ID 已存在');
    }
    data.items.push(body.item);
    return;
  }
  requireId(body.id, '/annotations.json/items');
  const index = data.items.findIndex(item => item?.id === body.id);
  if (index < 0) reject(422, 'PATCH_TARGET_MISSING', '/annotations.json/items', '标注已不存在');
  const at = '/annotations.json/items/' + index;
  const item = data.items[index];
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
      const key = 'x-replies';
      requireObject(body.reply, ['id', 'text', 'author', 'createdAt'], at + '/' + key, true);
      const { id, text, author, createdAt } = body.reply;
      requireId(id, at + '/' + key);
      requireText(text, at + '/' + key + '/text');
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
      item[key].push(body.reply);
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

async function readBody(request) {
  if (Number(request.headers['content-length']) > limit) reject(413, 'BODY_TOO_LARGE', '', '请求体超过 1 MiB');
  const chunks = [];
  let length = 0;
  for await (const chunk of request.iterator({ destroyOnReturn: false })) {
    length += chunk.length;
    if (length > limit) reject(413, 'BODY_TOO_LARGE', '', '请求体超过 1 MiB');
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

export async function editDocument(request, { projectDir, profileDir, descDir, name, origin }) {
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
    const body = await readBody(request);
    file = await safeTarget(descDir, name);
    let diagnostics;
    const mutate = async data => {
      await safeTarget(descDir, name);
      const next = structuredClone(data);
      edit[name](next, body);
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
    return { status: 200, body: { data: result.data, etag: result.etag, diagnostics } };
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
