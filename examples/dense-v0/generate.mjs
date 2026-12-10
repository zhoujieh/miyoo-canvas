import { mkdir, writeFile } from 'node:fs/promises';
import { flowLayout } from '../../packages/canvas/src/flow/flow-layout.mjs';

const schema = 'miyoo/0';
const device = { w: 320, h: 400 };
const titles = ['购物车', '配送方式', '确认订单', '选择支付', '订单提交', '支付结果', '查看订单', '取消订单', '订单详情', '配送进度', '支付超时', '库存变更', '常用地址', '电子发票'];
const navigation = [
  ['flow', ['下单与履约', '注册与授权', '浏览商品', '商品对比', '领取与使用优惠券及优惠叠加条件的完整操作说明', '申请售后']],
  ['state', ['支付异常', '表单校验', '库存变更', '地址不可用', '网络恢复', '退款状态']],
  ['free', ['账户管理', '消息中心', '会员权益', '静态对照', '旧版归档']],
];
const groups = navigation.flatMap(([kind, names]) => names.map((title, index) => ({ id: `${kind}-${index + 1}`, title, kind })));
const boardId = index => `board-${index + 1}`;
const subtitles = ['确认商品数量', '按地址选择时段', '核对应付金额', '选择可用渠道'];
const scenes = titles.map((title, index) => ({
  id: boardId(index), title, parent: index < 10 ? 'flow-1' : index < 12 ? 'state-1' : 'free-1',
  ...(subtitles[index] && { data: { note: subtitles[index] } }),
  status: 'ready', source: { kind: 'image', src: `assets/${boardId(index)}.svg` },
}));
const transitions = [
  [1, 2, '去结算'],
  [2, 3, '选择配送时段'],
  [3, 4, '校验库存后传递订单号与应付金额'],
  [4, 5, '确认支付'],
  [5, 6, '等待支付结果'],
  [2, 7, '查看已有订单'],
  [7, 8, '取消未支付订单'],
  [7, 9, '查看订单详情'],
  [5, 10, '查看配送进度'],
  [8, 5, '取消失败，继续提交'],
  [9, 5, '核对详情后提交'],
  [10, 6, '返回支付结果'],
  [2, 3, undefined, 'data', 0.21],
  [3, 4, undefined, 'data', 0.21],
  [4, 5, undefined, 'event', 0.21],
  [2, 1, '修改购物车'],
  [8, 7, '返回订单列表'],
  [11, 12, '重新获取库存'],
  [12, 11, '重新支付'],
  [13, 14, '确认开票地址'],
  [14, 13, '修改地址'],
  [14, 11, "返回支付复核"],
  [14, 14, "重新核对地址"],
];
const links = transitions.map(([from, to, label, kind = 'navigate', y], index) => ({
  id: `link-${index + 1}`, kind, from: boardId(from - 1), to: boardId(to - 1),
  ...(label && { label }), ...(y !== undefined && { anchor: { point: { x: 1, y } } }),
}));
const groupInset = { x: 24, y: 72 };
const positions = flowLayout(scenes.map(scene => ({ ...scene, ...device })), links.filter(({ from, to }) => scenes.find(scene => scene.id === from).parent ===
  scenes.find(scene => scene.id === to).parent),
  { ...groupInset, columnGap: 190, rowGap: 120, groupGap: 120 });
const nodes = {};
for (const group of groups) {
  const members = scenes.filter(scene => scene.parent === group.id);
  if (members.length === 0) continue;
  const y = Math.min(...members.map(({ id }) => positions[id].y)) - groupInset.y;
  nodes[group.id] = { x: 0, y };
  for (const { id } of members) nodes[id] = { x: positions[id].x, y: positions[id].y - y };
}

const attachment = {
  kind: 'image', name: '对照截图.png', mime: 'image/png', width: 1, height: 1,
  dataUrl: 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jwD8AAAAASUVORK5CYII=',
};
const notes = ['核对交付日期与配送时段', '确认金额行小数位对齐', '补齐提交成功后的返回入口', '检查失败提示与操作按钮的说明是否一致'];
const items = Array.from({ length: 36 }, (_, index) => ({
  id: `note-${index + 1}`, scene: 'board-1', sceneTitle: titles[0],
  point: { x: 0.89, y: 0.57 + index % 3 * 0.14 }, device, scrollY: 0,
  text: index % 7 === 0 ? `${notes[index % 4]}。当订单包含多件商品且选择分批配送时，请一并核对确认页面与订单详情中的状态说明。` : notes[index % 4],
  author: ['李青', '王然', '陈晓'][index % 3], createdAt: `2026-12-09T12:${String(index).padStart(2, '0')}:00Z`,
  status: index < 30 ? 'open' : 'resolved', ...(index % 6 === 0 && { 'x-attachments': [attachment] }),
}));

const directory = new URL('./canvas/', import.meta.url);
await mkdir(new URL('assets/', directory), { recursive: true });
for (const [name, document] of Object.entries({
  canvas: { schema, title: '商城结算与履约', defaults: { device }, groups, scenes, links },
  layout: { schema, nodes, view: { x: -365, y: -195, zoom: 0.35 } },
  annotations: { schema, items },
})) {
  await writeFile(new URL(`${name}.json`, directory), JSON.stringify(document, null, 2) + '\n');
}

for (const [index, { id, title }] of scenes.entries()) {
  const ink = ['#284C44', '#3D526C', '#754B36'][index % 3];
  const tint = ['#E2EEE8', '#E6EDF5', '#F4E8D9'][index % 3];
  const copy = ['商品和配送', '配送时段', '应付金额', '支付渠道', '预计送达', '处理进度'][index % 6];
  await writeFile(new URL(`assets/${id}.svg`, directory), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 400">
  <rect width="320" height="400" fill="#FCFBF8"/>
  <g font-family="sans-serif" fill="${ink}">
    <rect width="320" height="124" fill="${tint}"/>
    <text x="24" y="37" font-size="13">商城 / 在线订单</text>
    <text x="24" y="86" font-size="28" font-weight="bold">${title}</text>
    <rect x="24" y="147" width="272" height="148" rx="12" fill="white" stroke="${tint}"/>
    <text x="42" y="184" font-size="16" font-weight="bold">${copy}</text>
    <path d="M42 201H278 M42 245H278" stroke="${tint}"/>
    <text x="42" y="228" font-size="14">快递到家</text><text x="220" y="228" font-size="14">已确认</text>
    <text x="42" y="272" font-size="14">共 2 件商品</text><text x="212" y="272" font-size="14">¥168.00</text>
    <rect x="24" y="322" width="272" height="48" rx="8" fill="${ink}"/>
    <text x="160" y="352" text-anchor="middle" font-size="16" fill="white">查看详情</text>
  </g>
</svg>\n`);
}
