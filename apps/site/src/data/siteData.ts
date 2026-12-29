import type { LocalizedText } from '../i18n/LocaleContext';
import rootPkg from '../../../../package.json';

export const SPRING_SNAPPY = {
  type: 'spring' as const,
  stiffness: 420,
  damping: 34,
  mass: 0.7,
};

export const SPRING_SHEET = {
  type: 'spring' as const,
  stiffness: 300,
  damping: 32,
  mass: 0.85,
};

export const EASE_PRECISE = [0.22, 1, 0.36, 1] as const;

export const SITE_URLS = {
  localCanvas: 'http://miyoo.localhost:47631',
  publicReview: 'https://review.miyoox.com',
  portalHome: 'https://miyoox.com',
  designSystem: 'https://design.miyoox.com',
  githubRepo: 'https://github.com/zhoujieh/miyoo-canvas',
  githubIssues: 'https://github.com/zhoujieh/miyoo-canvas/issues',
  githubReleases: 'https://github.com/zhoujieh/miyoo-canvas/releases',
  icpUrl: 'https://beian.miit.gov.cn/',
  mpsUrl: 'https://beian.mps.gov.cn/#/query/webSearch?code=43072602000277',
} as const;

export const CURRENT_VERSION = `v${rootPkg.version}`;

export interface McpToolItem {
  name: string;
  group: LocalizedText;
  description: LocalizedText;
}

