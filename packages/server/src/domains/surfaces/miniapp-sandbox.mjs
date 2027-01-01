// @ts-check
import { existsSync } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import { resolveBoardRuntimeContext } from '@miyoo/schema/container';
import {
  DEFAULT_LOGICAL_VIEWPORT_WIDTH,
  DEFAULT_MINIAPP_CAPSULE,
  DEFAULT_MINIAPP_DESIGN_WIDTH,
  convertSurfaceUnit,
  normalizeBoardSurface,
} from '@miyoo/schema/surface-model';
import { detectCapsuleCollisions } from '@miyoo/schema/ui-node-tree';
import { miyooHome, within } from '../kernel/project-location.mjs';
import { parseMiniappProjectConfigs } from './surface-capture-parsers.mjs';

export { DEFAULT_MINIAPP_CAPSULE, DEFAULT_MINIAPP_DESIGN_WIDTH };

export const MINIAPP_RUNTIME_PACKAGE = '@open-wxa/wxa-runner-core';
export const MINIAPP_RUNTIME_VERSION = '0.12.3';
export const MINIAPP_LOCAL_SERVICE_ID = 'miniapp-local';
export const MINIAPP_RUNTIME_MARKER = '.miyoo-runtime.json';
export const NO_LOGIN_SETUP_FILENAME = 'no-login-setup.mjs';

const RUNTIME_DIR_NAME = 'miniapp-runtime';
const UNSAFE_CHARS_RE = /[\s\p{Cc}\\]/u;

/** @param {unknown} raw */
function normalizeEntryPage(raw) {
  const cleaned = String(raw ?? '').trim().replaceAll('\\', '/').replace(/^\/+/, '')
    .replace(/\.(?:html|wxml|json|js|ts|axml|swan|ttml)$/i, '');
  if (!cleaned) return '';
  if (UNSAFE_CHARS_RE.test(cleaned)) throw new Error(`小程序页面路径包含非法字符：${raw}`);
  const segments = cleaned.split('/');
  if (segments.some(seg => !seg || seg === '.' || seg === '..')) throw new Error(`小程序页面路径不得包含越界段：${raw}`);
  return segments.join('/');
}

/**
 * 构造 `@open-wxa/wxa-runner-core@0.12.3` 页面直达路径（实测 `host.js` 读取 `location.search` 的 `path` 参数）。
 */
/**
 * @param {string} [entryPath]
 * @param {Record<string, any> | null} [query]
 */
export function buildMiniappBoardPath(entryPath, query = null) {
  const page = normalizeEntryPage(entryPath || 'pages/index/index') || 'pages/index/index';
  const parts = [`path=${page.split('/').map(encodeURIComponent).join('/')}`];
  if (query && typeof query === 'object' && !Array.isArray(query)) {
    for (const [key, value] of Object.entries(query)) {
      if (!key || key === 'path' || value === undefined || value === null) continue;
      parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
    }
  }
  return `/?${parts.join('&')}`;
}

/**
 * 解析独立缓存目录 `<miyooHome>/miniapp-runtime/<version>`。
 */
/** @param {{ miyooHomeDir?: string, runtimeDir?: string, version?: string }} [options] */
export function resolveMiniappRuntimePaths({ miyooHomeDir, runtimeDir, version = MINIAPP_RUNTIME_VERSION } = {}) {
  const safeVersion = String(version || MINIAPP_RUNTIME_VERSION).trim();
  if (!/^[0-9A-Za-z._-]+$/.test(safeVersion) || safeVersion.includes('..')) {
    throw new Error(`非法的运行时版本号：${safeVersion}`);
  }
  const baseHome = typeof miyooHomeDir === 'string' && miyooHomeDir.trim() ? path.resolve(miyooHomeDir.trim()) : miyooHome();
  const rootDir = runtimeDir ? path.resolve(runtimeDir) : path.join(baseHome, RUNTIME_DIR_NAME);
  const versionDir = path.join(rootDir, safeVersion);
  return {
    rootDir,
    versionDir,
    markerFile: path.join(versionDir, MINIAPP_RUNTIME_MARKER),
    packageJsonFile: path.join(versionDir, 'package.json'),
    setupFile: path.join(versionDir, NO_LOGIN_SETUP_FILENAME),
    entryFile: path.join(versionDir, 'node_modules', ...MINIAPP_RUNTIME_PACKAGE.split('/'), 'dist', 'index.mjs'),
    version: safeVersion,
  };
}

