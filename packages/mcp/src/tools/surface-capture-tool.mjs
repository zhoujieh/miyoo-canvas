// @ts-check
import { lstat, readdir, realpath, unlink } from 'node:fs/promises';
import path from 'node:path';
import { read } from '@miyoo/schema';
import { disposeQuietly, ignoreExpectedError } from '@miyoo/schema/errors';
import { logMcpStderr } from '../stderr-log.mjs';
import { within } from '@miyoo/server/project-location';
import {
  MINIAPP_LOCAL_SERVICE_ID,
  buildMiniappBoardPath,
  captureAndroidAdbSurface,
  captureHarmonyHdcSurface,
  captureIosSimulatorSurface,
  isMiniappRuntimeInstalled,
  normalizeSnapshotBasename,
  prepareMiniappSurface,
  probeSurfaceEnvironment,
} from '@miyoo/server/surface-capture';
import { handleBoardTool } from './boards.mjs';
import {
  agentId,
  boardId,
  enumeration,
  label,
  name,
  object,
  projectFiles,
  readOptionalProfile,
  title,
  tool,
} from './common.mjs';

/** @param {number} maxLength
 * @param {string} description */
const textSchema = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, description });

const ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;

/** @param {string} prefix
 * @param {string} rawRoute */
function slugifyBoardId(prefix, rawRoute) {
  const cleaned = String(rawRoute ?? 'page')
    .toLowerCase()
    .replace(/^\/+/, '')
    .replace(/\.(?:wxml|json|js|ts)$/i, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const candidate = `${prefix}-${cleaned || 'page'}`.slice(0, 63).replace(/-+$/g, '');
  return ID_PATTERN.test(candidate) ? candidate : `${prefix}-page`;
}

/** @param {unknown} value */
function validateProjectAssetPath(value) {
  if (typeof value !== 'string' || !value.trim()) return undefined;
  const trimmed = value.trim();
  if (/^https?:\/\//i.test(trimmed)) return trimmed;
  const normalized = trimmed.replaceAll('\\', '/');
  const parts = normalized.split('/').filter(p => p !== '.');
  if (parts[0] !== 'assets' || parts.length < 2 || parts.some(p => !p || p === '..')) {
    throw new Error('snapshotSrc 只允许项目 canvas/assets/ 下的相对路径或 http(s) URL');
  }
  return parts.join('/');
}

/** @param {any} file
 * @param {string} mode
 * @param {string | undefined} explicitParent
 * @param {string | undefined} explicitParentTitle */
async function resolveDefaultParent(file, mode, explicitParent, explicitParentTitle) {
  if (explicitParent) {
    return { parent: explicitParent, ...(explicitParentTitle ? { parentTitle: explicitParentTitle } : {}) };
  }
  try {
    const canvasFile = await file('canvas');
    const { data } = await read(canvasFile);
    const groups = Array.isArray(data?.groups) ? data.groups : [];
    const topScenes = groups.filter((/** @type {any} */ g) => g?.id && g.kind !== 'section' && g.nav !== false && !g.parent);
    const wantMiniapp = mode === 'miniapp';
    const matched = topScenes.find((/** @type {any} */ g) => {
      const text = `${g.id} ${g.title ?? ''}`.toLowerCase();
      return wantMiniapp ? /miniapp|wxa|小程序/.test(text) : /native|ios|android|harmony|app|原生/.test(text);
    }) ?? topScenes[0];
    if (matched) return { parent: matched.id };
  } catch { /* 新建默认场景 */ }
  return {
    parent: mode === 'miniapp' ? 'miniapp-surfaces' : 'native-surfaces',
    parentTitle: explicitParentTitle || (mode === 'miniapp' ? '小程序' : '原生客户端'),
  };
}

export const surfaceCaptureTools = [
  tool(
    'miyoo_capture_surface',
    '多端页面一键采集与上墙工具：支持探测本机 iOS 模拟器 / Android adb / HarmonyOS hdc 设备与小程序工程（mode="probe"），抓取真机/模拟器高清截图与控件树自动放进项目 canvas/assets/ 并写入画板，或自动读取小程序 project.config.json / app.json / .wxml 识别配置、挂载活页服务与检测右上角胶囊禁区碰撞。',
    {
      mode: enumeration('probe', 'ios-simulator', 'android-adb', 'harmony-hdc', 'miniapp'),
      boardId,
      title,
      parent: boardId,
      parentTitle: title,
      parentKind: enumeration('flow', 'state', 'free'),
      after: boardId,
      device: {
        anyOf: [
          { type: 'string', minLength: 1, maxLength: 40 },
          { type: 'object', maxDepth: 1, maxProperties: 4, maxBytes: 256, maxStringLength: 40 },
        ],
        description: '可选设备预设名或 {w,h,radius?}；原生采集默认按真机型号/像素自动匹配。',
      },
      theme: enumeration('light', 'dark'),
      deviceId: textSchema(128, '模拟器 UDID 或 adb/hdc 设备序列号。'),
      appId: textSchema(128, '可选应用 ID（如小程序 appid 或 Android 包名）。'),
      bundleId: textSchema(128, '可选 iOS Bundle ID。'),
      route: textSchema(512, '原生页面路由或 Activity 名称。'),
      scheme: textSchema(512, '可选原生 Deep Link / URL Scheme（用于在共享模拟器中直接切换目标页面）。'),
      launchArgs: {
        type: 'array',
        maxItems: 16,
        maxDepth: 2,
        maxBytes: 4096,
        maxStringLength: 256,
        items: { type: 'string', minLength: 1, maxLength: 256 },
        description: '可选原生模拟器启动参数数组。',
      },
      entryPath: textSchema(512, '小程序页面路径（如 pages/home/index）。'),
      miniappDir: textSchema(260, '小程序目录相对项目根目录的路径（禁止越界）。'),
      autoStartRuntime: {
        type: 'boolean',
        description: '可选：未显式传 url/service 时自动拉起零侵入本地小程序运行时并登记 miniapp-local 活页服务。',
      },
      service: textSchema(30, '小程序活页接入的已登记服务 ID（需与 path 同时传入）。'),
      path: textSchema(512, '小程序活页服务相对路径（以 / 开头）。'),
      url: textSchema(512, '小程序活页直连地址（http/https）。'),
      snapshotSrc: textSchema(512, '项目 canvas/assets/ 下已存在的截图相对路径或 http(s) URL。'),
      uiTree: {
        anyOf: [
          { type: 'object', additionalProperties: true, maxDepth: 8, maxProperties: 32, maxItems: 128, maxBytes: 65536, maxStringLength: 1024 },
          { type: 'string', minLength: 1, maxLength: 65536 },
        ],
        description: '可选控件树（标准 UiNodeTree JSON、Android XML、Harmony JSON 或 iOS AX JSON）。',
      },
      agentId,
      agentName: name,
      label,
    },
    ['mode'],
  ),
];

const MAX_AUTO_REFRESH_BOARDS = 4;
const NATIVE_PLATFORM_MODE = Object.freeze({
  ios: 'ios-simulator',
  android: 'android-adb',
  harmony: 'harmony-hdc',
});

/** @param {string} text */
function escapeRegExp(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** @param {string} canvasFile
 * @param {string} boardIdValue */
async function readExistingBoard(canvasFile, boardIdValue) {
  if (!canvasFile || !boardIdValue) return null;
  try {
    const { data } = await read(canvasFile);
    const scenes = Array.isArray(data?.scenes) ? data.scenes : [];
    return scenes.find((/** @type {any} */ scene) => scene?.id === boardIdValue) ?? null;
  } catch {
    return null;
  }
}

/** @param {any} canvasData */
function collectReferencedAssetPaths(canvasData) {
  const refs = new Set();
  for (const scene of Array.isArray(canvasData?.scenes) ? canvasData.scenes : []) {
    if (typeof scene?.source?.snapshotSrc === 'string') refs.add(scene.source.snapshotSrc.replaceAll('\\', '/'));
    if (typeof scene?.poster === 'string') refs.add(scene.poster.replaceAll('\\', '/'));
  }
  for (const el of Array.isArray(canvasData?.elements) ? canvasData.elements : []) {
    if (typeof el?.src === 'string') refs.add(el.src.replaceAll('\\', '/'));
  }
  return refs;
}

/** @param {{ projectRoot: string, canvasFile: string, boardId: string }} params */
async function cleanupOrphanedSnapshots({ projectRoot, canvasFile, boardId: targetBoardId }) {
  try {
    const canvasDir = path.join(projectRoot, 'canvas');
    const canvasStat = await ignoreExpectedError(() => lstat(canvasDir), ['ENOENT', 'ENOTDIR'], null);
    if (!canvasStat || !canvasStat.isDirectory() || canvasStat.isSymbolicLink()) return;
    const canvasReal = await realpath(canvasDir);
    const assetsDir = path.join(canvasReal, 'assets');
    const assetsStat = await ignoreExpectedError(() => lstat(assetsDir), ['ENOENT', 'ENOTDIR'], null);
    if (!assetsStat || !assetsStat.isDirectory() || assetsStat.isSymbolicLink()) return;
    const assetsReal = await realpath(assetsDir);
    if (!within(canvasReal, assetsReal)) return;

    const { data } = await read(canvasFile);
    const referenced = collectReferencedAssetPaths(data);
    const safeBase = normalizeSnapshotBasename(targetBoardId, 55);
    const hashFileRe = new RegExp(`^${escapeRegExp(safeBase)}-[0-9a-f]{8}\\.(?:png|jpe?g|webp)$`);
    const entries = await ignoreExpectedError(() => readdir(assetsReal, { withFileTypes: true }), ['ENOENT', 'ENOTDIR'], /** @type {import('node:fs').Dirent[]} */ ([]));
    for (const entry of entries) {
      if (!entry.isFile() || entry.isSymbolicLink() || !hashFileRe.test(entry.name)) continue;
      const relAsset = `assets/${entry.name}`;
      if (referenced.has(relAsset)) continue;
      const targetPath = path.join(assetsReal, entry.name);
      if (!within(assetsReal, targetPath)) continue;
      await disposeQuietly(() => unlink(targetPath), (err) => logMcpStderr('清理过期截图资源失败', err));
    }
  } catch { /* 清理失败不阻断采集主流程 */ }
}

/** @param {string} mode
 * @param {{ projectRoot: string, boardId: string, deviceId?: string, route?: string, bundleId?: string, appId?: string, scheme?: string, launchArgs?: any, uiTree?: any, contentHash?: boolean }} params */
async function captureNativeSurfaceByMode(mode, { projectRoot, boardId: targetBoardId, deviceId, route, bundleId, appId, scheme, launchArgs, uiTree, contentHash = true }) {
  if (mode === 'ios-simulator') {
    return captureIosSimulatorSurface({
      projectDir: projectRoot,
      boardId: targetBoardId,
      deviceId,
      route,
      bundleId: bundleId || appId,
      scheme,
      launchArgs,
      uiTree,
      contentHash,
    });
  }
  if (mode === 'android-adb') {
    return captureAndroidAdbSurface({
      projectDir: projectRoot,
      boardId: targetBoardId,
      deviceId,
      route,
      appId,
      scheme,
      launchArgs,
      uiTree,
      contentHash,
    });
  }
  if (mode === 'harmony-hdc') {
    return captureHarmonyHdcSurface({
      projectDir: projectRoot,
      boardId: targetBoardId,
      deviceId,
      route,
      appId,
      scheme,
      launchArgs,
      uiTree,
      contentHash,
    });
  }
  throw new Error('不支持的原生采集模式：' + mode);
}

const MINIAPP_SERVICE_RE = /(?:miniapp|wxa|weapp|mp|taro|uni|小程序)/i;

/** @param {Record<string, any>} args
 * @param {any} profile */
function resolveMiniappLiveBinding(args, profile) {
  const services = Array.isArray(profile?.services) ? profile.services : [];
  if (args.service && args.path) {
    return { service: args.service, path: args.path, url: undefined };
  }
  if (typeof args.url === 'string' && args.url.trim()) {
    try {
      const parsed = new URL(args.url.trim());
      const matched = services.find((/** @type {any} */ svc) => {
        try { return svc?.origin && new URL(svc.origin).origin === parsed.origin; } catch { return false; }
      });
      if (matched?.id) {
        return {
          service: matched.id,
          path: (parsed.pathname || '/') + parsed.search + parsed.hash,
          url: undefined,
        };
      }
    } catch { /* 保持直连 url */ }
    return { service: undefined, path: undefined, url: args.url.trim() };
  }
  const autoSvc = services.find((/** @type {any} */ svc) => svc?.id && (MINIAPP_SERVICE_RE.test(svc.id) || MINIAPP_SERVICE_RE.test(String(svc.label ?? ''))));
  if (autoSvc?.id) {
    const cleanEntry = String(args.entryPath || 'pages/index/index').trim().replace(/^\/+/, '').replace(/\.(?:wxml|json|js|ts)$/i, '');
    return {
      service: autoSvc.id,
      path: autoSvc.id === MINIAPP_LOCAL_SERVICE_ID ? buildMiniappBoardPath(cleanEntry) : `/${cleanEntry}`,
      url: undefined,
    };
  }
  return { service: args.service, path: args.path, url: args.url };
}

/**
 * 在修改单回执成功后，非阻塞地尝试重抓受影响的 `native-app` 画板（最多 4 块）。
 * 模拟器/真机不在线或抓取失败时静默跳过，绝不阻塞主流程。
 */
/** @param {{ projectRoot: string, appliedIds?: string[], ctx: import('../mcp-types.mjs').McpToolContext }} params */
export async function autoRefreshNativeBoardsForReport({ projectRoot, appliedIds = [], ctx }) {
  if (!projectRoot || !Array.isArray(appliedIds) || !appliedIds.length) return [];
  const appliedSet = new Set(appliedIds);
  const canvasFile = path.join(projectRoot, 'canvas', 'canvas.json');
  const changesFile = path.join(projectRoot, 'canvas', 'changes.json');

  let changesDoc;
  let canvasDoc;
  try {
    changesDoc = (await read(changesFile)).data;
    canvasDoc = (await read(canvasFile)).data;
  } catch {
    return [];
  }

  const scenesById = new Map(
    (Array.isArray(canvasDoc?.scenes) ? canvasDoc.scenes : [])
      .filter((/** @type {any} */ s) => s?.id)
      .map((/** @type {any} */ s) => [s.id, s]),
  );
  const candidateBoards = [];
  const seen = new Set();
  for (const item of Array.isArray(changesDoc?.items) ? changesDoc.items : []) {
    if (!appliedSet.has(item?.id)) continue;
    const sceneId = item?.sceneId;
    if (!sceneId || sceneId === ':overview' || seen.has(sceneId)) continue;
    const board = scenesById.get(sceneId);
    if (!board || board.source?.kind !== 'native-app') continue;
    seen.add(sceneId);
    candidateBoards.push(board);
    if (candidateBoards.length >= MAX_AUTO_REFRESH_BOARDS) break;
  }

  const results = [];
  for (const board of candidateBoards) {
    const platform = board.source?.platform;
    const mode = /** @type {Record<string, string>} */ (NATIVE_PLATFORM_MODE)[platform];
    if (!mode) {
      results.push({ boardId: board.id, refreshed: false, reason: 'unsupported_platform' });
      continue;
    }
    try {
      const captured = await captureNativeSurfaceByMode(mode, {
        projectRoot,
        boardId: board.id,
        deviceId: board.source?.liveAttach?.deviceId,
        route: board.source?.route,
        bundleId: board.source?.bundleId,
        appId: board.source?.appId,
        scheme: board.source?.scheme,
        launchArgs: board.source?.liveAttach?.launchArgs,
        contentHash: true,
      });
      const prevSrc = board.source?.snapshotSrc;
      const nextSrc = captured?.source?.snapshotSrc;
      if (prevSrc && nextSrc && prevSrc === nextSrc) {
        results.push({ boardId: board.id, platform, refreshed: false, reason: 'unchanged' });
        continue;
      }
      if (board.source?.liveAttach) {
        captured.source.liveAttach = { ...captured.source.liveAttach, ...board.source.liveAttach };
      }
      await handleBoardTool('miyoo_upsert_board', {
        boardId: board.id,
        ...(board.title !== undefined ? { title: board.title } : {}),
        ...(board.parent !== undefined ? { parent: board.parent } : {}),
        source: captured.source,
        device: board.device || captured.device,
        ...(board.theme !== undefined ? { theme: board.theme } : {}),
        ...(board.context !== undefined ? { context: board.context } : {}),
      }, ctx);
      await cleanupOrphanedSnapshots({ projectRoot, canvasFile, boardId: board.id });
      results.push({
        boardId: board.id,
        platform,
        refreshed: true,
        snapshotSrc: captured.source.snapshotSrc,
      });
    } catch (error) {
      results.push({
        boardId: board.id,
        platform,
        refreshed: false,
        reason: (error instanceof Error ? error.message : String(error ?? '')) || 'device_unavailable',
      });
    }
  }
  return results;
}

/** @param {string} toolName
 * @param {Record<string, any>} args
 * @param {import('../mcp-types.mjs').McpToolContext} ctx */
export async function handleSurfaceCaptureTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_capture_surface') throw new Error('未知工具：' + toolName);
  const file = await projectFiles(ctx.project);
  const canvasFile = await file('canvas');
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, ctx.profile, ctx.miyooHomeDir);
  const hasExplicitCodeRoot = Boolean(profileDir && typeof profile?.codeRoot === 'string' && profile.codeRoot.trim());
  const effectiveCodeRoot = hasExplicitCodeRoot && profileDir && profile ? path.resolve(profileDir, profile.codeRoot) : file.projectRoot;

  if (args.mode === 'probe') {
    const result = await probeSurfaceEnvironment({
      projectDir: file.projectRoot,
      codeRoot: effectiveCodeRoot,
      miniappDir: args.miniappDir,
    });
    return { ok: true, mode: 'probe', ...result };
  }

  /** @type {any} */
  let captured;
  const prefix = args.mode === 'ios-simulator' ? 'ios' : args.mode === 'android-adb' ? 'android' : args.mode === 'harmony-hdc' ? 'harmony' : 'mp';
  const targetBoardId = args.boardId || slugifyBoardId(prefix, args.entryPath || args.route || 'page');
  const isNativeMode = args.mode === 'ios-simulator' || args.mode === 'android-adb' || args.mode === 'harmony-hdc';
  const existingBoard = isNativeMode ? await readExistingBoard(canvasFile, targetBoardId) : null;

  if (isNativeMode) {
    captured = await captureNativeSurfaceByMode(args.mode, {
      projectRoot: file.projectRoot,
      boardId: targetBoardId,
      deviceId: args.deviceId,
      route: args.route,
      bundleId: args.bundleId,
      appId: args.appId,
      scheme: args.scheme,
      launchArgs: args.launchArgs,
      uiTree: args.uiTree,
      contentHash: true,
    });
    if (existingBoard?.source?.liveAttach?.deviceId && !args.deviceId) {
      captured.source.liveAttach = { ...existingBoard.source.liveAttach, ...captured.source.liveAttach };
    }
  } else if (args.mode === 'miniapp') {
    const liveBinding = resolveMiniappLiveBinding(args, profile);
    const hasExplicitLive = Boolean(liveBinding.url || (liveBinding.service && liveBinding.path));
    const shouldAutoStart = !hasExplicitLive && !args.snapshotSrc && (
      args.autoStartRuntime === true
      || (args.autoStartRuntime !== false && (Boolean(ctx.miniappRuntime) || isMiniappRuntimeInstalled({ miyooHomeDir: ctx.miyooHomeDir })))
    );
    captured = await prepareMiniappSurface({
      projectDir: file.projectRoot,
      codeRoot: effectiveCodeRoot,
      miniappDir: args.miniappDir,
      entryPath: args.entryPath,
      appId: args.appId,
      service: liveBinding.service,
      path: liveBinding.path,
      url: liveBinding.url,
      snapshotSrc: validateProjectAssetPath(args.snapshotSrc),
      uiTree: args.uiTree,
      device: args.device || 'iphone-15-pro',
      emitPackageDir: hasExplicitCodeRoot,
      autoStartRuntime: shouldAutoStart,
      autoInstallRuntime: args.autoStartRuntime === true,
      runtimeManager: ctx.miniappRuntime ?? null,
      profileDir: profileDir ?? null,
      miyooHomeDir: ctx.miyooHomeDir ?? null,
    });
  } else {
    throw new Error('不支持的采集模式：' + args.mode);
  }

  const parentArgs = await resolveDefaultParent(file, args.mode, args.parent, args.parentTitle);
  const upsertArgs = {
    boardId: targetBoardId,
    title: args.title || captured.title || args.entryPath || args.route || targetBoardId,
    ...parentArgs,
    ...(args.parentKind ? { parentKind: args.parentKind } : {}),
    ...(args.after ? { after: args.after } : {}),
    source: captured.source,
    device: args.device || captured.device,
    ...(args.theme ? { theme: args.theme } : {}),
    ...(captured.context ? { context: captured.context } : {}),
    'x-agent-status': 'ready',
    ...(args.agentId ? { agentId: args.agentId } : {}),
    ...(args.agentName ? { agentName: args.agentName } : {}),
    ...(args.label ? { label: args.label } : {}),
  };

  if (object(upsertArgs.source) && upsertArgs.source.kind === 'miniapp' && !upsertArgs.source.url && !upsertArgs.source.service && !upsertArgs.source.snapshotSrc) {
    // 仅带工程元数据/WXML 地标时仍可合法上墙供排版、连线与胶囊体检
  }

  const placed = await handleBoardTool('miyoo_upsert_board', upsertArgs, ctx);
  if (isNativeMode) {
    await cleanupOrphanedSnapshots({ projectRoot: file.projectRoot, canvasFile, boardId: targetBoardId });
  }
  return {
    ok: true,
    mode: args.mode,
    board: placed.board,
    ...(placed.position ? { position: placed.position } : {}),
    captureMeta: captured.captureMeta,
    ...(captured.capsuleCollisions ? { capsuleCollisions: captured.capsuleCollisions } : {}),
    ...(placed.warnings?.length ? { warnings: placed.warnings } : {}),
  };
}
