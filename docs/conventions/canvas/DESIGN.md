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
  capsule: 22px
  full: 9999px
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

# 画布设计系统规范（DESIGN）

> 本文档为 `packages/canvas/` 纯粹的设计系统规范。基础视觉令牌以 [`packages/canvas/src/tokens.css`](../../../packages/canvas/src/tokens.css) 为唯一真相源，顶部 YAML 令牌头与 `tokens.css` 由 `scripts/check-docs.mjs` 自动对账；组件与样式边界由 `packages/canvas/audit/ui-boundary.mjs` 守卫。
>
> **产品功能与交互流程规格**已拆分至同目录 `规格/`：@规格/画板容器与布局交互.md 、@规格/画布手势与辅助操作.md 、@规格/评论与头像规范.md 、@规格/修改单与Agent协作.md 。

## 1. 视觉基调与全站毛玻璃材质

- **工具型轻盈基调**：工作台界面低噪、克制、高对比，画板设备外观（`--colors-device-*`）与工作台浅/深主题严格隔离，避免工作台装饰抢夺画板内容焦点。
- **全站毛玻璃统一令牌**：浮层、侧栏面板、抽屉、弹窗、右键菜单与 Tooltip 的材质、边框与遮罩均由全局主题统一控制（`--glass-surface`、`--glass-filter`、`--elevation-float`、`--dialog-backdrop`，集中承载于 `packages/canvas/src/ui/shell.css`），业务模块不得私自覆写模糊半径、描边或阴影。
- **毛玻璃层全局禁加 `opacity` 入场过渡**：所有带 `backdrop-filter` 的浮层/面板入场必须保持 `opacity: 1` 首帧直出，仅允许 `transform` 位移或微缩过渡（`packages/canvas/src/ui/motion/motion.css`），防止 Chromium 在 `opacity 0→1` 期间挂起毛玻璃模糊；透明外层容器亦不得施加 `opacity < 1` 阻断子层合成。
- **液态玻璃与状态栏间距**：右侧竖向工具栏（`.canvas-controls .ui-tool-capsule`）悬停时切换至液态玻璃令牌（`--liquid-glass-surface` / `--liquid-glass-filter` / `--liquid-glass-shadow` / `--liquid-glass-bubble-bg`）；右下角状态按钮组（`.workspace-status-controls`）统一保持 `8px` 间距。
- **透明降级**：在 `@supports not (backdrop-filter)` 或 `@media (prefers-reduced-transparency: reduce)` 下，毛玻璃与液态玻璃统一回退为 `--glass-surface-opaque` 且关闭模糊滤镜。

## 2. 双主题语义令牌体系

- **双主题成对映射**：Light（`:root`）与 Dark（`:root[data-theme="dark"]`）必须成对定义全部核心语义色，禁止只改单一主题或留空回退。
- **表面层级**：`--colors-canvas`（画布底）→ `--colors-surface`（卡片/面板面）→ `--fill-hover` / `--fill-selected` / `--fill-control`（交互态填充）→ `--glass-surface`（悬浮毛玻璃层）；设置侧边栏遵循「不透明面板 → 分组卡片（`--colors-canvas`）→ 控件（`--colors-surface` / `--fill-control` / `--fill-thumb`）」。
- **文本与语义高亮**：四级中性文本（`--colors-text` 至 `--colors-text-disabled`），核心正文与次级文本对画布/表面背景在双主题下均须满足 WCAG AA（`≥ 4.5:1`）。语义色按职责严格分界：`--colors-primary` 主操作、`--colors-inspect` 元素检查与聚焦环（`--focus-ring`）、`--colors-review` 评论标注、`--colors-success` / `--colors-warning` / `--colors-danger` 状态反馈。

## 3. 排版与紧凑尺寸密度

- **字体与字阶**：正文走 `--typography-family` 系统无衬线字体栈，代码/数值走 `--typography-mono-family`。全站仅用 8 档语义字阶（`title-lg` 15/22、`title` / `body` 13/20、`label` / `label-strong` / `body-sm` 12/16、`caption` / `mono-sm` 11/14），并随 `:root[data-font-size="large" | "xlarge"]` 通过 `--ui-font-scale` 等比缩放。
- **4/8px 栅格与定高控件**：间距严格落在 `2 / 4 / 8 / 12 / 16 / 24 / 32px` 阶梯（`--spacing-xxs` 至 `--spacing-xxl`）；核心控件定高为 `--section-header-height: 28px`、`--field-height: 28px`、`--list-row-height: 32px`、`--tool-button-size: 32px`。`.ui-panel-header` 实高 `40px` 与工作区顶栏偏移 `--panel-header-height: 48px` 保持语义分离；画板标题行 `.board-title-row` 强制定高 `var(--field-height)` 防抖动。

## 4. `src/ui/` 单一组件收口原则、4 条工程铁律与白名单例外

### 画布组件库与主题 4 条工程铁律

