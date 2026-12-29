// @ts-check
import {
  SAFE_AREA_MODES,
  isAppFullscreenActive,
  normalizeSafeAreaMode,
  resolveDeclaredSafeAreaMode,
  resolveEffectiveSafeAreaMode,
} from '@miyoo/schema/container';

/** @public */
export {
  SAFE_AREA_MODES,
  isAppFullscreenActive,
  normalizeSafeAreaMode,
  resolveDeclaredSafeAreaMode,
  resolveEffectiveSafeAreaMode,
};

export const SAFE_AREA_MODE_OPTIONS = Object.freeze([
  Object.freeze({ value: 'auto', label: '自动' }),
  Object.freeze({ value: 'inset', label: '避让状态栏' }),
  Object.freeze({ value: 'cover', label: '全屏沉浸' }),
]);

const ZERO_SAFE_AREA = Object.freeze({ top: 0, right: 0, bottom: 0, left: 0 });

/**
 * 计算 DeviceFrame 内容视口几何：
 * - 生效模式为 'inset' 且属于非 PC 的 Web/H5 画板时，将 `.device-content` 内缩在安全区内部（支持横竖屏与 iPhone Duo 右侧状态栏），
 *   并向页面下发全 0 安全区避免双重留白；
 * - 'cover'、PC、原生（native-app）与小程序（miniapp）画板保持全屏铺满，下发真实设备安全区。
 */
export function resolveDeviceContentLayout(/** @type {any} */ { device, effectiveSafeAreaMode, surfaceKind = 'web' } = {}) {
  const w = Number.isFinite(device?.w) ? device.w : 0;
  const h = Number.isFinite(device?.h) ? device.h : 0;
  const top = Number.isFinite(device?.top) && device.top > 0 ? device.top : 0;
  const right = Number.isFinite(device?.right) && device.right > 0 ? device.right : 0;
  const bottom = Number.isFinite(device?.bottom) && device.bottom > 0 ? device.bottom : 0;
  const left = Number.isFinite(device?.left) && device.left > 0 ? device.left : 0;
  const isPc = Boolean(device?.isPc);
  const eligible = !isPc && (!surfaceKind || surfaceKind === 'web');
  const isInset = eligible && effectiveSafeAreaMode === 'inset';
  if (!isInset) {
    return {
      isInset: false,
      insetTop: 0,
      insetRight: 0,
      insetBottom: 0,
      insetLeft: 0,
      contentW: w,
      contentH: h,
      effectiveSafeArea: isPc ? { ...ZERO_SAFE_AREA } : { top, right, bottom, left },
    };
  }
  return {
    isInset: true,
    insetTop: top,
    insetRight: right,
    insetBottom: bottom,
    insetLeft: left,
    contentW: Math.max(1, w - left - right),
    contentH: Math.max(1, h - top - bottom),
    effectiveSafeArea: { ...ZERO_SAFE_AREA },
  };
}
