// @ts-check
import { lstat, mkdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { partitionScopedDiagnostics, patch, read, SCHEMA_VERSION, validate, validateDocumentEnvelope, write } from '@miyoo/schema';
import {
  isValidIdentityId,
  normalizeCredentialCookies,
  normalizeCredentialHeaders,
  summarizeIdentities,
} from '@miyoo/schema/identity-credentials';
import { sanitizeRecordedResponse } from '@miyoo/schema/mock-sanitizer';
import { isProxiedServiceSource } from '@miyoo/schema/surface-model';
import { requestLoopbackEndpoint } from '@miyoo/server/loopback-http';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { projectIdFor, resolveProjectLocation, resolveSafeLocalProfileDir, within } from '@miyoo/server/project-location';
import { callMcpFastpath, callServerHttpFastpath } from '../fastpath-client.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  deleteMockProfile,
  isValidMockId,
  loadProjectMocks,
  saveMockProfile,
} from '@miyoo/server/mock-engine';
import {
  boardId,
  boolean,
  checkDiagnostics,
  enumeration,
  object,
  projectFiles,
  readOptionalProfile,
  resolveEffectiveProfileDir,
  retryConflict,
  serviceId,
  tool,
} from './common.mjs';

const MAX_RECORD_BYTES = 2 * 1024 * 1024;

export const scenarioTools = [
  tool(
    'miyoo_manage_identity',
    '管理项目的场景账号身份。upsert/delete 仅修改仓库 canvas/canvas.json 的身份元信息（严禁含凭据）；set_credentials/clear_credentials 仅将 Cookie/认证头写入本机 profile.json，绝不写入业务项目仓库，且返回结果严格脱敏。',
    {
      action: enumeration('list', 'upsert', 'set_credentials', 'clear_credentials', 'delete'),
      identityId: { ...boardId, description: '场景身份 ID（list 时可省略）。' },
      name: { type: 'string', minLength: 1, maxLength: 64, description: '身份展示名（upsert 必填，如「VIP 会员」「未登录」）。' },
      description: { type: 'string', maxLength: 200, description: '身份说明（可选）。' },
      isDefault: { ...boolean, description: '是否设为项目默认身份（仅 upsert 生效）。' },
      cookies: {
        anyOf: [
          { type: 'string', maxLength: 16384 },
          { type: 'object', additionalProperties: true, maxDepth: 2, maxProperties: 64, maxBytes: 16384, maxStringLength: 4096 },
        ],
        description: '仅 set_credentials 可用：本机 Cookie 凭据（Cookie 字符串或键值对象），只存本机 profile.json。',
      },
      headers: {
        type: 'object',
        additionalProperties: true,
        maxDepth: 2,
        maxProperties: 32,
        maxBytes: 16384,
        maxStringLength: 4096,
        description: '仅 set_credentials 可用：本机认证请求头（如 Authorization），只存本机 profile.json。',
      },
      note: { type: 'string', maxLength: 200, description: '仅 set_credentials 可用：本机凭据备注。' },
    },
    ['action'],
  ),
  tool(
    'miyoo_upsert_mock',
    '在项目 canvas/mocks/<mockId>.json 创建、更新或删除代理层接口模拟方案（支持 replace 整包替换、patch 深层覆盖真实响应、fault 慢网/断网/HTTP与业务错误码），可选同时挂载到指定画板。严禁在模拟规则中写入 Cookie/Set-Cookie/Authorization 等敏感头。',
    {
      mockId: { ...boardId, description: '模拟方案 ID，对应项目内 canvas/mocks/<mockId>.json。' },
      name: { type: 'string', minLength: 1, maxLength: 80, description: '模拟方案展示名称。' },
      description: { type: 'string', maxLength: 300, description: '模拟方案说明（可选）。' },
      rules: {
        type: 'array',
        maxDepth: 8,
        maxItems: 100,
        maxProperties: 64,
        maxBytes: 131072,
        maxStringLength: 16384,
        description: '模拟规则数组；每条含 match({method?,path,pathMatch?,query?})、mode("replace"|"patch"|"fault") 及对应字段(body/patch/unset/fault/delayMs/status/headers/businessCode/businessMessage/skipFirst/times)。',
      },
      boardIds: {
        type: 'array',
        maxDepth: 2,
        maxItems: 32,
        maxBytes: 4096,
        maxStringLength: 64,
        items: boardId,
        description: '可选：同时将该模拟方案挂载到这些画板 ID（写入各画板 data.mock）。',
      },
      delete: { ...boolean, description: '设为 true 时删除该模拟方案并自动从关联画板卸载。' },
    },
    ['mockId'],
  ),
  tool(
    'miyoo_record_mock',
    '将真实接口返回脱敏录制为底稿并保存到 canvas/mocks/<mockId>.json（自动剥离 Cookie、Set-Cookie、Authorization、Token、password 等敏感头与敏感字段），支持从近期代理流量录制或直接请求本机已登记服务（可指定 identityId 使用本机凭据），可选同步挂载到画板。',
    {
      mockId: { ...boardId, description: '目标模拟方案 ID（写入 canvas/mocks/<mockId>.json）。' },
      path: { type: 'string', minLength: 1, maxLength: 512, description: '要录制的接口路径（以 / 开头，可带查询串）。' },
      method: { type: 'string', minLength: 1, maxLength: 16, description: 'HTTP 方法（默认 GET）。' },
      serviceId: { ...serviceId, description: '本机已登记服务 ID（若传入 boardId 可自动推断）。' },
      boardId: { ...boardId, description: '关联画板 ID（优先从该画板近期代理流量录制，或推断 serviceId/identityId）。' },
      identityId: { ...boardId, description: '可选：录制时在服务端注入的本机场景身份 ID（凭据绝不落盘到仓库）。' },
      name: { type: 'string', minLength: 1, maxLength: 80, description: '模拟方案名称（可选）。' },
      description: { type: 'string', maxLength: 300, description: '模拟方案说明（可选）。' },
      ruleId: { type: 'string', minLength: 1, maxLength: 64, description: '写入或覆盖的规则 ID（可选）。' },
      fromRecent: { ...boolean, description: '设为 true 时仅从运行中画布服务的近期代理流量录制，不主动请求上游。' },
      mount: { ...boolean, description: '设为 true 且传入 boardId 时，录制后自动挂载到该画板。' },
      boardIds: {
        type: 'array',
        maxDepth: 2,
        maxItems: 32,
        maxBytes: 4096,
        maxStringLength: 64,
        items: boardId,
        description: '可选：录制完成后同时挂载到这些画板 ID。',
      },
    },
    ['mockId', 'path'],
  ),
];

