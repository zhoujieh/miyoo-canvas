#!/usr/bin/env node
import { createHash } from 'node:crypto';
import { accessSync, constants, readFileSync, realpathSync } from 'node:fs';
import { lstat, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { parseArgs } from 'node:util';
import { patch, read, SCHEMA_VERSION, validate, validateDocument, write } from '@miyoo/schema';
import { CANVAS_HOSTNAME, canvasOriginFor, fetchServerStatus, localRequest, pidAlive, readRecentProjects, samePath } from '../../server/src/control.mjs';
import { agentAckChanges, agentGetChanges, agentReportChanges } from '../../server/src/changes.mjs';
import { DEFAULT_SERVER_PORT, deriveBaseSlug, isValidSlug, lockFilePath, profileDirFor, projectIdFor, resolveProjectLocation, within } from '../../server/src/project-location.mjs';
import { deriveBatchPresence, sanitizeDisplayName } from '../../server/src/presence.mjs';
import { RUNTIME_VERSION } from '../../server/src/version.mjs';
import { initProject } from './init-project.mjs';
import { computeAutoPosition, DEVICE_PRESETS, resolveBoardSize } from './layout-helper.mjs';
import { iconNames } from '../../canvas/src/ui/icon-names.mjs';

export const MAX_STDIN_LINE_BYTES = 1024 * 1024;
const DEFAULT_CONTAINER_LIMITS = {
  maxDepth: 6,
  maxItems: 32,
  maxProperties: 32,
  maxBytes: 16384,
  maxStringLength: 1024,
};

const agentId = { type: 'string', minLength: 1, maxLength: 64, pattern: '^[A-Za-z0-9._:-]{1,64}$' };
const boardId = { type: 'string', minLength: 2, maxLength: 64, pattern: '^[a-z][a-z0-9_-]{1,63}$' };
const previewId = { type: 'string', minLength: 2, maxLength: 30, pattern: '^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$' };
const serviceId = { type: 'string', minLength: 2, maxLength: 30, pattern: '^(?!xn-)[a-z0-9]+(?:-[a-z0-9]+)*$' };
const batchIdSchema = { type: 'string', minLength: 1, maxLength: 128, pattern: '^[A-Za-z0-9._:-]{1,128}$' };
const changeItemIdSchema = { type: 'string', minLength: 1, maxLength: 512 };
const name = { type: 'string', minLength: 1, maxLength: 40 };
const title = { type: 'string', maxLength: 120 };
const label = { type: 'string', maxLength: 80 };
const serviceOriginSchema = { type: 'string', minLength: 1, maxLength: 512 };
const number = { type: 'number' };
const boolean = { type: 'boolean' };
const enumeration = (...values) => ({ type: 'string', enum: values });
const tool = (toolName, description, properties = {}, required = []) => ({
  name: toolName,
  description,
  inputSchema: { type: 'object', additionalProperties: false, properties, required },
});

const devicePresetNames = Object.keys(DEVICE_PRESETS).join('/');
const tabIconSummary = iconNames.join(', ');
const contextWhitelist = ['host', 'safeArea', 'clientType', 'version', 'orientation', 'statusBarColor', 'navigation', 'tabBar'];
const safeAreaFields = ['top', 'right', 'bottom', 'left'];
const statusBarColorPattern = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$/;

function normalizeContextPatch(existing, patchContext) {
  if (patchContext === null) return null;
  if (!object(patchContext)) throw new Error('工具参数无效：context');
  for (const key of Object.keys(patchContext)) {
    if (!contextWhitelist.includes(key) && !key.startsWith('x-')) {
      throw new Error('context 包含不支持的字段：' + key);
    }
  }
  for (const key of ['host', 'clientType', 'version']) {
    if (Object.hasOwn(patchContext, key) && patchContext[key] !== null && typeof patchContext[key] !== 'string') {
      throw new Error('context.' + key + ' 必须是字符串或 null');
    }
  }
  if (Object.hasOwn(patchContext, 'orientation') && patchContext.orientation !== null &&
      !['portrait', 'landscape'].includes(patchContext.orientation)) {
    throw new Error('context.orientation 必须是 portrait、landscape 或 null');
  }
  if (Object.hasOwn(patchContext, 'navigation') && patchContext.navigation !== null &&
      !['stack', 'single'].includes(patchContext.navigation)) {
    throw new Error('context.navigation 必须是 stack、single 或 null');
  }
  if (Object.hasOwn(patchContext, 'statusBarColor') && patchContext.statusBarColor !== null &&
      (typeof patchContext.statusBarColor !== 'string' || !statusBarColorPattern.test(patchContext.statusBarColor))) {
    throw new Error('context.statusBarColor 必须是 #RGB、#RRGGBB 或 null');
  }
  if (Object.hasOwn(patchContext, 'safeArea') && patchContext.safeArea !== null) {
    if (!object(patchContext.safeArea)) throw new Error('context.safeArea 必须是对象或 null');
    for (const [edge, value] of Object.entries(patchContext.safeArea)) {
      if (!safeAreaFields.includes(edge)) throw new Error('context.safeArea 包含不支持的字段：' + edge);
      if (value !== null && !(Number.isFinite(value) && value >= 0)) {
        throw new Error('context.safeArea.' + edge + ' 必须是非负数或 null');
      }
    }
  }
  if (Object.hasOwn(patchContext, 'tabBar') && patchContext.tabBar !== null) {
    const tabBar = patchContext.tabBar;
    if (!object(tabBar)) throw new Error('context.tabBar 必须是对象或 null');
    for (const key of Object.keys(tabBar)) {
      if (!['items', 'active'].includes(key) && !key.startsWith('x-')) {
        throw new Error('context.tabBar 包含不支持的字段：' + key);
      }
    }
    if (!Array.isArray(tabBar.items) || tabBar.items.length < 2 || tabBar.items.length > 5) {
      throw new Error('context.tabBar.items 必须包含 2 到 5 项');
    }
    if (Object.hasOwn(tabBar, 'active') && typeof tabBar.active !== 'string') {
      throw new Error('context.tabBar.active 必须是字符串');
    }
    for (const [index, entry] of tabBar.items.entries()) {
      if (!object(entry)) throw new Error(`context.tabBar.items[${index}] 必须是对象`);
      for (const key of Object.keys(entry)) {
        if (!['id', 'label', 'icon', 'path'].includes(key) && !key.startsWith('x-')) {
          throw new Error(`context.tabBar.items[${index}] 包含不支持的字段：` + key);
        }
      }
      for (const field of ['id', 'label', 'icon']) {
        if (typeof entry[field] !== 'string' || !entry[field].length) {
          throw new Error(`context.tabBar.items[${index}].${field} 必须是非空字符串`);
        }
      }
      if (Object.hasOwn(entry, 'path') && typeof entry.path !== 'string') {
        throw new Error(`context.tabBar.items[${index}].path 必须是字符串`);
      }
    }
  }
  const next = object(existing) ? { ...existing } : {};
  for (const [key, value] of Object.entries(patchContext)) {
    if (key === 'safeArea') {
      if (value === null) {
        delete next.safeArea;
      } else {
        const merged = object(next.safeArea) ? { ...next.safeArea } : {};
        for (const [edge, edgeVal] of Object.entries(value)) {
          if (edgeVal === null) delete merged[edge];
          else merged[edge] = edgeVal;
        }
        if (Object.keys(merged).length) next.safeArea = merged;
        else delete next.safeArea;
      }
    } else if (value === null) {
      delete next[key];
    } else {
      next[key] = value;
    }
  }
  return Object.keys(next).length ? next : null;
}

const tools = [
  tool('miyoo_guide', '获取 MiYoo ux Canvas 完整中文使用说明书（工作流、设备选择、命名与默认摆放规则）。'),
  tool('miyoo_init_project', '初始化当前项目画布骨架（项目内 canvas/ 与本机 ~/.miyoo/projects/<id>/profile.json），并按需登记到多项目画布服务（不重启其他项目）。幂等且不覆盖已有文件。', {
    title,
    slug: {
      type: 'string',
      minLength: 2,
      maxLength: 24,
      description: '可选项目短名（2–24 个小写字母、数字和单连字符，不能以 xn- 开头、不含 -- 或 .，不能使用保留词）。当项目目录名含中文、非英文或语义不清时，由 Agent 按项目语义起简短英文短名传入；未传且目录名清洗后不足 2 字符时将拒绝初始化。',
    },
    project: { type: 'string', maxLength: 260, description: '项目内相对子路径（默认为当前工作区根）。禁止绝对路径与 ..。' },
    canvasDir: { type: 'string', maxLength: 64, description: '描述目录相对路径，仅允许 canvas。' },
    services: {
      type: 'array',
      maxItems: 16,
      maxDepth: 6,
      maxProperties: 16,
      maxBytes: 16384,
      maxStringLength: 1024,
      description: '项目开发服务登记列表，如 [{ id:"web", origin:"http://127.0.0.1:5173" }]。',
      items: {
        type: 'object',
        additionalProperties: true,
        maxProperties: 16,
        maxDepth: 5,
        maxBytes: 4096,
        maxStringLength: 1024,
        properties: {
          id: serviceId,
          origin: serviceOriginSchema,
          label,
          command: { type: 'string', maxLength: 512 },
          proxy: boolean,
          shareCookies: boolean,
        },
      },
    },
    serviceOrigin: { type: 'string', maxLength: 512, description: '单个本地服务源地址，如 http://127.0.0.1:5173。' },
    serviceUrl: { type: 'string', maxLength: 512, description: 'serviceOrigin 的别名。' },
    serviceId,
    startServer: boolean,
  }),
  tool('miyoo_status', '查询画布服务运行状态、端口、指向项目、主检出归一化提示、诊断信息与画板数量。'),
  tool('miyoo_get_state', '读取画板项目的分组、页面、画板、连线及父节点内的布局坐标。'),
  tool('miyoo_upsert_board', '按 ID 新增或增量更新一块画板。新画板省略 source 时使用占位源；省略 x/y 坐标时按默认规则自动摆放不重叠位置。', {
    boardId,
    title,
    parent: { ...boardId, description: '已有分组或页面的 ID；若搭配 parentTitle 且分组不存在会自动创建父分组。' },
    parentTitle: { ...title, description: '当 parent 分组不存在时用于自动创建父分组的标题。' },
    parentKind: enumeration('flow', 'state', 'free'),
    source: {
      type: 'object',
      maxDepth: 4,
      maxProperties: 16,
      maxItems: 16,
      maxBytes: 4096,
      maxStringLength: 1024,
      description: '画板源，例如 {kind:"url",service:"web",path:"/"} 或 {kind:"placeholder"}。',
    },
    device: {
      anyOf: [
        { type: 'string', minLength: 1, maxLength: 40 },
        { type: 'object', maxDepth: 1, maxProperties: 4, maxBytes: 256, maxStringLength: 40 },
      ],
      description: `设备预设名（${devicePresetNames}）或 {w,h}。`,
    },
    context: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: true,
          maxDepth: 5,
          maxProperties: 16,
          maxItems: 16,
          maxBytes: 8192,
          maxStringLength: 1024,
        },
        { type: 'null' },
      ],
      description: `设备宿主上下文（支持 orientation、host、statusBarColor、navigation、tabBar、safeArea、clientType、version 与 x-* 扩展键；传 null 清除 context 或移除内部单键；tabBar.items[].icon 可用键名：${tabIconSummary}）。`,
    },
    preview: { anyOf: [previewId, { type: 'null' }], description: '绑定的预览 ID（写入 x-preview）；传 null 解绑回主预览；省略则保持原样。' },
    x: number,
    y: number,
    status: enumeration('draft', 'ready', 'todo', 'deprecated'),
    'x-agent-status': enumeration('building', 'ready'),
    agentId,
    agentName: name,
    label,
  }, ['boardId']),
  tool('miyoo_upsert_link', '新增或更新画板之间的连线（起点、终点、类型、标签、页面元素锚点）。', {
    linkId: boardId,
    from: boardId,
    to: boardId,
    kind: enumeration('navigate', 'state', 'data', 'event'),
    label,
    anchor: {
      anyOf: [
        {
          type: 'object',
          additionalProperties: false,
          maxDepth: 2,
          maxProperties: 5,
          maxBytes: 2048,
          properties: {
            selector: { type: 'string', minLength: 1, maxLength: 512 },
            text: { type: 'string', minLength: 1, maxLength: 200 },
            route: { type: 'string', minLength: 1, maxLength: 512 },
            side: enumeration('top', 'right', 'bottom', 'left'),
            point: {
              type: 'object',
              additionalProperties: false,
              required: ['x', 'y'],
              maxDepth: 2,
              maxProperties: 2,
              maxBytes: 128,
              properties: {
                x: { type: 'number', minimum: 0, maximum: 1 },
                y: { type: 'number', minimum: 0, maximum: 1 },
              },
            },
          },
        },
        { type: 'null' },
      ],
      description: '源画板内触发该连线的元素锚点（支持 selector、text、point、side、route）；更新时仅合并传入字段，传 null 移除锚点。',
    },
  }, ['from', 'to']),
  tool('miyoo_remove', '删除画板、连线、页面或分组。删除分组必须传 cascade: true 显式确认。', {
    id: boardId,
    targetType: enumeration('board', 'link', 'group', 'page'),
    cascade: boolean,
  }, ['id']),
  tool('miyoo_set_presence', '更新本机画布中的 Agent 光标。关联画板时坐标为 0 到 1 的相对比例，否则为画布世界坐标。', {
    agentId,
    name,
    label,
    color: { type: 'string', minLength: 4, maxLength: 7, pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' },
    sceneId: { type: 'string', minLength: 1, maxLength: 128 },
    boardId,
    x: number,
    y: number,
    action: enumeration('thinking', 'generating', 'editing', 'reviewing', 'idle'),
    ttlMs: { type: 'integer', minimum: 1000, maximum: 60000 },
  }, ['agentId', 'name']),
  tool('miyoo_clear_presence', '立即移除本机画布中的 Agent 光标。', { agentId }, ['agentId']),
  tool('miyoo_register_preview', '向本机画布服务登记或心跳续期子工作树独立预览（纯内存，带 TTL），返回 previewId、proxyOrigin、suggestedPort 与 expiresAt。', {
    serviceId,
    origin: { ...serviceOriginSchema, description: '子工作树本地开发服务回环地址，例如 http://127.0.0.1:5174。' },
    agentName: name,
    label,
    previewId,
    ttlMs: { type: 'integer', minimum: 5000, maximum: 300000 },
  }, ['serviceId', 'origin']),
  tool('miyoo_unregister_preview', '从本机画布服务主动注销指定预览。', { previewId }, ['previewId']),
  tool('miyoo_get_changes', '读取当前项目已冻结并开始通知给本会话对应绑定 Agent 的修改单批次（绝不读取未送出草稿、preparing 中间态或已废止批次）。请以返回的 batch.items 与 payloadHash 为准，勿依赖唤醒消息中的静态摘要；若条目带有 sharedGuidance，请优先按其改共享源头（若 note 明确要求只改这一个则以 note 为准）。', {
    agentId,
    batchId: batchIdSchema,
    projectId: serviceId,
  }, []),
  tool('miyoo_ack_changes', '由与当前受信任启动上下文一致的绑定 Agent 显式确认已接单开始处理指定修改单批次；可传入 miyoo_get_changes 返回的 payloadHash 校验批次未被合并或撤回变更（不一致时返回 409 BATCH_PAYLOAD_CHANGED 及最新 items），请以接单返回的 items 为准执行修改；若条目带有 sharedGuidance，请优先按其改共享源头（若 note 明确要求只改这一个则以 note 为准）。', {
    agentId,
    batchId: batchIdSchema,
    projectId: serviceId,
    payloadHash: { type: 'string', minLength: 1, maxLength: 128, description: '可选：取自 miyoo_get_changes 返回的批次 payloadHash，用于在接单前校验批次内容未变更。' },
    note: { type: 'string', maxLength: 500 },
  }, ['batchId']),
  tool('miyoo_report_changes', '由与当前受信任启动上下文一致的绑定 Agent 按批次与条目修订号逐项回执改完状态（最高仅到待验证 done，不可标记 verified）。若返回 nextBatchIds 或 pendingBatchCount > 0，请继续调用 miyoo_get_changes 领取下一批处理。', {
    agentId,
    batchId: batchIdSchema,
    projectId: serviceId,
    results: {
      type: 'array',
      minItems: 1,
      maxItems: 64,
      maxDepth: 4,
      maxBytes: 32768,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'revision'],
        properties: {
          id: changeItemIdSchema,
          revision: { type: 'integer', minimum: 1 },
          summary: { type: 'string', maxLength: 1000 },
        },
      },
    },
  }, ['batchId', 'results']),
];