export const MCP_TOOLS: McpToolItem[] = [
  {
    name: 'miyoo_guide',
    group: { 'zh-CN': '启动与状态', en: 'Setup & Status' },
    description: {
      'zh-CN': '读取完整画布使用说明书、命名规则与协作红线',
      en: 'Read the full canvas guide, naming rules, and collaboration guardrails',
    },
  },
  {
    name: 'miyoo_init_project',
    group: { 'zh-CN': '启动与状态', en: 'Setup & Status' },
    description: {
      'zh-CN': '创建项目 canvas/ 空骨架并登记至多项目画布服务',
      en: 'Initialize the canvas/ skeleton and register the project in the local hub',
    },
  },
  {
    name: 'miyoo_status',
    group: { 'zh-CN': '启动与状态', en: 'Setup & Status' },
    description: {
      'zh-CN': '查看画布服务端口、绑定项目、画板统计与诊断结果',
      en: 'Inspect server port, bound project, board counts, and diagnostics',
    },
  },
  {
    name: 'miyoo_get_state',
    group: { 'zh-CN': '启动与状态', en: 'Setup & Status' },
    description: {
      'zh-CN': '渐进式读取画布摘要或单个场景的画板与连线数据',
      en: 'Progressively inspect compact workspace summaries or a single scene',
    },
  },
  {
    name: 'miyoo_plan_boards',
    group: { 'zh-CN': '建板与连线', en: 'Boards & Links' },
    description: {
      'zh-CN': '按串行或并行节奏预先排布占位画板与分支行',
      en: 'Pre-plan placeholder boards and branch rows in sequential or parallel mode',
    },
  },
  {
    name: 'miyoo_upsert_board',
    group: { 'zh-CN': '建板与连线', en: 'Boards & Links' },
    description: {
      'zh-CN': '新增或更新单块画板，挂接真实页面 URL 与设备预设',
      en: 'Create or update a board with live route URL and device preset',
    },
  },
  {
    name: 'miyoo_upsert_link',
    group: { 'zh-CN': '建板与连线', en: 'Boards & Links' },
    description: {
      'zh-CN': '创建跳转、状态或事件连线，支持绑定具体元素锚点',
      en: 'Connect boards with navigate, state, or event links anchored to real elements',
    },
  },
  {
    name: 'miyoo_batch_mutate',
    group: { 'zh-CN': '建板与连线', en: 'Boards & Links' },
    description: {
      'zh-CN': '单事务原子写入多块画板、连线与分区并实时推送 SSE',
      en: 'Atomically mutate multiple boards, links, and sections with live SSE updates',
    },
  },
  {
    name: 'miyoo_capture_surface',
    group: { 'zh-CN': '多端采集', en: 'Multi-Surface Capture' },
    description: {
      'zh-CN': '采集 iOS/Android/HarmonyOS 截图控件树与小程序配置上墙',
      en: 'Capture native simulator/device screenshots, UI trees, and mini-app configs',
    },
  },
  {
    name: 'miyoo_doctor',
    group: { 'zh-CN': '多端采集', en: 'Multi-Surface Capture' },
    description: {
      'zh-CN': '分级诊断本地多端采集环境并安全释放临时模拟器资源',
      en: 'Diagnose local multi-surface capture prerequisites and safely clean resources',
    },
  },
  {
    name: 'miyoo_configure_service',
    group: { 'zh-CN': '服务与模拟', en: 'Services & Mocks' },
    description: {
      'zh-CN': '经差异确认后热更新本机 profile.json 中的回环代理服务',
      en: 'Hot-update loopback proxy services in local profile.json after diff confirmation',
    },
  },
  {
    name: 'miyoo_upsert_mock',
    group: { 'zh-CN': '服务与模拟', en: 'Services & Mocks' },
    description: {
      'zh-CN': '在代理层配置空态、异常态与加载态模拟响应，零侵入源码',
      en: 'Configure proxy-level empty, error, and loading state mocks without touching app code',
    },
  },
  {
    name: 'miyoo_record_mock',
    group: { 'zh-CN': '服务与模拟', en: 'Services & Mocks' },
    description: {
      'zh-CN': '录制真实上游响应样本并保存为可复用的画板状态快照',
      en: 'Record real upstream responses into reusable board state fixtures',
    },
  },
  {
    name: 'miyoo_manage_identity',
    group: { 'zh-CN': '服务与模拟', en: 'Services & Mocks' },
    description: {
      'zh-CN': '管理画板预览的多身份视角切换与会话隔离规则',
      en: 'Manage multi-role identity profiles and session isolation rules',
    },
  },
  {
    name: 'miyoo_get_changes',
    group: { 'zh-CN': '评审与回执', en: 'Review & Handshake' },
    description: {
      'zh-CN': '拉取待处理的样式草稿、元素锚点批注与附件上下文',
      en: 'Pull pending style drafts, element-anchored comments, and attachment metadata',
    },
  },
  {
    name: 'miyoo_ack_changes',
    group: { 'zh-CN': '评审与回执', en: 'Review & Handshake' },
    description: {
      'zh-CN': '确认开始处理指定修改单条目并同步实时工作态',
      en: 'Acknowledge pending change items and broadcast live processing state',
    },
  },
  {
    name: 'miyoo_report_changes',
    group: { 'zh-CN': '评审与回执', en: 'Review & Handshake' },
    description: {
      'zh-CN': '回填修改结果与改动说明，通知维护者原地验收通过',
      en: 'Report completed edits back to the board for one-click in-place verification',
    },
  },
  {
    name: 'miyoo_ask_user',
    group: { 'zh-CN': '评审与回执', en: 'Review & Handshake' },
    description: {
      'zh-CN': '在关键方案分叉或环境确认时向画布发送结构化拍板卡片',
      en: 'Send structured decision cards to the canvas for critical confirmations',
    },
  },
  {
    name: 'miyoo_register_preview',
    group: { 'zh-CN': '协同与预览', en: 'Presence & Previews' },
    description: {
      'zh-CN': '注册并行开发分支的预览服务，在同一画板对照不同工作树',
      en: 'Register branch preview servers to compare multiple worktrees side by side',
    },
  },
  {
    name: 'miyoo_set_presence',
    group: { 'zh-CN': '协同与预览', en: 'Presence & Previews' },
    description: {
      'zh-CN': '广播 AI 在画布上的光标位置与当前编辑画板状态',
      en: 'Broadcast live AI cursor position and active board working state',
    },
  },
];

export interface ShortcutItem {
  keys: string[];
  label: LocalizedText;
  hint: LocalizedText;
}

export interface ShortcutGroup {
  title: LocalizedText;
  items: ShortcutItem[];
}

