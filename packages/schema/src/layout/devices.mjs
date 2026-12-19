/**
 * 设备预设与几何尺寸解析（画布前端与 MCP 共享唯一真相源）。
 *
 * 既有 5 个预设的键名与竖屏尺寸保持向后兼容（schema-v0 §3.3），不得改动。
 * 安全区格式：[top, right, bottom, left]（竖屏 insetsPortrait / 横屏 insetsLandscape）。
 */

export const devicePresets = {
  phone: {
    w: 390, h: 844, kind: 'phone', category: 'mobile', label: '手机', listed: false,
    insets: [47, 34], insetsPortrait: [47, 0, 34, 0], insetsLandscape: [0, 47, 21, 47],
    source: 'Apple HIG / iPhone 12-14 逻辑尺寸（历史兼容预设）', confidence: 'high',
  },
  'phone-small': {
    w: 360, h: 640, kind: 'phone', category: 'mobile', label: '小屏手机', listed: false,
    insets: [20, 0], insetsPortrait: [20, 0, 0, 0], insetsLandscape: [0, 0, 0, 0],
    source: '经典小屏移动设备（历史兼容预设）', confidence: 'medium',
  },
  tablet: {
    w: 768, h: 1024, kind: 'tablet', category: 'tablet', label: '平板', listed: false,
    insets: [24, 0], insetsPortrait: [24, 0, 0, 0], insetsLandscape: [24, 0, 0, 0],
    source: 'Apple HIG / 经典 9.7" iPad 逻辑尺寸（历史兼容预设）', confidence: 'high',
  },
  desktop: {
    w: 1440, h: 900, kind: 'pc', category: 'pc', label: '桌面', listed: true, defaultForCategory: true,
    insets: [0, 0], insetsPortrait: [0, 0, 0, 0], insetsLandscape: [0, 0, 0, 0],
    source: '常见桌面视口（历史兼容预设）', confidence: 'high',
  },
  'desktop-wide': {
    w: 1920, h: 1080, kind: 'pc', category: 'pc', label: '宽屏桌面', listed: true,
    insets: [0, 0], insetsPortrait: [0, 0, 0, 0], insetsLandscape: [0, 0, 0, 0],
    source: '1080p 宽屏桌面视口（历史兼容预设）', confidence: 'high',
  },
  'iphone-se': {
    w: 375, h: 667, kind: 'phone', category: 'mobile', label: 'iPhone SE', listed: true,
    insets: [20, 0], insetsPortrait: [20, 0, 0, 0], insetsLandscape: [0, 0, 0, 0],
    source: 'Apple HIG / Xcode Simulator iPhone SE (3rd gen)', confidence: 'high',
  },
  'iphone-13-mini': {
    w: 375, h: 812, kind: 'phone', category: 'mobile', label: 'iPhone 13 mini', listed: false,
    insets: [50, 34], insetsPortrait: [50, 0, 34, 0], insetsLandscape: [0, 50, 21, 50],
    source: 'Xcode Simulator / useyourloaf Safe Area Insets', confidence: 'high',
  },
  'iphone-14': {
    w: 390, h: 844, kind: 'phone', category: 'mobile', label: 'iPhone 14', listed: true, defaultForCategory: true,
    insets: [47, 34], insetsPortrait: [47, 0, 34, 0], insetsLandscape: [0, 47, 21, 47],
    source: 'Apple HIG / Xcode Simulator iPhone 14', confidence: 'high',
  },
  'iphone-15-pro': {
    w: 393, h: 852, kind: 'phone', category: 'mobile', label: 'iPhone 15 Pro', listed: false,
    insets: [59, 34], insetsPortrait: [59, 0, 34, 0], insetsLandscape: [0, 59, 21, 59],
    source: 'Apple HIG / Xcode Simulator / useyourloaf', confidence: 'high',
  },
  'iphone-15-pro-max': {
    w: 430, h: 932, kind: 'phone', category: 'mobile', label: 'iPhone 15 Pro Max', listed: false,
    insets: [59, 34], insetsPortrait: [59, 0, 34, 0], insetsLandscape: [0, 59, 21, 59],
    source: 'Apple HIG / Xcode Simulator / useyourloaf', confidence: 'high',
  },
  'iphone-16-pro': {
    w: 402, h: 874, kind: 'phone', category: 'mobile', label: 'iPhone 16 Pro', listed: true,
    insets: [62, 34], insetsPortrait: [62, 0, 34, 0], insetsLandscape: [0, 62, 21, 62],
    source: 'Xcode 16 Simulator / 1440px / useyourloaf（实测顶栏 62pt）', confidence: 'high',
  },
  'iphone-16-pro-max': {
    w: 440, h: 956, kind: 'phone', category: 'mobile', label: 'iPhone 16 Pro Max', listed: true,
    insets: [62, 34], insetsPortrait: [62, 0, 34, 0], insetsLandscape: [0, 62, 21, 62],
    source: 'Xcode 16 Simulator / 1440px / useyourloaf（实测顶栏 62pt）', confidence: 'high',
  },
  'iphone-air': {
    w: 420, h: 912, kind: 'phone', category: 'mobile', label: 'iPhone Air', listed: true,
    insets: [68, 34], insetsPortrait: [68, 0, 34, 0], insetsLandscape: [20, 68, 29, 68],
    source: 'ios-resolution.com 逻辑分辨率 420×912；mobileviewers.org 安全区（推测）', confidence: 'medium', estimated: true,
  },
  'iphone-duo-outer': {
    w: 466, h: 678, kind: 'phone', category: 'mobile', label: 'iPhone Duo 外屏', listed: true,
    insets: [0, 34], insetsPortrait: [0, 84, 34, 0], insetsLandscape: [0, 84, 34, 0],
    statusPosition: 'right', cameraCutout: true,
    source: '旧原型画布取值', confidence: 'high',
  },
  'iphone-duo-unfolded': {
    w: 951, h: 669, kind: 'phone', category: 'mobile', label: 'iPhone Duo 内屏', listed: true,
    defaultOrientation: 'landscape',
    insets: [0, 34], insetsPortrait: [0, 84, 34, 0], insetsLandscape: [0, 84, 34, 0],
    statusPosition: 'right', cameraCutout: false,
    source: '旧原型画布取值', confidence: 'high',
  },
  'pixel-8': {
    w: 412, h: 915, kind: 'phone', category: 'mobile', label: 'Pixel 8', listed: true,
    insets: [24, 24], insetsPortrait: [24, 0, 24, 0], insetsLandscape: [24, 0, 24, 0],
    source: 'Blisk 分辨率 412×915；安全区为推测值', confidence: 'low', estimated: true,
  },
  'galaxy-s24': {
    w: 360, h: 780, kind: 'phone', category: 'mobile', label: 'Galaxy S24', listed: true,
    insets: [24, 24], insetsPortrait: [24, 0, 24, 0], insetsLandscape: [24, 0, 24, 0],
    source: 'Blisk 分辨率 360×780（3x）；安全区为推测值', confidence: 'low', estimated: true,
  },
  'ipad-mini': {
    w: 744, h: 1133, kind: 'tablet', category: 'tablet', label: 'iPad mini', listed: true,
    insets: [24, 20], insetsPortrait: [24, 0, 20, 0], insetsLandscape: [24, 0, 20, 0],
    source: 'Apple HIG / Xcode Simulator iPad mini (6th/7th gen)', confidence: 'high',
  },
  'ipad-air-11': {
    w: 820, h: 1180, kind: 'tablet', category: 'tablet', label: 'iPad Air 11"', listed: true, defaultForCategory: true,
    insets: [24, 20], insetsPortrait: [24, 0, 20, 0], insetsLandscape: [24, 0, 20, 0],
    source: 'Apple HIG / Xcode Simulator iPad Air 11"', confidence: 'high',
  },
  'ipad-pro-13': {
    w: 1032, h: 1376, kind: 'tablet', category: 'tablet', label: 'iPad Pro 13"', listed: true,
    insets: [24, 20], insetsPortrait: [24, 0, 20, 0], insetsLandscape: [24, 0, 20, 0],
    source: 'Apple HIG / Xcode Simulator iPad Pro 13"', confidence: 'high',
  },
};

