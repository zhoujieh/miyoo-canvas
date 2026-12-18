# 画板 UI 与交互约定（DESIGN）

> 本文档固化 `packages/canvas/` 已定稿的界面与交互原则，所有基础视觉令牌以 [`packages/canvas/src/tokens.css`](../../../packages/canvas/src/tokens.css) 为唯一真相源，组件与样式边界由 `packages/canvas/audit/ui-boundary.mjs` 自动校验。

## 1. 画板容器原则

- **全屏容器与透明安全区**：画板在 App 容器下仅提供全屏容器（`packages/canvas/src/board/device-frame.jsx`），顶部状态栏与底部 Home 指示条以透明浮层（`data-overlay="true"`）叠在内容之上，不额外占位裁剪页面高度。
- **如实透传环境事实**：通过 `packages/canvas/src/board/board-bridge.jsx` 与 `packages/server/src/bridge/container.js` 如实注入当前设备的安全区数值（`safeArea` / `env()`）、客户端类型、版本与 App 宿主标识；**不代画导航栏、不自动判断业务页面是否适配、不做静默回退**，容器适配细节见 `examples/container-adapters/README.md`。

## 2. 面板克制原则

- **面板零冗余文案**：检查器与浮层面板（`packages/canvas/src/inspector/inspector-panel.jsx`）只保留可操作控件与必要数据字段，不留任何说明性、引导性或状态性冗余文字；样式编辑直接面向设计属性操作。
- **画板标题行定高与按需控件**：`.board-title-row`（`packages/canvas/src/workspace.css`）固定使用 `--field-height`（`28px`）高度不抖动；画板信息按钮仅在未处于多选（选中画板数 `< 2`）且悬浮、选中或聚焦时显现（多选时含悬停态一并隐藏），右侧返回箭头（`.board-title-back`，`packages/canvas/src/flow/flow-adapter.jsx`）仅在单选该画板且宿主栈可返回时显示。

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

### 6.1 交互反馈动效总表

同一类交互在任何面板、任何位置使用同一套动效；新增交互先在下表找类别，没有对应行时先补表再写代码。