/** @param {{ project: string, profile?: string, miyooHomeDir?: string }} params */
/** @param {{ project: string, profile?: string, miyooHomeDir?: string }} params */
async function resolveSafeLocalProfileTarget({ project, profile, miyooHomeDir }) {
  const location = await resolveProjectLocation(project);
  const projectReal = await realpath(location.root);
  const projectId = projectIdFor(projectReal);
  const rawProfileDir = resolveEffectiveProfileDir(projectReal, profile, miyooHomeDir);
  const { descReal, profileDir, existed } = await resolveSafeLocalProfileDir(projectReal, rawProfileDir);
  const profileFile = path.join(profileDir, 'profile.json');
  const fileStat = existed
    ? await ignoreExpectedError(() => lstat(profileFile), 'ENOENT', null)
    : null;
  if (fileStat) {
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      throw new Error('本机 profile.json 必须是普通文件且不得为符号链接');
    }
    const fileReal = await realpath(profileFile);
    if (within(projectReal, fileReal) || within(descReal, fileReal)) {
      throw new Error('安全边界拒绝：场景账号凭据严禁写入业务项目仓库或其子目录');
    }
  }
  return { projectReal, projectId, descDir: descReal, profileDir, profileFile, exists: Boolean(fileStat) };
}

/** @param {string} canvasFile
 * @param {string} mockId
 * @param {string[]} boardIds
 * @param {{ unmount?: boolean, ctx?: import('../mcp-types.mjs').McpToolContext | null }} [options] */