const prompts = [
  {
    name: 'init',
    description: '读取说明书并初始化当前项目的 MiYoo 画布骨架',
    arguments: [],
  },
  {
    name: 'add',
    description: '按指定功能或页面描述在画布上增量添加画板与连线',
    arguments: [
      { name: 'feature', description: '需要添加的功能范围或页面描述', required: true },
    ],
  },
];

const SERVER_INSTRUCTIONS =
  '这是 MiYoo ux Canvas MCP 服务。操作画布前请先调用 miyoo_guide 阅读完整使用说明书；' +
  '初始化请调用 miyoo_init_project 仅创建骨架；新增内容请只按用户当前需求增量调用 miyoo_upsert_board 与 miyoo_upsert_link，禁止一次铺满整个项目。';

function loadGuideText() {
  for (const rel of ['./guide.md', '../guide.md']) {
    try {
      return readFileSync(new URL(rel, import.meta.url), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  throw new Error('缺少说明书文件 guide.md');
}

function resolveExistingPath(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    try {
      accessSync(candidate, constants.R_OK);
      return candidate;
    } catch { /* 尝试下一个路径。 */ }
  }
  return candidates.find(Boolean);
}

function defaultServerScript() {
  return resolveExistingPath([
    fileURLToPath(new URL('./server/server.mjs', import.meta.url)),
    fileURLToPath(new URL('../../server/src/server.mjs', import.meta.url)),
    fileURLToPath(new URL('../../server/dist/server.mjs', import.meta.url)),
  ]);
}

function defaultCanvasDist() {
  return resolveExistingPath([
    process.env.MIYOO_CANVAS_DIST,
    fileURLToPath(new URL('./canvas-dist/', import.meta.url)),
    fileURLToPath(new URL('../canvas/dist/', import.meta.url)),
    fileURLToPath(new URL('../../canvas/dist/', import.meta.url)),
  ]);
}

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function stringFitsLength(value, minLength = 0, maxLength = Infinity) {
  if (typeof value !== 'string') return false;
  if (value.length < minLength) return false;
  if (Number.isFinite(maxLength) && value.length > maxLength * 2) return false;
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code >= 0xD800 && code <= 0xDBFF && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xDC00 && next <= 0xDFFF) i++;
    }
    count++;
    if (count > maxLength) return false;
  }
  return count >= minLength;
}