/**
 * 同步检查独立运行时缓存是否已安装且含受管标记文件（不触发网络安装）。
 */
export function isMiniappRuntimeInstalled(options = {}) {
  try {
    const paths = resolveMiniappRuntimePaths(options);
    return existsSync(paths.markerFile) && existsSync(paths.entryFile);
  } catch {
    return false;
  }
}

/**
 * @param {string} baseDir
 * @param {string} [miniappDir]
 */
export async function resolveSafeMiniappProjectRoot(baseDir, miniappDir) {
  if (!baseDir || typeof baseDir !== 'string') throw new Error('缺少项目目录 projectDir');
  const baseReal = await realpath(baseDir);
  if (!miniappDir || miniappDir === '.') return { projectPath: baseReal, relDir: '' };
  if (path.isAbsolute(miniappDir)) throw new Error('miniappDir 必须是项目内相对路径');
  const candidate = path.resolve(baseReal, miniappDir);
  if (candidate !== baseReal && !within(baseReal, candidate)) throw new Error('miniappDir 不得越出项目目录');
  const candReal = await realpath(candidate);
  if (candReal !== baseReal && !within(baseReal, candReal)) throw new Error('miniappDir 不得越出项目目录');
  return { projectPath: candReal, relDir: path.relative(baseReal, candReal).replaceAll('\\', '/') };
}

/** @param {string} filePath */
async function readJsonOptional(filePath) {
  try { return JSON.parse(await readFile(filePath, 'utf8')); } catch (error) {
    if (/** @type {NodeJS.ErrnoException} */ (error)?.code === 'ENOENT') return null;
    throw error;
  }
}

/**
 * 只读识别小程序工程结构（`project.config.json`、`miniprogramRoot`、`app.json` 主包与分包页面）。
 */
/** @param {{ projectDir?: string, codeRoot?: string, miniappDir?: string }} [options] */
export async function inspectMiniappProject({ projectDir = '', codeRoot, miniappDir } = {}) {
  const { projectPath, relDir } = await resolveSafeMiniappProjectRoot(codeRoot || projectDir, miniappDir);
  const projectConfig = await readJsonOptional(path.join(projectPath, 'project.config.json'));
  const rawRoot = typeof projectConfig?.miniprogramRoot === 'string' ? projectConfig.miniprogramRoot.trim().replace(/^\/+/, '') : '';
  const candidateAppRoot = rawRoot ? path.resolve(projectPath, rawRoot) : projectPath;
  const appRoot = (candidateAppRoot === projectPath || within(projectPath, candidateAppRoot)) ? candidateAppRoot : projectPath;
  const appConfig = await readJsonOptional(path.join(appRoot, 'app.json'));
  const parsed = parseMiniappProjectConfigs({ projectConfig, appConfig });
  const subPackages = [...(Array.isArray(appConfig?.subPackages) ? appConfig.subPackages : []), ...(Array.isArray(appConfig?.subpackages) ? appConfig.subpackages : [])]
    .filter(sub => sub && typeof sub === 'object')
    .map(sub => {
      const root = typeof sub.root === 'string' ? sub.root.replace(/^\/+|\/+$/g, '') : '';
      const pages = (Array.isArray(sub.pages) ? sub.pages : []).filter((/** @type {unknown} */ p) => typeof p === 'string' && p.trim())
        .map((/** @type {string} */ p) => (root ? `${root}/${String(p).replace(/^\/+/, '')}` : String(p).replace(/^\/+/, '')));
      return { root, ...(typeof sub.name === 'string' && sub.name ? { name: sub.name } : {}), ...(sub.independent === true ? { independent: true } : {}), pages };
    });
  return {
    hasConfig: Boolean(projectConfig || appConfig),
    projectPath,
    appRoot,
    relDir: relDir || '.',
    appId: parsed.appId,
    miniprogramRoot: parsed.miniprogramRoot,
    pages: parsed.pages,
    subPackages,
    entryPagePath: parsed.entryPath,
    title: parsed.title,
    statusBarColor: parsed.statusBarColor,
    tabBar: parsed.tabBar ?? null,
    pageStack: parsed.pageStack,
    boardPaths: Object.fromEntries(parsed.pages.map(page => [page, buildMiniappBoardPath(page)])),
  };
}

/**
 * @param {unknown} value
 * @param {number} fallback
 */ 
