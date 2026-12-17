import { mkdir, writeFile } from 'node:fs/promises';
import { devicePresets } from '../../packages/canvas/src/board/devices.mjs';

// 演示商城：以一个电商 App 的不同场景组织画板。新增功能或场景时在此追加画板，再运行本脚本重建描述文件。
const schema = 'miyoo/0';
const web = path => ({ kind: 'url', service: 'demo-web', path });
const raw = path => ({ kind: 'url', service: 'demo-raw', path });

const groups = [
  { id: 'g-main-flow', title: '购物主流程', kind: 'flow' },
  { id: 'g-orders', title: '订单管理', kind: 'flow' },
  { id: 'g-edge', title: '异常与边界', kind: 'state' },
  { id: 'g-device', title: '容器与设备', kind: 'free' },
  { id: 'g-nav-stack', title: '导航与栈', kind: 'free' },
  { id: 'g-link-preview', title: '连线与多预览', kind: 'free' },
];

const tabBar = items => ({ active: 'home', items });
const tabHome = { id: 'home', label: '首页', icon: 'LayoutGrid', path: '/home.html' };
const tabBag = { id: 'bag', label: '购物袋', icon: 'ShoppingBag', path: '/cart.html' };
const tabOrders = { id: 'orders', label: '订单', icon: 'FileText', path: '/orders.html' };
const tabMe = { id: 'me', label: '我的', icon: 'User' };

const scene = (id, parent, title, path, { service, ...extra } = {}) => ({
  id, parent, title, status: 'ready', source: service === 'demo-raw' ? raw(path) : web(path), ...extra,
});

const scenes = [
  // 购物主流程
  scene('cart', 'g-main-flow', '购物车', '/cart.html'),
  scene('shipping', 'g-main-flow', '配送方式', '/shipping.html'),
  scene('confirm', 'g-main-flow', '确认订单', '/confirm.html'),
  scene('pay', 'g-main-flow', '选择支付', '/pay.html'),
  scene('submitted', 'g-main-flow', '订单提交', '/submitted.html'),
  scene('result', 'g-main-flow', '支付结果', '/result.html'),
  // 订单管理
  scene('orders', 'g-orders', '查看订单', '/orders.html'),
  scene('cancel', 'g-orders', '取消订单', '/cancel.html'),
  scene('order-detail', 'g-orders', '订单详情', '/order-detail.html'),
  scene('tracking', 'g-orders', '配送进度', '/tracking.html'),
  scene('invoice', 'g-orders', '电子发票', '/invoice.html'),
  // 异常与边界
  scene('pay-timeout', 'g-edge', '支付超时', '/pay-timeout.html'),
  scene('stock-change', 'g-edge', '库存变更', '/stock-change.html'),
  scene('addresses', 'g-edge', '常用地址', '/addresses.html'),
  scene('empty-state', 'g-edge', '空状态', '/empty.html'),
  scene('long-text', 'g-edge', '长文本', '/long-text.html'),
  // 容器与设备
  scene('dc-phone-portrait-notch', 'g-device', '手机竖屏（刘海 · 浅色 · 安全区改写开）', '/home.html',
    { device: 'iphone-14', theme: 'light', context: { orientation: 'portrait' } }),
  scene('dc-phone-landscape-island-dark', 'g-device', '手机横屏（灵动岛 · 深色 · 安全区改写关）', '/home.html',
    { service: 'demo-raw', device: 'iphone-16-pro', theme: 'dark', context: { orientation: 'landscape' } }),
  scene('dc-statusbar-override', 'g-device', '状态栏颜色覆盖', '/home.html',
    { device: 'iphone-16-pro', theme: 'light', context: { orientation: 'portrait', statusBarColor: '#123456' } }),
  scene('dc-tablet', 'g-device', '平板', '/home.html', { device: 'ipad-air-11', theme: 'light' }),
  scene('dc-pc', 'g-device', 'PC', '/home.html', { device: 'desktop', theme: 'light' }),
  scene('device-switch-demo', 'g-device', '设备切换', '/home.html', { device: 'iphone-14', theme: 'light' }),
  // 导航与栈
  scene('app-ios-stack', 'g-nav-stack', 'App iOS 栈', '/home.html', {
    device: 'iphone-14', theme: 'light',
    context: { host: 'app-ios', navigation: 'stack', statusBarColor: '#123456', tabBar: tabBar([tabHome, tabBag, tabOrders, tabMe]) },
  }),
  scene('app-android-stack', 'g-nav-stack', 'App Android 栈', '/home.html', {
    device: 'pixel-8', theme: 'light',
    context: { host: 'app-android', navigation: 'stack', tabBar: tabBar([tabHome, tabBag, tabMe]) },
  }),
  scene('app-single-control', 'g-nav-stack', '单页对照', '/home.html', {
    device: 'iphone-14', theme: 'light',
    context: { host: 'app-ios', navigation: 'single', tabBar: tabBar([tabHome, tabBag, tabMe]) },
  }),
  scene('app-inner-back', 'g-nav-stack', '层内返回', '/product.html?level=2', {
    device: 'iphone-14', theme: 'light',
    context: { host: 'app-ios', navigation: 'stack', tabBar: tabBar([tabHome, tabBag, tabOrders, tabMe]) },
  }),
  // 连线与多预览
  scene('anchor-source', 'g-link-preview', '锚点源 · 订单详情', '/order-detail.html', { device: 'iphone-14', theme: 'light' }),
  scene('anchor-target', 'g-link-preview', '锚点目标 · 配送进度', '/tracking.html', { device: 'iphone-14', theme: 'light' }),
  scene('preview-a', 'g-link-preview', '多预览 A', '/cart.html', { device: 'iphone-14', theme: 'light', 'x-preview': 'preview-a' }),
  scene('preview-b', 'g-link-preview', '多预览 B', '/cart.html', { device: 'iphone-14', theme: 'light', 'x-preview': 'preview-b' }),
];