1. **写 UI 前必跑 CLI 查资产**：新增或修改画布界面前，先在仓内运行 `npx astryx component <Name> --zh --dense`、`npx astryx search <关键词> --json` 或 `npx astryx theme list --json`（仓根已配 `astryx.config.mjs` 与 `@astryxdesign/cli` 开发依赖）查询现有基础组件、`@zhoujieh/miyoo-design` 工作台原语及标准 Props（如禁用态统一用 `isDisabled` 而非原生 `disabled`），严禁凭记忆盲猜属性或重复手搓已有基础件。
2. **统一走 `MiYooProvider` + `canvasTheme` 主题机制**：画布工作台根与 Portal 挂载统一经 `packages/canvas/src/ui/controls.jsx` 导出的 `MiYooProvider` 与 `canvasTheme`（源自 `@zhoujieh/miyoo-design/themes/canvas` 的 `defineTheme` 构建产物）驱动浅/深主题；新增视觉或组件变体定制优先走 `canvasTheme` 语义令牌与组件槽位，严禁业务侧裸挂 `Theme` 或 `neutralTheme`。
3. **存量触碰即收敛、严禁新增 `.astryx-*` 私改**：未列为画布专属层（毛玻璃合成层、多背景色板、画板设备框、连线与 AI 光晕）的历史样式包装与旧布局糖采取「增量必用原生组件与主题、存量改到哪处顺手收敛哪处」策略；严禁新写任何私抓 `.astryx-*` 内部类名的覆盖样式（由 `ui-boundary.mjs` 静态棘轮强守卫，未登记 CSS 上限为 `0`，存量 6 个基线文件只减不增）。
4. **跨项目通用能力按需分层沉淀**：新交互、光效或动效原语先在画布产品内打磨定稿，仅当出现第 2 个真实跨项目消费方且完全剥离画布业务状态后，再补齐 `.doc.mjs`（重依赖按子路径 + optional peer 隔离）上浮至 `zhoujieh/miyoo-design`。

### 收口边界与已验收白名单

- **组件与三方库收敛**：基础控件（`@astryxdesign/*`、`@zhoujieh/miyoo-design`）、图标（`lucide*` / `morphicons`）、动效库（`motion*`）与 WebGL Shader（`@paper-design/shaders-react`）均须收敛于 `packages/canvas/src/ui/` 统一封装；业务目录只做状态编排与布局组合。
- **样式与内联 `style` 边界**：`src/ui/` 之外的业务 CSS 禁止写 `border-radius`、`box-shadow`、`transition`、`@keyframes` 与颜色字面量；`src/ui/` 之外的 `.jsx`/`.tsx` 内联 `style={{ ... }}` 仅放行动态坐标、尺寸、变换与 CSS 自定义属性（`--*`），禁止硬编码颜色字面量、`borderRadius`、`boxShadow`、`transition`。
- **已验收白名单（与 `packages/canvas/audit/ui-boundary.mjs` 严格一一对应，新增禁扩）**：

| 边界项 | 允许模块（相对 `packages/canvas/src/`） | 例外依据 |
| --- | --- | --- |
| `@xyflow/react` | `flow/flow-adapter.jsx`、`flow/link-anchors.jsx` | 画布视口与连线引擎适配层 |
| `@dnd-kit/*` | `workspace/scene-nav.jsx` | 左侧场景树拖拽排序 |
| `perfect-cursors` | `agents/agent-cursors.jsx` | 协作 Agent 光标平滑插值 |
| `motion/*` | `agents/agent-cursors.jsx`、`agents/agent-picker-popover.jsx`、`agents/agent-status-pill.jsx`、`agents/effort-elastic-slider.jsx`、`canvas/canvas-toolbar.jsx`、`review/review-tools.jsx` | 已验收物理微交互与 Dock 放大（后续新动效须收进 `ui/motion/`） |
| `@paper-design/shaders-react` | `agents/agent-aurora-glow.jsx` | 画板 AI 工作态 `PulsingBorder` 流动光晕 |
| 内联 `style` 外观属性 | `board/device-frame.jsx` | 加载骨架条使用 `borderRadius: 'var(--spacing-1)'` |

## 5. 交互动效规范

- **统一实现与自然减速**：常规动效统一经 `packages/canvas/src/ui/motion/index.jsx` 与 `packages/canvas/src/ui/motion/motion.css` 声明。遵循自然减速原则：进入用 `--ease-out`（`cubic-bezier(.2,.8,.2,1)`），退出用 `--ease-in` 且 `--motion-exit: 120ms` 短于进入，尺寸/高度/滑块用 `--ease-in-out`，**不强制回弹**。
- **常规动效与特色物理/Shader 分界**：
  - 常规控件与浮层（悬停、按下、选中、侧栏、弹层、Tooltip、吸附参考线、列表增删、连线流光）严格使用 CSS 令牌过渡。
  - **评论指针**：外层锚点零延迟贴合，内层 `.canvas-comment-pointer-shell` 由 `usePointerMotion` 按横向速度轻倾（`≤ ±12°`）与纵向微形变，停下约 `100ms` 轻阻尼（`ζ ≈ 0.8`）单次前点归零休眠。
  - **AI 工作态光晕**：`PulsingBorder`（`packages/canvas/src/agents/agent-aurora-glow.jsx`）精准贴合 `.board-surface` 四周圆角，与常规 UI 动效明确分界，无 WebGL2 时自动降级。
