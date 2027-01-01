// @ts-check
import { devicePresets } from '@miyoo/schema/layout';
import { DEFAULT_MINIAPP_DESIGN_WIDTH, convertSurfaceUnit } from '@miyoo/schema/surface-model';
import { validateUiNodeTree } from '@miyoo/schema/ui-node-tree';

const MAX_UI_NODES = 500;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF_MARKERS = new Set([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]);

/** @param {unknown} value */
function round1(value) {
  return Math.round(Number(value) * 10) / 10;
}

/** @param {string} message @returns {never} */
function failFormat(message) {
  const error = Object.assign(new Error(message), { code: 'INVALID_IMAGE_FORMAT' });
  throw error;
}

/**
 * 纯 Buffer 魔数校验并读取 PNG / JPEG / WebP 像素宽高，拒绝伪造图片。
 * @param {Buffer} buffer
 */
export function readImageDimensions(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 16) {
    failFormat('截图文件为空或格式不支持（仅支持 PNG / JPEG / WebP）');
  }
  if (buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    if (buffer.length < 24 || buffer.toString('ascii', 12, 16) !== 'IHDR') {
      failFormat('PNG 文件头损坏');
    }
    const width = buffer.readUInt32BE(16);
    const height = buffer.readUInt32BE(20);
    if (!(width > 0 && height > 0)) failFormat('PNG 图片尺寸无效');
    return { format: 'png', ext: 'png', width, height };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 < buffer.length) {
      if (buffer[offset] !== 0xff) { offset += 1; continue; }
      while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
      if (offset >= buffer.length) break;
      const marker = buffer[offset++];
      if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (offset + 2 > buffer.length) break;
      const segmentLength = buffer.readUInt16BE(offset);
      if (segmentLength < 2 || offset + segmentLength > buffer.length) break;
      if (JPEG_SOF_MARKERS.has(marker) && segmentLength >= 7) {
        const height = buffer.readUInt16BE(offset + 3);
        const width = buffer.readUInt16BE(offset + 5);
        if (!(width > 0 && height > 0)) failFormat('JPEG 图片尺寸无效');
        return { format: 'jpeg', ext: 'jpg', width, height };
      }
      offset += segmentLength;
    }
    failFormat('未能解析 JPEG 图片尺寸');
  }
  if (buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP' && buffer.length >= 30) {
    const chunk = buffer.toString('ascii', 12, 16);
    if (chunk === 'VP8X') {
      const width = 1 + buffer.readUIntLE(24, 3);
      const height = 1 + buffer.readUIntLE(27, 3);
      if (width > 0 && height > 0) return { format: 'webp', ext: 'webp', width, height };
    } else if (chunk === 'VP8L' && buffer[20] === 0x2f) {
      const bits = buffer.readUInt32LE(21);
      const width = (bits & 0x3fff) + 1;
      const height = ((bits >> 14) & 0x3fff) + 1;
      if (width > 0 && height > 0) return { format: 'webp', ext: 'webp', width, height };
    } else if (chunk === 'VP8 ' && buffer[23] === 0x9d && buffer[24] === 0x01 && buffer[25] === 0x2a) {
      const width = buffer.readUInt16LE(26) & 0x3fff;
      const height = buffer.readUInt16LE(28) & 0x3fff;
      if (width > 0 && height > 0) return { format: 'webp', ext: 'webp', width, height };
    }
    failFormat('未能解析 WebP 图片尺寸');
  }
  failFormat('不支持的图片格式（仅支持 PNG / JPEG / WebP）');
}