const point = (x, y) => ({ point: { x, y } });
const transitions = [
  ['cart', 'shipping', '去结算', 'navigate', { selector: 'a[href="/shipping.html"]' }],
  ['shipping', 'confirm', '选择配送时段', 'navigate', { selector: 'a[href="/confirm.html"]' }],
  ['confirm', 'pay', '提交订单', 'navigate', { selector: 'a[href="/pay.html"]' }],
  ['pay', 'submitted', '确认支付', 'event', { selector: 'a[href="/submitted.html"]' }],
  ['submitted', 'result', '去支付', 'navigate', { selector: 'a[href="/result.html"]' }],
  ['submitted', 'orders', '查看订单', 'navigate', { selector: 'a[href="/orders.html"]' }],
  ['orders', 'cancel', '取消未支付订单', 'navigate', { selector: 'a[href="/cancel.html"]' }],
  ['orders', 'order-detail', '查看订单详情', 'navigate', { selector: 'a[href="/order-detail.html"]' }],
  ['orders', 'tracking', '查看物流', 'navigate', { selector: 'a[href="/tracking.html"]' }],
  ['order-detail', 'tracking', '查看物流详情', 'navigate', { selector: 'a[href="/tracking.html"]' }],
  ['order-detail', 'invoice', '申请电子发票', 'navigate', { selector: 'a[href="/invoice.html"]' }],
  ['cancel', 'orders', '返回订单列表', 'navigate', { selector: 'a.btn.danger[href="/orders.html"]' }],
  ['pay-timeout', 'stock-change', '重新校验库存', 'state', { selector: 'a[href="/pay.html"]' }],
  ['stock-change', 'pay-timeout', '重新支付', 'state', { selector: 'a[href="/confirm.html"]' }],
  ['addresses', 'long-text', '选择收货地址', 'navigate', { selector: 'a.action[href="/addresses.html"]' }],
  ['anchor-source', 'anchor-target', '选择器锚点', 'navigate', { selector: '[data-testid="anchor-cta"]', side: 'right' }],
  ['anchor-source', 'anchor-target', '文本锚点', 'navigate', { text: '查看物流详情', side: 'right' }],
  ['anchor-source', 'anchor-target', '坐标锚点', 'state', { ...point(0.82, 0.65), side: 'right' }],
  ['anchor-source', 'anchor-target', '锚点缺失退回边缘', 'event', { selector: '#non-existent-anchor-element' }],
];
const linkIds = ['link-cart-shipping', 'link-shipping-confirm', 'link-confirm-pay', 'link-pay-submitted',
  'link-submitted-result', 'link-submitted-orders', 'link-orders-cancel', 'link-orders-detail', 'link-orders-tracking',
  'link-detail-tracking', 'link-detail-invoice', 'link-cancel-orders', 'link-timeout-stock', 'link-stock-timeout',
  'link-addresses-long', 'link-anchor-selector', 'link-anchor-text', 'link-anchor-point', 'link-anchor-fallback'];
const links = transitions.map(([from, to, label, kind = 'navigate', anchor], index) => ({
  id: linkIds[index], kind, from, to, ...(label && { label }), ...(anchor && { anchor }),
}));

// 布局：每组一个分区，画板按分组内顺序左到右排列，超出行宽后换行。
const orientedSize = ({ device, context }) => {
  const { w, h } = devicePresets[device ?? 'iphone-14'];
  return context?.orientation === 'landscape' ? { w: h, h: w } : { w, h };
};
const groupInset = { x: 24, y: 72 };
const gap = { x: 120, y: 120, group: 160 };
const maxRowWidth = 3200;
const nodes = {};
let cursorY = 0;
for (const group of groups) {
  const members = scenes.filter(item => item.parent === group.id);
  let x = groupInset.x, y = groupInset.y, rowHeight = 0;
  for (const member of members) {
    const size = orientedSize(member);
    if (x > groupInset.x && x + size.w > maxRowWidth) {
      x = groupInset.x;
      y += rowHeight + gap.y;
      rowHeight = 0;
    }
    nodes[member.id] = { x, y };
    x += size.w + gap.x;
    rowHeight = Math.max(rowHeight, size.h);
  }
  nodes[group.id] = { x: 0, y: cursorY };
  cursorY += y + rowHeight + gap.group;
}

const elements = [
  { id: 'note-free-paste', kind: 'text', text: '自由文本便签：支持直接粘贴文本/图片或按 T 自由打字（不参与自动排版）', fontSize: 16 },
];
nodes['note-free-paste'] = { x: 24, y: -64, w: 540, h: 40 };

// 演示项目不预置评论与属性修改，保持干净起点。
const items = [];

const directory = new URL('./canvas/', import.meta.url);
await mkdir(directory, { recursive: true });
for (const [name, document] of Object.entries({
  canvas: {
    schema, title: '演示商城', defaults: { device: 'iphone-14', theme: 'light' },
    groups, scenes, links, elements,
  },
  layout: { schema, nodes, view: { x: 0, y: 0, zoom: 0.25, focus: 'cart' } },
  annotations: { schema, items },
})) {
  await writeFile(new URL(`${name}.json`, directory), JSON.stringify(document, null, 2) + '\n');
}
