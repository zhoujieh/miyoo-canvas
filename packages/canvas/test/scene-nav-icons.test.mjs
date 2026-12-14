import assert from 'node:assert/strict';
import { test } from 'node:test';
import * as lucide from 'lucide-react';
import { sceneNavGlyph, sceneNavIcons } from '../src/workspace/scene-nav-icons.mjs';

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