function withinContainerLimits(value, schema) {
  const maxDepth = schema.maxDepth ?? DEFAULT_CONTAINER_LIMITS.maxDepth;
  const maxItems = schema.maxItems ?? DEFAULT_CONTAINER_LIMITS.maxItems;
  const maxProperties = schema.maxProperties ?? DEFAULT_CONTAINER_LIMITS.maxProperties;
  const maxBytes = schema.maxBytes ?? DEFAULT_CONTAINER_LIMITS.maxBytes;
  const maxStringLength = schema.maxStringLength ?? DEFAULT_CONTAINER_LIMITS.maxStringLength;

  const state = { approxBytes: 0 };
  const addBytes = count => {
    state.approxBytes += count;
    return state.approxBytes <= maxBytes;
  };

  function visit(node, depth) {
    if (node === null || typeof node === 'boolean') return addBytes(5);
    if (typeof node === 'number') return Number.isFinite(node) && addBytes(24);
    if (typeof node === 'string') {
      if (node.length > maxBytes) return false;
      if (!stringFitsLength(node, 0, maxStringLength)) return false;
      return addBytes(node.length + 2);
    }
    if (Array.isArray(node)) {
      if (depth > maxDepth || node.length > maxItems) return false;
      if (!addBytes(2 + Math.max(0, node.length - 1))) return false;
      for (const item of node) {
        if (!visit(item, depth + 1)) return false;
      }
      return true;
    }
    if (object(node)) {
      if (depth > maxDepth) return false;
      const entries = Object.entries(node);
      if (entries.length > maxProperties) return false;
      if (!addBytes(2 + Math.max(0, entries.length - 1))) return false;
      for (const [key, entry] of entries) {
        if (key.length > maxBytes || !stringFitsLength(key, 0, maxStringLength)) return false;
        if (!addBytes(key.length + 3)) return false;
        if (!visit(entry, depth + 1)) return false;
      }
      return true;
    }
    return false;
  }

  if (!visit(value, 1)) return false;
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8') <= maxBytes;
  } catch {
    return false;
  }
}

function matches(schema, value) {
  if (schema.anyOf) return schema.anyOf.some(option => matches(option, value));
  if (schema.type === 'null') return value === null;
  if (schema.type === 'boolean') return typeof value === 'boolean';
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return false;
    if (value.length < (schema.minItems ?? 0) || value.length > (schema.maxItems ?? Infinity)) return false;
    if (!withinContainerLimits(value, schema)) return false;
    return !schema.items || value.every(item => matches(schema.items, item));
  }
  if (schema.type === 'object') {
    if (!object(value)) return false;
    if (schema.required?.some(key => !Object.hasOwn(value, key))) return false;
    if (!withinContainerLimits(value, schema)) return false;
    return Object.entries(value).every(([key, entry]) =>
      Object.hasOwn(schema.properties ?? {}, key)
        ? matches(schema.properties[key], entry)
        : schema.additionalProperties !== false);
  }
  if (schema.type === 'number' || schema.type === 'integer') {
    return Number.isFinite(value) && (schema.type === 'number' || Number.isInteger(value)) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  }
  if (typeof value !== 'string') return false;
  if (!stringFitsLength(value, schema.minLength ?? 0, schema.maxLength ?? Infinity)) return false;
  return (!schema.enum || schema.enum.includes(value)) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value));
}

function checkArguments(schema, args) {
  if (!object(args) || schema.required.some(key => !Object.hasOwn(args, key))) throw new Error('缺少必填工具参数');
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key) || !matches(schema.properties[key], value)) {
      throw new Error('工具参数无效：' + key);
    }
  }
}

async function projectFiles(rawProject) {
  const location = await resolveProjectLocation(rawProject);
  const projectReal = await realpath(location.root);
  const directory = path.join(projectReal, 'canvas');
  const dirEntry = await lstat(directory).catch(error => (error.code === 'ENOENT' ? null : Promise.reject(error)));
  if (dirEntry) {
    if (dirEntry.isSymbolicLink() || !dirEntry.isDirectory()) throw new Error('描述目录必须是项目内的普通目录');
    if (await realpath(directory) !== directory || !within(projectReal, directory)) {
      throw new Error('描述目录必须位于项目内');
    }
  }
  const fileOf = async fileName => {
    const file = path.join(directory, fileName + '.json');
    const entry = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry && (!entry.isFile() || entry.isSymbolicLink())) throw new Error('描述文件必须是普通文件：' + fileName);
    return file;
  };
  fileOf.location = location;
  fileOf.projectRoot = projectReal;
  return fileOf;
}

async function readLayout(file) {
  try { return await read(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { data: { schema: SCHEMA_VERSION }, etag: null };
  }
}

async function readOptionalProfile(projectRoot, profile, miyooHomeDir) {
  const profileDir = resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir);
  try {
    return { profileDir, profile: (await read(path.join(profileDir, 'profile.json'))).data };
  } catch {
    return { profileDir: null, profile: undefined };
  }
}

async function retryConflict(run) {
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      if (error.code !== 'ETAG_CONFLICT' || attempt >= 15) throw error;
      await delay(5 + Math.floor(Math.random() * 15));
    }
  }
}

function checkDiagnostics(issues) {
  const errors = issues.filter(item => item.level === 'error');
  if (errors.length) throw new Error(errors.map(item => item.path + ' ' + item.message).join('\n'));
}

function updatePosition(data, { boardId: id, x, y }) {
  data.nodes ??= {};
  const position = Object.hasOwn(data.nodes, id) ? data.nodes[id] : { x: 0, y: 0 };
  data.nodes[id] = { ...position, ...(x !== undefined && { x }), ...(y !== undefined && { y }) };
  checkDiagnostics(validateDocument('layout', data));
  return data;
}

async function getState(file) {
  const [canvas, layout] = await Promise.all([read(await file('canvas')), readLayout(await file('layout'))]);
  checkDiagnostics(validateDocument('canvas', canvas.data));
  checkDiagnostics(validateDocument('layout', layout.data));
  const positionOf = ({ id, parent, title }) => ({
    id, parent, title, position: Object.hasOwn(layout.data.nodes ?? {}, id) ? layout.data.nodes[id] : null,
  });
  const { groups = [], pages = [], scenes = [], links = [] } = canvas.data;
  return {
    groups: groups.map(group => ({ ...positionOf(group), kind: group.kind })),
    pages: pages.map(positionOf),
    boards: scenes.map(board => ({
      ...positionOf(board),
      source: board.source,
      device: board.device,
      ...(board.context !== undefined && { context: board.context }),
      'x-agent-status': board['x-agent-status'],
      ...(board['x-preview'] !== undefined && { 'x-preview': board['x-preview'] }),
      ...(board.status !== undefined && { status: board.status }),
    })),
    links: links.map(link => ({
      id: link.id,
      from: link.from,
      to: link.to,
      kind: link.kind ?? 'navigate',
      ...(link.label !== undefined && { label: link.label }),
      ...(link.anchor !== undefined && { anchor: link.anchor }),
    })),
  };
}

async function resolveBoundSlug({ project, origin, profile, miyooHomeDir }) {
  const location = await resolveProjectLocation(project);
  const projectRoot = location.root;
  const projectsRes = await localRequest(origin.href, '/api/projects', { timeoutMs: 1500 });
  if (projectsRes?.status === 200 && Array.isArray(projectsRes.json?.projects)) {
    for (const item of projectsRes.json.projects) {
      if (item?.slug && item?.projectDir && await samePath(item.projectDir, projectRoot)) {
        return item.slug;
      }
    }
  }
  const profileDir = resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir);
  try {
    const profileData = (await read(path.join(profileDir, 'profile.json'))).data;
    if (isValidSlug(profileData?.slug)) return profileData.slug;
  } catch { /* profile.json 不存在或未设 slug。 */ }
  const recent = await readRecentProjects({ miyooHomeDir });
  for (const item of recent.projects) {
    if (item?.slug && item?.projectDir && await samePath(item.projectDir, projectRoot)) {
      return item.slug;
    }
  }
  return deriveBaseSlug(projectRoot);
}

