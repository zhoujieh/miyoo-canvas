// @ts-check
/**
 * 项目级原生 App 三层配置解析与多端体验虚拟运行态 ID 契约。
 * 纯 ESM、零 Node/DOM 依赖，浏览器与服务端共享。
 */

export const RUNNER_VIRTUAL_BOARD_ID = '__runner__';

const NATIVE_PLATFORM_LIST = Object.freeze(['ios', 'android', 'harmony']);
const NATIVE_PLATFORM_SET = new Set(NATIVE_PLATFORM_LIST);
const RUNNER_VIRTUAL_BOARD_ID_RE = /^__runner(?:_(?:ios|android|harmony|web|miniapp|tablet|pc))?__$/;

/** @param {unknown} platform @param {string} [fallback] */
function normalizePlatform(platform, fallback = '') {
  if (typeof platform === 'string') {
    const lower = platform.trim().toLowerCase();
    if (NATIVE_PLATFORM_SET.has(lower)) return lower;
    if (lower === 'harmonyos' || lower === 'ohos' || lower === 'arkui') return 'harmony';
  }
  return fallback;
}

/**
 * 判断 boardId 是否为多端体验独立运行态容器保留的虚拟身份。
 * @param {unknown} boardId
 */
export function isRunnerVirtualBoardId(boardId) {
  return typeof boardId === 'string' && RUNNER_VIRTUAL_BOARD_ID_RE.test(boardId);
}

/**
 * 生成多端体验容器对应的虚拟 boardId（原生端按平台隔离，Web 端复用 `__runner__`）。
 * @param {string} [platform]
 */
export function runnerVirtualBoardId(platform = '') {
  const normalized = normalizePlatform(platform, '');
  if (normalized) return `__runner_${normalized}__`;
  return RUNNER_VIRTUAL_BOARD_ID;
}

/** @param {unknown} value */
function nonEmptyTrimmedString(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed || '';
}

/** @param {string} scheme */
function deriveSchemePrefix(scheme) {
  const idx = scheme.indexOf('://');
  return idx > 0 ? scheme.slice(0, idx + 3) : '';
}

/** @param {unknown} raw */
function normalizeLaunchArgs(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim() && !/[\r\n\0]/.test(item)) {
      out.push(item.trim());
    }
  }
  return out;
}

/**
 * 三层解析项目原生 App 配置：
 * L1 `profile.nativeApps[platform]` > L2 `canvas.nativeApps[platform]` > L3 扫描 `canvas.scenes` 中 `kind === 'native-app'` 画板聚合提取。
 * 无任何有效配置时返回 `null`。
 * @param {{ profile?: any, canvas?: any, platform?: unknown }} [params]
 */
export function resolveProjectNativeApp({ profile = null, canvas = null, platform = '' } = {}) {
  const targetPlatform = normalizePlatform(platform, '');
  if (!targetPlatform) return null;

  const l1 = profile?.nativeApps && typeof profile.nativeApps === 'object'
    ? profile.nativeApps[targetPlatform] ?? null
    : null;
  const l2 = canvas?.nativeApps && typeof canvas.nativeApps === 'object'
    ? canvas.nativeApps[targetPlatform] ?? null
    : null;

  let l3BundleId = '';
  let l3AppId = '';
  let l3SchemePrefix = '';
  let l3EntryRoute = '';
  let l3EntryScheme = '';
  const scenes = Array.isArray(canvas?.scenes) ? canvas.scenes : [];
  for (const scene of scenes) {
    const src = scene?.source;
    if (!src || src.kind !== 'native-app') continue;
    if (normalizePlatform(src.platform, '') !== targetPlatform) continue;
    if (!l3BundleId) l3BundleId = nonEmptyTrimmedString(src.bundleId);
    if (!l3AppId) l3AppId = nonEmptyTrimmedString(src.appId);
    if (!l3EntryRoute) l3EntryRoute = nonEmptyTrimmedString(src.route);
    if (!l3EntryScheme) {
      l3EntryScheme = nonEmptyTrimmedString(src.scheme);
      if (l3EntryScheme && !l3SchemePrefix) l3SchemePrefix = deriveSchemePrefix(l3EntryScheme);
    }
  }

  const l1BundleId = nonEmptyTrimmedString(l1?.bundleId);
  const l1AppId = nonEmptyTrimmedString(l1?.appId);
  const l1SchemePrefix = nonEmptyTrimmedString(l1?.schemePrefix);
  const l2BundleId = nonEmptyTrimmedString(l2?.bundleId);
  const l2AppId = nonEmptyTrimmedString(l2?.appId);
  const l2SchemePrefix = nonEmptyTrimmedString(l2?.schemePrefix);
  const l2EntryRoute = nonEmptyTrimmedString(l2?.entryRoute);
  const l2EntryScheme = nonEmptyTrimmedString(l2?.entryScheme);

  // 标识组（bundleId / appId）按原子组回退：高优先级层只要声明任一标识，就整组采用该层，不被低优先级层反超混拼
  const hasL1Id = Boolean(l1BundleId || l1AppId);
  const hasL2Id = Boolean(l2BundleId || l2AppId);
  const bundleId = hasL1Id ? l1BundleId : (hasL2Id ? l2BundleId : l3BundleId);
  const appId = hasL1Id ? l1AppId : (hasL2Id ? l2AppId : l3AppId);

  // 启动入口组（entryRoute / entryScheme）按原子组回退：L2 只要声明任一入口，就不再混入 L3 画板的 scheme/route
  const hasL2Entry = Boolean(l2EntryRoute || l2EntryScheme);
  const entryRoute = hasL2Entry ? l2EntryRoute : l3EntryRoute;
  const entryScheme = hasL2Entry ? l2EntryScheme : l3EntryScheme;

  const schemePrefix = l1SchemePrefix
    || l2SchemePrefix
    || (hasL2Entry ? (l2EntryScheme ? deriveSchemePrefix(l2EntryScheme) : '') : (l3SchemePrefix || (entryScheme ? deriveSchemePrefix(entryScheme) : '')));
  const deviceId = nonEmptyTrimmedString(l1?.deviceId);
  const launchArgs = normalizeLaunchArgs(l1?.launchArgs);

  const hasL1 = Boolean(hasL1Id || l1SchemePrefix || deviceId || launchArgs.length > 0);
  const hasL2 = Boolean(hasL2Id || l2SchemePrefix || hasL2Entry);
  const hasL3 = Boolean(l3BundleId || l3AppId || l3SchemePrefix || l3EntryRoute || l3EntryScheme);

  if (!hasL1 && !hasL2 && !hasL3) return null;

  return {
    platform: targetPlatform,
    ...(bundleId ? { bundleId } : {}),
    ...(appId ? { appId } : {}),
    ...(schemePrefix ? { schemePrefix } : {}),
    ...(entryRoute ? { entryRoute } : {}),
    ...(entryScheme ? { entryScheme } : {}),
    ...(deviceId ? { deviceId } : {}),
    ...(launchArgs.length > 0 ? { launchArgs } : {}),
    sourceLayer: hasL1 ? 'profile' : (hasL2 ? 'canvas' : 'scenes'),
  };
}

/**
 * 列出项目所有可用的原生平台配置（按 ios / android / harmony 标准顺序）。
 * @param {{ profile?: any, canvas?: any }} [params]
 */
export function listProjectNativeApps({ profile = null, canvas = null } = {}) {
  /** @type {any[]} */
  const list = [];
  for (const platform of NATIVE_PLATFORM_LIST) {
    const resolved = resolveProjectNativeApp({ profile, canvas, platform });
    if (resolved) list.push(resolved);
  }
  return list;
}