/** @type {Array<[RegExp, string, number]>} */
const MODEL_PRESET_RULES = [
  [/iphone\s*16\s*pro\s*max/i, 'iphone-16-pro-max', 3],
  [/iphone\s*16\s*pro/i, 'iphone-16-pro', 3],
  [/iphone\s*15\s*pro\s*max/i, 'iphone-15-pro-max', 3],
  [/iphone\s*15\s*pro/i, 'iphone-15-pro', 3],
  [/iphone\s*14/i, 'iphone-14', 3],
  [/iphone\s*13\s*mini/i, 'iphone-13-mini', 3],
  [/iphone\s*se/i, 'iphone-se', 2],
  [/iphone\s*air/i, 'iphone-air', 3],
  [/pixel\s*8/i, 'pixel-8', 2.625],
  [/galaxy\s*s24|sm-s92/i, 'galaxy-s24', 3],
  [/ipad\s*pro\s*13/i, 'ipad-pro-13', 2],
  [/ipad\s*air/i, 'ipad-air-11', 2],
  [/ipad\s*mini/i, 'ipad-mini', 2],
];

/**
 * 根据机型名称、像素宽高和 DPI 自动匹配最贴近的 MiYoo 设备预设及 `dpr`。
 * @param {{ platform?: string, modelName?: string, pixelWidth?: number, pixelHeight?: number, densityDpi?: number }} [params]
 */
export function matchDevicePreset({ platform = 'ios', modelName = '', pixelWidth = 0, pixelHeight = 0, densityDpi = 0 } = {}) {
  const modelText = String(modelName ?? '');
  const presets = /** @type {Record<string, any>} */ (devicePresets);
  for (const [pattern, presetId, presetDpr] of MODEL_PRESET_RULES) {
    if (pattern.test(modelText) && presets[presetId]) {
      const p = presets[presetId];
      const dpr = densityDpi > 0 ? densityDpi / 160 : (pixelWidth > 0 ? round1(pixelWidth / p.w) : presetDpr);
      return { device: presetId, viewport: { w: p.w, h: p.h }, dpr: dpr > 0 ? dpr : presetDpr };
    }
  }
  const fallbackDpr = densityDpi > 0 ? densityDpi / 160 : (platform === 'ios' ? 3 : 2.75);
  if (pixelWidth > 0 && pixelHeight > 0) {
    /** @type {{ id: string, preset: any, dpr: number, diff: number } | null} */
    let best = null;
    for (const candidateDpr of densityDpi > 0 ? [fallbackDpr] : [3, 2.625, 2.75, 2]) {
      const lw = pixelWidth / candidateDpr;
      const lh = pixelHeight / candidateDpr;
      for (const [id, preset] of Object.entries(presets)) {
        if (preset.category === 'pc') continue;
        const diff = Math.abs(preset.w - lw) + Math.abs(preset.h - lh);
        if (!best || diff < best.diff) best = { id, preset, dpr: candidateDpr, diff };
      }
    }
    if (best && best.diff <= 48) {
      return { device: best.id, viewport: { w: best.preset.w, h: best.preset.h }, dpr: round1(best.dpr) };
    }
    const w = Math.max(240, Math.round(pixelWidth / fallbackDpr));
    const h = Math.max(320, Math.round(pixelHeight / fallbackDpr));
    return { device: { w, h, radius: 32 }, viewport: { w, h }, dpr: round1(fallbackDpr) };
  }
  const defId = platform === 'android' ? 'pixel-8' : 'iphone-15-pro';
  const defPreset = presets[defId];
  return { device: defId, viewport: { w: defPreset.w, h: defPreset.h }, dpr: round1(fallbackDpr) };
}

/** @param {unknown} [rawClass] @param {boolean} [clickable] */
function mapWidgetRole(rawClass = '', clickable = false) {
  const lower = String(rawClass).toLowerCase();
  if (/button|btn/.test(lower)) return 'button';
  if (/edittext|textinput|textfield|input|searchbar/.test(lower)) return 'input';
  if (/image|img|icon/.test(lower)) return 'image';
  if (/switch|checkbox|radio|toggle/.test(lower)) return 'switch';
  if (/recycler|listview|scroll|lazy|flatlist/.test(lower)) return 'list';
  if (/text|label|statictext/.test(lower)) return 'text';
  return clickable ? 'button' : 'view';
}