async function mountMockToBoards(canvasFile, mockId, boardIds, { unmount = false, ctx = null } = {}) {
  const ids = [...new Set(boardIds ?? [])];
  if (!unmount && !ids.length) return [];
  if (ctx?.origin) {
    let targetIds = ids;
    if (unmount) {
      const stateFp = await callMcpFastpath({ action: 'get_state', scope: 'full' }, ctx);
      const scenes = stateFp.hit ? (stateFp.data?.boards ?? stateFp.data?.scenes ?? []) : ((await read(canvasFile)).data.scenes ?? []);
      targetIds = scenes.filter((/** @type {{ id?: string, data?: { mock?: string } }} */ s) => s?.data?.mock === mockId).map((/** @type {{ id?: string }} */ s) => String(s.id ?? '')).filter(Boolean);
      if (!targetIds.length) return [];
    }
    const fp = await callMcpFastpath({
      action: 'batch_mutate',
      ops: targetIds.map(targetId => ({
        tool: 'miyoo_upsert_board',
        args: { boardId: targetId, mock: unmount ? null : mockId },
      })),
    }, ctx);
    if (fp.hit) return targetIds;
  }
  /** @type {string[]} */
  const mounted = [];
  await retryConflict(async () => {
    mounted.length = 0;
    const { etag } = await read(canvasFile);
    await patch(canvasFile, async canvas => {
      checkDiagnostics(validateDocumentEnvelope('canvas', canvas));
      canvas.scenes ??= [];
      if (unmount) {
        for (const scene of canvas.scenes) {
          if (scene.data?.mock === mockId) {
            delete scene.data.mock;
            if (!Object.keys(scene.data).length) delete scene.data;
            mounted.push(scene.id);
          }
        }
      } else {
        for (const targetId of ids) {
          const scene = canvas.scenes.find((/** @type {any} */ item) => item.id === targetId);
          if (!scene) throw new Error('要挂载模拟方案的画板不存在：' + targetId);
          scene.data = object(scene.data) ? { ...scene.data, mock: mockId } : { mock: mockId };
          mounted.push(targetId);
        }
      }
      const diagnostics = await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath });
      checkDiagnostics(partitionScopedDiagnostics(diagnostics, { targetIds: mounted, canvas }).blockingErrors);
    }, { expectedEtag: etag });
  });
  return mounted;
}

/** @param {{ origin: string, method: string, reqPath: string, cred: any }} params */
async function directLoopbackFetch({ origin, method, reqPath, cred }) {
  const target = URL.parse(origin);
  /** @type {Record<string, string>} */
  const headers = { 'accept-encoding': 'identity', host: target?.host ?? '' };
  const cookies = [...normalizeCredentialCookies(cred?.cookies).entries()].map(([k, v]) => `${k}=${v}`).join('; ');
  if (cookies) headers.cookie = cookies;
  for (const [k, v] of normalizeCredentialHeaders(cred?.headers)) headers[k] = v;

  return requestLoopbackEndpoint({
    origin,
    method,
    reqPath,
    headers,
    maxBytes: MAX_RECORD_BYTES,
    timeoutMs: 10_000,
    hostErrorMessage: '仅允许录制本机回环服务的接口',
    sizeErrorMessage: '录制响应体积超过 2MB 上限',
    timeoutErrorMessage: '录制请求超时',
    statusOnError: false,
  });
}

