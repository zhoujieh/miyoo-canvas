---
colors:
  canvas: "#F2F2F4"
  surface: "#FFFFFF"
  surface-sunken: "var(--fill-control)"
  surface-hover: "var(--fill-hover)"
  text: "#18181B"
  text-secondary: "#52525B"
  text-tertiary: "#6B6B74"
  text-disabled: "#A1A1AA"
  border: "#E4E4E7"
  border-strong: "#D4D4D8"
  primary: "#18181B"
  on-primary: "#FFFFFF"
  review: "#009BFF"
  inspect: "#9533EC"
  success: "#388360"
  warning: "#B7791F"
  danger: "#F24822"
  review-guide: "#0D99FF"
  cursor-outline: "#FFFFFF"
  device-light: "#FFFFFF"
  device-dark: "#1C2026"
  device-cutout: "#08090A"
  device-muted: "#52525B"
rounded:
  sm: 4px
  md: 8px
  lg: 12px
  panel: 22px
  capsule: 22px
  full: 9999px
  hover-popover-item: "calc(var(--rounded-panel) - 10px)"
  hover-panel-item: "var(--rounded-lg)"
  hover-card-item: "var(--rounded-md)"
  hover-compact: "var(--rounded-md)"
spacing:
  xxs: 2px
  xs: 4px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 24px
  xxl: 32px
  grid-gap: 8px
  grid-action: 24px
  field-prefix: 20px
  panel-header-height: 48px
  section-header-height: 28px
  list-row-height: 32px
  field-height: 28px
  tool-button-size: 32px
motion:
  fast: 120ms
  base: 180ms
  slow: 280ms
  stack: 320ms
  exit: 120ms
---

# 画布通用设计规范（DESIGN）

> 本文档定义适用于 MiYoo 画布及各业务模块的**通用设计原则、视觉/动效标准与前端工程铁律**。基础视觉令牌以 [`packages/canvas/src/tokens.css`](../../../packages/canvas/src/tokens.css) 为唯一真相源，顶部 YAML 令牌头与 `tokens.css` 由 `scripts/check-docs.mjs` 自动对账；组件与样式边界由 `packages/canvas/audit/ui-boundary.mjs` 守卫。
>
> **具体功能交互细则**拆分至同目录 `规格/`，不混入本通用规范：@规格/画板容器与布局交互.md 、@规格/画布手势与辅助操作.md 、@规格/评论与头像规范.md 、@规格/修改单与Agent协作.md 。

## 1. 内容与工具边界

- **工具不抢戏**：工作台保持低噪、克制、高对比，自身浅/深主题与被展示内容（如画板设备外观 `--colors-device-*`）彻底隔离；只如实透传环境事实，不代画、不猜测、不静默兜底业务自身逻辑。
- **概念默认解耦**：视觉组织层（如分组、临时视图）与底层结构层（如菜单层级、数据模型）默认独立，未经明确约定不强行绑定或级联影响。

## 2. 界面克制与信息降噪

- **零冗余文案**：检查器、浮层、抽屉与设置区仅保留必要标签与可操作控件，不写说明句、引导语、状态废话，也不重复书写与外层语义相同的组标题。
- **编辑与动作分离**：属性面板只承载纯粹的查看与即时编辑（不放「保存 / 取消」按钮，底部不堆放删除、解散等操作按钮），低频或破坏性动作按类型统一收进右键或更多菜单。
- **按需显现、不主动打扰**：辅助操作随悬停、单选或聚焦显现，多选时自动收敛单选专属控件；大面板绝不未经用户触发自动弹出。

## 3. 交互直觉与操作底线

- **即时生效且稳固可撤**：常规编辑改即生效（回车/失焦落盘，非法或空值自动复原），删除与批量变更支持一步撤销；标题行与核心控件定高，状态切换绝不抖动。
- **尊重手动意图**：用户手拖手调时自由落位、不强行推挤其他元素，仅在系统自动生成或主动排版时触发局部避让；隐藏辅助视觉层后不阻断核心标注与编辑操作。
- **单一入口与权责分离**：同一类协作或交付流转只保留唯一聚合入口；系统或 AI 仅推进到「待确认/待验证」，最终验收权始终归用户。
- **焦点环仅限键盘导航**：默认鼠标点击或自动聚焦（含输入框与编辑框）绝不弹出无障碍焦点环，仅键盘导航模式（`html[data-input-modality="keyboard"]`）下显示。

