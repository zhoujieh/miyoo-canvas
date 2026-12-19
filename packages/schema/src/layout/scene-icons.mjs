/**
 * 左侧场景导航图标库白名单、历史兼容映射与中英文关键词索引（前后端共享单一真相源）。
 */
import { LUCIDE_ICON_NAME_SET } from './lucide-icon-names.mjs';

export { LUCIDE_ICON_NAME_SET };

export const LEGACY_SCENE_NAV_ICONS = Object.freeze({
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

export const SCENE_ICON_CATALOG = Object.freeze([
  { name: 'Home', label: '首页', keywords: '首页 主页 大厅 入口 home index' },
  { name: 'ShoppingBag', label: '购物', keywords: '购物 商城 商品 买 加购 结算 shopping bag store product' },
  { name: 'ShoppingCart', label: '购物车', keywords: '购物车 下单 结算 电商 cart checkout' },
  { name: 'Store', label: '店铺', keywords: '店铺 门店 商家 商城 store shop merchant' },
  { name: 'ClipboardCheck', label: '订单', keywords: '订单 任务 审批 清单 验收 待办 order task checklist' },
  { name: 'CreditCard', label: '支付', keywords: '支付 付款 账单 银行卡 交易 pay payment billing card' },
  { name: 'Wallet', label: '钱包', keywords: '钱包 余额 资产 财务 提现 wallet finance balance' },
  { name: 'Package', label: '物流', keywords: '物流 包裹 配送 发货 库存 仓库 package delivery logistics' },
  { name: 'User', label: '用户', keywords: '用户 个人 账号 我的 登录 注册 头像 user profile account login' },
  { name: 'Users', label: '团队', keywords: '团队 成员 多人 群组 社区 协作 users team member group' },
  { name: 'Settings', label: '设置', keywords: '设置 配置 系统 偏好 选项 settings config preferences' },
  { name: 'SlidersHorizontal', label: '筛选', keywords: '筛选 参数 调节 高级设置 过滤 filter sliders options' },
  { name: 'MessagesSquare', label: '消息', keywords: '消息 聊天 评论 客服 沟通 反馈 message chat comment support' },
  { name: 'Bell', label: '通知', keywords: '通知 提醒 公告 预警 铃铛 bell notification alert' },
  { name: 'Mail', label: '邮件', keywords: '邮件 收件箱 站内信 联系 mail email inbox' },
  { name: 'Phone', label: '电话', keywords: '电话 客服 联系 拨号 phone call contact' },
  { name: 'Search', label: '搜索', keywords: '搜索 查找 检索 发现 探索 search find query' },
  { name: 'BarChart3', label: '数据', keywords: '数据 统计 报表 分析 看板 指标 data analytics chart report' },
  { name: 'Activity', label: '监控', keywords: '监控 异常 边界 状态 诊断 性能 activity monitor status metric' },
  { name: 'FileText', label: '文档', keywords: '文档 详情 笔记 文章 协议 文本 doc document note text article' },
  { name: 'BookOpen', label: '手册', keywords: '手册 知识库 帮助 指南 教程 book guide wiki manual' },
  { name: 'Workflow', label: '流程', keywords: '流程 工作流 节点 编排 路径 workflow flow process' },
  { name: 'Navigation', label: '导航', keywords: '导航 路由 跳转 引导 菜单 navigation nav route' },
  { name: 'Compass', label: '发现', keywords: '发现 探索 推荐 频道 逛一逛 compass discover explore' },
  { name: 'MapPin', label: '地址', keywords: '地址 定位 位置 门店 地图 map pin location address' },
  { name: 'Layers', label: '图层', keywords: '图层 组件 合集 模块 状态 layers component module' },
  { name: 'LayoutGrid', label: '总览', keywords: '总览 宫格 看板 分类 仪表盘 grid dashboard overview' },
  { name: 'List', label: '列表', keywords: '列表 目录 菜单 明细 清单 list catalog menu' },
  { name: 'Folder', label: '文件夹', keywords: '文件夹 分组 目录 分类 folder group' },
  { name: 'FolderOpen', label: '归档', keywords: '归档 历史 打开 目录 archive folder open' },
  { name: 'Tags', label: '标签', keywords: '标签 分类 频道 属性 tags label category' },
  { name: 'Bookmark', label: '书签', keywords: '书签 收藏 标记 稍后 bookmark save' },
  { name: 'Heart', label: '收藏', keywords: '收藏 喜欢 关注 点赞 种草 heart favorite like' },
  { name: 'Star', label: '精选', keywords: '精选 评分 推荐 星标 评价 star featured rating' },
  { name: 'Gift', label: '活动', keywords: '活动 营销 福利 礼物 促销 gift promo campaign' },
  { name: 'Ticket', label: '优惠券', keywords: '优惠券 卡券 门票 工单 权益 ticket coupon voucher' },
  { name: 'Calendar', label: '日历', keywords: '日历 排期 预约 日程 计划 calendar schedule date' },
  { name: 'Clock', label: '时间', keywords: '时间 历史 记录 倒计时 超时 clock time history' },
  { name: 'LockKeyhole', label: '权限', keywords: '权限 密码 安全 隐私 加密 锁 lock security privacy auth' },
  { name: 'Shield', label: '风控', keywords: '风控 认证 防护 审核 保障 shield guard verify' },
  { name: 'Sparkles', label: 'AI', keywords: 'AI 智能 生成 推荐 亮点 魔法 sparkles ai magic' },
  { name: 'Zap', label: '快捷', keywords: '快捷 自动化 触发 极速 性能 zap fast automation' },
  { name: 'Rocket', label: '发布', keywords: '发布 上线 增长 启动 推广 rocket launch growth' },
  { name: 'Flag', label: '目标', keywords: '目标 里程碑 标记 举报 重点 flag goal milestone' },
  { name: 'Code', label: '开发', keywords: '开发 代码 接口 沙箱 调试 code dev api sandbox' },
  { name: 'Terminal', label: '终端', keywords: '终端 命令行 脚本 控制台 terminal cli console' },
  { name: 'Database', label: '存储', keywords: '存储 数据库 资产 表 数据源 database storage' },
  { name: 'Cpu', label: '引擎', keywords: '引擎 系统 计算 硬件 内核 cpu system engine' },
  { name: 'Cloud', label: '云端', keywords: '云端 同步 备份 服务 上传 cloud sync backup' },
  { name: 'Globe', label: '网页', keywords: '网页 国际 多语言 外部 站点 globe web i18n' },
  { name: 'Link', label: '链接', keywords: '链接 连线 绑定 关联 桥接 link bridge' },
  { name: 'Share', label: '分享', keywords: '分享 邀请 转发 推广 海报 share invite' },
  { name: 'PaintbrushVertical', label: '装修', keywords: '装修 样式 主题 换肤 设计 paint style design' },
  { name: 'Palette', label: '配色', keywords: '配色 视觉 色彩 品牌 皮肤 palette color theme' },
  { name: 'Monitor', label: '桌面', keywords: '桌面 电脑 设备 容器 工作台 monitor desktop device' },
  { name: 'Smartphone', label: '手机', keywords: '手机 移动端 H5 小程序 App smartphone mobile app' },
  { name: 'Tablet', label: '平板', keywords: '平板 iPad 折叠屏 横屏 tablet pad' },
  { name: 'Tv', label: '大屏', keywords: '大屏 电视 投屏 展示 tv screen' },
  { name: 'Camera', label: '相机', keywords: '相机 拍照 扫描 识别 视觉 camera photo scan' },
  { name: 'Video', label: '视频', keywords: '视频 直播 播放 短视频 媒体 video live media' },
  { name: 'Music', label: '音频', keywords: '音频 音乐 语音 播客 声音 music audio voice' },
  { name: 'ImagePlus', label: '图片', keywords: '图片 相册 素材 封面 上传 image photo gallery' },
  { name: 'Briefcase', label: '企业', keywords: '企业 工作 办公 商家 B端 商务 briefcase business work' },
  { name: 'CircleHelp', label: '帮助', keywords: '帮助 问答 客服 FAQ 说明 help faq support' },
  { name: 'Eye', label: '预览', keywords: '预览 查看 展示 视觉 审核 eye preview view' },
  { name: 'Download', label: '下载', keywords: '下载 导出 获取 离线 download export' },
  { name: 'Upload', label: '上传', keywords: '上传 导入 提交 发布 upload import' },
  { name: 'Wifi', label: '网络', keywords: '网络 连接 在线 信号 离线 wifi network online' },
  { name: 'PictureInPicture2', label: '小窗', keywords: '小窗 浮窗 画中画 回复 pip floating' },
]);

export const SCENE_ICON_NAME_SET = new Set(SCENE_ICON_CATALOG.map(entry => entry.name));

export function resolveSceneNavIcon(configuredIcon) {
  if (typeof configuredIcon !== 'string') return null;
  const trimmed = configuredIcon.trim();
  if (!trimmed) return null;
  if (SCENE_ICON_NAME_SET.has(trimmed) || LUCIDE_ICON_NAME_SET.has(trimmed)) return trimmed;
  const stripped = trimmed.replace(/^icon-/, '');
  if (Object.hasOwn(LEGACY_SCENE_NAV_ICONS, stripped)) return LEGACY_SCENE_NAV_ICONS[stripped];
  return null;
}

export function isValidSceneNavIcon(value) {
  return resolveSceneNavIcon(value) !== null;
}

export function filterSceneIcons(query, catalog = SCENE_ICON_CATALOG) {
  const source = Array.isArray(catalog) ? catalog : SCENE_ICON_CATALOG;
  const tokens = String(query ?? '').trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (!tokens.length) return source;
  return source.filter(entry => {
    const haystack = `${entry.label ?? ''} ${entry.name} ${entry.keywords ?? ''}`.toLowerCase();
    return tokens.every(token => haystack.includes(token));
  });
}