/** @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
async function handleManageIdentity(args, ctx) {
  const { action, identityId } = args;
  const file = await projectFiles(ctx.project);
  const canvasFile = await file('canvas');

  if (action === 'list') {
    const canvasData = (await read(canvasFile)).data;
    const { profile } = await readOptionalProfile(file.projectRoot, ctx.profile, ctx.miyooHomeDir);
    return {
      identities: summarizeIdentities(canvasData.identities ?? [], profile?.identities ?? {}),
    };
  }

  if (!isValidIdentityId(identityId)) {
    throw new Error('缺少或无效的 identityId');
  }

  if (action === 'upsert') {
    if (args.cookies !== undefined || args.headers !== undefined) {
      throw new Error('upsert 仅用于写入仓库身份元信息，严禁传入 cookies/headers；请改用 action: "set_credentials" 写入本机 profile.json');
    }
    const displayName = typeof args.name === 'string' ? args.name.trim() : '';
    if (!displayName) throw new Error('upsert 身份时必须提供 name');
    const entry = {
      id: identityId,
      name: displayName,
      ...(typeof args.description === 'string' && args.description.trim() ? { description: args.description.trim() } : {}),
      ...(args.isDefault === true ? { isDefault: true } : {}),
    };
    const updated = await retryConflict(async () => {
      const { etag } = await read(canvasFile);
      return patch(canvasFile, async canvas => {
        checkDiagnostics(validateDocumentEnvelope('canvas', canvas));
        canvas.identities ??= [];
        if (entry.isDefault) {
          for (const item of canvas.identities) {
            if (item.id !== identityId && item.isDefault) delete item.isDefault;
          }
        }
        const idx = canvas.identities.findIndex((/** @type {any} */ item) => item.id === identityId);
        if (idx >= 0) canvas.identities[idx] = entry;
        else canvas.identities.push(entry);
        const diagnostics = await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath });
        checkDiagnostics(partitionScopedDiagnostics(diagnostics, { targetIds: [identityId], canvas }).blockingErrors);
      }, { expectedEtag: etag });
    });
    const { profile } = await readOptionalProfile(file.projectRoot, ctx.profile, ctx.miyooHomeDir);
    return {
      identity: summarizeIdentities(updated.data.identities ?? [], profile?.identities ?? []).find(i => i.id === identityId),
      savedTo: 'canvas/canvas.json',
    };
  }

  if (action === 'set_credentials' || action === 'clear_credentials') {
    const target = await resolveSafeLocalProfileTarget({ project: ctx.project, profile: ctx.profile, miyooHomeDir: ctx.miyooHomeDir });
    await mkdir(target.profileDir, { recursive: true, mode: 0o700 });
    const dirStat = await lstat(target.profileDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) throw new Error('本机配置目录必须是普通目录且禁止符号链接');
    const dirReal = await realpath(target.profileDir);
    if (within(target.projectReal, dirReal) || within(target.descDir, dirReal)) {
      throw new Error('安全边界拒绝：场景账号凭据严禁写入业务项目仓库或其子目录');
    }
    const clear = action === 'clear_credentials';
    const cred = clear ? null : {
      ...(args.cookies !== undefined ? { cookies: args.cookies } : {}),
      ...(args.headers !== undefined ? { headers: args.headers } : {}),
      ...(typeof args.note === 'string' && args.note.trim() ? { note: args.note.trim() } : {}),
      updatedAt: new Date().toISOString(),
    };
    let savedProfile;
    if (!target.exists) {
      const initial = {
        schema: SCHEMA_VERSION,
        id: target.projectId,
        services: [],
        ...(!clear ? { identities: { [identityId]: cred } } : {}),
      };
      const issues = await validate({ profile: initial, canvas: { schema: SCHEMA_VERSION } }, { origin: 'local', profileDir: target.profileDir, descDir: target.descDir });
      checkDiagnostics(issues.filter(i => i.path.startsWith('/profile.json')));
      savedProfile = (await write(target.profileFile, initial, { expectedEtag: null })).data;
    } else {
      savedProfile = (await retryConflict(async () => {
        const current = await read(target.profileFile);
        return patch(target.profileFile, async draft => {
          draft.identities = object(draft.identities) ? { ...draft.identities } : {};
          if (clear) {
            delete draft.identities[identityId];
            if (!Object.keys(draft.identities).length) delete draft.identities;
          } else {
            draft.identities[identityId] = cred;
          }
          const issues = await validate({ profile: draft, canvas: { schema: SCHEMA_VERSION } }, { origin: 'local', profileDir: target.profileDir, descDir: target.descDir });
          checkDiagnostics(issues.filter(i => i.path.startsWith('/profile.json')));
        }, { expectedEtag: current.etag });
      })).data;
    }
    const canvasData = (await read(canvasFile)).data;
    const summary = summarizeIdentities(canvasData.identities ?? [], savedProfile.identities ?? [])
      .find(i => i.id === identityId) ?? null;
    return {
      identity: summary,
      storedInLocalProfileOnly: true,
    };
  }

  if (action === 'delete') {
    await retryConflict(async () => {
      const { etag } = await read(canvasFile);
      return patch(canvasFile, async canvas => {
        checkDiagnostics(validateDocumentEnvelope('canvas', canvas));
        if (Array.isArray(canvas.identities)) {
          canvas.identities = canvas.identities.filter((/** @type {any} */ item) => item.id !== identityId);
          if (!canvas.identities.length) delete canvas.identities;
        }
        for (const scene of canvas.scenes ?? []) {
          if (scene.data?.identity === identityId) {
            delete scene.data.identity;
            if (!Object.keys(scene.data).length) delete scene.data;
          }
        }
        const diagnostics = await validate({ canvas }, { descDir: path.dirname(canvasFile), realpath });
        checkDiagnostics(partitionScopedDiagnostics(diagnostics, { removedIds: [identityId], canvas }).blockingErrors);
      }, { expectedEtag: etag });
    });
    const target = await resolveSafeLocalProfileTarget({
      project: ctx.project,
      profile: ctx.profile,
      miyooHomeDir: ctx.miyooHomeDir,
    }).catch((/** @type {unknown} */ err) => { logMcpStderr('删除身份前读取 profile 失败', err); return null; });
    if (target?.exists) {
      await retryConflict(async () => {
        const current = await read(target.profileFile);
        if (!current.data?.identities || !Object.hasOwn(current.data.identities, identityId)) return;
        return patch(target.profileFile, draft => {
          if (draft.identities) {
            delete draft.identities[identityId];
            if (!Object.keys(draft.identities).length) delete draft.identities;
          }
        }, { expectedEtag: current.etag });
      }).catch((/** @type {unknown} */ err) => { logMcpStderr('同步清理 profile 默认身份失败', err); });
    }
    return { deleted: identityId };
  }

  throw new Error('不支持的身份操作：' + action);
}