async function getStatus({ project, origin, profile, miyooHomeDir }) {
  const location = await resolveProjectLocation(project);
  const projectId = projectIdFor(location.root);
  const profileDir = resolveEffectiveProfileDir(location.root, profile, miyooHomeDir);
  const descDir = path.join(location.root, 'canvas');

  const readOpt = async file => {
    try { return (await read(file)).data; }
    catch (error) {
      if (error.code === 'ENOENT') return { missing: true };
      return { error: error.message };
    }
  };
  const [canvasRes, layoutRes, annotationsRes, profileRes, overridesRes, serverStatus] = await Promise.all([
    readOpt(path.join(descDir, 'canvas.json')),
    readOpt(path.join(descDir, 'layout.json')),
    readOpt(path.join(descDir, 'annotations.json')),
    readOpt(path.join(profileDir, 'profile.json')),
    readOpt(path.join(profileDir, 'overrides.json')),
    fetchServerStatus(origin.href),
  ]);

  const diagnostics = [];
  const docInput = {};
  for (const [docName, res] of [
    ['canvas', canvasRes], ['layout', layoutRes], ['annotations', annotationsRes],
    ['profile', profileRes], ['overrides', overridesRes],
  ]) {
    if (res?.error) {
      diagnostics.push({ level: 'error', path: '/' + docName + '.json', code: 'FILE_READ_ERROR', message: res.error });
    } else if (!res?.missing) {
      docInput[docName] = res;
    }
  }
  if (docInput.canvas) {
    diagnostics.push(...await validate(docInput, {
      origin: docInput.profile ? 'local' : 'repo',
      profileDir: docInput.profile ? profileDir : '.',
      descDir,
      realpath,
    }));
  }

  let matchedProject = null;
  if (Array.isArray(serverStatus?.projects)) {
    for (const item of serverStatus.projects) {
      if (item?.projectDir && await samePath(item.projectDir, location.root)) {
        matchedProject = item;
        break;
      }
    }
  }
  let matchesCurrentProject = Boolean(matchedProject);
  if (!matchesCurrentProject && serverStatus?.projectDir) {
    matchesCurrentProject = await samePath(serverStatus.projectDir, location.root);
  }
  const boundSlug = matchedProject?.slug
    ?? (isValidSlug(docInput.profile?.slug) ? docInput.profile.slug : null)
    ?? (matchesCurrentProject ? serverStatus?.slug ?? null : null);

  return {
    server: serverStatus
      ? {
          running: true,
          port: serverStatus.port,
          origin: serverStatus.origin,
          version: serverStatus.version,
          pid: serverStatus.pid,
          pointingTo: matchedProject?.projectDir ?? serverStatus.projectDir,
          matchesCurrentProject,
          ...(boundSlug && { url: `${origin.origin}/${boundSlug}/` }),
          ...(Array.isArray(serverStatus.projects) && { projectCount: serverStatus.projects.length }),
        }
      : {
          running: false,
          port: Number(origin.port || 47631),
          origin: origin.origin,
          pointingTo: null,
          matchesCurrentProject: false,
        },
    project: {
      id: projectId,
      ...(boundSlug && { slug: boundSlug }),
      root: location.root,
      resolvedFrom: location.inputDir,
      isGit: location.isGit,
      isWorktree: location.isWorktree,
      notice: location.notice,
    },
    files: {
      canvasExists: !canvasRes?.missing && !canvasRes?.error,
      layoutExists: !layoutRes?.missing && !layoutRes?.error,
      profileExists: !profileRes?.missing && !profileRes?.error,
    },
    boardCount: docInput.canvas?.scenes?.length ?? 0,
    diagnostics,
  };
}

const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function parseHttpUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value) || /[\s\p{Cc}\\]/u.test(value)) return null;
  const parsed = URL.parse(value);
  return parsed && !parsed.username && !parsed.password ? parsed : null;
}

function findMatchingProxiedService(profile, urlOrigin) {
  if (!profile || !Array.isArray(profile.services)) return null;
  for (const service of profile.services) {
    if (!service || service.proxy === false) continue;
    const candidates = [service.origin, ...(service.aliases ?? [])];
    for (const candidate of candidates) {
      const parsed = parseHttpUrl(candidate);
      if (parsed && parsed.origin === urlOrigin) return service;
    }
  }
  return null;
}

async function upsertBoard(file, args, profileOpt, miyooHomeDir) {
  const { boardId: id, x, y, parentTitle, parentKind, agentId: _agentId, agentName: _agentName, label: _label, preview, context: contextPatch, ...fields } = args;
  const explicitPosition = x !== undefined || y !== undefined;
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, profileOpt, miyooHomeDir);
  let shouldAutoPlace = false;
  let warnings = [];

  const result = await retryConflict(async () => {
    const { data: priorCanvas, etag } = await read(canvasFile);
    const currentLayout = await readLayout(layoutFile);
    const existingScene = (priorCanvas.scenes ?? []).find(board => board.id === id);
    const existingPos = Object.hasOwn(currentLayout.data.nodes ?? {}, id) ? currentLayout.data.nodes[id] : null;
    const parentChanged = fields.parent !== undefined && fields.parent !== existingScene?.parent;
    shouldAutoPlace = !explicitPosition && (!existingPos || parentChanged);
    let attemptWarnings = [];

    const written = await patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      canvas.scenes ??= [];
      if (fields.parent && (parentTitle !== undefined || parentKind !== undefined)) {
        const hasGroup = (canvas.groups ?? []).some(item => item.id === fields.parent);
        const hasPage = (canvas.pages ?? []).some(item => item.id === fields.parent);
        if (!hasGroup && !hasPage) {
          canvas.groups ??= [];
          canvas.groups.push({
            id: fields.parent,
            title: parentTitle ?? fields.parent,
            kind: parentKind ?? 'free',
          });
        }
      }
      const index = canvas.scenes.findIndex(board => board.id === id);
      const baseBoard = canvas.scenes[index] ?? { id, source: { kind: 'placeholder' } };
      const board = { ...baseBoard, ...fields };
      if (contextPatch !== undefined) {
        const mergedContext = normalizeContextPatch(baseBoard.context, contextPatch);
        if (mergedContext === null) delete board.context;
        else board.context = mergedContext;
      }
      if (preview === null) delete board['x-preview'];
      else if (preview !== undefined) board['x-preview'] = preview;

      let normalizedWarning = null;
      const targetIndex = index < 0 ? canvas.scenes.length : index;
      const scenePath = `/canvas.json/scenes/${targetIndex}`;
      if (fields.source?.kind === 'url' &&
          fields.source.url !== undefined &&
          fields.source.service === undefined &&
          fields.source.path === undefined) {
        const parsedSourceUrl = parseHttpUrl(fields.source.url);
        const matchedService = parsedSourceUrl ? findMatchingProxiedService(profile, parsedSourceUrl.origin) : null;
        if (matchedService) {
          const normalizedPath = `${parsedSourceUrl.pathname}${parsedSourceUrl.search}${parsedSourceUrl.hash}`;
          const extensionFields = Object.fromEntries(
            Object.entries(board.source).filter(([key]) => key.startsWith('x-')),
          );
          board.source = {
            ...extensionFields,
            kind: 'url',
            service: matchedService.id,
            path: normalizedPath,
          };
          normalizedWarning = {
            level: 'warning',
            path: `${scenePath}/source/url`,
            code: 'SOURCE_URL_MATCHES_SERVICE',
            message: `source.url（${parsedSourceUrl.origin}）已命中本机已登记服务「${matchedService.id}」，已自动规整为 { kind: "url", service: "${matchedService.id}", path: "${normalizedPath}" } 走画布代理`,
          };
        }
      }

      if (index < 0) canvas.scenes.push(board);
      else canvas.scenes[index] = board;

      let layoutPreview;
      if (explicitPosition) {
        const draft = structuredClone(currentLayout.data);
        layoutPreview = updatePosition(draft, args);
      } else if (shouldAutoPlace) {
        const size = resolveBoardSize(board, canvas, profile);
        const autoPos = computeAutoPosition({
          boardId: id,
          parent: board.parent,
          w: size.w,
          h: size.h,
          canvas,
          layout: currentLayout.data,
          profile,
        });
        const draft = structuredClone(currentLayout.data);
        layoutPreview = updatePosition(draft, { boardId: id, ...autoPos });
      }

      const diagnostics = await validate(
        {
          canvas,
          ...(layoutPreview && { layout: layoutPreview }),
          ...(profile !== undefined && { profile }),
        },
        {
          origin: profile !== undefined ? 'local' : 'repo',
          profileDir: profileDir ?? '.',
          descDir: path.dirname(canvasFile),
          realpath,
        },
      );
      checkDiagnostics(diagnostics.filter(item => !item.path.startsWith('/profile.json')));

      const collected = [];
      if (normalizedWarning) collected.push(normalizedWarning);
      for (const item of diagnostics) {
        if (item.level !== 'warning') continue;
        if (item.path !== scenePath && !item.path.startsWith(scenePath + '/')) continue;
        if (item.code === 'SOURCE_DIRECT_URL') {
          const parsedDirect = parseHttpUrl(board.source?.url);
          if (parsedDirect && parsedDirect.protocol === 'http:' && LOOPBACK_HOSTS.has(parsedDirect.hostname)) {
            collected.push({
              ...item,
              message: '绝对 URL 指向未登记的本机回环地址，当前使用无桥直连；请在本机 profile.json 登记对应服务，或在画布进入元素编辑模式后点击「一键接入代理」确认接入',
            });
            continue;
          }
        }
        collected.push(item);
      }
      if (board.source?.kind === 'url' && typeof board.source.service === 'string' && Array.isArray(profile?.services)) {
        const svcIndex = profile.services.findIndex(item => item?.id === board.source.service && item.proxy === false);
        if (svcIndex >= 0) {
          const proxyPath = `/profile.json/services/${svcIndex}/proxy`;
          const proxyWarning = diagnostics.find(item => item.level === 'warning' && item.path === proxyPath && item.code === 'DIRECT_LOSES_LAX_COOKIES');
          if (proxyWarning) collected.push(proxyWarning);
        }
      }
      attemptWarnings = collected;
    }, { expectedEtag: etag });
    warnings = attemptWarnings;
    return written;
  });

  let layout;
  if (explicitPosition || shouldAutoPlace) {
    try {
      layout = await retryConflict(async () => {
        const latestCanvas = await read(canvasFile);
        const { data, etag } = await readLayout(layoutFile);
        checkDiagnostics(validateDocument('layout', data));
        if (explicitPosition) {
          updatePosition(data, args);
        } else {
          const board = latestCanvas.data.scenes.find(item => item.id === id);
          const size = resolveBoardSize(board, latestCanvas.data, profile);
          const autoPos = computeAutoPosition({
            boardId: id,
            parent: board.parent,
            w: size.w,
            h: size.h,
            canvas: latestCanvas.data,
            layout: data,
            profile,
          });
          updatePosition(data, { boardId: id, ...autoPos });
        }
        return write(layoutFile, data, { expectedEtag: etag });
      });
    } catch (error) {
      throw new Error('画板已写入，布局写入失败。可重试同一调用。' + error.message);
    }
  }
  return {
    board: result.data.scenes.find(board => board.id === id),
    ...(layout && { position: layout.data.nodes[id] }),
    ...(warnings.length && { warnings }),
  };
}

