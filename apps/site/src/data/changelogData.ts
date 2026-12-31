import type { LocalizedText } from '../i18n/LocaleContext';
import rawChangelog from '../../../../CHANGELOG.md?raw';

export interface ChangelogEntry {
  kind: 'feature' | 'fix';
  title: LocalizedText;
  detail: LocalizedText;
  ref?: string;
}

export interface ChangelogRelease {
  version: string;
  date: string;
  headline: LocalizedText;
  entries: ChangelogEntry[];
}

function stripTrailingZhPeriod(text: string): string {
  return text.replace(/。+\s*$/g, '').trim();
}

const CURATED_RELEASES: Record<string, ChangelogRelease> = {
  'v0.19.0': {
    version: 'v0.19.0',
    date: '2026-12-30',
    headline: {
      'zh-CN': '多端体验内嵌容器、动态组件库统一舞台、输入法级语音重构与全站设计系统升级',
      en: 'Inline multi-device runner, dynamic component stage, IME-grade voice dictation & design system upgrade',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '左栏多端体验内嵌容器', en: 'Inline multi-device runner container' },
        detail: {
          'zh-CN': '右栏独立双引擎容器支持原生与多端热切，登录态自动分流不掉帧',
          en: 'Embedded dual-engine stage container supporting native & web hot switching with smart auth routing',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '动态组件库与统一舞台', en: 'Dynamic component library & unified stage' },
        detail: {
          'zh-CN': '支持真实交互示例与参数调节，内置跨源休眠机制保障画布流畅',
          en: 'Live interactive component demos with prop controls and cross-origin hibernation for smooth canvases',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '语音识别输入法级重构', en: 'IME-grade voice dictation overhaul' },
        detail: {
          'zh-CN': '双通道流式上字与停顿高清定稿，支持热词纠错与一步还原原话',
          en: 'Dual-pass streaming transcription with pause finalization, hotword correction, and single-step undo',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '工具栏底部停靠与菜单', en: 'Bottom-docked toolbar & context menu' },
        detail: {
          'zh-CN': '统一五态视觉矩阵，支持底部停靠与右键菜单灵活自定义工具项',
          en: 'Unified five-state visual matrix with bottom docking and right-click toolbar customization',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '全站胶囊与浮层动效', en: 'Sliding hover capsules & overlay motion' },
        detail: {
          'zh-CN': '统一全向滑动悬停胶囊与三套浮层动画，色块及多端背景更克制',
          en: 'Unified omni-directional sliding hover highlights, three overlay presets, and refined surface tones',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '视觉去高光与统一圆角', en: 'Glare-free borders & unified radii' },
        detail: {
          'zh-CN': '升级设计系统至三级边框去高光体系，全局控件收口主题级圆角',
          en: 'Upgraded the design system to three-tier glare-free borders and consistent theme-level control radii',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '左栏收起态与设置精修', en: 'Collapsed sidebar & settings polish' },
        detail: {
          'zh-CN': '统一收起态场景图标与互斥单选中动效，收敛设置面板区块布局',
          en: 'Unified collapsed scene icons, exclusive selection transitions, and streamlined settings panel layout',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '全量架构收敛与稳定性', en: 'Architecture convergence & stability' },
        detail: {
          'zh-CN': '强化多端体验、语音并发与原生流稳定性，全面优化运行态性能',
          en: 'Hardened runner sessions, voice streaming concurrency, native live teardown, and runtime performance',
        },
      },
    ],
  },
  'v0.18.0': {
    version: 'v0.18.0',
    date: '2026-12-30',
    headline: {
      'zh-CN': '4 列看板、实时语音流式交互、画板光效与安全区适配及 Orca 侧边栏重塑',
      en: '4-column board, streaming voice dictation, glow/safe-area toggles & Orca sidebar redesign',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '项目总览 4 列可拖拽看板', en: '4-column draggable overview board' },
        detail: {
          'zh-CN': '升级为 4 列阶段看板与左栏抽屉切项，支持拖拽排序与双字段迭代号存储',
          en: 'Upgraded to a 4-column stage board with drawer project switching, drag reordering, and dual-field iteration storage',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '全站实时语音流式交互', en: 'Site-wide streaming voice input' },
        detail: {
          'zh-CN': '统一多入口实时语音流式上字与停顿自动整理，优化听写交互体验',
          en: 'Unified live streaming transcription and pause-triggered polish across all dictation entry points',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '画板光效与随行球偏好开关', en: 'Board glow & companion ball toggles' },
        detail: {
          'zh-CN': '全局设置支持按需关闭画板四周光效，随行 AI 悬浮球默认关闭可手动开启',
          en: 'Added global settings to disable board edge glow and kept the floating AI companion ball off by default',
        },
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '画板级安全区适配与动效快隐', en: 'Board-level safe-area & quick overlay hide' },
        detail: {
          'zh-CN': '支持声明式安全高度适配（#339），隐藏覆盖层时同步隐藏光标与光效',
          en: 'Added declarative safe-area height adaptation and hid agent cursors and glow while overlays are hidden',
        },
        ref: '#339',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': 'Orca 插件侧边栏重塑', en: 'Redesigned Orca plugin sidebar' },
        detail: {
          'zh-CN': '切换至主题化 HTML 卡片面板，补齐官网与更新日志直达入口',
          en: 'Switched to a themed HTML card panel with direct links to the website and changelog',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '右侧栏与一体化 Chat 精修', en: 'Right sidebar & integrated Chat polish' },
        detail: {
          'zh-CN': '看板、组件库与底部 Chat 统一 0.5px 细线，支持滚动自动收起',
          en: 'Unified 0.5px hairline dividers and fused containers across boards, component library, and Chat with auto-collapse on scroll',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '连线稳定性与气泡交互修复', en: 'Connector stability & pin interaction fixes' },
        detail: {
          'zh-CN': '根治显隐重算与拖拽跳边，修复展开直达验收条与 Bot 头像',
          en: 'Fixed connector jump on toggle/drag, direct verify-bar expand, first-hover transition, and Bot avatar display',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '本地服务与 Bot 协作可靠性', en: 'Local server & Bot collaboration reliability' },
        detail: {
          'zh-CN': '修复关服残留连接占锁、Bot 认领租约与多源光标冲突问题',
          en: 'Fixed lingering shutdown connections holding locks, Bot claim leases, and multi-source cursor conflicts',
        },
      },
    ],
  },
  'v0.17.0': {
    version: 'v0.17.0',
    date: '2026-12-29',
    headline: {
      'zh-CN': '全仓强类型安全网、状态总线与手势重构、首屏拆包及快捷键拆分',
      en: 'Full-repo strict typing, store/gesture refactor, code splitting & shortcut split',
    },
    entries: [
      {
        kind: 'fix',
        title: { 'zh-CN': '全仓强类型与静态安全网', en: 'Full-repo strict typing & static gates' },
        detail: {
          'zh-CN': '五包全面启用严格类型检查、AST 零违例与死代码门禁',
          en: 'Enabled strict type checking, zero-violation AST rules, and dead-code gates across all five packages',
        },
        ref: '#264',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '前端状态总线与手势重构', en: 'Workspace store & gesture state machine' },
        detail: {
          'zh-CN': '拔除工作区循环绑定，纯函数手势状态机大幅收敛复杂度',
          en: 'Removed cyclic workspace bindings and replaced ad-hoc handlers with a pure gesture state machine',
        },
        ref: '#264',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '首屏极速拆包与样式清债', en: 'Entry bundle splitting & style debt cleanup' },
        detail: {
          'zh-CN': '首屏入口压降超九成，样式边界违例与源码脆测全部归零',
          en: 'Cut initial entry bundle by over 90% and cleared style boundary violations and brittle source tests',
        },
        ref: '#265',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '全屏与连线显隐快捷键拆分', en: 'Split fullscreen & overlay shortcuts' },
        detail: {
          'zh-CN': 'Tab 专管画布全屏评审，Cmd+. 同步显隐连线与标注气泡',
          en: 'Tab toggles fullscreen canvas review while Cmd+. toggles connectors and annotation bubbles together',
        },
        ref: '#281',
      },
    ],
  },
  'v0.16.3': {
    version: 'v0.16.3',
    date: '2026-12-28',
    headline: {
      'zh-CN': 'Orca 插件侧边栏重塑、Node 探测修复与官网同步门禁',
      en: 'Redesigned Orca plugin sidebar, Node runtime detection & site sync gates',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': 'Orca 插件侧边栏重塑', en: 'Redesigned Orca plugin sidebar' },
        detail: {
          'zh-CN': '顶部实时指标、项目/环境/版本三 Tab、多项目切换与服务重启',
          en: 'Live top metrics, Project/Env/Version tabs, multi-project switching, and server restart',
        },
        ref: '#277',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '多版本管理器 Node 探测与中性 cwd', en: 'Multi-manager Node detection & neutral cwd' },
        detail: {
          'zh-CN': '规避低版本 shim 降级并补齐早退诊断与版本门禁',
          en: 'Avoids low-version shim downgrades with early-exit diagnostics and version gating',
        },
        ref: '#273',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '米由设计官网底座与同步门禁', en: 'MiYoo design site foundation & sync gates' },
        detail: {
          'zh-CN': '接入设计系统通用模块、动态图标、窄屏防溢出与发版日志校验',
          en: 'Integrated shared design-system modules, dynamic icons, narrow-screen overflow guards, and changelog checks',
        },
        ref: '#268',
      },
    ],
  },
  'v0.16.2': {
    version: 'v0.16.2',
    date: '2026-12-28',
    headline: {
      'zh-CN': '需求看板 Markdown 概览、极简指标与孤儿气泡根治',
      en: 'Markdown requirement overview, priority metrics & orphan pin fixes',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '需求看板 Markdown 概览与铺满布局', en: 'Markdown overview & full-width layout' },
        detail: {
          'zh-CN': '支持自由 Markdown 概览与参考范本，全宽铺满响应式适配',
          en: 'Supports free-form Markdown overviews and templates with full-width responsive layout',
        },
        ref: '#272',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '极简优先级数据看板', en: 'Minimal priority metrics board' },
        detail: {
          'zh-CN': '去冗余小字，按优先级排布核心指标并采用设计系统数字字体',
          en: 'Streamlined copy and prioritized core metrics using design-system tabular numerals',
        },
        ref: '#272',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '修改单宽度与聚光灯引导定位', en: 'Change-list bounds & spotlight positioning' },
        detail: {
          'zh-CN': '约束悬浮修改单边界不穿左栏，聚光灯气泡四向翻位防出屏',
          en: 'Constrained floating change-list width and added four-way flipping for spotlight tips',
        },
        ref: '#269',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '孤儿头像气泡死锁根治', en: 'Orphan avatar pin deadlock fix' },
        detail: {
          'zh-CN': '过滤失联孤儿项并补齐清除出口，杜绝无按钮验收死锁',
          en: 'Filtered disconnected orphan pins and added a clear action to eliminate deadlocks',
        },
        ref: '#271',
      },
    ],
  },
  'v0.16.1': {
    version: 'v0.16.1',
    date: '2026-12-28',
    headline: {
      'zh-CN': 'Bot 直投通道、真机运行态烟测与全量类型门禁',
      en: 'Direct bot delivery, runtime smoke gate & full type safety',
    },
    entries: [
      {
        kind: 'fix',
        title: { 'zh-CN': 'Bot 投递通道与需求看板防假加载', en: 'Direct bot delivery & board reliability' },
        detail: {
          'zh-CN': '改用 Bot Home Chat 直投并隔离会话变量，杜绝吞错与假加载',
          en: 'Switched to direct Bot Home Chat delivery with isolated session env to prevent silent failures',
        },
        ref: '#266',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '真机运行态烟测硬闸', en: 'Runtime smoke verification gate' },
        detail: {
          'zh-CN': '新增 verify:runtime 机出回执与常驻服务启动环境隔离',
          en: 'Added machine-issued verify:runtime receipts and isolated daemon startup env',
        },
        ref: '#266',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '工程底座与类型门禁升级', en: 'Engineering foundation & type gates' },
        detail: {
          'zh-CN': '落地类型生成、死代码清理、跨存储容错与后端全量 checkJs',
          en: 'Landed schema type generation, dead-code cleanup, storage resilience, and backend checkJs',
        },
        ref: '#260',
      },
    ],
  },
  'v0.16.0': {
    version: 'v0.16.0',
    date: '2026-12-28',
    headline: {
      'zh-CN': '需求看板、内置浏览器、原生模拟器与小程序真活页',
      en: 'Requirement board, built-in browser, native simulators & mini-app live pool',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '左侧需求看板与内置浏览器', en: 'Requirement board & built-in browser' },
        detail: {
          'zh-CN': '新增按需显隐需求看板与右侧 2× 无损分屏内置浏览器',
          en: 'Added toggleable requirement board and right-side 2× lossless split browser',
        },
        ref: '#254',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '原生模拟器与微信小程序真活页', en: 'Native simulators & live mini-app boards' },
        detail: {
          'zh-CN': '支持原生所见即所启、状态栏启停与小程序独立真活页',
          en: 'Launched simulators inline with status-bar controls and isolated live mini-app boards',
        },
        ref: '#251',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': 'H5 跨端联动与安全区物理适配', en: 'H5 bridge & safe-area adaptation' },
        detail: {
          'zh-CN': '支持 H5 调原生跨端联动与安全区避让/沉浸双模式切换',
          en: 'Added H5-to-native bridge actions and inset/cover safe-area switching',
        },
        ref: '#251',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '条件分支展开与分组自动重排', en: 'Branch fan-out & auto section layout' },
        detail: {
          'zh-CN': '支持条件分支批量展开画板及 MCP 自动重排分组',
          en: 'Batch-expand conditional branches onto boards and auto-arrange sections via MCP',
        },
        ref: '#138',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '工作台三栏重构与设置面板升级', en: 'Three-column shell & settings refresh' },
        detail: {
          'zh-CN': '升级 0.3.2 底座、重整设置面板并清理存量视觉胶水',
          en: 'Upgraded base primitives, reorganized settings panels, and removed legacy visual glue',
        },
        ref: '#244',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '全链路连线路由与真机外框统一', en: 'Connector routing & device frames' },
        detail: {
          'zh-CN': '重构连线路由杜绝穿板穿标题，统一多端圆角与灵动岛',
          en: 'Rebuilt connector routing to avoid overlaps and unified device bezels across platforms',
        },
        ref: '#251',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '独立官网、公网评审与双轨发版', en: 'Product site, review hub & dual-track release' },
        detail: {
          'zh-CN': '上线产品官网与公网评审管理页，落地双轨自动发版',
          en: 'Shipped product website, public review management, and dual-track release automation',
        },
        ref: '#243',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '工程门禁与快照测试稳定性', en: 'CI gates & snapshot stability' },
        detail: {
          'zh-CN': '落地 UI 确定性门禁、RE2 兼容与快照稳定性修复',
          en: 'Added deterministic UI gates, RE2 schema compatibility, and snapshot stability fixes',
        },
        ref: '#250',
      },
    ],
  },
  'v0.15.0': {
    version: 'v0.15.0',
    date: '2026-12-27',
    headline: {
      'zh-CN': '本地流式语音听写与宿主无关总管底座',
      en: 'Local streaming voice dictation & host-agnostic bot hub',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '宿主无关 Bot 总管底座', en: 'Host-agnostic bot hub' },
        detail: {
          'zh-CN': '抽象常驻总管契约与默认路由，支持中途插话与会话回退',
          en: 'Unified persistent bot contract with mid-turn interruption and fallback routing',
        },
        ref: '#232',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '目标列表 Bot 入口与工具闭环', en: 'Target-list bot routing & tools' },
        detail: {
          'zh-CN': '对话目标合并在线 Bot，支持工具挂载、回滚与验收合入',
          en: 'Merged online bots into chat targets with tool mounting, rollback, and sign-off',
        },
        ref: '#233',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': 'Mac 本地流式语音听写', en: 'Offline Mac streaming dictation' },
        detail: {
          'zh-CN': '离线模型静默下载，支持边说边出字、静音防误出与热词纠错',
          en: 'Silent offline model download with live transcription, silence guard, and hotword correction',
        },
        ref: '#234',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '全局设置三卡悬浮面板', en: 'Three-card global settings overlay' },
        detail: {
          'zh-CN': '集中呈现主题外观、默认 Bot 与本地语音运行状态',
          en: 'Centralized appearance, default bot, and local voice status controls',
        },
        ref: '#236',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '本地语音精度与斜杠体验优化', en: 'Voice accuracy & slash command polish' },
        detail: {
          'zh-CN': '切换 fp32 修复中文叠字，支持句中触发斜杠且无匹配自动隐藏',
          en: 'Switched to fp32 to eliminate duplicated characters and refined inline slash triggers',
        },
        ref: '#235',
      },
    ],
  },
  'v0.14.1': {
    version: 'v0.14.1',
    date: '2026-12-26',
    headline: {
      'zh-CN': '空画布全局对话入口与全站键盘导航',
      en: 'Empty-canvas global chat & keyboard navigation',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '空画布全局 Chat 入口', en: 'Global empty-canvas chat' },
        detail: {
          'zh-CN': '无内容画布居中呈现统一输入框，落板后平滑退场',
          en: 'Centered input prompt on empty workspaces that gracefully yields once boards land',
        },
        ref: '#241',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '全站列表键盘导航与滑动高亮', en: 'Keyboard navigation & gliding highlight' },
        detail: {
          'zh-CN': 'Agent 选择、模型列表与左侧场景栏支持上下切换与平滑高亮',
          en: 'Consistent arrow navigation and gliding highlights across pickers and scene lists',
        },
        ref: '#240',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '属性面板默认右侧固定与锚点修复', en: 'Pinned inspector & anchor alignment' },
        detail: {
          'zh-CN': '首次默认钉住右侧，修复热更新气泡偏移与相邻直连折线',
          en: 'Pinned inspector by default and fixed HMR pin drift plus straight adjacent connectors',
        },
        ref: '#239',
      },
    ],
  },
  'v0.14.0': {
    version: 'v0.14.0',
    date: '2026-12-25',
    headline: {
      'zh-CN': '随行 AI 入口、统一头像钉与多端实时容器',
      en: 'Companion AI orb, unified avatar pins & multi-surface containers',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '随行 AI 入口与三态对话', en: 'Three-state companion AI' },
        detail: {
          'zh-CN': '微光悬浮球、胶囊输入与完整会话卡平滑形变及斜杠选能力',
          en: 'Smooth morphing between orb, pill composer, and full card with slash commands',
        },
        ref: '#130',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '统一头像钉与跨页下钻', en: 'Unified avatar pins & drill-down' },
        detail: {
          'zh-CN': '评论与样式修改收口为头像气泡，支持逐层定位与一键验收通过',
          en: 'Unified comments and style edits into avatar bubbles with instant verification',
        },
        ref: '#130',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '多端原生与小程序实时容器', en: 'Native & mini-app live containers' },
        detail: {
          'zh-CN': '支持 iOS 模拟器实时交互、多画板小程序池与离线控件树拾取',
          en: 'Live iOS simulator mirroring, mini-app board pool, and offline UI tree picking',
        },
        ref: '#130',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': 'MCP 2.0 渐进读写与拍板', en: 'MCP 2.0 progressive read/write' },
        detail: {
          'zh-CN': '新增按需摘要、单事务批量建板与会话拍板队列',
          en: 'Added compact summaries, atomic batch mutations, and decision queues',
        },
        ref: '#226',
      },
    ],
  },
  'v0.13.0': {
    version: 'v0.13.0',
    date: '2026-12-23',
    headline: {
      'zh-CN': '品牌升级为米由设计，统一单时间线撤销栈',
      en: 'Rebranded as MiYoo Canvas with unified undo timeline',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '统一单时间线撤销栈', en: 'Single-timeline undo stack' },
        detail: {
          'zh-CN': '画布操作、样式草稿、辅助线与未派发评论统一撤销重做',
          en: 'Unified undo and redo across boards, style drafts, guides, and unsent comments',
        },
        ref: '#200',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '渐进式建板与光标接力', en: 'Progressive board planning' },
        detail: {
          'zh-CN': '先摆空画板并逐页点亮，AI 光标自动接力下一块待建画板',
          en: 'Lay out building slots first and light each page as AI finishes it',
        },
        ref: '#224',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '两段式全选与顶层混选', en: 'Two-stage select & mixed drag' },
        detail: {
          'zh-CN': '分组内先全选本组再选顶层，支持混选整组拖动与单步撤销',
          en: 'Select inside section first then escalate, with single-step mixed drag undo',
        },
        ref: '#205',
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '统一品牌命名体系', en: 'Unified brand naming' },
        detail: {
          'zh-CN': '仓内与插件统一更名为米由设计，兼容旧版平滑迁移',
          en: 'Standardized repository and plugin identity with smooth migration',
        },
        ref: '#199',
      },
    ],
  },
  'v0.12.8': {
    version: 'v0.12.8',
    date: '2026-12-23',
    headline: {
      'zh-CN': 'Markdown 无感编辑与全局一键收放面板',
      en: 'Inline Markdown editing & instant chrome toggle',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '文本 Markdown 与无感编辑', en: 'Inline Markdown canvas notes' },
        detail: {
          'zh-CN': '粘贴自动保留格式，双击原地编辑且零闪烁',
          en: 'Paste preserves formatting with flicker-free double-click inline editing',
        },
        ref: '#221',
      },
      {
        kind: 'feature',
        title: { 'zh-CN': '全局一键收放画布面板', en: 'One-key panel chrome toggle' },
        detail: {
          'zh-CN': '非输入态全场景按 Tab 收放周边面板不抢焦点',
          en: 'Press Tab anywhere outside inputs to reveal or hide surrounding panels',
        },
        ref: '#216',
      },
    ],
  },
  'v0.2.0': {
    version: 'v0.2.0',
    date: '2026-12-13',
    headline: {
      'zh-CN': '多项目独立域名与安装版状态恢复',
      en: 'Multi-project subdomains & session restoration',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '多项目同开与独立路由', en: 'Multi-project isolated routing' },
        detail: {
          'zh-CN': '每个项目拥有独立短名路径，在场光标、预览与修改单互不串页',
          en: 'Each project runs under its own slug path with isolated presence and drafts',
        },
      },
      {
        kind: 'fix',
        title: { 'zh-CN': '安装版重启自动回到上次项目', en: 'Restore last real project' },
        detail: {
          'zh-CN': '优先恢复工作区与上次使用的真实项目，避免回退示例',
          en: 'Automatically resumes active workspace projects instead of falling back to samples',
        },
      },
    ],
  },
  'v0.1.0': {
    version: 'v0.1.0',
    date: '2026-12-13',
    headline: {
      'zh-CN': '首个可用于真实项目的实时画布版本',
      en: 'First production-ready live canvas release',
    },
    entries: [
      {
        kind: 'feature',
        title: { 'zh-CN': '真实页面画板与元素检查', en: 'Live route boards & element inspector' },
        detail: {
          'zh-CN': '支持多端设备外壳、回环代理接入、元素点选与就地评论附件',
          en: 'Multi-device frames, loopback proxy bridge, element inspection, and media comments',
        },
      },
    ],
  },
};