/** @param {unknown} value */
function decodeXmlAttr(value) {
  return String(value ?? '')
    .replaceAll('&quot;', '"')
    .replaceAll('&apos;', "'")
    .replaceAll('&lt;', '<')
    .replaceAll('&gt;', '>')
    .replaceAll('&amp;', '&');
}

/** @param {any} rawTree @param {string} label */
function finalizeTree(rawTree, label) {
  const validated = validateUiNodeTree(rawTree);
  if (!validated.valid || !validated.tree) {
    throw Object.assign(new Error(`${label} 校验失败：${validated.errors[0]?.message ?? '结构无效'}`), {
      code: 'UI_TREE_INVALID',
      errors: validated.errors,
    });
  }
  return {
    version: 1,
    surfaceKind: validated.tree.surfaceKind,
    ...(validated.tree.platform ? { platform: validated.tree.platform } : {}),
    unit: validated.tree.unit,
    ...(validated.tree.viewport ? { viewport: validated.tree.viewport } : {}),
    nodes: validated.tree.nodes.map(/** @param {any} item */ ({ hasChildren: _drop, order: _ord, depth: _dep, sourceRef, nativeLocator, parentId, testId, accessibilityId, ...node }) => ({
      ...node,
      ...(parentId ? { parentId } : {}),
      ...(testId ? { testId } : {}),
      ...(accessibilityId ? { accessibilityId } : {}),
      ...(sourceRef && typeof sourceRef === 'object' ? { sourceRef } : {}),
      ...(nativeLocator && typeof nativeLocator === 'object' ? { nativeLocator } : {}),
    })),
  };
}

/**
 * 线性解析 Android `uiautomator dump` XML 为 `dp` 单位 `UiNodeTree`（零外部 XML 依赖，防 XXE/ReDoS）。
 * @param {string} xmlText
 * @param {{ viewport?: { w: number, h: number }, dpr?: number }} [opts]
 */
export function parseAndroidUiAutomatorXml(xmlText, { viewport = { w: 412, h: 915 }, dpr = 2.625 } = {}) {
  const text = String(xmlText ?? '');
  if (!text.includes('<node')) {
    throw Object.assign(new Error('Android 控件树 XML 中未找到 <node> 元素'), { code: 'UI_TREE_INVALID' });
  }
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  /** @type {any[]} */
  const nodes = [];
  /** @type {string[]} */
  const stack = [];
  const tagRe = /<(\/?)node\b([^>]*?)(\/?)>/g;
  const attrRe = /([a-zA-Z0-9_:-]+)="([^"]*)"/g;
  let seq = 0;

  for (const match of text.matchAll(tagRe)) {
    const isClose = match[1] === '/';
    const selfClosing = match[3] === '/';
    if (isClose) { stack.pop(); continue; }
    if (nodes.length >= MAX_UI_NODES) break;
    /** @type {Record<string, string>} */
    const attrs = {};
    for (const a of match[2].matchAll(attrRe)) attrs[a[1]] = decodeXmlAttr(a[2]);
    const bm = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(attrs.bounds ?? '');
    const x1 = bm ? Number(bm[1]) : 0;
    const y1 = bm ? Number(bm[2]) : 0;
    const x2 = bm ? Number(bm[3]) : 0;
    const y2 = bm ? Number(bm[4]) : 0;
    const w = Math.max(0, x2 - x1);
    const h = Math.max(0, y2 - y1);
    const nodeId = `and-${seq++}`;
    const parentId = stack.length ? stack[stack.length - 1] : null;
    const clickable = attrs.clickable === 'true';
    const className = attrs.class || '';
    const resourceId = attrs['resource-id'] || null;
    const contentDesc = attrs['content-desc'] || null;
    if (w > 0 && h > 0) {
      nodes.push({
        nodeId,
        ...(parentId ? { parentId } : {}),
        role: mapWidgetRole(className, clickable),
        text: (attrs.text || contentDesc || '').slice(0, 200),
        ...(resourceId ? { testId: resourceId.slice(0, 128) } : {}),
        ...(contentDesc ? { accessibilityId: contentDesc.slice(0, 128) } : {}),
        bounds: { x: round1(x1 / safeDpr), y: round1(y1 / safeDpr), w: round1(w / safeDpr), h: round1(h / safeDpr) },
        unit: 'dp',
        visible: attrs.visible !== 'false',
        interactive: clickable,
        ...(resourceId || contentDesc || className ? {
          nativeLocator: {
            ...(resourceId ? { resourceId } : {}),
            ...(contentDesc ? { accessibilityId: contentDesc } : {}),
            ...(className ? { className } : {}),
          },
        } : {}),
      });
    }
    if (!selfClosing) stack.push(nodeId);
  }
  return finalizeTree({ surfaceKind: 'native-app', platform: 'android', unit: 'dp', viewport, nodes }, 'Android 控件树');
}