export const deviceCategoryLabels = {
  mobile: '手机',
  tablet: '平板',
  pc: 'PC',
};

export function isCustomDevice(device) {
  return Boolean(device && typeof device === 'object' && !device.category && !device.kind);
}

export function isCustomDeviceBoard(scene, defaults = null) {
  const rawDevice = scene?.device !== undefined ? scene.device : defaults?.device;
  return isCustomDevice(rawDevice);
}

export function deviceSelectorCategory(device, customDevices = {}, hasDraftSize = false) {
  if (hasDraftSize || isCustomDevice(device)) return 'custom';
  return categoryForDevice(device, customDevices);
}

export function defaultDeviceForCategory(category) {
  const match = Object.entries(devicePresets).find(([, preset]) => preset.category === category && preset.defaultForCategory);
  return match?.[0] ?? (category === 'pc' ? 'desktop' : category === 'tablet' ? 'ipad-air-11' : 'iphone-14');
}

export function listedPresetsForCategory(category) {
  return Object.entries(devicePresets).filter(([, preset]) => preset.category === category && preset.listed !== false);
}

const radiusRatio = { phone: 0.075, tablet: 0.023, pc: 0.012, none: 0.02 };

export function categoryForDevice(device, customDevices = {}) {
  const resolve = value => {
    if (typeof value === 'object' && value) return value;
    if (Object.hasOwn(devicePresets, value)) return devicePresets[value];
    if (Object.hasOwn(customDevices, value)) return customDevices[value];
    return null;
  };
  const resolved = resolve(device);
  if (!resolved) return 'mobile';
  if (resolved.category) return resolved.category;
  if (resolved.kind === 'pc') return 'pc';
  if (resolved.kind === 'tablet') return 'tablet';
  if (resolved.kind === 'phone') return 'mobile';
  const short = Math.min(resolved.w ?? 0, resolved.h ?? 0);
  const long = Math.max(resolved.w ?? 0, resolved.h ?? 0);
  if (short >= 720 && long >= 1200 && (resolved.w ?? 0) > (resolved.h ?? 0)) return 'pc';
  if (short >= 600) return 'tablet';
  return 'mobile';
}