## 4. 视觉体系与组件工程铁律

### 视觉令牌、双主题与材质

- **令牌统一、双主题成对**：颜色、圆角、4/8px 栅格间距（`2/4/8/12/16/24/32px`）、8 档语义字阶（随 `--ui-font-scale` 等比缩放）与控件定高统一引用 `tokens.css` 变量；Light（`:root`）与 Dark（`:root[data-theme="dark"]`）必须成对维护全部语义色，正文与次级文本在双主题下均须满足 WCAG AA（`≥ 4.5:1`）。
- **字体与字号适配铁律**：所有工作台 UI 必须接入全局 `--typography-*` / `--ui-font-scale` 语义令牌（或 `inherit`），严禁写死裸像素字号或硬编码 `font-family`（仅 `.device-*` 设备仿真外观豁免，由 `ui-boundary.mjs` 自动守卫）。
- **表面层级清晰**：遵循「画布底 `--colors-canvas` → 面板/卡片 `--colors-surface` → 交互态填充 `--fill-hover` / `--fill-selected` / `--fill-control` → 悬浮毛玻璃 `--glass-surface`」层级；不透明设置侧栏遵循「面板 → 分组卡片 → 控件」三级表面。列表悬停/键盘焦点胶囊（`--fill-hover`）与已选中行底色（`--fill-selected`）分离并存（hover 更浅、select 更深，悬停已选行不叠黑），键盘方向键只移 hover 胶囊、回车才选中；圆角与容器内边距同心配合（悬浮弹层 `22px` 外 + `10px` 边距 → `12px` 内圆角）。
- **浮层材质全局托管**：所有浮层、抽屉、弹窗、右键菜单与 Tooltip 的毛玻璃、边框与遮罩由全局主题统一控制（集中承载于 `packages/canvas/src/ui/shell.css`），业务侧禁写不透明覆写或独立阴影；设置抽屉使用更通透的 `--glass-drawer-surface` / `--glass-drawer-filter` 并以 `--glass-card-surface` + `--glass-card-border` 衬托分组白卡；在不支持 `backdrop-filter` 或开启 `prefers-reduced-transparency: reduce` 时统一回退为 `--glass-surface-opaque`。
- **浮层与胶囊单层材质**：胶囊（`ToolCapsule` / `.workspace-topbar` / `.workspace-pill`）内图标一律使用无壳 `ToolButton`，禁止内嵌 `.workspace-pill` 或二次施加毛玻璃与阴影。
- **0.5px 发丝线与 3 级边框层级规范**：全画布面板容器边框、悬浮/弹层外轮廓与水平/通栏分割线统一使用 `--hairline-width: 0.5px`（及引用它的 `--divider-height`），浮窗边框为纯粹 `0.5px` 均匀边框、不加顶部内高光线；两个行内内容之间的竖向短分割条使用 `--divider-short-width: 1px`（如检查器色值栏内竖短条）。颜色按 3 级语义分层：L1 内部分割线 `--edge-weak`（浅 `6%` / 深 `8%`）、L2 常驻面板与卡片外框 `--workspace-card-border`（浅 `10%` / 深 `12%`，`--glass-card-border` 深色对齐 `12%`）、L3 浮窗与弹出面板外框 `--edge-float`（浅 `8%` / 深 `16%`）。Tab 选中下划线、2px 选中/焦点强调框、拖拽 hover 2px 提示线与 AI 呼吸光环明确豁免，保持原有粗细。
- **控件上下文同形规范（`SearchInput` & `Segmented`）**：与全圆按钮并排（如顶栏、工具条、项目总览页头部）统一使用 `shape="pill"`（`--rounded-full`），保证同行视觉语言一致；在属性面板、表单或弹层内与矩形输入框/下拉框并排（如画板属性面板、样式属性面板、Token 选择器、场景图标选择器）统一使用 `shape="rounded"`（`SearchInput` 为 `--rounded-md` `8px`，属性面板 `Segmented` 外轨 `--rounded-md` `8px`、内边距 `4px`、滑块与选项同心 `--rounded-sm` `4px`）；严禁手写无底色裸 `<input>` 搜索框。
- **容器场景圆角分级规范**：大面板 / 主浮窗 / 模态弹窗 / 抽屉使用 `--rounded-panel`（`22px`），内项同心 `--rounded-hover-popover-item`（`12px`）；中号功能弹层 `[popover]`（右键菜单 / 下拉列表 / 场景图标选择器 / Token 选择器 / 取色器）与看板抽屉使用 `--rounded-lg`（`12px`），内项同心 `--rounded-hover-card-item`（`8px`）；表单/弹层内常规控件与 Tooltip 使用 `--rounded-md`（`8px`），高密度属性面板微调槽使用 `--rounded-sm`（`4px`）；胶囊悬浮条与顶栏同行控件使用 `--rounded-full` / `--rounded-capsule`（`22px`）。

