import assert from 'node:assert/strict';
import { distCssDeclarations } from '../helpers/dist-css-contract.mjs';
import { test } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import * as lucide from 'lucide-react';
import { icons as lucideAllIcons } from 'lucide';
import { LUCIDE_ICON_NAME_SET } from '@miyoo/schema/layout';
import { iconNameSet } from '../../src/ui/icon-names.mjs';
import {
  buildFullSceneIconCatalog,
  filterSceneIcons,
  isValidSceneNavIcon,
  migrateCategoryIconKey,
  resolveCategoryNavIcon,
  SCENE_ICON_CATALOG,
  sceneNavGlyph,
  sceneNavIcons,
  updateCategoryIconMap,
} from '../../src/workspace/scene-nav-icons.mjs';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const configuredIcons = {
  daohang: 'Navigation', ren: 'User', duoren: 'Users', xiaochuanghuifu: 'PictureInPicture2',
  suo: 'LockKeyhole', fenxiangjiu: 'Share', zhuangxiu: 'PaintbrushVertical', renwu: 'ClipboardCheck',
  guidang: 'FolderOpen', mulu: 'List', lianjie: 'Link', shijian: 'Clock',
  biji: 'FileText', biaoqianfenzu: 'Tags', bijiheji: 'Layers', fabushangpin: 'ShoppingBag',
};

test('场景导航保留原有 16 个配置名称', () => {
  assert.deepEqual(sceneNavIcons, configuredIcons);
});
for (const [configured, icon] of Object.entries(configuredIcons)) {
  test('场景配置 icon-' + configured, () => {
    assert.ok(lucide[icon], icon);
    assert.equal(sceneNavGlyph('page', 'icon-' + configured), icon);
    assert.equal(sceneNavGlyph('page', configured), icon);
  });
}
test('默认类型图标区分流程、页面和分组', () => {
  for (const [kind, icon] of Object.entries({ flow: 'Workflow', page: 'FileText', section: 'Folder' })) {
    for (const config of [undefined, null, '', 123, 'icon-missing', 'icon-__proto__']) {
      assert.equal(sceneNavGlyph(kind, config), icon);
    }
  }
});

test('未显式配置图标时按场景语义自动匹配图标，显式配置仍优先', () => {
  const cases = [
    [{ id: 'shopping', title: '购物主流程' }, 'ShoppingBag'],
    [{ id: 'orders', title: '订单管理' }, 'ClipboardCheck'],
    [{ id: 'edge-cases', title: '异常与边界' }, 'Activity'],
    [{ id: 'containers', title: '容器与设备' }, 'Monitor'],
    [{ id: 'nav-stack', title: '导航与栈' }, 'Navigation'],
    [{ id: 'multi-preview', title: '连线与多预览' }, 'Link'],
    [{ id: 'auth', title: 'User Login' }, 'User'],
    [{ id: 'search', title: 'Search Catalog' }, 'Search'],
  ];
  for (const [scene, expected] of cases) {
    assert.ok(lucide[expected], expected);
    assert.equal(sceneNavGlyph('flow', undefined, scene), expected);
  }
  assert.equal(sceneNavGlyph('flow', 'icon-ren', { id: 'shopping', title: '购物主流程' }), 'User');
  assert.equal(sceneNavGlyph('flow', undefined, { id: 'unmatched-id', title: '未匹配名称' }), 'Workflow');
});

test('#156-5 精选场景图标库全部在 lucide 与 iconNameSet 中登记，且支持中英文搜索与白名单校验', () => {
  assert.ok(SCENE_ICON_CATALOG.length >= 50, '精选图标库应包含丰富常用图标');
  for (const entry of SCENE_ICON_CATALOG) {
    assert.ok(lucide[entry.name], `lucide 缺少图标：${entry.name}`);
    assert.equal(iconNameSet.has(entry.name), true, `icon-names.mjs 缺少图标：${entry.name}`);
    assert.equal(isValidSceneNavIcon(entry.name), true);
    assert.equal(sceneNavGlyph('flow', entry.name), entry.name);
  }
  assert.equal(isValidSceneNavIcon('icon-daohang'), true);
  assert.equal(isValidSceneNavIcon('daohang'), true);
  assert.equal(isValidSceneNavIcon('NotARealIcon'), false);
  assert.equal(isValidSceneNavIcon(''), false);

  // 中文关键词过滤
  for (const [kw, expectedName] of [
    ['购物', 'ShoppingBag'],
    ['订单', 'ClipboardCheck'],
    ['用户', 'User'],
    ['设置', 'Settings'],
    ['消息', 'MessagesSquare'],
    ['搜索', 'Search'],
    ['数据', 'BarChart3'],
    ['文档', 'FileText'],
  ]) {
    const hits = filterSceneIcons(kw);
    assert.ok(hits.some(item => item.name === expectedName), `搜索「${kw}」应命中 ${expectedName}`);
  }
  // 英文关键词过滤与空结果
  assert.ok(filterSceneIcons('cart').some(item => item.name === 'ShoppingCart'));
  assert.deepEqual(filterSceneIcons('不存在的图标关键词xyz'), []);
});