/**
 * 解析鸿蒙 `uitest dumpLayout` JSON 为 `vp` 单位 `UiNodeTree`。
 * @param {any} raw
 * @param {{ viewport?: { w: number, h: number }, dpr?: number }} [opts]
 */
export function parseHarmonyArkUiLayoutJson(raw, { viewport = { w: 390, h: 844 }, dpr = 3 } = {}) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const safeDpr = Number.isFinite(dpr) && dpr > 0 ? dpr : 1;
  /** @type {any[]} */
  const nodes = [];
  let seq = 0;

  /** @param {any} node @param {string | null} parentId */
  function walk(node, parentId) {
    if (!node || typeof node !== 'object' || nodes.length >= MAX_UI_NODES) return;
    const attrs = node.attributes ?? node;
    const bm = /^\[(-?\d+),(-?\d+)\]\[(-?\d+),(-?\d+)\]$/.exec(String(attrs.bounds ?? ''));
    const x1 = bm ? Number(bm[1]) : 0;
    const y1 = bm ? Number(bm[2]) : 0;
    const x2 = bm ? Number(bm[3]) : 0;
    const y2 = bm ? Number(bm[4]) : 0;
    const nodeId = `ohos-${seq++}`;
    const clickable = attrs.clickable === 'true' || attrs.clickable === true;
    const w = Math.max(0, x2 - x1);
    const h = Math.max(0, y2 - y1);
    const id = typeof attrs.id === 'string' && attrs.id ? attrs.id : null;
    if (w > 0 && h > 0) {
      nodes.push({
        nodeId,
        ...(parentId ? { parentId } : {}),
        role: mapWidgetRole(attrs.type ?? attrs.abilityName ?? '', clickable),
        text: String(attrs.text ?? attrs.description ?? '').slice(0, 200),
        ...(id ? { testId: id.slice(0, 128), accessibilityId: id.slice(0, 128) } : {}),
        bounds: { x: round1(x1 / safeDpr), y: round1(y1 / safeDpr), w: round1(w / safeDpr), h: round1(h / safeDpr) },
        unit: 'vp',
        visible: attrs.visible !== 'false' && attrs.visible !== false,
        interactive: clickable,
        nativeLocator: {
          ...(id ? { accessibilityId: id } : {}),
          ...(attrs.type ? { className: String(attrs.type) } : {}),
        },
      });
    }
    for (const child of Array.isArray(node.children) ? node.children : []) walk(child, w > 0 && h > 0 ? nodeId : parentId);
  }
  walk(data, null);
  return finalizeTree({ surfaceKind: 'native-app', platform: 'harmony', unit: 'vp', viewport, nodes }, '鸿蒙控件树');
}

/**
 * 解析 iOS `idb ui describe-all --json` 或无障碍 JSON 为 `pt` 单位 `UiNodeTree`。
 * @param {any} raw
 * @param {{ viewport?: { w: number, h: number } }} [opts]
 */