### 画布组件库与主题 4 条工程铁律

1. **先查后用，禁止盲猜重造**：写 UI 前先运行 `npx astryx component <Name> --zh --dense`、`npx astryx search <关键词> --json` 或 `npx astryx theme list --json` 核对现有组件原语与标准 Props（如禁用态用 `isDisabled` 而非原生 `disabled`）。
2. **统一走 `MiYooProvider` + `canvasTheme`**：工作台根与 Portal 统一经 `packages/canvas/src/ui/controls.jsx` 导出的 `MiYooProvider` 与 `canvasTheme` 驱动主题；视觉与组件变体定制走主题令牌与槽位，严禁业务侧裸挂 `Theme` / `neutralTheme`。
3. **单口收口、严禁私改 `.astryx-*`**：基础控件（`@astryxdesign/*`、`@zhoujieh/miyoo-design`）、图标（`lucide*` / `morphicons`）、动效（`motion*`）与 Shader（`@paper-design/shaders-react`）全部收口于 `packages/canvas/src/ui/`；业务目录只做编排，禁写颜色字面量、`border-radius`、`box-shadow`、`transition`、`@keyframes`（内联 `style` 仅放行动态坐标/尺寸/变换/`--*`），且严禁新增 `.astryx-*` 私有类名覆盖（存量 6 个基线文件只减不增）。
4. **演进与跨项目沉淀**：新字体或全局节奏直接改 `tokens.css` 联动全站；引入外部微交互参考时须剥离硬编码色值并封装进 `src/ui/` 适配双主题与减敏；仅当出现第 2 个真实跨项目消费方且剥离画布业务状态后，再补齐 `.doc.mjs` 上浮至 `zhoujieh/miyoo-design`。

### 已验收依赖白名单（与 `packages/canvas/audit/ui-boundary.mjs` 严格对应，新增禁扩）

| 边界项 | 允许模块（相对 `packages/canvas/src/`） | 例外依据 |
| --- | --- | --- |
| `@xyflow/react` | `flow/flow-adapter.jsx`、`flow/link-anchors.jsx` | 画布视口与连线引擎适配层 |
| `@dnd-kit/*` | `workspace/scene-nav.jsx` | 左侧场景树拖拽排序 |
| `perfect-cursors` | `agents/agent-cursors.jsx` | 协作 Agent 光标平滑插值 |
| `motion/*` | `agents/agent-cursors.jsx`、`agents/effort-elastic-slider.jsx`、`canvas/canvas-toolbar.jsx` | 既有特色物理微交互与 Dock 放大（新动效须收进 `ui/motion/`） |
| `@paper-design/shaders-react` | `agents/agent-aurora-glow.jsx` | 画板 AI 工作态流动光晕 |
| 内联 `style` 外观属性 | `board/device-frame.jsx` | 加载骨架条使用 `borderRadius: 'var(--spacing-1)'` |

