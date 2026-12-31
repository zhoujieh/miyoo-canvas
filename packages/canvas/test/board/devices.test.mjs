import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { distCssDeclarations, distCssHasRule } from '../helpers/dist-css-contract.mjs';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  categoryForDevice,
  contrastTone,
  defaultDeviceForCategory,
  deviceCategoryLabels,
  deviceGeometry,
  devicePresets,
  deviceSelectorCategory,
  isCustomDevice,
  listedPresetsForCategory,
  parseStatusBarColor,
} from '../../src/board/devices.mjs';

test('[业务] 既有 5 个预设尺寸保持不变且所有 20 个预设均包含分类与安全区元数据', () => {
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
  assert.equal(devicePresets['iphone-duo-outer'].estimated, undefined);
  assert.equal(devicePresets['iphone-duo-unfolded'].estimated, undefined);
  assert.equal(devicePresets['iphone-duo-outer'].source, '旧原型画布取值');
  assert.equal(devicePresets['iphone-duo-unfolded'].source, '旧原型画布取值');
  assert.equal(devicePresets['iphone-duo-outer'].confidence, 'high');
  assert.equal(devicePresets['iphone-duo-unfolded'].confidence, 'high');
  assert.equal(devicePresets['iphone-duo-outer'].label, 'iPhone Duo 外屏');
  assert.equal(devicePresets['iphone-duo-unfolded'].label, 'iPhone Duo 内屏');
  assert.deepEqual(devicePresets['iphone-duo-outer'].insetsPortrait, [0, 84, 34, 0]);
  assert.deepEqual(devicePresets['iphone-duo-unfolded'].insetsPortrait, [0, 84, 34, 0]);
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

test('[业务] categoryForDevice 与 deviceGeometry 正确处理横竖屏、安全区、自定义覆写与 PC 不旋转', () => {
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
  assert.deepEqual([portrait.statusPosition, portrait.cameraCutout, portrait.orientationLocked], ['top', false, false]);
  assert.deepEqual([landscape.statusPosition, landscape.cameraCutout, landscape.orientationLocked], ['top', false, false]);
  assert.deepEqual([ipadLand.statusPosition, ipadLand.cameraCutout, ipadLand.orientationLocked], ['top', false, false]);
});

test('[业务] iPhone Duo 外屏与内屏几何、右侧状态栏、摄像头标记与横竖屏切换', () => {
  const outer = deviceGeometry({ device: 'iphone-duo-outer' });
  assert.deepEqual(
    [outer.w, outer.h, outer.top, outer.right, outer.bottom, outer.left, outer.statusPosition, outer.cameraCutout, outer.orientationLocked, outer.orientation],
    [466, 678, 0, 84, 34, 0, 'right', true, false, 'portrait'],
  );
  assert.equal(outer.radius, 46);
  assert.equal(deviceGeometry({ device: 'iphone-duo-unfolded' }).radius, 30);
  assert.equal(deviceGeometry({ device: 'iphone-se' }).radius, 20);
  assert.equal(deviceGeometry({ device: 'phone-small' }).radius, 20);
  assert.equal(deviceGeometry({ device: 'pixel-8' }).radius, 38);
  assert.equal(deviceGeometry({ device: 'galaxy-s24' }).radius, 36);
  assert.equal(deviceGeometry({ device: 'iphone-15-pro-max' }).radius, 55);
  assert.equal(deviceGeometry({ device: 'iphone-16-pro-max' }).radius, 55);
  assert.ok(deviceGeometry({ device: 'iphone-14' }).radius >= 50);

  const outerPortrait = deviceGeometry({ device: 'iphone-duo-outer', context: { orientation: 'portrait' } });
  assert.deepEqual(
    [outerPortrait.w, outerPortrait.h, outerPortrait.orientation],
    [466, 678, 'portrait'],
  );

  const outerLandscape = deviceGeometry({ device: 'iphone-duo-outer', context: { orientation: 'landscape' } });
  assert.deepEqual(
    [outerLandscape.w, outerLandscape.h, outerLandscape.top, outerLandscape.right, outerLandscape.bottom, outerLandscape.left, outerLandscape.statusPosition, outerLandscape.cameraCutout, outerLandscape.orientationLocked, outerLandscape.orientation],
    [678, 466, 0, 84, 34, 0, 'right', true, false, 'landscape'],
  );

  const unfolded = deviceGeometry({ device: 'iphone-duo-unfolded' });
  assert.deepEqual(
    [unfolded.w, unfolded.h, unfolded.top, unfolded.right, unfolded.bottom, unfolded.left, unfolded.statusPosition, unfolded.cameraCutout, unfolded.orientationLocked, unfolded.orientation],
    [951, 669, 0, 84, 34, 0, 'right', false, false, 'landscape'],
  );

  const unfoldedLandscape = deviceGeometry({ device: 'iphone-duo-unfolded', context: { orientation: 'landscape' } });
  assert.deepEqual(
    [unfoldedLandscape.w, unfoldedLandscape.h, unfoldedLandscape.orientation],
    [951, 669, 'landscape'],
  );

  const unfoldedPortrait = deviceGeometry({ device: 'iphone-duo-unfolded', context: { orientation: 'portrait' } });
  assert.deepEqual(
    [unfoldedPortrait.w, unfoldedPortrait.h, unfoldedPortrait.top, unfoldedPortrait.right, unfoldedPortrait.bottom, unfoldedPortrait.left, unfoldedPortrait.statusPosition, unfoldedPortrait.cameraCutout, unfoldedPortrait.orientationLocked, unfoldedPortrait.orientation],
    [669, 951, 0, 84, 34, 0, 'right', false, false, 'portrait'],
  );

  const shortOuter = deviceGeometry({ device: 'iphone-duo-outer' }, { h: 18 });
  assert.equal(shortOuter.top, 0);
  assert.equal(shortOuter.bottom, 17);
});

test('[业务] parseStatusBarColor 与 contrastTone 符合 WCAG 阈值判断', () => {
  assert.deepEqual(parseStatusBarColor('#fff'), { hex: '#ffffff', rgb: [255, 255, 255] });
  assert.deepEqual(parseStatusBarColor('#1C2026'), { hex: '#1c2026', rgb: [28, 32, 38] });
  assert.equal(parseStatusBarColor('red'), null);
  assert.equal(contrastTone([255, 255, 255]), 'dark');
  assert.equal(contrastTone([28, 32, 38]), 'light');
  assert.equal(contrastTone([245, 245, 245]), 'dark');
  assert.equal(contrastTone([15, 23, 42]), 'light');
});

test('[业务] deviceCategoryLabels 与 deviceSelectorCategory 正确识别 手机/平板/PC/自定义 与手动修改尺寸切换', () => {
  assert.equal(deviceCategoryLabels.mobile, '手机');
  assert.equal(isCustomDevice({ w: 500, h: 900 }), true);
  assert.equal(isCustomDevice('iphone-14'), false);
  assert.equal(isCustomDevice({ w: 390, h: 844, kind: 'phone' }), false);

  assert.equal(deviceSelectorCategory('iphone-14'), 'mobile');
  assert.equal(deviceSelectorCategory('ipad-air-11'), 'tablet');
  assert.equal(deviceSelectorCategory('desktop'), 'pc');
  assert.equal(deviceSelectorCategory({ w: 500, h: 900 }), 'custom');
  assert.equal(deviceSelectorCategory('iphone-14', {}, true), 'custom');
});

test('[业务] 未单独覆盖的画板跟随画布全局默认设备与方向，显式设置则独立保留，PC 不随全局方向旋转', () => {
  const defaults = { device: 'iphone-16-pro', orientation: 'landscape' };
  const inherited = deviceGeometry({ id: 'b1' }, null, defaults);
  assert.deepEqual([inherited.w, inherited.h, inherited.orientation], [874, 402, 'landscape']);

  // 单独设置设备后不再跟随全局默认设备与方向
  const customBoard = deviceGeometry({ id: 'b2', device: 'iphone-14' }, null, defaults);
  assert.deepEqual([customBoard.w, customBoard.h, customBoard.orientation], [390, 844, 'portrait']);

  // 单独设置方向也优先生效
  const customOrient = deviceGeometry({ id: 'b3', device: 'iphone-14', context: { orientation: 'landscape' } }, null, defaults);
  assert.deepEqual([customOrient.w, customOrient.h, customOrient.orientation], [844, 390, 'landscape']);

  // 全局默认设为 PC 时忽略横竖屏方向，保持锁定横向尺寸
  const pcInherited = deviceGeometry({ id: 'b4' }, null, { device: 'desktop', orientation: 'landscape' });
  assert.deepEqual([pcInherited.w, pcInherited.h, pcInherited.isPc, pcInherited.orientation], [1440, 900, true, 'portrait']);
});

test('[业务] DeviceSelector 分段保持单行、横竖屏按钮带填充背景且随横竖屏切换 MorphGlyph', async () => {
  const { DeviceSelector } = await loadBundledModule('src/board/device-selector.jsx', { shimReactDom: true, jsx: 'automatic' });

  const portraitMarkup = renderToStaticMarkup(React.createElement(DeviceSelector, {
    device: 'iphone-14',
    orientation: 'portrait',
    width: '390',
    height: '844',
    onCategory: () => {},
    onSelect: () => {},
    onOrientation: () => {},
    onWidthChange: () => {},
    onHeightChange: () => {},
  }));
  for (const label of ['手机', '平板', 'PC', '自定义']) {
    assert.ok(portraitMarkup.includes(`>${label}<`), `应渲染设备大类 ${label}`);
  }
  assert.match(portraitMarkup, /ui-board-orientation-btn[\s\S]*data-glyph="RectangleVertical"/);
  assert.equal(/RotateCcw/.test(portraitMarkup), false, '横竖屏按钮不得再使用 RotateCcw 图标');

  const landscapeMarkup = renderToStaticMarkup(React.createElement(DeviceSelector, {
    device: 'iphone-14',
    orientation: 'landscape',
    width: '844',
    height: '390',
    onCategory: () => {},
    onSelect: () => {},
    onOrientation: () => {},
    onWidthChange: () => {},
    onHeightChange: () => {},
  }));
  assert.match(landscapeMarkup, /ui-segmented--rounded/);
  assert.match(landscapeMarkup, /ui-board-orientation-btn[\s\S]*data-glyph="RectangleHorizontal"/);

  assert.equal(distCssDeclarations('.ui-segmented button[role="radio"]').get('white-space'), 'nowrap');
  assert.equal(distCssDeclarations('.ui-segmented').get('border-radius'), 'var(--control-radius, var(--radius-element, 8px))');
  assert.equal(distCssDeclarations('.ui-segmented>button[role=radio]').get('border-radius'), 'max(2px,calc(var(--control-radius, 8px) - var(--control-inset, 3px)))');
  assert.equal(distCssDeclarations('.ui-segment-thumb').get('border-radius'), 'max(2px,calc(var(--control-radius, 8px) - var(--control-inset, 3px)))');
  assert.equal(distCssDeclarations('.ui-board-properties').get('--control-radius'), 'var(--control-radius-compact, 6px)');
  assert.equal(distCssDeclarations('.ui-board-properties .ui-segmented button[role="radio"]').get('flex'), '1 0 auto');
  assert.equal(distCssDeclarations('.ui-board-properties .ui-board-orientation-btn').get('background-color'), 'var(--fill-control)');
  assert.equal(distCssDeclarations('.ui-board-properties .ui-board-orientation-btn').get('border-radius'), 'var(--control-radius)');
  assert.ok(distCssHasRule(/\.ui-segment-thumb\b/, /--segment-thumb-offset/));
});

test('deviceGeometry 支持显式圆角（含 0 呈现直角），未配置时沿用设备默认比例', () => {
  assert.equal(deviceGeometry({ device: 'iphone-14', radius: 0 }).radius, 0);
  assert.equal(deviceGeometry({ device: { w: 400, h: 600, radius: 0 } }).radius, 0);
  assert.equal(deviceGeometry({ device: 'iphone-14', radius: 12 }).radius, 12);
  assert.equal(deviceGeometry({ device: 'iphone-14' }, null, { radius: 0 }).radius, 0);
  assert.equal(deviceGeometry({ device: 'iphone-14', radius: 16 }, null, { radius: 0 }).radius, 16);
  assert.ok(deviceGeometry({ device: 'iphone-14' }).radius > 0);
});

test('画板与 Section 圆角下拉选项匹配阶梯并兼容非预设历史值，属性面板无保存/取消按钮与冗余提示', async () => {
  const { DeviceSelector, buildBoardRadiusOptions } = await loadBundledModule('src/board/device-selector.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { GroupProperties, buildSectionRadiusOptions } = await loadBundledModule('src/board/group-properties.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const { BoardProperties } = await loadBundledModule('src/board/board-properties.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });

  assert.deepEqual(
    buildBoardRadiusOptions(null).map(o => o.label),
    ['默认', '0px', '8px', '12px', '16px', '24px', '32px', '44px', '55px'],
  );
  assert.deepEqual(
    buildBoardRadiusOptions(20).map(o => o.label),
    ['默认', '0px', '8px', '12px', '16px', '20px', '24px', '32px', '44px', '55px'],
  );
  assert.deepEqual(
    buildSectionRadiusOptions(null).map(o => o.label),
    ['0px', '8px', '12px', '16px', '24px', '32px', '48px', '64px'],
  );
  assert.deepEqual(
    buildSectionRadiusOptions(40).map(o => o.label),
    ['0px', '8px', '12px', '16px', '24px', '32px', '40px', '48px', '64px'],
  );

  const selectorHtml = renderToStaticMarkup(React.createElement(DeviceSelector, {
    device: 'iphone-14',
    width: '390',
    height: '844',
    radius: null,
    onCategory: () => {},
    onSelect: () => {},
    onOrientation: () => {},
    onWidthChange: () => {},
    onHeightChange: () => {},
    onRadiusSelect: () => {},
  }));
  assert.match(selectorHtml, /aria-label="画板圆角"/);
  assert.doesNotMatch(selectorHtml, /<select\b/i, '严禁使用原生 <select>');
  assert.doesNotMatch(selectorHtml, /<input[^>]*aria-label="画板圆角"/, '画板圆角应为下拉选择而非文本框');

  const savedCss = globalThis.CSS;
  globalThis.CSS = { supports: () => true };
  let groupHtml = '';
  try {
    groupHtml = renderToStaticMarkup(React.createElement(GroupProperties, {
      id: 'sec-1',
      data: { canvas: { groups: [{ id: 'sec-1', title: '分组 A', radius: 40 }] } },
      history: { pending: false, updateGroup: async () => ({ ok: true }) },
    }));
  } finally {
    if (savedCss === undefined) delete globalThis.CSS;
    else globalThis.CSS = savedCss;
  }
  assert.match(groupHtml, /aria-label="分组圆角"/);
  assert.doesNotMatch(groupHtml, /<select\b/i);
  assert.doesNotMatch(groupHtml, /<input[^>]*aria-label="分组圆角"/);
  assert.doesNotMatch(groupHtml, />保存</);
  assert.doesNotMatch(groupHtml, />取消</);
  assert.doesNotMatch(groupHtml, /role="alert"/);

  const boardHtml = renderToStaticMarkup(React.createElement(BoardProperties, {
    id: 's1',
    data: {
      canvas: { scenes: [{ id: 's1', title: '首页', device: 'phone' }], defaults: {} },
      devices: {},
      etags: { canvas: 'e1' },
    },
    boards: new Map([['s1', { id: 's1', w: 390, h: 844, device: { orientation: 'portrait', isPc: false, orientationLocked: false } }]]),
    history: { pending: false, save: async () => ({ ok: true }), saveDefaults: async () => ({ ok: true }), report: () => {} },
  }));
  assert.match(boardHtml, /aria-label="画板圆角"/);
  assert.match(boardHtml, />画布全局</);
  assert.doesNotMatch(boardHtml, /data-testid="board-global-set-default"/);
  assert.doesNotMatch(boardHtml, /data-testid="board-global-scene-scope"/);
  assert.match(boardHtml, /data-testid="board-global-hide-device-notch"/);
  assert.doesNotMatch(boardHtml, /ui-board-default-actions|data-board-set-default|data-board-follow-default/);
  assert.doesNotMatch(boardHtml, />保存</);
  assert.doesNotMatch(boardHtml, />取消</);
  assert.doesNotMatch(boardHtml, /tab-diagnostic/);
  assert.doesNotMatch(boardHtml, /role="alert"/);
  assert.doesNotMatch(boardHtml, /文件已变化|圆角必须是/);

  const customBoardHtml = renderToStaticMarkup(React.createElement(BoardProperties, {
    id: 's2',
    data: {
      canvas: {
        groups: [{ id: 'g1', title: '详情流程', kind: 'flow' }],
        scenes: [{ id: 's2', title: '详情', parent: 'g1', device: 'tablet' }],
        defaults: { device: 'phone' },
      },
      devices: {},
      etags: { canvas: 'e2' },
    },
    boards: new Map([['s2', { id: 's2', w: 768, h: 1024, device: { orientation: 'portrait', isPc: false, orientationLocked: false } }]]),
    history: { pending: false, save: async () => ({ ok: true }), saveDefaults: async () => ({ ok: true }), report: () => {} },
  }));
  assert.match(customBoardHtml, /data-testid="board-global-scene-scope"/);
  assert.doesNotMatch(customBoardHtml, /data-testid="board-global-set-default"/);
  assert.match(customBoardHtml, /设为当前场景默认/);
  assert.doesNotMatch(customBoardHtml, /全局画布生效/);
  const customSwitchStart = customBoardHtml.indexOf('data-testid="board-global-scene-scope"');
  const customSwitchInputStart = customBoardHtml.indexOf('<input', customSwitchStart);
  const customSwitchInput = customBoardHtml.slice(customSwitchInputStart, customBoardHtml.indexOf('>', customSwitchInputStart) + 1);
  assert.doesNotMatch(customSwitchInput, /\bchecked=/);
  assert.doesNotMatch(customSwitchInput, /aria-disabled="true"/);

  const ungroupedCustomHtml = renderToStaticMarkup(React.createElement(BoardProperties, {
    id: 's3',
    data: {
      canvas: { scenes: [{ id: 's3', title: '独立', device: 'tablet' }], defaults: { device: 'phone' } },
      devices: {},
      etags: { canvas: 'e3' },
    },
    boards: new Map([['s3', { id: 's3', w: 768, h: 1024, device: { orientation: 'portrait', isPc: false, orientationLocked: false } }]]),
    history: { pending: false, save: async () => ({ ok: true }), saveDefaults: async () => ({ ok: true }), report: () => {} },
  }));
  assert.doesNotMatch(ungroupedCustomHtml, /data-testid="board-global-set-default"/);
  assert.doesNotMatch(ungroupedCustomHtml, /data-testid="board-global-scene-scope"/);
});