export function parseIosAccessibilityTree(raw, { viewport = { w: 393, h: 852 } } = {}) {
  const data = typeof raw === 'string' ? JSON.parse(raw) : raw;
  const list = Array.isArray(data) ? data : (Array.isArray(data?.elements) ? data.elements : [data]);
  /** @type {any[]} */
  const nodes = [];
  let seq = 0;

  /** @param {any} item @param {string | null} parentId */
  function walk(item, parentId) {
    if (!item || typeof item !== 'object' || nodes.length >= MAX_UI_NODES) return;
    const frame = item.frame ?? item.bounds ?? item.rect;
    const x = Number(frame?.x ?? 0);
    const y = Number(frame?.y ?? 0);
    const w = Number(frame?.w ?? frame?.width ?? 0);
    const h = Number(frame?.h ?? frame?.height ?? 0);
    const nodeId = `ios-${seq++}`;
    const roleRaw = item.role ?? item.type ?? '';
    const uniqueId = item.AXUniqueId ?? item.identifier ?? item.testId ?? null;
    const label = [item.AXLabel, item.AXValue, item.placeholder, item.label, item.title, item.text]
      .find(v => typeof v === 'string' && v.trim()) ?? '';
    const role = mapWidgetRole(roleRaw, roleRaw.toLowerCase().includes('button'));
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) {
      nodes.push({
        nodeId,
        ...(parentId ? { parentId } : {}),
        role,
        text: String(label ?? '').slice(0, 200),
        ...(uniqueId ? { testId: String(uniqueId).slice(0, 128), accessibilityId: String(uniqueId).slice(0, 128) } : {}),
        bounds: { x: round1(x), y: round1(y), w: round1(w), h: round1(h) },
        unit: 'pt',
        visible: item.visible !== false && item.enabled !== false,
        interactive: role === 'button' || role === 'input' || role === 'switch' || item.interactive === true,
        ...(uniqueId || roleRaw ? {
          nativeLocator: {
            ...(uniqueId ? { accessibilityId: String(uniqueId) } : {}),
            ...(roleRaw ? { className: String(roleRaw) } : {}),
          },
        } : {}),
      });
    }
    for (const child of Array.isArray(item.children) ? item.children : []) walk(child, w > 0 && h > 0 ? nodeId : parentId);
  }
  for (const root of list) walk(root, null);
  return finalizeTree({ surfaceKind: 'native-app', platform: 'ios', unit: 'pt', viewport, nodes }, 'iOS 控件树');
}

/**
 * 自动识别标准 `UiNodeTree` JSON、Android XML、鸿蒙 `uitest` JSON、iOS 无障碍 JSON 或节点数组。
 * @param {any} rawTextOrObject
 * @param {Record<string, any>} [options]
 * @returns {any}
 */
export function parseAutoUiTreeInput(rawTextOrObject, options = {}) {
  if (typeof rawTextOrObject === 'string') {
    const trimmed = rawTextOrObject.trim();
    if (!trimmed) return null;
    if (trimmed.startsWith('<')) return parseAndroidUiAutomatorXml(trimmed, options);
    return parseAutoUiTreeInput(JSON.parse(trimmed), options);
  }
  if (!rawTextOrObject || typeof rawTextOrObject !== 'object') return null;
  if (Array.isArray(rawTextOrObject)) {
    const first = rawTextOrObject[0];
    if (first && (first.frame || first.AXLabel !== undefined || first.AXUniqueId !== undefined)) {
      return parseIosAccessibilityTree(rawTextOrObject, options);
    }
    return finalizeTree({
      surfaceKind: options.surfaceKind ?? 'native-app',
      ...(options.platform ? { platform: options.platform } : {}),
      unit: options.unit ?? (options.surfaceKind === 'miniapp' ? 'rpx' : 'pt'),
      viewport: options.viewport,
      nodes: rawTextOrObject,
    }, '控件树');
  }
  if (Array.isArray(rawTextOrObject.nodes)) return finalizeTree(rawTextOrObject, 'UiNodeTree');
  if (rawTextOrObject.attributes?.bounds && Array.isArray(rawTextOrObject.children)) {
    return parseHarmonyArkUiLayoutJson(rawTextOrObject, options);
  }
  if (rawTextOrObject.frame || rawTextOrObject.AXLabel !== undefined || Array.isArray(rawTextOrObject.elements)) {
    return parseIosAccessibilityTree(rawTextOrObject, options);
  }
  return finalizeTree(rawTextOrObject, 'UiNodeTree');
}