## 5. 动效克制与分层

- **统一节奏（自然减速、不强制回弹）**：5 档时长为 `fast 120ms`（悬停/选中/Tooltip）、`base 180ms`（面板/弹层/滑块/列表展开）、`slow 280ms`（镜头平移/位置切换）、`stack 320ms`（页面栈推入弹出）、`exit 120ms`（退场更短）；3 条曲线为入场 `--ease-out`、退场 `--ease-in`、尺寸与滑块 `--ease-in-out`。
- **实现铁律（凡涉及动效，优先用 Motion 能力，不要自己写）**：
  1. **动效一律优先 `motion` 原生能力**：凡涉及到动效的地方（进退场、折展、位移、重排、跨容器拖拽让位、连续状态过渡等），一律优先采用 `motion` 库原生能力（`motion.*`、`AnimatePresence`、`LayoutGroup`、`layout`、`animate`，统一经 `packages/canvas/src/ui/motion/index.jsx` 出口），禁止自己手写动画逻辑、手拼 FLIP 或另造生硬过渡，拖拽排序时亦不与拖拽库抢 `transform`。
  2. **仅纯色静态态可留轻量 CSS 过渡**：无位移/尺寸/重排的极简填充与前景色 hover/选中态可在 `packages/canvas/src/ui/motion/motion.css` 引用统一时长与曲线令牌。
  3. **物理/光效严格限域**：轻阻尼、弹簧与 Shader 仅用于极少数强调状态感知的特色触点，不泛化到常规表单与控件。
- **三条硬红线**：
  1. **毛玻璃浮层入场禁透明度渐变**：带 `backdrop-filter` 的层必须首帧 `opacity: 1` 直出，入场仅做轻微位移或微缩（透明外层壳亦不得设 `opacity < 1`），退场再同步淡出。
  2. **高频路径零延迟**：拖拽、缩放、平移、滚轮等高频操作严禁给位移或尺寸加 `transition`（必要时显式 `transition: none` 守卫）。
  3. **减敏与性能自动兜底**：`@media (prefers-reduced-motion: reduce)` 下关闭位移、缩放、流光与物理倾角，退化为瞬时切换或极短淡入；超大列表（`> 100` 项）跳过进退场动画；无 WebGL 时光效自动降级。

| 交互类别 | 标准行为 | 令牌 |
| --- | --- | --- |
| 悬停 / 按下 / 选中态 | 填充与前景色淡入，不位移、不缩放 | `--motion-fast` / `--ease-out` |
| 分段滑块 / 列表展开收起 | 连续平移或高度过渡 | 入 `--motion-base` / `--ease-in-out`；出 `--motion-exit` / `--ease-in` |
| 毛玻璃面板 / 弹层 / 菜单 | 入场 `opacity: 1` 仅位移/微缩；退场同步淡出且更短 | 入 `--motion-base` / `--ease-out`；出 `--motion-exit` / `--ease-in` |
| Tooltip / 选中框 / 对齐线 | 纯透明度淡入淡出，端点不插值 | `--motion-fast` / `--ease-out` |

