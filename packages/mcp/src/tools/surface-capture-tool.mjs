import path from 'node:path';
import { read } from '@miyoo/schema';
import {
  captureAndroidAdbSurface,
  captureHarmonyHdcSurface,
  captureIosSimulatorSurface,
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

const textSchema = (maxLength, description) => ({ type: 'string', minLength: 1, maxLength, description });

const ID_PATTERN = /^[a-z][a-z0-9_-]{1,63}$/;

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

async function resolveDefaultParent(file, mode, explicitParent, explicitParentTitle) {
  if (explicitParent) {
    return { parent: explicitParent, ...(explicitParentTitle ? { parentTitle: explicitParentTitle } : {}) };
  }
  try {
    const canvasFile = await file('canvas');
    const { data } = await read(canvasFile);
    const groups = Array.isArray(data?.groups) ? data.groups : [];
    const topScenes = groups.filter(g => g?.id && g.kind !== 'section' && g.nav !== false && !g.parent);
    const wantMiniapp = mode === 'miniapp';
    const matched = topScenes.find(g => {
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
      entryPath: textSchema(512, '小程序页面路径（如 pages/home/index）。'),
      miniappDir: textSchema(260, '小程序目录相对项目根目录的路径（禁止越界）。'),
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

export async function handleSurfaceCaptureTool(toolName, args, ctx) {
  if (toolName !== 'miyoo_capture_surface') throw new Error('未知工具：' + toolName);
  const file = await projectFiles(ctx.project);
  const { profileDir, profile } = await readOptionalProfile(file.projectRoot, ctx.profile, ctx.miyooHomeDir);
  const hasExplicitCodeRoot = Boolean(profileDir && typeof profile?.codeRoot === 'string' && profile.codeRoot.trim());
  const effectiveCodeRoot = hasExplicitCodeRoot ? path.resolve(profileDir, profile.codeRoot) : file.projectRoot;

  if (args.mode === 'probe') {
    const result = await probeSurfaceEnvironment({
      projectDir: file.projectRoot,
      codeRoot: effectiveCodeRoot,
      miniappDir: args.miniappDir,
    });
    return { ok: true, mode: 'probe', ...result };
  }

  let captured;
  const prefix = args.mode === 'ios-simulator' ? 'ios' : args.mode === 'android-adb' ? 'android' : args.mode === 'harmony-hdc' ? 'harmony' : 'mp';
  const targetBoardId = args.boardId || slugifyBoardId(prefix, args.entryPath || args.route || 'page');

  if (args.mode === 'ios-simulator') {
    captured = await captureIosSimulatorSurface({
      projectDir: file.projectRoot,
      boardId: targetBoardId,
      deviceId: args.deviceId,
      route: args.route,
      bundleId: args.bundleId || args.appId,
      uiTree: args.uiTree,
    });
  } else if (args.mode === 'android-adb') {
    captured = await captureAndroidAdbSurface({
      projectDir: file.projectRoot,
      boardId: targetBoardId,
      deviceId: args.deviceId,
      route: args.route,
      appId: args.appId,
      uiTree: args.uiTree,
    });
  } else if (args.mode === 'harmony-hdc') {
    captured = await captureHarmonyHdcSurface({
      projectDir: file.projectRoot,
      boardId: targetBoardId,
      deviceId: args.deviceId,
      route: args.route,
      appId: args.appId,
      uiTree: args.uiTree,
    });
  } else if (args.mode === 'miniapp') {
    captured = await prepareMiniappSurface({
      projectDir: file.projectRoot,
      codeRoot: effectiveCodeRoot,
      miniappDir: args.miniappDir,
      entryPath: args.entryPath,
      appId: args.appId,
      service: args.service,
      path: args.path,
      url: args.url,
      snapshotSrc: validateProjectAssetPath(args.snapshotSrc),
      uiTree: args.uiTree,
      device: args.device || 'iphone-15-pro',
      emitPackageDir: hasExplicitCodeRoot,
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