function parseRootChangelog(markdown: string): ChangelogRelease[] {
  const lines = markdown.split(/\r?\n/);
  const releases: ChangelogRelease[] = [];
  let current: { version: string; date: string; entries: ChangelogEntry[] } | null = null;
  let currentKind: 'feature' | 'fix' = 'feature';

  const headingRe = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[^\s\]]+)?)\]?(?:\s*(?:[-–—]\s*|\()(\d{4}-\d{2}-\d{2})\)?)?\s*$/;
  const sectionRe = /^###\s+(.+?)\s*$/;
  const bulletRe = /^-\s+(.+)$/;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;

    const headingMatch = line.match(headingRe);
    if (headingMatch) {
      current = {
        version: `v${headingMatch[1]}`,
        date: headingMatch[2] ?? '',
        entries: [],
      };
      releases.push({
        version: current.version,
        date: current.date,
        headline: { 'zh-CN': '', en: '' },
        entries: current.entries,
      });
      currentKind = 'feature';
      continue;
    }

    if (!current) continue;

    const sectionMatch = line.match(sectionRe);
    if (sectionMatch) {
      currentKind = /新增/.test(sectionMatch[1]) ? 'feature' : 'fix';
      continue;
    }

    const bulletMatch = line.match(bulletRe);
    if (bulletMatch) {
      const cleaned = stripTrailingZhPeriod(bulletMatch[1]);
      const refMatch = cleaned.match(/[（(]\s*(#\d+)(?:[、,，\s]+#\d+)*\s*[）)]\s*$/);
      const withoutRef = refMatch ? cleaned.slice(0, refMatch.index).trim() : cleaned;
      const boldMatch = withoutRef.match(/^\*\*([^*]+)\*\*[：:]\s*(.*)$/);
      const title = boldMatch ? boldMatch[1].trim() : withoutRef;
      const detail = boldMatch ? stripTrailingZhPeriod(boldMatch[2]) : '';
      current.entries.push({
        kind: currentKind,
        title: { 'zh-CN': title, en: title },
        detail: { 'zh-CN': detail, en: detail },
        ...(refMatch ? { ref: refMatch[1] } : {}),
      });
    }
  }

  return releases.map(parsed => {
    const curated = CURATED_RELEASES[parsed.version];
    if (curated) {
      return { ...curated, date: parsed.date || curated.date };
    }
    const firstTitle = parsed.entries[0]?.title['zh-CN'] ?? parsed.version;
    return {
      ...parsed,
      headline: { 'zh-CN': firstTitle, en: firstTitle },
    };
  });
}

const ALL_PARSED_RELEASES = parseRootChangelog(rawChangelog);

// Show curated releases plus any newer version automatically parsed from CHANGELOG.md
export const CHANGELOG_RELEASES: ChangelogRelease[] = ALL_PARSED_RELEASES.filter(
  (release, index) => index === 0 || Object.hasOwn(CURATED_RELEASES, release.version),
);
