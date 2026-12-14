const defaultIcons = { flow: 'Workflow', page: 'FileText', section: 'Folder' };

export const sceneNavIcons = Object.freeze({
  daohang: 'Navigation',
  ren: 'User',
  duoren: 'Users',
  xiaochuanghuifu: 'PictureInPicture2',
  suo: 'LockKeyhole',
  fenxiangjiu: 'Share',
  zhuangxiu: 'PaintbrushVertical',
  renwu: 'ClipboardCheck',
  guidang: 'FolderOpen',
  mulu: 'List',
  lianjie: 'Link',
  shijian: 'Clock',
  biji: 'FileText',
  biaoqianfenzu: 'Tags',
  bijiheji: 'Layers',
  fabushangpin: 'ShoppingBag',
});

const semanticIcons = [
  [/购物|商城|商品|加购|结账|结算|支付|买|cart|shop|store|checkout|pay|product/i, 'ShoppingBag'],
  [/订单|任务|审批|清单|表单|验收|待办|order|task|todo|form|check/i, 'ClipboardCheck'],
  [/多人|团队|成员|群组|社区|team|users|member|group|community/i, 'Users'],
  [/用户|个人|账号|我的|登录|注册|头像|user|account|profile|login|auth/i, 'User'],
  [/导航|首页|发现|浏览|栈|引导|nav|home|discover|explore|stack/i, 'Navigation'],
  [/搜索|查找|筛选|search|find|filter/i, 'Search'],
  [/评论|消息|聊天|客服|反馈|回复|chat|comment|message|reply|support/i, 'MessagesSquare'],
  [/安全|隐私|权限|密码|锁|security|privacy|lock|permission/i, 'LockKeyhole'],
  [/时间|历史|日程|超时|记录|time|history|schedule|timeout|clock/i, 'Clock'],
  [/装修|主题|样式|换肤|设计|style|theme|design|paint/i, 'PaintbrushVertical'],
  [/标签|分类|频道|tag|category/i, 'Tags'],
  [/分享|邀请|推广|share|invite/i, 'Share'],
  [/设备|容器|桌面|看板|工作台|device|container|desktop|monitor|dashboard/i, 'Monitor'],
  [/连线|链接|绑定|关联|link|bridge/i, 'Link'],
  [/列表|目录|菜单|list|menu|catalog/i, 'List'],
  [/异常|边界|监控|统计|报表|状态|activity|error|edge|monitor|metric/i, 'Activity'],
  [/沙箱|代码|开发|接口|code|dev|api|sandbox/i, 'Code'],
  [/文档|详情|笔记|文章|文本|协议|doc|detail|note|text|article/i, 'FileText'],
  [/图层|合集|组件|状态|layer|component|state/i, 'Layers'],
  [/归档|archive/i, 'FolderOpen'],
  [/预览|展示|preview|view/i, 'Eye'],
];

function matchSemanticIcon(scene) {
  const text = typeof scene === 'string'
    ? scene
    : [scene?.title, scene?.id].filter(value => typeof value === 'string').join(' ');
  if (!text) return null;
  for (const [pattern, icon] of semanticIcons) {
    if (pattern.test(text)) return icon;
  }
  return null;
}

export function sceneNavGlyph(kind, configuredIcon, scene) {
  const configured = typeof configuredIcon === 'string' ? configuredIcon.replace(/^icon-/, '') : '';
  if (Object.hasOwn(sceneNavIcons, configured)) return sceneNavIcons[configured];
  return matchSemanticIcon(scene) ?? defaultIcons[kind] ?? defaultIcons.section;
}
