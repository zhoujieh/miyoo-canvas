import assert from 'node:assert/strict';
import test from 'node:test';
import {
  categoryForDevice,
  contrastTone,
  defaultDeviceForCategory,
  deviceCategoryLabels,
  deviceGeometry,
  devicePresets,
  listedPresetsForCategory,
  parseStatusBarColor,
} from '../src/board/devices.mjs';

test('既有 5 个预设尺寸保持不变且所有 20 个预设均包含分类与安全区元数据', () => {
  assert.deepEqual([devicePresets.phone.w, devicePresets.phone.h], [390, 844]);
  assert.deepEqual([devicePresets['phone-small'].w, devicePresets['phone-small'].h], [360, 640]);
  assert.deepEqual([devicePresets.tablet.w, devicePresets.tablet.h], [768, 1024]);
  assert.deepEqual([devicePresets.desktop.w, devicePresets.desktop.h], [1440, 900]);
  assert.deepEqual([devicePresets['desktop-wide'].w, devicePresets['desktop-wide'].h], [1920, 1080]);

  for (const [id, preset] of Object.entries(devicePresets)) {
    assert.ok(['mobile', 'tablet', 'pc'].includes(preset.category), id);
    assert.ok(Object.hasOwn(deviceCategoryLabels, preset.category), id);
    assert.equal(typeof preset.label, 'string', id);
    assert.equal(preset.insetsPortrait.length, 4, id);
    assert.equal(preset.insetsLandscape.length, 4, id);
  }
  assert.equal(devicePresets['iphone-16-pro'].insetsPortrait[0], 62);
  assert.equal(devicePresets['iphone-air'].estimated, true);
  assert.equal(devicePresets['iphone-duo-outer'].estimated, true);
  assert.equal(devicePresets['iphone-duo-unfolded'].estimated, true);
  assert.deepEqual(devicePresets['iphone-duo-outer'].insetsPortrait, [24, 0, 0, 0]);
  assert.deepEqual(devicePresets['iphone-duo-unfolded'].insetsPortrait, [24, 0, 0, 0]);
  assert.equal(deviceGeometry({ device: 'iphone-duo-outer' }).island, false);
  assert.equal(deviceGeometry({ device: 'iphone-duo-unfolded' }).island, false);
  assert.equal(devicePresets['pixel-8'].estimated, true);
  assert.equal(devicePresets['galaxy-s24'].estimated, true);

  assert.equal(defaultDeviceForCategory('mobile'), 'iphone-14');
  assert.equal(defaultDeviceForCategory('tablet'), 'ipad-air-11');
  assert.equal(defaultDeviceForCategory('pc'), 'desktop');

  assert.deepEqual(listedPresetsForCategory('mobile').map(([id]) => id), [
    'iphone-se', 'iphone-14', 'iphone-16-pro', 'iphone-16-pro-max',
    'iphone-air', 'iphone-duo-outer', 'iphone-duo-unfolded', 'pixel-8', 'galaxy-s24',
  ]);
  assert.deepEqual(listedPresetsForCategory('tablet').map(([id]) => id), [
    'ipad-mini', 'ipad-air-11', 'ipad-pro-13',
  ]);
  assert.deepEqual(listedPresetsForCategory('pc').map(([id]) => id), [
    'desktop', 'desktop-wide',
  ]);
  for (const legacyId of ['phone', 'phone-small', 'tablet', 'iphone-13-mini', 'iphone-15-pro', 'iphone-15-pro-max']) {
    assert.equal(devicePresets[legacyId].listed, false, legacyId);
    assert.equal(categoryForDevice(legacyId) !== null, true, legacyId);
  }
});

test('categoryForDevice 与 deviceGeometry 正确处理横竖屏、安全区、自定义覆写与 PC 不旋转', () => {
  assert.equal(categoryForDevice('iphone-15-pro'), 'mobile');
  assert.equal(categoryForDevice('ipad-air-11'), 'tablet');
  assert.equal(categoryForDevice('desktop'), 'pc');
  assert.equal(categoryForDevice({ w: 720, h: 960 }), 'tablet');
  assert.equal(categoryForDevice({ w: 1366, h: 768 }), 'pc');

  const portrait = deviceGeometry({ device: 'iphone-15-pro' });
  assert.deepEqual([portrait.w, portrait.h, portrait.top, portrait.right, portrait.bottom, portrait.left, portrait.island],
    [393, 852, 59, 0, 34, 0, true]);

  const landscape = deviceGeometry({ device: 'iphone-15-pro', context: { orientation: 'landscape' } });
  assert.deepEqual([landscape.w, landscape.h, landscape.top, landscape.right, landscape.bottom, landscape.left, landscape.island],
    [852, 393, 0, 59, 21, 59, false]);

  const ipadLand = deviceGeometry({ device: 'ipad-mini', context: { orientation: 'landscape' } });
  assert.deepEqual([ipadLand.w, ipadLand.h, ipadLand.top, ipadLand.bottom, ipadLand.kind],
    [1133, 744, 24, 20, 'tablet']);

  const pc = deviceGeometry({ device: 'desktop', context: { orientation: 'landscape', safeArea: { top: 40 } } });
  assert.deepEqual([pc.w, pc.h, pc.isPc, pc.orientation, pc.top], [1440, 900, true, 'portrait', 40]);

  const customSafe = deviceGeometry({ device: 'iphone-14', context: { safeArea: { top: 20, bottom: 10 } } });
  assert.deepEqual([customSafe.top, customSafe.bottom], [20, 10]);
});

test('parseStatusBarColor 与 contrastTone 符合 WCAG 阈值判断', () => {
  assert.deepEqual(parseStatusBarColor('#fff'), { hex: '#ffffff', rgb: [255, 255, 255] });
  assert.deepEqual(parseStatusBarColor('#1C2026'), { hex: '#1c2026', rgb: [28, 32, 38] });
  assert.equal(parseStatusBarColor('red'), null);
  assert.equal(contrastTone([255, 255, 255]), 'dark');
  assert.equal(contrastTone([28, 32, 38]), 'light');
  assert.equal(contrastTone([245, 245, 245]), 'dark');
  assert.equal(contrastTone([15, 23, 42]), 'light');
});
