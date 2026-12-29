// @ts-check
import {
  filterSceneIcons,
  isValidSceneNavIcon,
  LEGACY_SCENE_NAV_ICONS,
  resolveSceneNavIcon,
  SCENE_ICON_CATALOG,
  SCENE_ICON_NAME_SET,
} from '@miyoo/schema/layout';

/** @type {Record<string, string>} */
const defaultIcons = { flow: 'Workflow', page: 'FileText', section: 'Folder' };

export const sceneNavIcons = LEGACY_SCENE_NAV_ICONS;
export { filterSceneIcons, isValidSceneNavIcon, resolveSceneNavIcon, SCENE_ICON_CATALOG, SCENE_ICON_NAME_SET };

/** @param {string} name */
function formatLucideKeywords(name) {
  return name.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2').toLowerCase();
}

/** @param {readonly string[]} lucideNames */
export function buildFullSceneIconCatalog(lucideNames) {
  if (!Array.isArray(lucideNames) || lucideNames.length === 0) return SCENE_ICON_CATALOG;
  const extras = [];
  for (const name of lucideNames) {
    if (SCENE_ICON_NAME_SET.has(name)) continue;
    const spaced = formatLucideKeywords(name);
    extras.push({
      name,
      label: name,
      keywords: `${spaced} ${spaced.replaceAll(' ', '-')}`,
    });
  }
  return [...SCENE_ICON_CATALOG, ...extras];
}

/** @type {Array<[RegExp, string]>} */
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

/** @param {any} scene */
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

/** @param {string} kind @param {any} configuredIcon @param {any} [scene] */
export function sceneNavGlyph(kind, configuredIcon, scene) {
  const resolved = resolveSceneNavIcon(configuredIcon);
  if (resolved) return resolved;
  return matchSemanticIcon(scene) ?? defaultIcons[kind] ?? defaultIcons.section;
}

export const DEFAULT_CATEGORY_NAV_ICON = 'Folder';

/**
 * 解析一级分组左侧图标：命中合法 Lucide 白名单时返回自定义图标，否则回退克制默认 Folder。
 * @param {any} configuredIcon
 */
export function resolveCategoryNavIcon(configuredIcon) {
  return resolveSceneNavIcon(configuredIcon) ?? DEFAULT_CATEGORY_NAV_ICON;
}

/**
 * 规范化并更新一级分组自定义图标映射（项目级本地持久化，传入 null/空值即恢复默认）。
 * @param {Record<string, string> | null | undefined} currentMap
 * @param {string} groupId
 * @param {string | null | undefined} nextIcon
 */
export function updateCategoryIconMap(currentMap, groupId, nextIcon) {
  /** @type {Record<string, string>} */
  const base = currentMap && typeof currentMap === 'object' ? { ...currentMap } : {};
  const key = typeof groupId === 'string' ? groupId.trim() : '';
  if (!key) return base;
  if (nextIcon == null || nextIcon === '') {
    delete base[key];
    return base;
  }
  const resolved = resolveSceneNavIcon(nextIcon);
  if (!resolved) return base;
  base[key] = resolved;
  return base;
}

/**
 * 一级分组重命名后同步迁移本地自定义图标键（category:<oldTitle> → category:<newTitle>）。
 * @param {Record<string, string> | null | undefined} currentMap
 * @param {string} oldGroupId
 * @param {string} nextTitle
 */
export function migrateCategoryIconKey(currentMap, oldGroupId, nextTitle) {
  if (!currentMap || typeof currentMap !== 'object') return currentMap ?? {};
  const oldKey = typeof oldGroupId === 'string' ? oldGroupId.trim() : '';
  const trimmedTitle = typeof nextTitle === 'string' ? nextTitle.trim() : '';
  if (!oldKey || !trimmedTitle || !Object.hasOwn(currentMap, oldKey)) return currentMap;
  const nextKey = `category:${trimmedTitle}`;
  if (nextKey === oldKey) return currentMap;
  const next = { ...currentMap };
  next[nextKey] = next[oldKey];
  delete next[oldKey];
  return next;
}
