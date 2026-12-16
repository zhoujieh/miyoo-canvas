// 既有 5 个预设的键名与竖屏尺寸保持向后兼容（schema-v0 §3.3），不得改动。
// 安全区格式：[top, right, bottom, left]（竖屏 insetsPortrait / 横屏 insetsLandscape）。
// 来源与置信度说明：
// - Apple iPhone / iPad：核对 Apple HIG 与 Xcode Simulator 实测（useyourloaf Safe Area Insets / 1440px / screens.guide），置信度：高。
//   注：S3结果.md §五中 iPhone 16 Pro / Pro Max 竖屏 top 写作 59pt，经核对 iPhone 16 Pro / Pro Max 实测为 62pt；iPhone 13 mini 实测为 50pt。
// - Android（pixel-8、galaxy-s24）：逻辑分辨率取自 Blisk / Chrome Device / Samsung 默认 3x 视口；
//   状态栏与手势导航条安全区随系统手势模式、厂商 ROM 与挖孔位置变化，无浏览器固定常数，保留「推测」标注（置信度：低）。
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
    // 推测：逻辑尺寸 420×912（1260×2736 @3x），安全区采用第三方设备视图参考值，待 Xcode Simulator 实测校准。
    source: 'ios-resolution.com 逻辑分辨率 420×912；mobileviewers.org 安全区（推测）', confidence: 'medium', estimated: true,
  },
  // 取值来自旧原型画布（/dist/workspace.js、/dist/workspace.css）：状态栏位于右侧 84px 竖列，底部 Home 指示条 34px；支持横竖屏切换，两种方向下均保留右侧状态栏、外屏摄像头标记与底部安全区。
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
    // 推测：Android 安全区随系统导航模式与状态栏设置变化，此处采用 24dp/24dp 估值。
    source: 'Blisk 分辨率 412×915；安全区为推测值', confidence: 'low', estimated: true,
  },
  'galaxy-s24': {
    w: 360, h: 780, kind: 'phone', category: 'mobile', label: 'Galaxy S24', listed: true,
    insets: [24, 24], insetsPortrait: [24, 0, 24, 0], insetsLandscape: [24, 0, 24, 0],
    // 推测：Android 安全区随 One UI 手势/按钮导航变化，此处采用 24dp/24dp 估值。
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
  const presetId = typeof scene.device === 'string' ? scene.device
    : (typeof defaults?.device === 'string' && !scene.device ? defaults.device : null);
  const size = resolve(scene.device) ?? resolve(defaults?.device) ?? devicePresets.phone;
  const kind = size.kind ?? 'none';
  const category = categoryForDevice(size, devices);
  const isPc = kind === 'pc' || category === 'pc';
  const orientationLocked = Boolean(isPc || size.orientationLocked);
  const defaultOrientation = size.defaultOrientation === 'landscape' ? 'landscape' : 'portrait';
  const inheritedOrientation = !scene.device &&
    (defaults?.orientation === 'landscape' || defaults?.orientation === 'portrait')
    ? defaults.orientation
    : defaultOrientation;
  const requestedOrientation = scene.context?.orientation === 'landscape' || scene.context?.orientation === 'portrait'
    ? scene.context.orientation
    : inheritedOrientation;
  const orientation = orientationLocked ? defaultOrientation : requestedOrientation;
  const landscape = orientation === 'landscape';
  const rotated = orientation !== defaultOrientation;
  const baseW = rotated ? size.h : size.w;
  const baseH = rotated ? size.w : size.h;
  const w = layout?.w ?? baseW;
  const h = layout?.h ?? baseH;
  const safeArea = scene.context?.safeArea;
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

export function parseStatusBarColor(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const short = /^#([0-9a-f]{3})$/i.exec(trimmed);
  if (short) {
    const [r, g, b] = short[1].split('').map(c => parseInt(c + c, 16));
    return { hex: '#' + short[1].split('').map(c => c + c).join('').toLowerCase(), rgb: [r, g, b] };
  }
  const full = /^#([0-9a-f]{6})$/i.exec(trimmed);
  if (!full) return null;
  const hex = full[1].toLowerCase();
  return {
    hex: '#' + hex,
    rgb: [parseInt(hex.slice(0, 2), 16), parseInt(hex.slice(2, 4), 16), parseInt(hex.slice(4, 6), 16)],
  };
}

export function contrastTone(rgb) {
  const lin = c => {
    const s = c / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  const lum = 0.2126 * lin(rgb[0]) + 0.7152 * lin(rgb[1]) + 0.0722 * lin(rgb[2]);
  const darkContrast = (Math.max(lum, 0.01419) + 0.05) / (Math.min(lum, 0.01419) + 0.05);
  const lightContrast = 1.05 / (lum + 0.05);
  return lightContrast > darkContrast ? 'light' : 'dark';
}