**令牌**（定义于 `packages/canvas/src/tokens.css`，本次未新增令牌）：

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--motion-fast` | 120ms | 悬停、按下、选中、提示与小状态变化 |
| `--motion-base` | 180ms | 面板、弹层、菜单进入；高度与选中滑块过渡 |
| `--motion-slow` | 280ms | 标记等较大位移的确认动效 |
| `--motion-stack` | 320ms | 设备页栈推入与弹出 |
| `--motion-exit` | 120ms | 所有退出（消失）动效，短于进入 |
| `--ease-out` | `cubic-bezier(.2,.8,.2,1)` | 进入、悬停、选中、自然减速 |
| `--ease-in` | `cubic-bezier(.4,0,1,1)` | 退出（加速离场） |
| `--ease-in-out` | `cubic-bezier(.4,0,.2,1)` | 尺寸、高度与滑块的连续变化 |

**类别与标准动效**（「实现位置」指 `ui/motion/motion.css` 中的选择器组，或 `ui/motion/index.jsx` 的封装）：

| 交互类别 | 标准动效 | 时长 / 缓动令牌 | 实现位置 |
| --- | --- | --- | --- |
| 按钮、图标按钮、工具按钮：悬停 | 背景与前景色淡入，不位移、不缩放 | `--motion-fast` / `--ease-out` | `.ui-button`、`.ui-icon-button`、`.ui-tool-button` 等悬停组 |
| 按钮、图标按钮：按下 | 背景即时加深为按下色，不缩放 | `--motion-fast` / `--ease-out` | `:active` 与同一过渡组 |
| 列表行、菜单项、预设项、选项：悬停 | 填充淡入 `--fill-hover` | `--motion-fast` / `--ease-out` | 列表、菜单项、`.ui-preset-option`、`.ui-segmented` 未选项、`.canvas-token-option`、Agent 列表行等 |
| 选中（`aria-pressed` / `aria-checked` / 当前项） | 背景与颜色淡入；分段控件滑块连续移动 | 颜色 `--motion-fast`；滑块 `--motion-base` / `--ease-in-out` | 按钮与分段组；`.ui-segment-thumb` |
| 禁用 | 不响应悬停与按下，状态切换沿用同类控件的 `--motion-fast` | `--motion-fast` / `--ease-out` | 选择器排除 `:disabled` / `[aria-disabled="true"]` |
| 侧栏、面板出现 | 透明度与轻微位移进入 | `--motion-base` / `--ease-out` | `.desktop-panel`、`[data-motion-presence]` |
| 侧栏、面板消失 | 透明度与位移退出，短于进入 | `--motion-exit` / `--ease-in` | 同上 `[data-motion-exit]` |
| 弹层（dialog、drawer）、菜单、气泡出现与消失 | 缩放或位移进入，退出反向；菜单按锚点方向展开 | 进入 `--motion-base`，退出 `--motion-exit` | `[popover]`、`dialog.ui-dialog` / `ui-drawer`、`menu-*` presence |
| Tooltip | 只做透明度淡入淡出，无位移 | `--motion-fast` | `[popover][role="tooltip"]` |
| 画布元素：选中 | 选中框透明度淡入 | `--motion-fast` / `--ease-out` | `.ui-board-selection` |
| 画布元素：悬停高亮 | 标题信息、标记透明度淡入 | `--motion-fast` / `--ease-out` | `.board-title-info`、`.scene-edge-mark` |
| 画布元素：拖拽 | 位置不做过渡；拖拽中关闭选中框与浮动面板过渡，松手后由布局刷新落位 | 无（`transition: none`） | `[data-board-moving]`、`[data-space-pan]` 与 `:active` 守卫 |
| 画布元素：缩放 | 尺寸跟手，不做尺寸过渡（高频路径） | 无 | 手柄与尺寸直接写入 |
| 画布元素：吸附 | 对齐与间距参考线透明度淡入，端点不插值 | `--motion-fast` / `--ease-out` | `.ui-alignment-layer [data-motion-presence="guide"]` |
| 加载、成功、失败状态切换 | 状态徽标与提示淡入，提示轻微下落；连续状态（生成中）只用持续呼吸或旋转，不回弹 | 徽标 `--motion-base`；提示 `--motion-base` / `--motion-fast` | `.ui-change-state-badge`、`[data-motion-presence="notice"]`、`ui-motion-fade` |
| 列表增删 | 行高度与透明度连续展开或收起 | 进入 `--motion-base` / `--ease-in-out`；退出 `--motion-exit` / `--ease-in` | `[data-motion-presence="row"]`、`[data-motion-collapse]` |
| 评论指针：移动与停下 | 外层锚点零延迟贴合落点；内层按横向速度轻倾（≤±12°）与纵向微形变，停下后轻阻尼单次前点随即归零休眠（轻阻尼回正边界与 Dock/协作光标一致，不反复回弹） | 约 100ms 停下判定；轻阻尼（ζ≈0.8）连续积分（reduced-motion 跳过） | `usePointerMotion`（`ui/motion/index.jsx`）、`.canvas-comment-pointer-shell` |
| 连线：悬停方向与点击定位 | 悬停当前连线轻度加粗并沿路径单向流光提示方向，移开即复原；点击定位时高亮脉冲冲向目标板，落点处双路细光带沿圆角边框包抄汇合后淡出卸载（reduced-motion 降级为静默加粗与淡入淡出） | 悬停周期 1150ms；点击全程约 620ms（脉冲 240ms + 边框双路包抄 460ms） | `.flow-link-pulse`、`.ui-board-arrival-glow`（`ui/motion/motion.css`） |

**共同规则**：
- 进入用 `--ease-out`，退出用 `--ease-in` 且更短；尺寸与高度变化用 `--ease-in-out`。不使用弹簧与回弹曲线。
- 高频路径（拖拽、缩放、平移、滚轮）上不得给 `transform`、`left`、`top`、`width`、`height` 加 `transition`；需要时用 `transition: none` 守卫。
- 所有过渡必须在 `@media (prefers-reduced-motion: reduce)` 下降为淡入或直接无过渡。
- 悬停、按下、选中类过渡在 `ui/` 内统一登记到 `motion.css` 的选择器组，业务目录只写布局与颜色令牌，不私写 `transition`。

## 7. 视觉令牌参考

- 全量 CSS 变量定义于 [`packages/canvas/src/tokens.css`](../../../packages/canvas/src/tokens.css)，并由 `packages/canvas/test/design-tokens.test.mjs` 守卫数值一致性，语义分为以下层次：
  - **画布与表面层级**：`--colors-canvas`、`--colors-surface`、`--fill-hover` / `--fill-selected` / `--fill-control`、`--glass-surface` 与 `--elevation-*` 浮层边框阴影；通过 `:root[data-theme="dark"]` 提供深色主题完整映射。
  - **文本与语义高亮**：`--colors-text*` 四级文本对比度，`--colors-review`（标注）、`--colors-inspect`（元素检查与聚焦环 `--focus-ring`）、`--colors-success` / `--colors-warning` / `--colors-danger` 状态色，以及与工作台隔离的 `--colors-device-*` 画板设备色。
  - **字阶、尺寸与动效**：`--typography-*` 字阶体系（随 `:root[data-font-size="large" | "xlarge"]` 等比缩放 `--ui-font-scale`），`--rounded-*`、`--spacing-*`、`--panel-header-height` / `--field-height` / `--tool-button-size` 等栅格尺寸，以及 `--motion-*` 时长与缓动令牌。
