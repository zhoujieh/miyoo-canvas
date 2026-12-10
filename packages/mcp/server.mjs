#!/usr/bin/env node
import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { patch, read, SCHEMA_VERSION, validate, validateDocument, write } from '@miyoo/schema';

const agentId = { type: 'string', pattern: '^[A-Za-z0-9._:-]{1,64}$' };
const boardId = { type: 'string', pattern: '^[a-z][a-z0-9_-]{1,63}$' };
const name = { type: 'string', minLength: 1, maxLength: 40 };
const label = { type: 'string', maxLength: 80 };
const number = { type: 'number' };
const enumeration = (...values) => ({ type: 'string', enum: values });
const tool = (name, description, properties = {}, required = []) => ({
  name, description, inputSchema: { type: 'object', additionalProperties: false, properties, required },
});

const tools = [
  tool('canvas_get_state', '读取画板项目的分组、页面、画板及父节点内的布局坐标。'),
  tool('canvas_upsert_board', '按 ID 新增或增量更新一块画板。新画板省略 source 时使用占位源。提供坐标时写入相对父节点的布局。', {
    boardId,
    title: { type: 'string' },
    parent: { ...boardId, description: '已有分组或页面的 ID。' },
    source: { type: 'object', description: '画板源，例如 {kind:"url",service:"web",path:"/"} 或 {kind:"placeholder"}。' },
    device: { anyOf: [{ type: 'string' }, { type: 'object' }], description: '设备预设名或 {w,h}。' },
    x: number, y: number,
    'x-agent-status': enumeration('building', 'ready'),
    agentId, agentName: name, label,
  }, ['boardId']),
  tool('canvas_set_presence', '更新本机画布中的 Agent 光标。关联画板时坐标为 0 到 1 的相对比例，否则为画布世界坐标。', {
    agentId, name, label,
    color: { type: 'string', pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' },
    sceneId: { type: 'string', minLength: 1, maxLength: 128 },
    boardId,
    x: number, y: number,
    action: enumeration('thinking', 'generating', 'editing', 'reviewing', 'idle'),
    ttlMs: { type: 'integer', minimum: 1000, maximum: 60000 },
  }, ['agentId', 'name']),
  tool('canvas_clear_presence', '立即移除本机画布中的 Agent 光标。', { agentId }, ['agentId']),
];

const object = value => value !== null && typeof value === 'object' && !Array.isArray(value);
function matches(schema, value) {
  if (schema.anyOf) return schema.anyOf.some(option => matches(option, value));
  if (schema.type === 'object') return object(value);
  if (schema.type === 'number' || schema.type === 'integer') {
    return Number.isFinite(value) && (schema.type === 'number' || Number.isInteger(value)) &&
      value >= (schema.minimum ?? -Infinity) && value <= (schema.maximum ?? Infinity);
  }
  return typeof value === 'string' && (!schema.enum || schema.enum.includes(value)) &&
    (!schema.pattern || new RegExp(schema.pattern).test(value)) &&
    [...value].length >= (schema.minLength ?? 0) && [...value].length <= (schema.maxLength ?? Infinity);
}

function checkArguments(schema, args) {
  if (!object(args) || schema.required.some(key => !Object.hasOwn(args, key))) throw new Error('缺少必填工具参数');
  for (const [key, value] of Object.entries(args)) {
    if (!Object.hasOwn(schema.properties, key) || !matches(schema.properties[key], value)) {
      throw new Error('工具参数无效：' + key);
    }
  }
}

async function projectFiles(project) {
  const directory = path.join(await realpath(project), 'canvas');
  if (await realpath(directory) !== directory) throw new Error('描述目录必须位于项目内');
  return async fileName => {
    const file = path.join(directory, fileName + '.json');
    const entry = await lstat(file).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (entry && !entry.isFile()) throw new Error('描述文件必须是普通文件：' + fileName);
    return file;
  };
}

async function readLayout(file) {
  try { return await read(file); }
  catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { data: { schema: SCHEMA_VERSION }, etag: null };
  }
}

async function retryConflict(run) {
  for (let attempt = 0; ; attempt++) {
    try { return await run(); }
    catch (error) {
      if (error.code !== 'ETAG_CONFLICT' || attempt >= 7) throw error;
    }
  }
}

function checkDiagnostics(issues) {
  const errors = issues.filter(item => item.level === 'error');
  if (errors.length) throw new Error(errors.map(item => item.path + ' ' + item.message).join('\n'));
}

function updatePosition(data, { boardId, x, y }) {
  data.nodes ??= {};
  const position = Object.hasOwn(data.nodes, boardId) ? data.nodes[boardId] : { x: 0, y: 0 };
  data.nodes[boardId] = { ...position, ...(x !== undefined && { x }), ...(y !== undefined && { y }) };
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
  const { groups = [], pages = [], scenes = [] } = canvas.data;
  return { groups: groups.map(group => ({ ...positionOf(group), kind: group.kind })),
    pages: pages.map(positionOf), boards: scenes.map(board => ({ ...positionOf(board), source: board.source,
      device: board.device, 'x-agent-status': board['x-agent-status'] })) };
}

