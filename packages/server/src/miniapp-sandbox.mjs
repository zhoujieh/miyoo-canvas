import { resolveBoardRuntimeContext } from '@miyoo/schema/container';
import {
  DEFAULT_LOGICAL_VIEWPORT_WIDTH,
  DEFAULT_MINIAPP_CAPSULE,
  DEFAULT_MINIAPP_DESIGN_WIDTH,
  convertSurfaceUnit,
  normalizeBoardSurface,
} from '@miyoo/schema/surface-model';
import { detectCapsuleCollisions } from '@miyoo/schema/ui-node-tree';

export { DEFAULT_MINIAPP_CAPSULE, DEFAULT_MINIAPP_DESIGN_WIDTH };

function positiveOr(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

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
    rpxToPx: value => convertSurfaceUnit(value, 'rpx', 'px', viewport),
    pxToRpx: value => convertSurfaceUnit(value, 'px', 'rpx', viewport),
  };
}

/**
 * 构建小程序右上角 `87x32` 胶囊按钮安全区注入元数据（矩形坐标与 CSS 变量）。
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