- **高频路径与减敏红线**：拖拽、缩放、平移、滚轮等高频路径禁止给 `transform` / `left` / `top` / `width` / `height` 加 `transition`（必要时用 `transition: none` 守卫）；所有过渡在 `@media (prefers-reduced-motion: reduce)` 下必须降级为瞬时切换或静默淡入。

| 交互类别 | 标准行为 | 时长 / 缓动令牌 |
| --- | --- | --- |
| 按钮 / 列表行 / 菜单项悬停与按下 | 填充与前景色淡入，不位移、不缩放 | `--motion-fast` / `--ease-out` |
| 选中态与分段滑块 | 颜色淡入；滑块连续平移动效 | `--motion-fast`；滑块 `--motion-base` / `--ease-in-out` |
| 毛玻璃面板 / 弹层 / 菜单入场与退场 | 入场 `opacity: 1` 仅位移/微缩；退场同步淡出且更短 | 入 `--motion-base` / `--ease-out`；出 `--motion-exit` / `--ease-in` |
| Tooltip / 选中框 / 吸附参考线 | 纯透明度淡入淡出，端点不插值 | `--motion-fast` / `--ease-out` |
| 列表增删 | 行高与透明度连续展开或收起 | 入 `--motion-base` / `--ease-in-out`；出 `--motion-exit` / `--ease-in` |
| 连线悬停与点击定位 | 悬停 1150ms 单向流光；点击脉冲 240ms + 目标板双路光带 460ms | 见 `ui/motion/motion.css`（减敏下静默高亮） |

## 6. 文案克制红线与 Do's and Don'ts

- **面板零冗余文案**：检查器、浮层与抽屉仅保留可操作控件与必要数据字段，不写说明性、引导性或状态性长句；设置侧边栏不重复写与外层语义相同的组标题。

| Do's（应当） | Don'ts（禁止） |
| --- | --- |
| 写 UI 前先跑 `npx astryx search` / `component --zh --dense` 查原语与标准 Props（如 `isDisabled`） | 凭记忆盲猜组件 Props（如误传 `disabled`）或重复手搓已有基础件 |
| 工作台与 Portal 统一挂载 `MiYooProvider` + `canvasTheme`，新增变体优先走主题令牌与槽位 | 业务侧裸挂 `Theme` / `neutralTheme`，或在 CSS 中新增 `.astryx-*` 私有类名覆盖 |
| 全部颜色、圆角、间距、字阶与动效均引用 `tokens.css` 变量 | 在业务 CSS 或 JSX `style` 中硬编码 `#hex` / `rgb()` / 圆角 / 阴影 / `transition` |
| 复用 `src/ui/` 封装的基础组件、图标与动效原语 | 在业务目录直接 `import` `@astryxdesign`、`@zhoujieh/miyoo-design`、`lucide*`、`motion*` 或 Shader 库 |
| 毛玻璃浮层首帧 `opacity: 1` 直出，仅对 `transform` 做入场过渡 | 给带 `backdrop-filter` 的浮层或其透明父壳加 `opacity 0→1` 入场过渡 |
| 双主题成对维护语义色，并验证 WCAG AA 对比度与减敏/降透回退 | 仅调整浅色主题或忽略 `prefers-reduced-motion` / `prefers-reduced-transparency` |

## 7. 自动化守卫矩阵

| 守卫层级 | 校验入口 | 守卫范围 |
| --- | --- | --- |
| **静态脚本强守卫** | `scripts/check-docs.mjs` | `DESIGN.md` 行数/字符预算、YAML 令牌头 ↔ `tokens.css` 对账、`@规格/*.md` 与仓库路径存在性、`规格/*.md` 字符上限 |
| **静态脚本强守卫** | `packages/canvas/audit/ui-boundary.mjs` | `src/ui/` 组件/图标/`motion`/Shader 依赖进口边界、业务 CSS 样式禁令、业务 JSX 内联 `style` 外观属性拦截、全量 `.css` 的 `.astryx-*` 选择器棘轮门禁（未登记文件上限 `0`，存量 6 个基线文件只减不增） |
| **静态脚本强守卫** | `packages/canvas/test/design-tokens.test.mjs` | 双主题语义色成对完整性、核心文本 WCAG AA 对比度、降敏/降透/`@supports` 回退块、`.board-title-row` 定高与栅格变量 |
| **静态脚本强守卫** | `scripts/check-repo-conventions.mjs` | 代码文件名 `kebab-case`、包版本一致性与仓库规范 |
| **E2E 运行时守卫** | `packages/canvas/e2e/` | 真实浏览器下的毛玻璃渲染、键盘/手势、连线路由、修改单闭环与多主题截图回归 |
| **人工设计评审** | PR 视觉与交互走查 | 信息层级密度、新交互手感、文案克制与白名单收敛决策 |