export function deviceGeometry(scene, layout, defaults, devices) {
  function resolve(value) {
    if (typeof value === 'object' && value) return value;
    if (Object.hasOwn(devicePresets, value)) return devicePresets[value];
    if (devices && Object.hasOwn(devices, value)) return devices[value];
  }
  const presetId = typeof scene?.device === 'string' ? scene.device
    : (typeof defaults?.device === 'string' && !scene?.device ? defaults.device : null);
  const isCustomSize = isCustomDeviceBoard(scene, defaults);
  const size = resolve(scene?.device) ?? resolve(defaults?.device) ?? devicePresets.phone;
  const kind = size.kind ?? 'none';
  const category = categoryForDevice(size, devices);
  const isPc = kind === 'pc' || category === 'pc';
  const orientationLocked = Boolean(isPc || size.orientationLocked);
  const defaultOrientation = size.defaultOrientation === 'landscape' ? 'landscape' : 'portrait';
  const inheritedOrientation = !scene?.device &&
    (defaults?.orientation === 'landscape' || defaults?.orientation === 'portrait')
    ? defaults.orientation
    : defaultOrientation;
  const requestedOrientation = scene?.context?.orientation === 'landscape' || scene?.context?.orientation === 'portrait'
    ? scene.context.orientation
    : inheritedOrientation;
  const orientation = orientationLocked ? defaultOrientation : requestedOrientation;
  const landscape = orientation === 'landscape';
  const rotated = orientation !== defaultOrientation;
  const baseW = rotated ? size.h : size.w;
  const baseH = rotated ? size.w : size.h;
  const w = layout?.w ?? baseW;
  const h = layout?.h ?? baseH;
  const safeArea = scene?.context?.safeArea;
  const portraitDefaults = size.insetsPortrait ?? [size.insets?.[0] ?? 0, 0, size.insets?.[1] ?? 0, 0];
  const landscapeDefaults = size.insetsLandscape ?? (kind === 'tablet'
    ? portraitDefaults
    : kind === 'phone'
      ? [0, portraitDefaults[0], portraitDefaults[2] > 0 ? Math.min(21, portraitDefaults[2]) : 0, portraitDefaults[0]]
      : [0, 0, 0, 0]);
  const [defaultTop, defaultRight, defaultBottom, defaultLeft] = landscape ? landscapeDefaults : portraitDefaults;
  const top = safeArea?.top ?? defaultTop;
  const right = safeArea?.right ?? defaultRight;
  const bottom = safeArea?.bottom ?? defaultBottom;
  const left = safeArea?.left ?? defaultLeft;
  const vertical = Math.min(1, Math.max(0, h - 1) / (top + bottom || 1));
  const horizontal = Math.min(1, Math.max(0, w - 1) / (left + right || 1));
  const statusPosition = size.statusPosition === 'right' ? 'right' : 'top';
  const explicitRadius = [scene?.radius, scene?.device?.radius, defaults?.radius, defaults?.device?.radius, size?.radius]
    .find(value => Number.isFinite(value) && value >= 0);
  return {
    w, h, kind, category, orientation, defaultOrientation, isPc,
    presetId,
    isCustomSize,
    label: size.label ?? presetId ?? `${w} × ${h}`,
    radius: explicitRadius ?? (Math.min(w, h) * radiusRatio[kind]),
    top: top * vertical, bottom: bottom * vertical,
    left: left * horizontal, right: right * horizontal,
    island: kind === 'phone' && orientation === 'portrait' && defaultBottom > 0 && top >= 30,
    statusPosition,
    cameraCutout: Boolean(size.cameraCutout),
    orientationLocked: Boolean(size.orientationLocked),
  };
}