function positiveOr(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

/**
 * @param {any} board
 * @param {Record<string, any>} [options]
 */
function buildMiniAppViewport(board, options = {}) {
  const rawViewport = options.viewport ?? {};
  const boardDev = board?.device;
  const precomputedBoardDevice = options.device === undefined
    && boardDev && typeof boardDev === 'object'
    && Number.isFinite(boardDev.w) && Number.isFinite(boardDev.h)
    && Number.isFinite(boardDev.top) && Number.isFinite(boardDev.bottom)
    ? boardDev
    : options.device;
  const runtimeCtx = resolveBoardRuntimeContext({
    service: options.service ?? null,
    board,
    device: precomputedBoardDevice,
    isPc: options.isPc,
  });
  const surface = normalizeBoardSurface(board ?? {}, { viewport: runtimeCtx.viewport });
  const width = positiveOr(rawViewport.w ?? rawViewport.width ?? runtimeCtx.viewport.w, DEFAULT_LOGICAL_VIEWPORT_WIDTH);
  const height = positiveOr(rawViewport.h ?? rawViewport.height ?? runtimeCtx.viewport.h, 812);
  const designWidth = positiveOr(
    options.designWidth ?? rawViewport.designWidth ?? surface.designWidth,
    DEFAULT_MINIAPP_DESIGN_WIDTH,
  );
  const dpr = positiveOr(options.dpr ?? rawViewport.dpr ?? rawViewport.pixelRatio, 2);
  return { runtimeCtx, surface, width, height, designWidth, dpr };
}

/**
 * 构建小程序画板的 `750rpx`（或自定义设计稿宽度）双向换算配置。
 */
/**
 * @param {any} [board]
 * @param {Record<string, any>} [options]
 */
export function buildMiniAppUnitConfig(board = {}, options = {}) {
  const { width, height, designWidth, dpr } = buildMiniAppViewport(board, options);
  const viewport = { w: width, h: height, designWidth, dpr };
  return {
    unit: 'rpx',
    designWidth,
    viewportWidth: width,
    viewportHeight: height,
    dpr,
    rpxToPxRatio: width / designWidth,
    pxToRpxRatio: designWidth / width,
    rpxToPx: (/** @type {number} */ value) => convertSurfaceUnit(value, 'rpx', 'px', viewport),
    pxToRpx: (/** @type {number} */ value) => convertSurfaceUnit(value, 'px', 'rpx', viewport),
  };
}

/**
 * 构建小程序右上角 `87x32` 胶囊按钮安全区注入元数据（矩形坐标与 CSS 变量）。
 */
/**
 * @param {any} [board]
 * @param {Record<string, any>} [options]
 */
export function buildMiniAppCapsuleMeta(board = {}, options = {}) {
  const { runtimeCtx, width, height, designWidth } = buildMiniAppViewport(board, options);
  const capsule = runtimeCtx.capsuleSafeArea ?? (board?.source?.capsuleSafeArea?.enabled === false
    ? null
    : {
        enabled: true,
        width: DEFAULT_MINIAPP_CAPSULE.width,
        height: DEFAULT_MINIAPP_CAPSULE.height,
        top: runtimeCtx.safeArea.top > 0 ? Math.round((runtimeCtx.safeArea.top + 4) * 100) / 100 : DEFAULT_MINIAPP_CAPSULE.top,
        right: DEFAULT_MINIAPP_CAPSULE.right,
        rect: {
          x: Math.max(0, width - DEFAULT_MINIAPP_CAPSULE.right - DEFAULT_MINIAPP_CAPSULE.width),
          y: runtimeCtx.safeArea.top > 0 ? Math.round((runtimeCtx.safeArea.top + 4) * 100) / 100 : DEFAULT_MINIAPP_CAPSULE.top,
          w: DEFAULT_MINIAPP_CAPSULE.width,
          h: DEFAULT_MINIAPP_CAPSULE.height,
          unit: 'px',
        },
      });

  if (!capsule || capsule.enabled === false) {
    return {
      enabled: false,
      width: 0,
      height: 0,
      top: 0,
      right: 0,
      rect: null,
      cssVars: Object.freeze({
        '--miyoo-capsule-width': '0px',
        '--miyoo-capsule-height': '0px',
        '--miyoo-capsule-top': '0px',
        '--miyoo-capsule-right': '0px',
      }),
      viewport: { w: width, h: height, designWidth },
    };
  }

  const rect = capsule.rect ?? {
    x: Math.max(0, width - capsule.right - capsule.width),
    y: capsule.top,
    w: capsule.width,
    h: capsule.height,
    unit: 'px',
  };
  return {
    enabled: true,
    width: capsule.width,
    height: capsule.height,
    top: capsule.top,
    right: capsule.right,
    rect: { ...rect, unit: 'px' },
    cssVars: Object.freeze({
      '--miyoo-capsule-width': `${capsule.width}px`,
      '--miyoo-capsule-height': `${capsule.height}px`,
      '--miyoo-capsule-top': `${capsule.top}px`,
      '--miyoo-capsule-right': `${capsule.right}px`,
    }),
    viewport: { w: width, h: height, designWidth },
  };
}

/**
 * 生成小程序沙箱容器运行所需环境变量与注入摘要（不包含任何宿主机凭据或绝对路径）。
 */
/**
 * @param {any} [board]
 * @param {Record<string, any>} [options]
 */
export function buildMiniAppSandboxEnv(board = {}, options = {}) {
  const { runtimeCtx, surface, width, height, designWidth, dpr } = buildMiniAppViewport(board, options);
  const capsule = buildMiniAppCapsuleMeta(board, options);
  const env = {
    MINIAPP_SANDBOX_SURFACE: 'miniapp',
    MINIAPP_SANDBOX_BOARD_ID: typeof board?.id === 'string' ? board.id : '',
    MINIAPP_SANDBOX_APP_ID: surface.appId ?? '',
    MINIAPP_SANDBOX_ENTRY_PATH: surface.entryPath ?? '/',
    MINIAPP_SANDBOX_DESIGN_WIDTH: String(designWidth),
    MINIAPP_SANDBOX_UNIT: 'rpx',
    MINIAPP_SANDBOX_VIEWPORT_W: String(width),
    MINIAPP_SANDBOX_VIEWPORT_H: String(height),
    MINIAPP_SANDBOX_DPR: String(dpr),
    MINIAPP_SANDBOX_PLATFORM: runtimeCtx.platform,
    MINIAPP_SANDBOX_SAFE_AREA_TOP: String(runtimeCtx.safeArea.top),
    MINIAPP_SANDBOX_SAFE_AREA_RIGHT: String(runtimeCtx.safeArea.right),
    MINIAPP_SANDBOX_SAFE_AREA_BOTTOM: String(runtimeCtx.safeArea.bottom),
    MINIAPP_SANDBOX_SAFE_AREA_LEFT: String(runtimeCtx.safeArea.left),
    MINIAPP_SANDBOX_CAPSULE_ENABLED: capsule.enabled ? '1' : '0',
    MINIAPP_SANDBOX_CAPSULE_WIDTH: String(capsule.width),
    MINIAPP_SANDBOX_CAPSULE_HEIGHT: String(capsule.height),
    MINIAPP_SANDBOX_CAPSULE_TOP: String(capsule.top),
    MINIAPP_SANDBOX_CAPSULE_RIGHT: String(capsule.right),
    MINIAPP_SANDBOX_NAVIGATION_STYLE: surface.pageStack?.navigationStyle ?? 'default',
    MINIAPP_SANDBOX_PAGE_STACK_MAX_DEPTH: String(surface.pageStack?.maxDepth ?? 10),
  };
  return {
    env,
    unit: buildMiniAppUnitConfig(board, { ...options, viewport: { w: width, h: height, designWidth, dpr } }),
    capsule,
    safeArea: runtimeCtx.safeArea,
    pageStack: surface.pageStack,
  };
}

/**
 * 基于 `UiNodeTree` 检测小程序页面控件与右上角胶囊禁区的几何碰撞，输出结构化报告。
 */
/**
 * @param {any} [board]
 * @param {any} [uiTree]
 * @param {Record<string, any>} [options]
 */
export function analyzeMiniAppCapsuleCollisions(board = {}, uiTree = null, options = {}) {
  const capsule = buildMiniAppCapsuleMeta(board, options);
  if (!capsule.enabled || !capsule.rect || !uiTree) {
    return {
      ok: true,
      hasCollisions: false,
      capsuleRectPx: capsule.rect,
      count: 0,
      collisions: [],
    };
  }
  const collisions = detectCapsuleCollisions(uiTree, capsule.rect, {
    viewport: {
      ...capsule.viewport,
      ...(options.viewport ?? {}),
    },
    includeContainers: Boolean(options.includeContainers),
  });
  return {
    ok: collisions.length === 0,
    hasCollisions: collisions.length > 0,
    capsuleRectPx: capsule.rect,
    count: collisions.length,
    collisions,
  };
}