/** @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
async function handleUpsertMock(args, ctx) {
  const { mockId, boardIds } = args;
  if (!isValidMockId(mockId)) throw new Error('模拟方案 ID 格式无效：' + mockId);
  const file = await projectFiles(ctx.project);
  const canvasFile = await file('canvas');
  const descDir = path.dirname(canvasFile);

  if (args.delete === true) {
    const deleted = await deleteMockProfile(descDir, mockId);
    const unmountedBoards = await mountMockToBoards(canvasFile, mockId, [], { unmount: true, ctx });
    return { deleted, mockId, unmountedBoards };
  }

  const loaded = await loadProjectMocks(descDir);
  const existing = loaded.mocks.get(mockId) ?? null;
  const rules = args.rules ?? existing?.rules;
  if (!Array.isArray(rules)) throw new Error('创建模拟方案时必须提供 rules 数组');

  const saved = await saveMockProfile(descDir, {
    schema: SCHEMA_VERSION,
    id: mockId,
    name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : (existing?.name ?? mockId),
    description: typeof args.description === 'string' ? args.description : existing?.description,
    rules,
  });
  const mountedBoards = Array.isArray(boardIds) && boardIds.length
    ? await mountMockToBoards(canvasFile, mockId, boardIds, { ctx })
    : [];
  return {
    mock: saved.profile,
    relativePath: `canvas/mocks/${mockId}.json`,
    mountedBoards,
    notice: '挂载 data.mock 会切换至独立画板子域；本机代理会自动继承主预览域 Cookie，但不共享 localStorage。',
  };
}

/** @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
async function handleRecordMock(args, ctx) {
  const { mockId, path: reqPath, boardId: targetBoardId, mount, boardIds } = args;
  if (!isValidMockId(mockId)) throw new Error('模拟方案 ID 格式无效：' + mockId);
  if (typeof reqPath !== 'string' || !reqPath.startsWith('/') || reqPath.startsWith('//') || /[\\#\r\n]/.test(reqPath)) {
    throw new Error('录制接口路径必须是以 / 开头的合法路径');
  }
  const method = typeof args.method === 'string' && args.method.trim() ? args.method.trim().toUpperCase() : 'GET';
  const file = await projectFiles(ctx.project);
  const canvasFile = await file('canvas');
  const descDir = path.dirname(canvasFile);

  let result = null;
  const remoteRecord = await callServerHttpFastpath({
    ctx,
    method: 'POST',
    subpath: '/api/mocks/record',
    body: {
      mockId,
      path: reqPath,
      method,
      serviceId: args.serviceId,
      boardId: targetBoardId,
      identityId: args.identityId,
      name: args.name,
      description: args.description,
      ruleId: args.ruleId,
      fromRecent: args.fromRecent,
    },
    timeoutMs: 12_000,
    rethrowNotFound: args.fromRecent === true,
    errorLabel: '录制接口返回',
    forbidOfflineWhenAlive: true,
  });
  if (remoteRecord.hit && remoteRecord.data?.ok) {
    result = remoteRecord.data;
  } else if (args.fromRecent === true) {
    throw new Error('画布服务未运行或无法读取近期代理流量');
  }

  if (!result) {
    const canvasData = (await read(canvasFile)).data;
    const { profile } = await readOptionalProfile(file.projectRoot, ctx.profile, ctx.miyooHomeDir);
    let resolvedServiceId = args.serviceId ?? null;
    let resolvedIdentityId = args.identityId ?? null;
    if (targetBoardId) {
      const board = (canvasData.scenes ?? []).find((/** @type {any} */ item) => item.id === targetBoardId);
      if (!resolvedServiceId && isProxiedServiceSource(board?.source)) resolvedServiceId = board.source.service;
      if (!resolvedIdentityId && board?.data?.identity) resolvedIdentityId = board.data.identity;
    }
    const service = (profile?.services ?? []).find((/** @type {any} */ item) => item.id === resolvedServiceId);
    if (!service?.origin) {
      throw new Error('找不到已登记的服务用于录制，请传入有效的 serviceId 或先登记服务');
    }
    const cred = resolvedIdentityId ? profile?.identities?.[resolvedIdentityId] : null;
    const fetched = await directLoopbackFetch({ origin: service.origin, method, reqPath, cred });
    const sanitized = sanitizeRecordedResponse({
      status: fetched.status,
      headers: fetched.headers,
      body: fetched.bodyBuffer,
    });
    const parsedPath = URL.parse(reqPath, 'http://localhost');
    if (!parsedPath) throw new Error('录制路径无效：' + reqPath);
    const ruleId = typeof args.ruleId === 'string' && args.ruleId.trim()
      ? args.ruleId.trim()
      : `recorded-${method.toLowerCase()}-${parsedPath.pathname.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '') || 'root'}`;
    const query = Object.fromEntries(parsedPath.searchParams.entries());
    const newRule = {
      id: ruleId,
      enabled: true,
      match: {
        method,
        path: parsedPath.pathname,
        pathMatch: 'exact',
        ...(Object.keys(query).length ? { query } : {}),
      },
      mode: 'replace',
      status: sanitized.status,
      ...(Object.keys(sanitized.headers).length ? { headers: sanitized.headers } : {}),
      body: sanitized.body,
    };
    const loaded = await loadProjectMocks(descDir);
    const existing = loaded.mocks.get(mockId) ?? null;
    const rules = existing ? [...existing.rules] : [];
    const idx = rules.findIndex(item => item.id === ruleId);
    if (idx >= 0) rules[idx] = newRule;
    else rules.push(newRule);

    const saved = await saveMockProfile(descDir, {
      schema: SCHEMA_VERSION,
      id: mockId,
      name: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : (existing?.name ?? mockId),
      description: typeof args.description === 'string' ? args.description : existing?.description,
      recordedAt: new Date().toISOString(),
      rules,
    });
    result = {
      mock: saved.profile,
      rule: newRule,
      redactedFields: sanitized.redactedFields,
      relativePath: `canvas/mocks/${mockId}.json`,
    };
  }

  const toMount = [...(boardIds ?? []), ...(mount && targetBoardId ? [targetBoardId] : [])];
  const mountedBoards = toMount.length ? await mountMockToBoards(canvasFile, mockId, toMount, { ctx }) : [];
  return {
    relativePath: result.relativePath,
    mock: result.mock,
    rule: result.rule,
    redactedFields: result.redactedFields ?? [],
    mountedBoards,
  };
}

/** @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleScenarioTool(toolName, args, ctx) {
  if (toolName === 'miyoo_manage_identity' && args.action === 'list') {
    await ctx.waitForPendingWrite();
    return handleManageIdentity(args, ctx);
  }
  return ctx.runSerializedWrite(async () => {
    if (toolName === 'miyoo_manage_identity') return handleManageIdentity(args, ctx);
    if (toolName === 'miyoo_upsert_mock') return handleUpsertMock(args, ctx);
    if (toolName === 'miyoo_record_mock') return handleRecordMock(args, ctx);
    throw new Error('未知场景工具：' + toolName);
  });
}