export const SHORTCUT_GROUPS: ShortcutGroup[] = [
  {
    title: { 'zh-CN': '视图与导航', en: 'View & Navigation' },
    items: [
      {
        keys: ['⌘', '0'],
        label: { 'zh-CN': '显示全部', en: 'Fit all' },
        hint: { 'zh-CN': '自动缩放并居中当前场景全部画板', en: 'Zoom to fit every board in the scene' },
      },
      {
        keys: ['Z'],
        label: { 'zh-CN': '框选放大', en: 'Zoom box' },
        hint: { 'zh-CN': '拖动框选放大，按住 ⌥ 单击缩小', en: 'Drag to zoom region, hold Alt and click to zoom out' },
      },
      {
        keys: ['Space'],
        label: { 'zh-CN': '平移画布', en: 'Pan canvas' },
        hint: { 'zh-CN': '按住空格拖动自由平移画布', en: 'Hold Space and drag to pan freely' },
      },
      {
        keys: ['Esc'],
        label: { 'zh-CN': '关闭浮层', en: 'Dismiss layer' },
        hint: { 'zh-CN': '逐层关闭弹窗、元素点选与评论草稿', en: 'Step back through dialogs, picker, and comment drafts' },
      },
      {
        keys: ['?'],
        label: { 'zh-CN': '快捷键一览', en: 'Shortcut guide' },
        hint: { 'zh-CN': '随时查看完整按键映射', en: 'Open the full keyboard reference' },
      },
    ],
  },
  {
    title: { 'zh-CN': '编辑与撤销', en: 'Edit & History' },
    items: [
      {
        keys: ['V'],
        label: { 'zh-CN': '元素编辑', en: 'Inspect element' },
        hint: { 'zh-CN': '进入或退出画板内元素样式检查模式', en: 'Toggle in-board element style inspection' },
      },
      {
        keys: ['T'],
        label: { 'zh-CN': '文本工具', en: 'Text tool' },
        hint: { 'zh-CN': '添加或原地编辑 Markdown 自由文本', en: 'Place or edit inline Markdown notes on canvas' },
      },
      {
        keys: ['⌘', 'A'],
        label: { 'zh-CN': '两段式全选', en: 'Two-stage select' },
        hint: { 'zh-CN': '先全选本组，再按升级为全选顶层对象', en: 'Select group first, press again for all top-level items' },
      },
      {
        keys: ['⌘', 'Z'],
        label: { 'zh-CN': '统一撤销', en: 'Undo' },
        hint: { 'zh-CN': '单时间线撤销画板、样式草稿与辅助线', en: 'Undo boards, style drafts, and guides in one stack' },
      },
      {
        keys: ['⌘', '⇧', 'Z'],
        label: { 'zh-CN': '重做', en: 'Redo' },
        hint: { 'zh-CN': '重做最近一步撤销操作', en: 'Redo the most recently undone step' },
      },
    ],
  },
  {
    title: { 'zh-CN': '画板与分组', en: 'Boards & Sections' },
    items: [
      {
        keys: ['⌘', 'G'],
        label: { 'zh-CN': '成组', en: 'Group' },
        hint: { 'zh-CN': '将所选画板打包为逻辑分组', en: 'Wrap selected boards inside a section' },
      },
      {
        keys: ['⌘', '⇧', 'G'],
        label: { 'zh-CN': '解散分组', en: 'Ungroup' },
        hint: { 'zh-CN': '解散当前分组并保留全部画板', en: 'Dissolve section while keeping every board' },
      },
      {
        keys: ['⇧', 'S'],
        label: { 'zh-CN': '绘制分组', en: 'Draw section' },
        hint: { 'zh-CN': '在空白画布框选绘制新分区', en: 'Drag across empty canvas to frame a section' },
      },
      {
        keys: ['⌥'],
        label: { 'zh-CN': '禁用吸附', en: 'Disable snap' },
        hint: { 'zh-CN': '拖动时按住临时关闭智能对齐吸附', en: 'Hold while dragging to bypass alignment guides' },
      },
    ],
  },
  {
    title: { 'zh-CN': '面板与协作', en: 'Panels & Review' },
    items: [
      {
        keys: ['C'],
        label: { 'zh-CN': '添加标注', en: 'Add comment' },
        hint: { 'zh-CN': '点击画板元素原地落钉留评', en: 'Pin a review comment directly on any element' },
      },
      {
        keys: ['⏎'],
        label: { 'zh-CN': '交给 AI', en: 'Send to AI' },
        hint: { 'zh-CN': '提交标注或样式草稿直派当前 AI 会话', en: 'Dispatch anchored feedback straight to the active AI' },
      },
      {
        keys: ['⌘', '⏎'],
        label: { 'zh-CN': '仅存修改单', en: 'Save draft only' },
        hint: { 'zh-CN': '保存至修改单队列，稍后统一处理', en: 'Store in the change queue without dispatching immediately' },
      },
      {
        keys: ['Tab'],
        label: { 'zh-CN': '收放面板', en: 'Toggle chrome' },
        hint: { 'zh-CN': '非输入态一键收放侧栏与周边浮层', en: 'Cleanly collapse sidebars and floating panels' },
      },
    ],
  },
];

