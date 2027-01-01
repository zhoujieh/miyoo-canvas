// @ts-check
import { lstat, readFile, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { read, validate } from '@miyoo/schema';
import { canvasOriginFor, fetchServerStatus, pidAlive, samePath } from '@miyoo/server/control';
import { DEFAULT_SERVER_PORT, isBroadSystemOrHomeDir, isValidSlug, lockFilePath, projectIdFor, resolveProjectLocation, within } from '@miyoo/server/project-location';
import { ignoreExpectedError, isExpectedErrorCode } from '@miyoo/schema/errors';
import { initProject } from '../init-project.mjs';
import { logMcpStderr } from '../stderr-log.mjs';
import {
  agentId,
  boardId,
  boolean,
  enumeration,
  label,
  name,
  number,
  previewId,
  resolveEffectiveProfileDir,
  serviceId,
  serviceOriginSchema,
  title,
  tool,
} from './common.mjs';

export const DEFAULT_DEV_PORT = 47632;
export { isBroadSystemOrHomeDir };

const MISSING_PATH_CODES = /** @type {const} */ (['ENOENT', 'ENOTDIR']);

/** @param {string} dir */
async function hasProjectBoundary(dir) {
  const checks = await Promise.all([
    ignoreExpectedError(() => lstat(path.join(dir, '.git')).then(s => s.isDirectory() || s.isFile()), MISSING_PATH_CODES, false),
    ignoreExpectedError(() => lstat(path.join(dir, 'package.json')).then(s => s.isFile()), MISSING_PATH_CODES, false),
    ignoreExpectedError(() => lstat(path.join(dir, 'canvas')).then(s => s.isDirectory()), MISSING_PATH_CODES, false),
  ]);
  return checks.some(Boolean);
}

/**
 * 仅当目录非宽泛/家目录且自身具备项目边界（.git / package.json / canvas/）时，才允许作为祖先匹配托管子项目。
 * @param {string} inputDir
 * @param {string} [homeDir]
 */
export async function canMatchManagedSubproject(inputDir, homeDir = os.homedir()) {
  if (await isBroadSystemOrHomeDir(inputDir, homeDir)) return false;
  const dirReal = await ignoreExpectedError(() => realpath(path.resolve(inputDir)), MISSING_PATH_CODES, path.resolve(inputDir));
  return hasProjectBoundary(dirReal);
}

/** @param {string} filePath */
async function readDevLock(filePath) {
  try {
    return JSON.parse(await readFile(filePath, 'utf8'));
  } catch (error) {
    if (!isExpectedErrorCode(error, MISSING_PATH_CODES)) {
      logMcpStderr('读取开发预览锁文件失败', error);
    }
    return null;
  }
}

/**
 * @param {{ explicitServer: string, devPort: number, devHomeDir: string, explicitHome: string | null, explicitProfile: string | null }} opts
 */
function resolveExplicitServerTarget({ explicitServer, devPort, devHomeDir, explicitHome, explicitProfile }) {
  const parsedUrl = URL.parse(explicitServer);
  const parsedPort = parsedUrl
    ? (parsedUrl.port ? Number(parsedUrl.port) : (parsedUrl.protocol === 'https:' ? 443 : 80))
    : null;
  const validPort = parsedPort !== null && Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
    ? parsedPort
    : null;
  const isDevPreview = validPort === devPort;
  return {
    server: explicitServer,
    port: validPort,
    isDevPreview,
    miyooHomeDir: explicitHome ?? (isDevPreview ? devHomeDir : null),
    profileDir: explicitProfile,
    reason: 'explicit-server',
  };
}

/**
 * 解析 MCP 连接目标：
 * 1) 显式 --server / MIYOO_SERVER / MIYOO_PORT 优先；
 * 2) 未传时仅当未隔离 MIYOO_HOME（或已指向 ~/.miyoo-dev）且 ~/.miyoo-dev 开发预览 47632
 *    正在托管当前项目真实路径时，自动发现并连向 47632；
 * 3) 普通未开启开发预览的项目一律保持走默认安装端口 47631，不误连。
 */
/**
 * @param {{
 *   server?: string | null,
 *   miyooPort?: string | number,
 *   miyooHome?: string,
 *   profile?: string,
 *   project?: string,
 *   homeDir?: string,
 *   devPort?: number,
 *   installedPort?: number,
 *   fetchStatus?: any,
 *   readLockFile?: (filePath: string) => Promise<any>,
 *   isPidAlive?: (pid: number) => boolean,
 * }} [options]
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
  const devHomeDir = path.join(homeDir, '.miyoo-dev');
  if (explicitServer) return resolveExplicitServerTarget({ explicitServer, devPort, devHomeDir, explicitHome, explicitProfile });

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
      const status = await fetchStatus(devOrigin).catch((/** @type {unknown} */ err) => { logMcpStderr('探测开发预览服务状态失败', err); return null; });
      if (status?.ok && status.port === devPort) {
        const location = await resolveProjectLocation(project).catch((/** @type {unknown} */ err) => {
          logMcpStderr('解析当前项目位置失败，回退绝对路径', err);
          return {
            root: path.resolve(project),
            inputDir: path.resolve(project),
          };
        });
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
        // 仅检查 location.inputDir 而非 worktree 共享的 location.root，避免独立 worktree 误连主仓预览；
        // 且严格要求 inputDir 既不是家目录/系统宽泛目录，也自身具备项目仓库边界（.git / package.json / canvas/），
        // 防止共享进程在 $HOME、/ 等宽泛目录启动时误命中无关子项目的 47632 开发预览。
        const inputDirReal = await ignoreExpectedError(() => realpath(location.inputDir), ['ENOENT', 'ENOTDIR'], path.resolve(location.inputDir));
        if (await canMatchManagedSubproject(inputDirReal, homeDir)) {
          /** @param {any} item */
          const matchSubdirCandidate = async item => {
            if (!item?.projectDir) return null;
            const projectReal = await ignoreExpectedError(() => realpath(item.projectDir), ['ENOENT', 'ENOTDIR'], path.resolve(item.projectDir));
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

/** @param {{ devOnly?: boolean, target?: any }} [options] */
export function shouldAutoRegisterAgent({ devOnly = false, target } = {}) {
  if (!devOnly) return true;
  return Boolean(target?.reason) && target.reason !== 'default-installed';
}

/** @param {{ project: string, origin: URL, profile?: string, miyooHomeDir?: string }} params */
async function getStatus({ project, origin, profile, miyooHomeDir }) {
  const location = await resolveProjectLocation(project);
  const projectId = projectIdFor(location.root);
  const profileDir = resolveEffectiveProfileDir(location.root, profile, miyooHomeDir);
  const descDir = path.join(location.root, 'canvas');

  /** @param {string} file */
  const readOpt = async file => {
    try { return (await read(file)).data; }
    catch (error) {
      if (isExpectedErrorCode(error, 'ENOENT')) return { missing: true };
      return { error: error instanceof Error ? error.message : String(error) };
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
  /** @type {Record<string, any>} */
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

export const statusTools = [
  tool('miyoo_guide', '获取 MiYoo Canvas 完整中文使用说明书（工作流、设备选择、命名与默认摆放规则）。'),
  tool('miyoo_init_project', '初始化当前项目画布骨架（项目内 canvas/ 与本机 ~/.miyoo/projects/<id>/profile.json），并按需登记到多项目画布服务（不重启其他项目）。幂等且不覆盖已有文件。', {
    title,
    iteration: {
      type: 'string',
      maxLength: 64,
      description: '可选迭代号（如 shop265），写入 canvas.json 根字段 iteration，用于与需求名称双字段展示。',
    },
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
          loginPath: { type: 'string', minLength: 1, maxLength: 512, description: '服务登录页相对路径（/ 开头，支持 SPA #/login）。' },
          loggedInCookie: { type: 'string', minLength: 1, maxLength: 128, description: '判断已登录的 Cookie 名称（仅填名称如 sid/token，禁填凭证值）。' },
        },
      },
    },
    serviceOrigin: { type: 'string', maxLength: 512, description: '单个本地服务源地址，如 http://127.0.0.1:5173。' },
    serviceUrl: { type: 'string', maxLength: 512, description: 'serviceOrigin 的别名。' },
    serviceId,
    startServer: boolean,
  }),
  tool('miyoo_status', '查询画布服务运行状态、端口、指向项目、主检出归一化提示、诊断信息与画板数量。'),
  tool('miyoo_set_presence', '更新本机画布中的 Agent 协作光标与工作态。在宿主直接对话中修改业务代码（非画布修改单唤醒）或准备在 0 画板空场景新建页面时，动手前应主动调用本工具点亮对应画板（boardId / boardIds[]）或顶层空场景（sceneId），并按需配合 mergeTargets: true 保留同会话其他活跃目标，完成后调用 miyoo_clear_presence 或传 action="done" 收口。关联画板时坐标为 0 到 1 的相对比例，否则为画布世界坐标；支持 targets[] 多目标上报。', {
    agentId,
    name,
    label,
    color: { type: 'string', minLength: 4, maxLength: 7, pattern: '^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6})$' },
    sceneId: { type: 'string', minLength: 1, maxLength: 128 },
    boardId,
    boardIds: {
      type: 'array',
      maxItems: 20,
      items: boardId,
      description: '可选多画板 ID 列表，按 board:<id> 展开为多个光标目标。',
    },
    targets: {
      type: 'array',
      maxItems: 20,
      maxDepth: 5,
      maxProperties: 16,
      maxBytes: 65536,
      maxStringLength: 2048,
      description: '可选多目标列表，每项可包含 targetKey、boardId、sceneId、itemId、selector、anchor、x、y、route、action、label、ttlMs。',
      items: {
        type: 'object',
        additionalProperties: false,
        maxProperties: 16,
        maxDepth: 4,
        maxBytes: 8192,
        maxStringLength: 2048,
        properties: {
          targetKey: { type: 'string', minLength: 1, maxLength: 256 },
          boardId,
          sceneId: { type: 'string', minLength: 1, maxLength: 128 },
          itemId: { type: 'string', minLength: 1, maxLength: 2048 },
          selector: { type: 'string', minLength: 1, maxLength: 512 },
          route: { type: 'string', minLength: 1, maxLength: 256 },
          anchor: {
            type: 'object',
            additionalProperties: false,
            properties: {
              x: { type: 'number', minimum: 0, maximum: 1 },
              y: { type: 'number', minimum: 0, maximum: 1 },
            },
            required: ['x', 'y'],
          },
          x: number,
          y: number,
          action: enumeration('thinking', 'generating', 'editing', 'reviewing', 'queued', 'done', 'idle'),
          label,
          ttlMs: { type: 'integer', minimum: 1000, maximum: 600000 },
        },
      },
    },
    x: number,
    y: number,
    action: enumeration('thinking', 'generating', 'editing', 'reviewing', 'queued', 'done', 'idle'),
    ttlMs: { type: 'integer', minimum: 1000, maximum: 600000 },
    mergeTargets: boolean,
    removeBoardIds: {
      type: 'array',
      maxItems: 200,
      items: boardId,
      description: '可选要从当前会话活跃目标中剔除的画板 ID 列表。',
    },
    removeTargetKeys: {
      type: 'array',
      maxItems: 200,
      items: { type: 'string', minLength: 1, maxLength: 256 },
      description: '可选要从当前会话活跃目标中剔除的 targetKey 列表。',
    },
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
];

/** Dispatch status, guide, init, presence, and preview MCP tools. */
/**
 * @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx
 */
export async function handleStatusTool(toolName, args, ctx) {
  if (toolName === 'miyoo_guide') return ctx.loadGuideText();
  if (toolName === 'miyoo_set_presence') return ctx.enqueuePresence(() => ctx.report(args));
  if (toolName === 'miyoo_clear_presence') return ctx.enqueuePresence(() => ctx.report(args, true));
  if (toolName === 'miyoo_register_preview') {
    const data = await ctx.requestPreviews('/api/previews', { method: 'POST', body: args, timeoutMs: 3000 });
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
    const data = await ctx.requestPreviews('/api/previews/' + encodeURIComponent(args.previewId), {
      method: 'DELETE',
      timeoutMs: 2000,
    });
    return { ok: true, previewId: args.previewId, removed: Boolean(data.removed) };
  }
  if (toolName === 'miyoo_status') {
    await ctx.waitForPendingWrite();
    return getStatus({ project: ctx.project, origin: ctx.origin, profile: ctx.profile, miyooHomeDir: ctx.miyooHomeDir });
  }
  if (toolName === 'miyoo_init_project') {
    return ctx.runSerializedWrite(() => initProject({
      workspaceRoot: ctx.project,
      serverOrigin: ctx.origin.href,
      serverScript: ctx.serverScript,
      canvasDist: ctx.canvasDist,
      args,
      miyooHomeDir: ctx.miyooHomeDir,
    }));
  }
  throw new Error('未知工具：' + toolName);
}