test('#156 全量 Lucide 图标名校验、精选置顶合并与中英文搜索', () => {
  const canonicalNames = Object.keys(lucide.icons ?? {}).sort();
  assert.ok(canonicalNames.length >= 1500, 'lucide-react 应包含 1500+ 全量规范图标');
  for (const name of canonicalNames) {
    assert.equal(isValidSceneNavIcon(name), true, `schema 应接受合法 Lucide 图标：${name}`);
    assert.equal(sceneNavGlyph('flow', name), name);
  }
  // 防漂移校验：前端选择器实际打包来源为 lucide.icons，须与 schema 白名单 100% 对齐
  const selectorIconNames = Object.keys(lucideAllIcons ?? {}).sort();
  assert.equal(LUCIDE_ICON_NAME_SET.size, selectorIconNames.length, 'schema 白名单数量应与 lucide.icons 完全一致');
  for (const name of selectorIconNames) {
    assert.equal(isValidSceneNavIcon(name), true, `schema 应接受 lucide.icons 全部图标：${name}`);
  }
  assert.equal(isValidSceneNavIcon('Album'), true);
  assert.equal(isValidSceneNavIcon('AlertCircle'), true);
  assert.equal(isValidSceneNavIcon('AlarmClock'), true);
  assert.equal(isValidSceneNavIcon('Anchor'), true);
  assert.equal(isValidSceneNavIcon('Icon'), false);
  assert.equal(isValidSceneNavIcon('LucideProvider'), false);
  assert.equal(isValidSceneNavIcon('NotARealIcon'), false);

  const merged = buildFullSceneIconCatalog(canonicalNames);
  assert.equal(merged.slice(0, SCENE_ICON_CATALOG.length).every((item, idx) => item.name === SCENE_ICON_CATALOG[idx].name), true, '常用中文图标应保持排在最前');
  assert.equal(new Set(merged.map(item => item.name)).size, merged.length, '合并图标库不应出现重复项');
  assert.ok(merged.length > 2000, '合并图标库应包含全量 Lucide 图标');
  assert.ok(filterSceneIcons('alarm clock', merged).some(item => item.name === 'AlarmClock'));
  assert.ok(filterSceneIcons('alarm-clock', merged).some(item => item.name === 'AlarmClock'));
  assert.ok(filterSceneIcons('购物', merged).some(item => item.name === 'ShoppingBag'));
});

test('#156-4 & #156-5 SceneIconPicker 渲染独立图标触发器，SceneEntry 仅在文本溢出时按需显示 Tooltip', async () => {
  const savedWindow = globalThis.window;
  const savedRaf = globalThis.requestAnimationFrame;
  const savedCancelRaf = globalThis.cancelAnimationFrame;
  globalThis.window = {
    document: { documentElement: { dataset: {} } },
    matchMedia: () => ({ matches: false, addEventListener() {}, removeEventListener() {} }),
  };
  globalThis.requestAnimationFrame = () => 0;
  globalThis.cancelAnimationFrame = () => {};
  try {
    const { SceneIconPicker } = await loadBundledModule('src/workspace/scene-icon-picker.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const html = renderToStaticMarkup(React.createElement(SceneIconPicker, {
      sceneId: 'orders',
      sceneTitle: '订单管理',
      currentIcon: 'ClipboardCheck',
      hasCustomIcon: true,
      onSelect: () => {},
    }));
    assert.ok(html.includes('data-testid="scene-icon-trigger-orders"'));
    assert.ok(html.includes('aria-label="更换「订单管理」图标"'));
    assert.ok(html.includes('data-glyph="ClipboardCheck"'));

    const slotDecls = distCssDeclarations('.scene-nav-icon-slot');
    assert.equal(slotDecls.get('position'), 'absolute');
    assert.equal(slotDecls.get('inset-inline-start'), '-3px');
    const triggerDecls = distCssDeclarations('.scene-nav-icon-trigger');
    assert.notEqual(triggerDecls.get('position'), 'absolute');
  } finally {
    globalThis.window = savedWindow;
    globalThis.requestAnimationFrame = savedRaf;
    globalThis.cancelAnimationFrame = savedCancelRaf;
  }
});

test('#244 一级分组自定义图标解析、白名单更新、恢复默认与重命名迁移', () => {
  assert.equal(resolveCategoryNavIcon(undefined), 'Folder');
  assert.equal(resolveCategoryNavIcon('NotARealIcon'), 'Folder');
  assert.equal(resolveCategoryNavIcon('ShoppingBag'), 'ShoppingBag');

  const added = updateCategoryIconMap({}, 'category:核心流程', 'Workflow');
  assert.deepEqual(added, { 'category:核心流程': 'Workflow' });
  const rejected = updateCategoryIconMap(added, 'category:核心流程', 'NotARealIcon');
  assert.deepEqual(rejected, { 'category:核心流程': 'Workflow' });

  const migrated = migrateCategoryIconKey(added, 'category:核心流程', '主链路');
  assert.deepEqual(migrated, { 'category:主链路': 'Workflow' });

  const reset = updateCategoryIconMap(migrated, 'category:主链路', null);
  assert.deepEqual(reset, {});
});