export interface VideoChapter {
  id: string;
  time: string;
  title: LocalizedText;
  summary: LocalizedText;
  badge: LocalizedText;
}

export const VIDEO_CHAPTERS: VideoChapter[] = [
  {
    id: 'multi-device',
    time: '00:00',
    title: {
      'zh-CN': '真实页面直接上画板',
      en: 'Live routes straight onto the canvas',
    },
    summary: {
      'zh-CN': '连接本地回环服务后，桌面、平板与移动端真实页面并排呈现并支持热更新',
      en: 'Connect loopback dev servers to inspect desktop, tablet, and mobile routes live side by side.',
    },
    badge: { 'zh-CN': '章节 01', en: 'Chapter 01' },
  },
  {
    id: 'anchor-comment',
    time: '00:54',
    title: {
      'zh-CN': '元素锚点批注直派 AI',
      en: 'Element-anchored feedback to AI',
    },
    summary: {
      'zh-CN': '按 V 调整字号圆角，按 C 落钉评论，携带选择器与截图一键派给当前会话',
      en: 'Press V to adjust styles or C to pin notes with selector context straight into your AI session.',
    },
    badge: { 'zh-CN': '章节 02', en: 'Chapter 02' },
  },
  {
    id: 'public-review',
    time: '01:48',
    title: {
      'zh-CN': '公网评审与多人光效协作',
      en: 'Public review & live presence',
    },
    summary: {
      'zh-CN': '将白名单快照发布至评审台，外部团队免装插件即可评论、回传附件与验收',
      en: 'Publish whitelisted snapshots to the review hub so teammates comment and verify with zero setup.',
    },
    badge: { 'zh-CN': '章节 03', en: 'Chapter 03' },
  },
];

export const CLI_COMMANDS = [
  {
    command: 'orca plugin install zhoujieh/miyoo-canvas',
    description: {
      'zh-CN': '安装 Orca 插件并挂载本地画布服务与 MCP 工具集',
      en: 'Install the Orca plugin with the local canvas server and MCP toolset',
    },
  },
  {
    command: 'orca plugin list',
    description: {
      'zh-CN': '核对插件版本与安装状态',
      en: 'Verify installed plugin version and active status',
    },
  },
  {
    command: 'npm run preview',
    description: {
      'zh-CN': '在独立开发端口与隔离配置目录启动本地开发预览',
      en: 'Start isolated local dev preview with a dedicated config profile',
    },
  },
  {
    command: 'npm run verify',
    description: {
      'zh-CN': '串联构建、全量单测、文档治理与代码规范门禁',
      en: 'Run build, unit tests, doc governance, and code convention checks',
    },
  },
  {
    command: 'node scripts/publish.mjs',
    description: {
      'zh-CN': '将白名单画板资产发布至公网评审台',
      en: 'Publish whitelisted canvas assets to the public review server',
    },
  },
  {
    command: 'node scripts/pull-feedback.mjs',
    description: {
      'zh-CN': '拉取公网评审台的评论与视频附件回本地修改单',
      en: 'Pull review comments and media attachments back into local drafts',
    },
  },
];