/** @type {Array<[RegExp, string]>} */
const MINIAPP_TAB_ICONS = [
  [/首页|home|主页|推荐/i, 'Home'],
  [/分类|category|发现|grid|全部/i, 'LayoutGrid'],
  [/搜索|search|找/i, 'Search'],
  [/购物车|购物袋|cart|bag/i, 'ShoppingCart'],
  [/订单|order|清单/i, 'ListTodo'],
  [/消息|通知|message|chat/i, 'MessageSquare'],
  [/我的|个人|user|me|profile/i, 'User'],
  [/设置|setting/i, 'Settings'],
  [/收藏|喜欢|heart/i, 'Heart'],
  [/门店|店铺|store|shop/i, 'Store'],
];

/** @param {string} [text] */
function guessTabIcon(text = '') {
  for (const [pattern, icon] of MINIAPP_TAB_ICONS) {
    if (pattern.test(text)) return icon;
  }
  return 'LayoutGrid';
}

/** @param {unknown} [raw] */
function normalizeEntryPage(raw = '') {
  return String(raw).trim().replace(/^\/+/, '').replace(/\.(?:wxml|json|js|ts|axml|swan|ttml)$/i, '');
}

/**
 * 解析小程序 `project.config.json`、`app.json` 与目标页面 `.json` 配置。
 * @param {{ projectConfig?: any, appConfig?: any, pageConfig?: any, entryPath?: string }} [params]
 */
export function parseMiniappProjectConfigs({ projectConfig = null, appConfig = null, pageConfig = null, entryPath = '' } = {}) {
  /** @type {string[]} */
  const pages = [];
  for (const p of Array.isArray(appConfig?.pages) ? appConfig.pages : []) {
    if (typeof p === 'string' && p.trim()) pages.push(normalizeEntryPage(p));
  }
  for (const sub of [...(appConfig?.subPackages ?? []), ...(appConfig?.subpackages ?? [])]) {
    const root = typeof sub?.root === 'string' ? sub.root.replace(/^\/+|\/+$/g, '') : '';
    for (const p of Array.isArray(sub?.pages) ? sub.pages : []) {
      if (typeof p === 'string' && p.trim()) pages.push(normalizeEntryPage(root ? `${root}/${p}` : p));
    }
  }
  const uniquePages = [...new Set(pages)];
  const resolvedEntry = normalizeEntryPage(entryPath) || uniquePages[0] || 'pages/index/index';
  const appWindow = appConfig?.window && typeof appConfig.window === 'object' ? appConfig.window : {};
  const win = { ...appWindow, ...(pageConfig && typeof pageConfig === 'object' ? pageConfig : {}) };
  const navigationStyle = win.navigationStyle === 'custom' ? 'custom' : 'default';
  const titleText = typeof win.navigationBarTitleText === 'string' && win.navigationBarTitleText.trim()
    ? win.navigationBarTitleText.trim()
    : null;
  const statusBarColor = typeof win.navigationBarBackgroundColor === 'string' && /^#[0-9a-f]{3,6}$/i.test(win.navigationBarBackgroundColor)
    ? win.navigationBarBackgroundColor
    : null;

  let tabBar = null;
  const rawTabs = Array.isArray(appConfig?.tabBar?.list) ? appConfig.tabBar.list : [];
  if (rawTabs.length >= 2 && rawTabs.length <= 5) {
    const items = rawTabs.map(/** @param {any} item @param {number} idx */ (item, idx) => {
      const pagePath = normalizeEntryPage(item?.pagePath ?? '');
      const label = String(item?.text ?? `Tab ${idx + 1}`).trim() || `Tab ${idx + 1}`;
      return {
        id: `tab-${idx + 1}`,
        label,
        icon: guessTabIcon(label),
        ...(pagePath ? { path: '/' + pagePath } : {}),
      };
    });
    const activeItem = items.find(/** @param {any} item */ item => item.path === '/' + resolvedEntry);
    tabBar = { items, ...(activeItem ? { active: activeItem.id } : {}) };
  }

  return {
    appId: typeof projectConfig?.appid === 'string' && projectConfig.appid.trim() ? projectConfig.appid.trim() : null,
    miniprogramRoot: typeof projectConfig?.miniprogramRoot === 'string' && projectConfig.miniprogramRoot.trim()
      ? projectConfig.miniprogramRoot.trim().replace(/^\/+|\/+$/g, '')
      : null,
    pages: uniquePages,
    entryPath: resolvedEntry,
    title: titleText,
    statusBarColor,
    pageStack: {
      mode: 'stack',
      maxDepth: 10,
      ...(uniquePages.length ? { pages: uniquePages.slice(0, 32) } : {}),
      navigationStyle,
      ...(titleText ? { navigationBarTitleText: titleText } : {}),
    },
    ...(tabBar ? { tabBar } : {}),
  };
}

