export const devicePresets = {
  phone: { w: 390, h: 844, kind: 'phone', insets: [47, 34] },
  'phone-small': { w: 360, h: 640, kind: 'phone', insets: [20, 0] },
  tablet: { w: 768, h: 1024, kind: 'tablet', insets: [24, 0] },
  desktop: { w: 1440, h: 900, kind: 'pc' },
  'desktop-wide': { w: 1920, h: 1080, kind: 'pc' },
};

const radiusRatio = { phone: 0.075, tablet: 0.023, pc: 0.012, none: 0.02 };

export function deviceGeometry(scene, layout, defaults, devices) {
  function resolve(value) {
    if (typeof value === 'object' && value) return value;
    if (Object.hasOwn(devicePresets, value)) return devicePresets[value];
    if (Object.hasOwn(devices, value)) return devices[value];
  }
  const size = resolve(scene.device) ?? resolve(defaults?.device) ?? devicePresets.phone;
  const w = layout?.w ?? size.w;
  const h = layout?.h ?? size.h;
  const kind = size.kind ?? 'none';
  const safeArea = scene.context?.safeArea;
  const [defaultTop, defaultBottom] = size.insets ?? [0, 0];
  const top = safeArea?.top ?? defaultTop;
  const bottom = safeArea?.bottom ?? defaultBottom;
  const left = safeArea?.left ?? 0;
  const right = safeArea?.right ?? 0;
  const vertical = Math.min(1, Math.max(0, h - 1) / (top + bottom || 1));
  const horizontal = Math.min(1, Math.max(0, w - 1) / (left + right || 1));
  return {
    w, h, kind, radius: Math.min(w, h) * radiusRatio[kind],
    top: top * vertical, bottom: bottom * vertical,
    left: left * horizontal, right: right * horizontal,
    island: kind === 'phone' && defaultBottom > 0 && top >= 30,
  };
}