function generateLinkId(canvas, from, to) {
  const existingIds = new Set([
    ...(canvas.groups ?? []).map(x => x.id),
    ...(canvas.pages ?? []).map(x => x.id),
    ...(canvas.scenes ?? []).map(x => x.id),
    ...(canvas.links ?? []).map(x => x.id),
  ]);
  const base = (`link-${from}-${to}`).toLowerCase().replace(/[^a-z0-9_-]+/g, '-').slice(0, 56).replace(/-+$/, '');
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base}-${i}`.slice(0, 64);
    if (!existingIds.has(candidate)) return candidate;
  }
  throw new Error('无法生成唯一连线 ID');
}

async function upsertLink(file, args) {
  const { linkId, from, to, kind, label: linkLabel, anchor } = args;
  if (object(anchor) && (!Object.keys(anchor).length ||
      ['selector', 'text', 'route'].some(key => anchor[key] !== undefined && !anchor[key].trim()))) {
    throw new Error('工具参数无效：anchor');
  }
  const canvasFile = await file('canvas');
  let targetId;

  const result = await retryConflict(async () => {
    const { etag } = await read(canvasFile);
    return patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      canvas.links ??= [];
      let index = linkId ? canvas.links.findIndex(item => item.id === linkId) : -1;
      if (index < 0 && !linkId) {
        index = canvas.links.findIndex(item => item.from === from && item.to === to && (item.kind ?? 'navigate') === (kind ?? 'navigate'));
      }
      targetId = linkId ?? (index >= 0 ? canvas.links[index].id : generateLinkId(canvas, from, to));
      const prior = index >= 0 ? canvas.links[index] : { id: targetId, kind: 'navigate' };
      const next = {
        ...prior,
        from,
        to,
        ...(kind !== undefined && { kind }),
        ...(linkLabel !== undefined && { label: linkLabel }),
      };
      if (anchor === null) delete next.anchor;
      else if (object(anchor)) {
        next.anchor = {
          ...(object(prior.anchor) ? prior.anchor : {}),
          ...anchor,
          ...(anchor.point && { point: { ...anchor.point } }),
        };
      }
      if (index < 0) canvas.links.push(next);
      else canvas.links[index] = next;
      checkDiagnostics(await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath }));
    }, { expectedEtag: etag });
  });

  return { link: result.data.links.find(item => item.id === targetId) };
}

async function removeTarget(file, args) {
  const { id, targetType, cascade = false } = args;
  const canvasFile = await file('canvas');
  const layoutFile = await file('layout');
  const typeMap = { board: 'scenes', link: 'links', group: 'groups', page: 'pages' };
  const expectedCollection = targetType ? typeMap[targetType] : null;
  let removedKind;
  let removedNodeIds = new Set();

  await retryConflict(async () => {
    const { etag } = await read(canvasFile);
    removedNodeIds = new Set();
    return patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      const collections = expectedCollection ? [expectedCollection] : ['scenes', 'links', 'pages', 'groups'];
      removedKind = collections.find(col => (canvas[col] ?? []).some(item => item.id === id));
      if (!removedKind) {
        throw new Error('找不到要删除的目标：' + id);
      }
      if (removedKind === 'groups' && cascade !== true) {
        throw new Error('删除分组需显式传入 cascade: true 确认，默认拒绝');
      }
      if (removedKind === 'links') {
        canvas.links = (canvas.links ?? []).filter(item => item.id !== id);
      } else if (removedKind === 'scenes') {
        removedNodeIds.add(id);
        canvas.scenes = (canvas.scenes ?? []).filter(item => item.id !== id);
        canvas.links = (canvas.links ?? []).filter(item => item.from !== id && item.to !== id);
      } else {
        // group 或 page：检查子节点。
        const childPages = (canvas.pages ?? []).filter(item => item.parent === id);
        const childScenes = (canvas.scenes ?? []).filter(item => item.parent === id);
        if (removedKind === 'pages' && (childPages.length || childScenes.length) && cascade !== true) {
          throw new Error('该页面下存在子节点，删除需显式传入 cascade: true 确认');
        }
        removedNodeIds.add(id);
        let added = true;
        while (added) {
          added = false;
          for (const item of [...(canvas.pages ?? []), ...(canvas.scenes ?? [])]) {
            if (removedNodeIds.has(item.parent) && !removedNodeIds.has(item.id)) {
              removedNodeIds.add(item.id);
              added = true;
            }
          }
        }
        canvas.groups = (canvas.groups ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.pages = (canvas.pages ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.scenes = (canvas.scenes ?? []).filter(item => !removedNodeIds.has(item.id));
        canvas.links = (canvas.links ?? []).filter(item => !removedNodeIds.has(item.from) && !removedNodeIds.has(item.to));
      }
      checkDiagnostics(await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath }));
    }, { expectedEtag: etag });
  });

  if (removedNodeIds.size) {
    await retryConflict(async () => {
      const entry = await lstat(layoutFile).catch(() => null);
      if (!entry) return;
      const { data, etag } = await read(layoutFile);
      let changed = false;
      if (data.nodes) {
        for (const nodeId of removedNodeIds) {
          if (Object.hasOwn(data.nodes, nodeId)) {
            delete data.nodes[nodeId];
            changed = true;
          }
        }
      }
      if (data.view?.focus && removedNodeIds.has(data.view.focus)) {
        delete data.view.focus;
        changed = true;
      }
      if (changed) {
        checkDiagnostics(validateDocument('layout', data));
        await write(layoutFile, data, { expectedEtag: etag });
      }
    });
  }

  return { removed: { id, type: removedKind, removedIds: [...removedNodeIds] } };
}

function renderPrompt(promptName, args = {}) {
  if (promptName === 'init') {
    return {
      description: '初始化 MiYoo 画布骨架并打开服务',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: '请先调用 miyoo_guide 获取完整说明书，再调用 miyoo_init_project 初始化当前项目骨架（若能读出本地开发服务地址请传入参数，推断失败则向用户确认端口），最后告知用户画布访问网址与下一步按需添加方式。',
        },
      }],
    };
  }
  if (promptName === 'add') {
    if (typeof args.feature === 'string' && !stringFitsLength(args.feature, 0, 2000)) {
      const err = new Error('add prompt 参数 feature 超过 2000 字符上限');
      err.rpcCode = -32602;
      throw err;
    }
    const feature = typeof args.feature === 'string' ? args.feature.trim() : '';
    if (!feature) {
      const err = new Error('add prompt 缺少必填参数 feature');
      err.rpcCode = -32602;
      throw err;
    }
    return {
      description: '按需求增量添加画板与连线',
      messages: [{
        role: 'user',
        content: {
          type: 'text',
          text: `请先调用 miyoo_guide 核对规则，再仅为以下功能或页面范围增量添加画板与连线（禁止铺满整个项目，并按目标端选对设备预设）：\n\n${feature}\n\n完成后调用 miyoo_get_state 自查并向用户汇报本次添加的画板与连线。`,
        },
      }],
    };
  }
  const err = new Error('未知 prompt：' + promptName);
  err.rpcCode = -32602;
  throw err;
}

function normalizeOrcaSessionId(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(trimmed)) {
    return `orca_session_id:${trimmed}`;
  }
  if (/^orca_session_id:[0-9a-f-]{8,64}$/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

function resolveTrustedCaller({ agentId, sessionId } = {}) {
  const rawAgentId = agentId === undefined ? process.env.MIYOO_AGENT_ID : agentId;
  const resolvedAgentId = typeof rawAgentId === 'string'
    ? rawAgentId.trim() || null
    : null;
  const rawSession = sessionId === undefined
    ? (process.env.MIYOO_ORCA_SESSION_ID
      ?? process.env.ORCA_AGENT_SESSION_ID
      ?? process.env.ORCA_SESSION_ID
      ?? null)
    : sessionId;
  const resolvedSessionId = normalizeOrcaSessionId(rawSession);
  if (!resolvedAgentId && !resolvedSessionId) return null;
  return {
    ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
    ...(resolvedSessionId ? { sessionId: resolvedSessionId } : {}),
  };
}

export const DEFAULT_DEV_PORT = 47632;

async function readDevLock(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 解析 MCP 连接目标：
 * 1) 显式 --server / MIYOO_SERVER / MIYOO_PORT 优先；
 * 2) 未传时仅当未隔离 MIYOO_HOME（或已指向 ~/.miyoo-dev）且 ~/.miyoo-dev 开发预览 47632
 *    正在托管当前项目真实路径时，自动发现并连向 47632；
 * 3) 普通未开启开发预览的项目一律保持走默认安装端口 47631，不误连。
 */
export async function resolveMcpServerTarget({
  server,
  miyooPort,
  miyooHome,
  profile,
  project = process.cwd(),
  homeDir = os.homedir(),
  devPort = DEFAULT_DEV_PORT,
  installedPort = DEFAULT_SERVER_PORT,
  fetchStatus = fetchServerStatus,
  readLockFile = readDevLock,
  isPidAlive = pidAlive,
} = {}) {
  const explicitServer = typeof server === 'string' && server.trim() ? server.trim() : null;
  const explicitProfile = typeof profile === 'string' && profile.trim() ? path.resolve(profile.trim()) : null;
  const explicitHome = typeof miyooHome === 'string' && miyooHome.trim() ? path.resolve(miyooHome.trim()) : null;
  if (explicitServer) {
    return {
      server: explicitServer,
      port: null,
      isDevPreview: false,
      miyooHomeDir: explicitHome,
      profileDir: explicitProfile,
      reason: 'explicit-server',
    };
  }

  const devHomeDir = path.join(homeDir, '.miyoo-dev');
  const rawPort = typeof miyooPort === 'number'
    ? String(miyooPort)
    : (typeof miyooPort === 'string' && miyooPort.trim() ? miyooPort.trim() : null);
  if (rawPort !== null) {
    const parsedPort = Number(rawPort);
    if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
      throw new Error('端口无效：' + rawPort);
    }
    return {
      server: canvasOriginFor(parsedPort),
      port: parsedPort,
      isDevPreview: parsedPort === devPort,
      miyooHomeDir: explicitHome ?? (parsedPort === devPort ? devHomeDir : null),
      profileDir: explicitProfile,
      reason: 'explicit-port',
    };
  }

  const canProbeDevPreview = !explicitHome || await samePath(explicitHome, devHomeDir);
  if (canProbeDevPreview) {
    const devLock = await readLockFile(lockFilePath(devPort, devHomeDir));
    const lockPortOk = devLock && (devLock.port === undefined || devLock.port === devPort);
    const lockAlive = devLock && (!Number.isInteger(devLock.pid) || isPidAlive(devLock.pid));
    if (lockPortOk && lockAlive) {
      const devOrigin = canvasOriginFor(devPort);
      const status = await fetchStatus(devOrigin).catch(() => null);
      if (status?.ok && status.port === devPort) {
        const location = await resolveProjectLocation(project).catch(() => ({
          root: path.resolve(project),
          inputDir: path.resolve(project),
        }));
        const candidates = [
          ...(status.projectDir ? [{ projectDir: status.projectDir, profileDir: status.profileDir ?? null }] : []),
          ...(Array.isArray(status.projects) ? status.projects : []),
        ];
        for (const item of candidates) {
          if (!item?.projectDir) continue;
          if (await samePath(item.projectDir, location.root) || await samePath(item.projectDir, location.inputDir)) {
            return {
              server: devOrigin,
              port: devPort,
              isDevPreview: true,
              project: path.resolve(item.projectDir),
              miyooHomeDir: devHomeDir,
              profileDir: explicitProfile ?? (item.profileDir ? path.resolve(item.profileDir) : null),
              reason: 'dev-preview-lock',
            };
          }
        }

        // 若无精确匹配，再查当前工作目录是否包含托管子项目（例如仓根打开会话而 47632 托管 .demo/project）。
        // 仅检查 location.inputDir 而非 worktree 共享的 location.root，避免独立 worktree 误连主仓预览。
        const inputDirReal = await realpath(location.inputDir).catch(() => path.resolve(location.inputDir));
        const matchSubdirCandidate = async item => {
          if (!item?.projectDir) return null;
          const projectReal = await realpath(item.projectDir).catch(() => path.resolve(item.projectDir));
          if (!within(inputDirReal, projectReal)) return null;
          return {
            projectReal,
            projectDir: path.resolve(item.projectDir),
            profileDir: explicitProfile ?? (item.profileDir ? path.resolve(item.profileDir) : null),
          };
        };

        const primarySubdirMatch = status.projectDir
          ? await matchSubdirCandidate({ projectDir: status.projectDir, profileDir: status.profileDir ?? null })
          : null;
        if (primarySubdirMatch) {
          return {
            server: devOrigin,
            port: devPort,
            isDevPreview: true,
            project: primarySubdirMatch.projectDir,
            miyooHomeDir: devHomeDir,
            profileDir: primarySubdirMatch.profileDir,
            reason: 'dev-preview-lock',
          };
        }

        const uniqueSubdirMatches = new Map();
        for (const item of (Array.isArray(status.projects) ? status.projects : [])) {
          const matched = await matchSubdirCandidate(item);
          if (matched && !uniqueSubdirMatches.has(matched.projectReal)) {
            uniqueSubdirMatches.set(matched.projectReal, matched);
          }
        }
        if (uniqueSubdirMatches.size === 1) {
          const [matched] = uniqueSubdirMatches.values();
          return {
            server: devOrigin,
            port: devPort,
            isDevPreview: true,
            project: matched.projectDir,
            miyooHomeDir: devHomeDir,
            profileDir: matched.profileDir,
            reason: 'dev-preview-lock',
          };
        }
      }
    }
  }

  return {
    server: canvasOriginFor(installedPort),
    port: installedPort,
    isDevPreview: false,
    miyooHomeDir: explicitHome,
    profileDir: explicitProfile,
    reason: 'default-installed',
  };
}

function resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir) {
  const configured = typeof profile === 'string' && profile.trim()
    ? profile.trim()
    : (process.env.MIYOO_PROFILE?.trim() || null);
  return configured ? path.resolve(configured) : profileDirFor(projectIdFor(projectRoot), miyooHomeDir);
}

function resolveRegisteredAgentId(trustedCaller) {
  if (!trustedCaller) return null;
  if (trustedCaller.agentId) return trustedCaller.agentId;
  if (trustedCaller.sessionId) {
    return 'orca-' + createHash('sha256').update(trustedCaller.sessionId).digest('hex').slice(0, 12);
  }
  return null;
}

export function createCanvasTools({
  project,
  server,
  profile,
  miyooHomeDir,
  agentId: trustedAgentId,
  sessionId: trustedSessionId,
  serverScript = defaultServerScript(),
  canvasDist = defaultCanvasDist(),
  getClientDisplayName = null,
  getClientType = null,
  getLeaseToken = null,
  ensureRegistered = null,
}) {
  let pendingWrite = Promise.resolve();
  let pendingPresence = Promise.resolve();
  const trustedCaller = resolveTrustedCaller({ agentId: trustedAgentId, sessionId: trustedSessionId });
  const registeredAgentId = resolveRegisteredAgentId(trustedCaller);
  const origin = new URL(server);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
      !['localhost', CANVAS_HOSTNAME, '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('画布服务必须使用无凭据的本机 HTTP(S) 地址');
  }
  function enqueuePresence(task) {
    const next = pendingPresence.then(task, task);
    pendingPresence = next.catch(() => {});
    return next;
  }
  async function report(agent, remove = false, retried = false) {
    if (registeredAgentId && !getLeaseToken?.() && ensureRegistered) {
      await ensureRegistered().catch(() => false);
    }
    const effectiveAgentId = registeredAgentId ?? agent.agentId;
    const leaseToken = getLeaseToken?.() ?? null;
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir });
    const endpoint = '/' + encodeURIComponent(slug) + '/api/presence' + (remove ? '/' + encodeURIComponent(effectiveAgentId) : '');
    const clientType = getClientType?.();
    const payload = remove ? undefined : {
      ...agent,
      agentId: effectiveAgentId,
      name: sanitizeDisplayName(agent.name, 40) ?? getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40),
      ...(agent.agentType === undefined && clientType ? { agentType: clientType } : {}),
    };
    const headers = {
      ...(!remove && { 'Content-Type': 'application/json' }),
      ...(leaseToken && { 'X-Miyoo-Agent-Token': leaseToken }),
    };
    const response = await fetch(new URL(endpoint, origin), {
      method: remove ? 'DELETE' : 'POST',
      ...(Object.keys(headers).length && { headers }),
      ...(payload !== undefined && { body: JSON.stringify(payload) }),
      redirect: 'error',
      signal: AbortSignal.timeout(2000),
    });
    if (response.status === 403 && !retried && registeredAgentId && ensureRegistered) {
      if (await ensureRegistered(true).catch(() => false)) {
        return report(agent, remove, true);
      }
    }
    const result = await response.json();
    if (!response.ok) throw new Error(result.message ?? '光标服务返回 HTTP ' + response.status);
    return result;
  }
  async function requestPreviews(pathname, options) {
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir });
    const res = await localRequest(origin.href, '/' + encodeURIComponent(slug) + pathname, options);
    if (!res) throw new Error('画布服务未运行或无法连接：' + origin.origin);
    const result = res.json ?? {};
    if (res.status < 200 || res.status >= 300) {
      throw new Error(result.message ?? '预览服务返回 HTTP ' + res.status);
    }
    return result;
  }
  return async function call(toolName, args = {}) {
    const spec = tools.find(entry => entry.name === toolName);
    if (!spec) throw new Error('未知工具：' + toolName);
    checkArguments(spec.inputSchema, args);
    if (toolName === 'miyoo_guide') return loadGuideText();
    if (toolName === 'miyoo_set_presence') return enqueuePresence(() => report(args));
    if (toolName === 'miyoo_clear_presence') return enqueuePresence(() => report(args, true));
    if (toolName === 'miyoo_register_preview') {
      const data = await requestPreviews('/api/previews', { method: 'POST', body: args, timeoutMs: 3000 });
      return {
        ok: true,
        previewId: data.preview.previewId,
        proxyOrigin: data.preview.proxyOrigin,
        suggestedPort: data.suggestedPort,
        expiresAt: data.preview.expiresAt,
        preview: data.preview,
      };
    }
    if (toolName === 'miyoo_unregister_preview') {
      const data = await requestPreviews('/api/previews/' + encodeURIComponent(args.previewId), {
        method: 'DELETE',
        timeoutMs: 2000,
      });
      return { ok: true, previewId: args.previewId, removed: Boolean(data.removed) };
    }
    if (toolName === 'miyoo_status') {
      await pendingWrite;
      return getStatus({ project, origin, profile, miyooHomeDir });
    }
    if (toolName === 'miyoo_init_project') {
      const writing = pendingWrite.then(() => initProject({
        workspaceRoot: project,
        serverOrigin: origin.href,
        serverScript,
        canvasDist,
        args,
        miyooHomeDir,
      }));
      pendingWrite = writing.catch(() => {});
      return writing;
    }
    if (toolName === 'miyoo_get_state') {
      await pendingWrite;
      return getState(await projectFiles(project));
    }
    if (toolName === 'miyoo_get_changes') {
      await pendingWrite;
      const location = await resolveProjectLocation(project);
      const projectRoot = await realpath(location.root);
      const profileDir = resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir);
      return agentGetChanges({
        projectDir: projectRoot,
        profileDir,
        agentId: args.agentId,
        trustedCaller,
        projectId: args.projectId,
        batchId: args.batchId,
      });
    }
    if (toolName === 'miyoo_ack_changes' || toolName === 'miyoo_report_changes') {
      const writing = pendingWrite.then(async () => {
        const location = await resolveProjectLocation(project);
        const projectRoot = await realpath(location.root);
        const profileDir = resolveEffectiveProfileDir(projectRoot, profile, miyooHomeDir);
        const syncPresence = async info => {
          const effectiveId = registeredAgentId ?? info.agentId;
          const derived = deriveBatchPresence({
            ...info,
            agentId: effectiveId,
            name: getClientDisplayName?.() ?? info.name ?? effectiveId.slice(0, 40),
            agentType: getClientType?.() ?? info.agentType,
          });
          if (derived.mode === 'clear') {
            await enqueuePresence(() => report({ agentId: effectiveId }, true)).catch(() => {});
          } else if (derived.payload) {
            await enqueuePresence(() => report(derived.payload, false)).catch(() => {});
          }
        };
        if (toolName === 'miyoo_ack_changes') {
          return agentAckChanges({
            projectDir: projectRoot,
            profileDir,
            agentId: args.agentId,
            trustedCaller,
            projectId: args.projectId,
            batchId: args.batchId,
            payloadHash: args.payloadHash,
            note: args.note,
            onPresence: syncPresence,
          });
        }
        return agentReportChanges({
          projectDir: projectRoot,
          profileDir,
          agentId: args.agentId,
          trustedCaller,
          projectId: args.projectId,
          batchId: args.batchId,
          results: args.results,
          onPresence: syncPresence,
        });
      });
      pendingWrite = writing.catch(() => {});
      return writing;
    }
    const writing = pendingWrite.then(async () => {
      const file = await projectFiles(project);
      if (toolName === 'miyoo_upsert_board') return upsertBoard(file, args, profile, miyooHomeDir);
      if (toolName === 'miyoo_upsert_link') return upsertLink(file, args);
      if (toolName === 'miyoo_remove') return removeTarget(file, args);
      throw new Error('未知工具：' + toolName);
    });
    pendingWrite = writing.catch(() => {});
    const result = await writing;
    if (toolName === 'miyoo_upsert_board' && (registeredAgentId || args.agentId)) {
      const effectiveAgentId = registeredAgentId ?? args.agentId;
      void enqueuePresence(() => report({
        agentId: effectiveAgentId,
        name: sanitizeDisplayName(args.agentName, 40) ?? getClientDisplayName?.() ?? effectiveAgentId.slice(0, 40),
        label: args.label,
        boardId: args.boardId,
        action: args['x-agent-status'] === 'building'
          ? 'generating'
          : (args['x-agent-status'] === 'ready' ? 'idle' : 'editing'),
        ttlMs: 30_000,
      })).catch(() => {});
    }
    return result;
  };
}

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

const AGENT_HEARTBEAT_MS = 20_000;
const AGENT_TTL_MS = 60_000;

function formatClientDisplayName(clientName) {
  return sanitizeDisplayName(clientName, 40);
}

export function shouldAutoRegisterAgent({ devOnly = false, target } = {}) {
  if (!devOnly) return true;
  return Boolean(target?.reason) && target.reason !== 'default-installed';
}

export function serve({
  input,
  output,
  project,
  server,
  profile,
  miyooHomeDir,
  agentId: trustedAgentId,
  sessionId: trustedSessionId,
  serverScript,
  canvasDist,
  maxLineBytes = MAX_STDIN_LINE_BYTES,
  heartbeatMs = AGENT_HEARTBEAT_MS,
  agentTtlMs = AGENT_TTL_MS,
  autoRegister = true,
}) {
  const trustedCaller = resolveTrustedCaller({ agentId: trustedAgentId, sessionId: trustedSessionId });
  const origin = new URL(server);
  let clientType = null;
  let heartbeatTimer = null;
  let closed = false;
  let registered = false;
  let leaseToken = null;
  let syncQueue = Promise.resolve();

  function enqueueSync(task) {
    const next = syncQueue.then(task, task);
    syncQueue = next.catch(() => {});
    return next;
  }

  async function resolveRegistrationTarget() {
    const location = await resolveProjectLocation(project);
    const projectId = projectIdFor(location.root);
    const slug = await resolveBoundSlug({ project, origin, profile, miyooHomeDir });
    return { slug, projectId };
  }

  async function syncAgentRegistration(remove = false) {
    if (!trustedCaller) return false;
    if (!remove && closed) return false;
    if (remove && !registered) return false;
    const regAgentId = resolveRegisteredAgentId(trustedCaller);
    if (!regAgentId) return false;
    try {
      const { slug, projectId } = await resolveRegistrationTarget();
      if (!remove && closed) return false;
      const endpoint = '/' + encodeURIComponent(slug) + '/api/agents'
        + (remove ? '/' + encodeURIComponent(regAgentId) : '');
      const body = remove ? undefined : JSON.stringify({
        agentId: regAgentId,
        ...(clientType ? { agentType: clientType } : {}),
        name: formatClientDisplayName(clientType) ?? regAgentId.slice(0, 40),
        ...(trustedCaller.sessionId ? { sessionId: trustedCaller.sessionId } : {}),
        projectId,
        ttlMs: agentTtlMs,
      });
      const headers = {
        ...(!remove && { 'Content-Type': 'application/json' }),
        ...(leaseToken && { 'X-Miyoo-Agent-Token': leaseToken }),
      };
      const response = await fetch(new URL(endpoint, origin), {
        method: remove ? 'DELETE' : 'POST',
        ...(Object.keys(headers).length && { headers }),
        ...(body !== undefined && { body }),
        redirect: 'error',
        signal: AbortSignal.timeout(remove ? 1000 : 2000),
      });
      if (!remove) {
        if (response.ok) {
          const data = await response.json().catch(() => null);
          if (typeof data?.leaseToken === 'string' && data.leaseToken) {
            leaseToken = data.leaseToken;
          }
          registered = true;
          return true;
        }
        if (response.status === 403 || response.status === 404) {
          leaseToken = null;
          registered = false;
        }
        return false;
      }
      registered = false;
      if (response.ok) leaseToken = null;
      return response.ok;
    } catch {
      return false;
    }
  }

  function ensureRegistered(force = false) {
    if (!trustedCaller || closed || !heartbeatTimer) return Promise.resolve(false);
    if (!force && registered && leaseToken) return Promise.resolve(true);
    return enqueueSync(() => {
      if (force) {
        registered = false;
        leaseToken = null;
      }
      return (!force && registered && leaseToken) ? true : syncAgentRegistration(false);
    });
  }

  const call = createCanvasTools({
    project,
    server,
    profile,
    miyooHomeDir,
    agentId: trustedAgentId,
    sessionId: trustedSessionId,
    serverScript,
    canvasDist,
    getClientDisplayName: () => formatClientDisplayName(clientType),
    getClientType: () => clientType,
    getLeaseToken: () => leaseToken,
    ensureRegistered: autoRegister ? ensureRegistered : null,
  });

  function startHeartbeat() {
    if (!autoRegister || !trustedCaller || heartbeatTimer || closed) return;
    void enqueueSync(() => syncAgentRegistration(false));
    heartbeatTimer = setInterval(() => {
      if (!closed) void enqueueSync(() => syncAgentRegistration(false));
    }, heartbeatMs);
    heartbeatTimer.unref?.();
  }

  function stopHeartbeatAndUnregister() {
    if (heartbeatTimer) {
      clearInterval(heartbeatTimer);
      heartbeatTimer = null;
    }
    if (trustedCaller) {
      return enqueueSync(() => syncAgentRegistration(true));
    }
    return Promise.resolve(false);
  }

  const send = message => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const error = (id, code, message) => send({ id, error: { code, message } });

  async function handleLine(line) {
    if (!line.trim()) return;
    let message;
    try { message = JSON.parse(line); }
    catch { return error(null, -32700, 'Parse error'); }
    if (!object(message) || message.jsonrpc !== '2.0' || typeof message.method !== 'string' ||
        (message.id !== undefined && !['number', 'string'].includes(typeof message.id) && message.id !== null)) {
      return error(null, -32600, 'Invalid Request');
    }
    const { id, method, params } = message;
    if (id === undefined) return;
    switch (method) {
      case 'initialize':
        if (typeof params?.clientInfo?.name === 'string') {
          clientType = sanitizeDisplayName(params.clientInfo.name, 64);
        }
        startHeartbeat();
        return send({
          id,
          result: {
            protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
            capabilities: { tools: {}, prompts: {} },
            serverInfo: { name: 'miyoo-canvas', version: RUNTIME_VERSION },
            instructions: SERVER_INSTRUCTIONS,
          },
        });
      case 'ping':
        return send({ id, result: {} });
      case 'tools/list':
        return send({ id, result: { tools } });
      case 'tools/call':
        if (!object(params) || typeof params.name !== 'string') return error(id, -32602, 'Invalid params');
        try {
          const result = await call(params.name, params.arguments === undefined ? {} : params.arguments);
          const text = typeof result === 'string' ? result : JSON.stringify(result);
          return send({ id, result: { content: [{ type: 'text', text }] } });
        } catch (failure) {
          if (failure?.code === 'BATCH_PAYLOAD_CHANGED') {
            return send({
              id,
              result: {
                isError: true,
                content: [{
                  type: 'text',
                  text: JSON.stringify({
                    code: failure.code,
                    message: failure.message,
                    batchId: failure.batchId ?? null,
                    payloadHash: failure.payloadHash ?? null,
                    items: failure.items ?? [],
                  }),
                }],
              },
            });
          }
          return send({ id, result: { isError: true, content: [{ type: 'text', text: failure.message }] } });
        }
      case 'prompts/list':
        return send({ id, result: { prompts } });
      case 'prompts/get':
        if (!object(params) || typeof params.name !== 'string') return error(id, -32602, 'Invalid params');
        try {
          return send({ id, result: renderPrompt(params.name, object(params.arguments) ? params.arguments : {}) });
        } catch (failure) {
          return error(id, failure.rpcCode ?? -32602, failure.message);
        }
      default:
        return error(id, -32601, 'Method not found');
    }
  }

  let chunks = [];
  let lineBytes = 0;
  let dropping = false;

  const onData = raw => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(String(raw), 'utf8');
    let offset = 0;
    while (offset <= buf.length) {
      const nl = buf.indexOf(0x0A, offset);
      const end = nl === -1 ? buf.length : nl;
      const segLen = end - offset;

      if (!dropping) {
        if (lineBytes + segLen > maxLineBytes) {
          chunks = [];
          lineBytes = 0;
          dropping = true;
          error(null, -32600, `请求行超过 ${maxLineBytes} 字节上限`);
        } else if (segLen > 0) {
          chunks.push(offset === 0 && end === buf.length ? buf : buf.subarray(offset, end));
          lineBytes += segLen;
        }
      }

      if (nl === -1) break;
      if (dropping) {
        dropping = false;
      } else {
        let joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
        if (joined.length > 0 && joined[joined.length - 1] === 0x0D) {
          joined = joined.subarray(0, joined.length - 1);
        }
        chunks = [];
        lineBytes = 0;
        void handleLine(joined.toString('utf8')).catch(failure => error(null, -32603, failure?.message ?? 'Internal error'));
      }
      offset = nl + 1;
      if (offset === buf.length) break;
    }
  };

  const onEnd = () => {
    if (!dropping && lineBytes > 0) {
      let joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (joined.length > 0 && joined[joined.length - 1] === 0x0D) {
        joined = joined.subarray(0, joined.length - 1);
      }
      chunks = [];
      lineBytes = 0;
      void handleLine(joined.toString('utf8')).catch(failure => error(null, -32603, failure?.message ?? 'Internal error'));
    } else {
      chunks = [];
      lineBytes = 0;
      dropping = false;
    }
    closed = true;
    stopHeartbeatAndUnregister();
  };

  input.on('data', onData);
  input.on('end', onEnd);
  return {
    close() {
      closed = true;
      const cleanup = stopHeartbeatAndUnregister();
      input.off('data', onData);
      input.off('end', onEnd);
      chunks = [];
      lineBytes = 0;
      dropping = false;
      return cleanup;
    },
  };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  try {
    return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
  }
}

if (isMainEntry()) {
  (async () => {
    const { values } = parseArgs({
      options: {
        project: { type: 'string' },
        server: { type: 'string' },
        profile: { type: 'string' },
        'agent-id': { type: 'string' },
        'session-id': { type: 'string' },
        'dev-only': { type: 'boolean', default: false },
      },
    });
    const project = values.project ?? process.env.MIYOO_PROJECT ?? process.cwd();
    const target = await resolveMcpServerTarget({
      server: values.server ?? process.env.MIYOO_SERVER,
      miyooPort: process.env.MIYOO_PORT,
      miyooHome: process.env.MIYOO_HOME,
      profile: values.profile ?? process.env.MIYOO_PROFILE,
      project,
    });
    const instance = serve({
      input: process.stdin,
      output: process.stdout,
      project: target.project ?? project,
      server: target.server,
      profile: values.profile ?? process.env.MIYOO_PROFILE ?? target.profileDir ?? undefined,
      miyooHomeDir: target.miyooHomeDir ?? undefined,
      agentId: values['agent-id'],
      sessionId: values['session-id'],
      autoRegister: shouldAutoRegisterAgent({ devOnly: values['dev-only'], target }),
    });
    let exiting = false;
    const shutdownOnSignal = signal => {
      if (exiting) return;
      exiting = true;
      void Promise.race([
        Promise.resolve(instance.close()).catch(() => {}),
        delay(400),
      ]).finally(() => process.exit(signal === 'SIGINT' ? 130 : 143));
    };
    process.once('SIGINT', () => shutdownOnSignal('SIGINT'));
    process.once('SIGTERM', () => shutdownOnSignal('SIGTERM'));
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