/**
 * 从 `.wxml` 源码提取核心交互/文本节点作为离线参考地标（含 `sourceRef` 行号，用于未提供真机几何树时的源码锚定）。
 * @param {string} wxmlText
 * @param {{ filePath?: string, designWidth?: number, viewport?: { w: number, h: number }, navigationStyle?: string }} [opts]
 */
export function extractWxmlLandmarks(wxmlText, { filePath = 'page.wxml', designWidth = DEFAULT_MINIAPP_DESIGN_WIDTH, viewport = { w: 375, h: 812 }, navigationStyle = 'default' } = {}) {
  const lines = String(wxmlText ?? '').split(/\r?\n/);
  const nodes = [];
  const startY = navigationStyle === 'custom' ? 48 : 96;
  const dw = Number.isFinite(designWidth) && designWidth > 0 ? designWidth : DEFAULT_MINIAPP_DESIGN_WIDTH;
  /** @param {number} px */
  const toRpx = px => round1(convertSurfaceUnit(px, 'px', 'rpx', { w: viewport.w, designWidth: dw }));
  const tagRe = /<(button|input|navigator|text|image|view)\b([^>]*)>([^<]*)/i;
  let seq = 0;

  for (let i = 0; i < lines.length && nodes.length < 40; i += 1) {
    const match = tagRe.exec(lines[i]);
    if (!match) continue;
    const tag = match[1].toLowerCase();
    const attrs = match[2] ?? '';
    const innerText = (match[3] ?? '').trim();
    const hasTap = /\b(?:bind|catch)(?::)?tap\s*=/.test(attrs);
    const idMatch = /\bid\s*=\s*["']([^"']+)["']/.exec(attrs);
    const clsMatch = /\bclass\s*=\s*["']([^"']+)["']/.exec(attrs);
    if (tag === 'view' && !hasTap && !idMatch) continue;
    const isInteractive = hasTap || tag === 'button' || tag === 'input' || tag === 'navigator';
    const yPx = startY + seq * 52;
    if (yPx + 40 > viewport.h) break;
    const id = idMatch?.[1] || `wxml-${seq + 1}`;
    nodes.push({
      nodeId: id.slice(0, 128),
      role: tag === 'navigator' ? 'button' : (tag === 'button' || tag === 'input' || tag === 'image' || tag === 'text' ? tag : 'view'),
      text: (innerText || clsMatch?.[1] || tag).slice(0, 120),
      bounds: { x: toRpx(16), y: toRpx(yPx), w: toRpx(Math.max(120, viewport.w - 32)), h: toRpx(40) },
      unit: 'rpx',
      visible: true,
      interactive: isInteractive,
      sourceRef: { file: filePath, line: i + 1 },
    });
    seq += 1;
  }
  return {
    version: 1,
    surfaceKind: 'miniapp',
    unit: 'rpx',
    designWidth: dw,
    viewport,
    nodes,
  };
}