- **全局 Popover 方向动效**：全站 `<Popover>` 统一经 `ui/controls.jsx` 按 `placement` / `alignment` 自动绑定方向动效令牌（`above` 上浮 / `below` 下落 / `start`/`end` 侧滑，匹配锚点 `transform-origin`），严禁在 `content` 中用 `open &&` 短路卸载内容截断退场动画。
- **全站动态 Hover 列表规范**：纵列、横排及二维网格选择列表统一复用 `useSlidingHighlight` / `useSlidingHighlightPill` 与 `PopoverListHighlightObserver`（`[popover] :is([role="menu"], [role="listbox"])` 自动接管），全向（X/Y/W/H）弹簧滑动 Hover 胶囊固定用 `--fill-hover`，独立已选态固定用 `--fill-selected`；悬停已选行时胶囊 `opacity: 0` 隐身不叠黑，方向键仅移 Hover 胶囊、回车提交选中；严禁在 `:hover` / `[data-highlighted]` 上错用 `--fill-selected` 或 `--fill-control`（由 `ui-boundary.mjs` 硬控）。
- **3 套标准浮层打开动画**（统一复用 `@zhoujieh/miyoo-design/motion` `OVERLAY_MOTION_PRESETS`，入场 `180ms ease-out` 首帧 `opacity: 1` 出毛玻璃，退场 `120ms ease-in` 原路淡出，减敏模式退化为短淡入淡出）：
  - `anchored`（`±6px + scale(0.96 → 1)`，原点贴触发边）：`[popover]`、Agent 选择器、左栏场景弹层、全局设置面板、斜杠命令菜单；
  - `dockedPanel`（`x: 8px + scale(0.98 → 1)`，原点 `right center`）：画板/样式悬浮检查器 `#canvas-inspector`、修改单浮层 `.change-sheet-popover`；
  - `modalDialog` / `edgeDrawer`（居中弹窗 `y: 12px + scale(0.97 → 1)`；全高抽屉贴边滑出）：普通 `dialog.ui-dialog`、快捷键指南 `dialog.ui-shortcut-guide`、项目看板抽屉 `dialog.project-board-drawer`。

## 6. 自动化守卫矩阵

| 校验入口 | 守卫范围 |
| --- | --- |
| `scripts/check-docs.mjs` | `DESIGN.md` 行数/字符预算、YAML 令牌头 ↔ `tokens.css` 对账、`@规格/*.md` 与仓库引用路径存在性、`规格/*.md` 字符上限 |
| `packages/canvas/audit/ui-boundary.mjs` | `src/ui/` 依赖边界、业务 CSS 样式禁令、业务 JSX 内联 `style` 外观拦截、全量 `.css` 的 `.astryx-*` 棘轮门禁 |
| `packages/canvas/test/ui/design-tokens.test.mjs` | 双主题语义色成对完整性、核心文本 WCAG AA 对比度、降敏/降透/`@supports` 回退块、核心定高与栅格变量 |
| `scripts/check-repo-conventions.mjs` | 文件命名 `kebab-case`、包版本一致性与仓库规范 |

## 7. 右侧边栏通用内容规范

所有右侧内容面板（需求看板、组件库及后续同类侧栏）统一复用 `packages/canvas/src/ui/side-pane.css` 底座并遵守以下 5 条硬标准：

1. **顶栏极简**：不放与底部悬浮 Chat 重复的 AI/同步入口，不重复挂与外层 Tab 同义的截断大标题；滚动区接入 `--review-scroll-mask` 顶部渐隐蒙层与底部 Dock 安全留白
2. **标题外置 + 统一圆角浅底卡片**：每个内容区块采用 `.side-pane-section` → 卡片外 `.side-pane-section-head` / `.side-pane-section-title` → 下方 `.side-pane-card`（`border-radius: var(--rounded-lg)`、`background: var(--fill-hover)`、零边框）
3. **单卡多行列表不切碎，外链去裸 URL**：同组条目收敛在单张卡片内逐行呈现，不拆成碎片小卡；外部文档/演示链接隐藏裸 URL，统一用右侧外链箭头图标（`↗`）触发
4. **正文零圆点零缩进**：列表使用 `.side-pane-prose-list` / `.side-pane-prose-item`（零圆点、零序号、0px 贴左轴）；Markdown 内容挂载 `.side-pane-markdown`，一级主色正文 `--colors-text` 配次级柔和说明 `--colors-text-secondary`
5. **空区块不渲染废占位卡**：无真实内容的区块直接返回 `null` 隐藏，不画「暂未补充 / 暂未配置」空壳占位卡
6. **统一内边距与底部悬浮 Chat 避让**：统一由右侧边栏（`.workspace-right-body`）声明 `--side-pane-pad: 20px` 与 `--side-pane-dock-clearance`，各右栏面板统一消费上下左右 `20px` 与底部 Chat 自动避让，禁止各面板私自定义多档跳变边距