async function upsertBoard(file, args) {
  const { boardId, x, y, agentId, agentName, label, ...fields } = args;
  const positioned = x !== undefined || y !== undefined;
  const canvasFile = await file('canvas');
  async function position(preview = false) {
    const layoutFile = await file('layout');
    const { data, etag } = await readLayout(layoutFile);
    checkDiagnostics(validateDocument('layout', data));
    updatePosition(data, args);
    return preview ? data : write(layoutFile, data, { expectedEtag: etag });
  }
  const result = await retryConflict(async () => {
    const { etag } = await read(canvasFile);
    return patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocument('canvas', canvas));
      canvas.scenes ??= [];
      const index = canvas.scenes.findIndex(board => board.id === boardId);
      const board = { ...(canvas.scenes[index] ?? { id: boardId, source: { kind: 'placeholder' } }), ...fields };
      if (index < 0) canvas.scenes.push(board);
      else canvas.scenes[index] = board;
      checkDiagnostics(await validate({ canvas, layout: positioned ? await position(true) : undefined },
        { descDir: path.dirname(canvasFile), realpath }));
    }, { expectedEtag: etag });
  });
  let layout;
  if (positioned) {
    try { layout = await retryConflict(() => position()); }
    catch (error) { throw new Error('画板已写入，布局写入失败。可重试同一调用。' + error.message); }
  }
  return { board: result.data.scenes.find(board => board.id === boardId),
    ...(layout && { position: layout.data.nodes[boardId] }) };
}

export function createCanvasTools({ project, server }) {
  let pendingWrite = Promise.resolve();
  const origin = new URL(server);
  if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password ||
      !['localhost', 'canvas.localhost', '127.0.0.1', '[::1]'].includes(origin.hostname)) {
    throw new Error('画布服务必须使用无凭据的本机 HTTP(S) 地址');
  }
  async function report(agent, remove = false) {
    const endpoint = '/api/presence' + (remove ? '/' + encodeURIComponent(agent.agentId) : '');
    const response = await fetch(new URL(endpoint, origin), {
      method: remove ? 'DELETE' : 'POST',
      ...(!remove && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(agent) }),
      redirect: 'error', signal: AbortSignal.timeout(2000),
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.message ?? '光标服务返回 HTTP ' + response.status);
    return result;
  }
  return async function call(name, args) {
    const spec = tools.find(entry => entry.name === name);
    if (!spec) throw new Error('未知工具：' + name);
    checkArguments(spec.inputSchema, args);
    if (name === 'canvas_set_presence') return report(args);
    if (name === 'canvas_clear_presence') return report(args, true);
    const file = await projectFiles(project);
    if (name === 'canvas_get_state') return getState(file);
    const writing = pendingWrite.then(() => upsertBoard(file, args));
    pendingWrite = writing.catch(() => {});
    const result = await writing;
    if (args.agentId) {
      await report({ agentId: args.agentId, name: args.agentName ?? args.agentId.slice(0, 40),
        label: args.label, boardId: args.boardId, action: args['x-agent-status'] === 'building' ? 'generating' : 'editing' })
        .catch(() => {});
    }
    return result;
  };
}

const protocols = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];

export function serve({ input, output, project, server }) {
  const call = createCanvasTools({ project, server });
  const send = message => output.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
  const error = (id, code, message) => send({ id, error: { code, message } });
  const lines = createInterface({ input, crlfDelay: Infinity });
  lines.on('line', async line => {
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
        return send({ id, result: {
          protocolVersion: protocols.includes(params?.protocolVersion) ? params.protocolVersion : protocols[0],
          capabilities: { tools: {} }, serverInfo: { name: 'miyoo-canvas', version: '0.0.0' },
        } });
      case 'ping':
        return send({ id, result: {} });
      case 'tools/list':
        return send({ id, result: { tools } });
      case 'tools/call':
        if (!object(params) || typeof params.name !== 'string') return error(id, -32602, 'Invalid params');
        try {
          const result = await call(params.name, params.arguments === undefined ? {} : params.arguments);
          return send({ id, result: { content: [{ type: 'text', text: JSON.stringify(result) }] } });
        } catch (failure) {
          return send({ id, result: { isError: true, content: [{ type: 'text', text: failure.message }] } });
        }
      default:
        return error(id, -32601, 'Method not found');
    }
  });
  return lines;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const { values } = parseArgs({ options: { project: { type: 'string' }, server: { type: 'string' } } });
    serve({ input: process.stdin, output: process.stdout,
      project: values.project ?? process.env.MIYOO_PROJECT ?? process.cwd(),
      server: values.server ?? process.env.MIYOO_SERVER ?? 'http://canvas.localhost:47631' });
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