/**
 * 合并画布全局默认与当前场景默认：当前场景默认优先于全局默认。
 * 若当前场景默认显式覆盖了设备但未指定方向，不沿用全局默认中针对另一设备的横竖屏设置。
 */
export function resolveEffectiveDefaults(canvasDefaults, sceneDefaults) {
  if (!sceneDefaults || typeof sceneDefaults !== 'object') return canvasDefaults ?? undefined;
  if (!canvasDefaults || typeof canvasDefaults !== 'object') return sceneDefaults;
  const merged = { ...canvasDefaults, ...sceneDefaults };
  if (Object.hasOwn(sceneDefaults, 'device') && !Object.hasOwn(sceneDefaults, 'orientation')) {
    delete merged.orientation;
  }
  return merged;
}

/**
 * 查找画板所属的顶层场景分组（跳过 page 与 section 容器）。
 */
export function resolveBoardSceneGroup(board, canvas) {
  if (!board?.parent || !canvas) return null;
  const pagesById = new Map((canvas.pages ?? []).map(item => [item?.id, item]));
  const groupsById = new Map((canvas.groups ?? []).map(item => [item?.id, item]));
  const visited = new Set();
  let currentId = board.parent;
  while (currentId && !visited.has(currentId)) {
    visited.add(currentId);
    const page = pagesById.get(currentId);
    if (page) {
      currentId = page.parent;
      continue;
    }
    const group = groupsById.get(currentId);
    if (!group) return null;
    if (group.kind === 'section' || group.parent) {
      currentId = group.parent;
      continue;
    }
    return group;
  }
  return null;
}

/**
 * 解析单个画板生效的默认配置（优先级：当前场景默认 > 画布全局默认）。
 */
export function resolveBoardDefaults(board, canvas) {
  const sceneGroup = resolveBoardSceneGroup(board, canvas);
  return resolveEffectiveDefaults(canvas?.defaults, sceneGroup?.defaults);
}

/**
 * 解析画板的最终渲染宽高（与 deviceGeometry 保持唯一口径）。
 */
export function resolveBoardSize(board, canvas, profile) {
  const geometry = deviceGeometry(board ?? {}, undefined, resolveBoardDefaults(board, canvas), profile?.devices ?? {});
  return { w: geometry.w, h: geometry.h };
}
