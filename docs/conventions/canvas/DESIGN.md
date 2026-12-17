# 画板 UI 与交互约定（DESIGN）

> 本文档固化 `packages/canvas/` 已定稿的界面与交互原则，所有基础视觉令牌以 [`packages/canvas/src/tokens.css`](../../../packages/canvas/src/tokens.css) 为唯一真相源，组件与样式边界由 `packages/canvas/audit/ui-boundary.mjs` 自动校验。

## 1. 画板容器原则

- **全屏容器与透明安全区**：画板在 App 容器下仅提供全屏容器（`packages/canvas/src/board/device-frame.jsx`），顶部状态栏与底部 Home 指示条以透明浮层（`data-overlay="true"`）叠在内容之上，不额外占位裁剪页面高度。
- **如实透传环境事实**：通过 `packages/canvas/src/board/board-bridge.jsx` 与 `packages/server/src/bridge/container.js` 如实注入当前设备的安全区数值（`safeArea` / `env()`）、客户端类型、版本与 App 宿主标识；**不代画导航栏、不自动判断业务页面是否适配、不做静默回退**，容器适配细节见 `examples/container-adapters/README.md`。

## 2. 面板克制原则

- **面板零冗余文案**：检查器与浮层面板（`packages/canvas/src/inspector/inspector-panel.jsx`）只保留可操作控件与必要数据字段，不留任何说明性、引导性或状态性冗余文字；样式编辑直接面向设计属性操作。
- **画板标题行定高与按需控件**：`.board-title-row`（`packages/canvas/src/workspace.css`）固定使用 `--field-height`（`28px`）高度不抖动；画板信息按钮仅在悬浮、选中或聚焦时显现，右侧返回箭头（`.board-title-back`，`packages/canvas/src/flow/flow-adapter.jsx`）仅在单选该画板且宿主栈可返回时显示。

## 3. 隐藏辅助内容后仍可操作

- 点击右侧工具栏眼睛按钮或按 `⌘/Ctrl+.` 隐藏辅助内容（`overlays = false`，`packages/canvas/src/canvas/canvas-toolbar.jsx`）时，仅收起桌面侧栏、连线、对齐辅助线与被动标注钉；**仍可正常发起标注/评论及编辑元素/画板属性**（`packages/canvas/src/canvas/canvas.jsx`、`packages/canvas/src/review/canvas-review.jsx`）。

## 4. 评论与头像

- **头像展示规范**：就地评论气泡与修改单条目卡片复用 `CommentEntryCard` 与 `ReviewAvatar`（`packages/canvas/src/review/comment-components.jsx`），统一展示 28px 作者头像、名称与相对时间，列表操作收敛于右上角更多菜单。
- **自定义与预设头像**：在右上角全局设置菜单「个人信息」（`packages/canvas/src/workspace/global-settings-menu.jsx`、`packages/canvas/src/review/review-author-popover.jsx`）中，支持上传自定义头像（PNG / JPEG / WebP，经 `packages/canvas/src/review/review-author.mjs` 校验与本地持久化），也支持选用内置 6 款 MiYoo 品牌风格插画头像（`packages/canvas/src/review/review-portraits.mjs`）。设置侧边栏采用「不透明面板 → 分组卡片（`--colors-canvas`）→ 控件（`--colors-surface` / `--fill-control` / `--fill-thumb`）」三级表面层级，间距按 4/8 栅格（面板与卡片内边距 16、行距 16、标签到控件 8），不使用重复的组标题。

## 5. 修改单唯一入口

- **统一展示与交接**：样式检查器属性改动、就地备注评论以及后续扩展类型，统一聚合至右侧工具栏独立首分组的修改单/Agent 状态入口与左侧展开的修改单浮层（`packages/canvas/src/canvas/canvas-toolbar.jsx`、`packages/canvas/src/inspector/unified-change-sheet.jsx`、`packages/canvas/src/inspector/change-sheet-model.mjs`），经同一套修改单批次闭环与协作 Agent 交接。
- **逐项验收与沿原条目补评**：Agent 仅可回报至「待验证」（`done`），由用户对照页面刷新结果逐项标记「已验证」（`verified`）；若验收未通过，沿原条目继续回复评论描述修改点，不另起孤立任务。

## 6. 动效标准

- **统一动效实现**：标记落点、气泡展开、面板高度过渡、列表增删与回复相关动效统一通过 `packages/canvas/src/ui/motion/index.jsx`（接入 `motion` 库）与 `packages/canvas/src/ui/motion/motion.css` 实现。
- **曲线与减敏**：动效遵循丝滑、连续、自然减速原则（使用 `--ease-out` / `--ease-in-out` 与 `--motion-fast` / `--motion-base` / `--motion-slow` / `--motion-stack` 时长令牌），不强制回弹，且严格响应 `@media (prefers-reduced-motion: reduce)`；非 `packages/canvas/src/ui/` 目录禁止私自编写 `transition` 或 `@keyframes`。

## 7. 视觉令牌参考

- 全量 CSS 变量定义于 [`packages/canvas/src/tokens.css`](../../../packages/canvas/src/tokens.css)，并由 `packages/canvas/test/design-tokens.test.mjs` 守卫数值一致性，语义分为以下层次：
  - **画布与表面层级**：`--colors-canvas`、`--colors-surface`、`--fill-hover` / `--fill-selected` / `--fill-control`、`--glass-surface` 与 `--elevation-*` 浮层边框阴影；通过 `:root[data-theme="dark"]` 提供深色主题完整映射。
  - **文本与语义高亮**：`--colors-text*` 四级文本对比度，`--colors-review`（标注）、`--colors-inspect`（元素检查与聚焦环 `--focus-ring`）、`--colors-success` / `--colors-warning` / `--colors-danger` 状态色，以及与工作台隔离的 `--colors-device-*` 画板设备色。
  - **字阶、尺寸与动效**：`--typography-*` 字阶体系（随 `:root[data-font-size="large" | "xlarge"]` 等比缩放 `--ui-font-scale`），`--rounded-*`、`--spacing-*`、`--panel-header-height` / `--field-height` / `--tool-button-size` 等栅格尺寸，以及 `--motion-*` 时长与缓动令牌。
