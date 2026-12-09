# 任务书：P4-d 原画板 UI 像素级对齐还原（执行者：Codex）

**选用**：codex / gpt-6.2-sol / high / 理由：对照原画板只读源码逐项还原用户已精调的全部界面 UI、布局结构、动效与 CSS 细节，同时无损保留已重构的 Astryx 修改单能力与 P3/P4 全部交互和端到端测试。

## 目标与原因

用户明确指出：「**之前我都调好的界面UI必须原封不动的搬过来，我可不想再调一遍。**」

逐文件核对原画板只读源码（路径见本机 `docs/local/p4c-source.txt`）与当前 `p4-bridge` 后，发现当前前端在多处偏离了原画板已调好的视觉与交互结构：

1. **右栏检查器结构走样**：当前永远显示标题「检查器」，`preview` 态堆了画板文字/统计/大按钮/重复设备下拉，`edit` 态硬塞了三段 Tab 条、大号「点选页面元素」按钮与元素概要卡片，`comment` 态顶部塞了画板文字和大号「评论作者」输入框；而原画板右栏按模式纯净切换为「修改单（标题栏放 `DeviceSelector`）」/「元素 `StyleInspector`（标题=元素名，顶栏=撤销+CSS 开关，直接 6 组双列）」/「评审标注（干净 `List`）」。
2. **底部工具栏走样**：丢了竖分隔线（`Divider orientation="vertical"`）、丢了激活态黑底白字高亮（`.canvas-controls .astryx-button[aria-pressed="true"]`）、改了原按钮标签并在末尾多加了 `?` 按钮。
3. **评注钉与悬浮卡片/输入框走样**：原画板是 28px 蓝色水滴钉（`border-radius: 14px 14px 14px 3px`，`translateY(-100%)` 尖角精准指向锚点）**本体原地 160ms 平滑变形展开**为白底摘要气泡；新建/详情悬浮卡是 320px 宽 + 160ms 缩放动画 + **框内右下角内嵌紫色发送按钮（`#9533ec`）**的无边框 `AnnotationInput` + 详情顶栏仅图标按钮（`Check`/`RotateCcw` + `X`）+ 横向可滚附件条。当前被改成了外挂方块气泡、上下两层按钮条与大字灰色状态按钮。
4. **精调 CSS 规则遗失**：原 `workspace.css` 与 `review-tools.css` 中的 `.workspace-inspector` 过渡动效变量、`.inspector-title`/`.inspector-footer` 高度与细分隔线、按钮按压微动、`.canvas-inspector-columns` 自适应 `auto-fit` 网格、pointer 模式下焦点轮廓抑制规则等有多处遗漏。

本任务（P4-d）将上述所有原画板已调好的界面 UI **原封不动还原**，同时保留两项已确认的新增需求：
- **修改单界面**保持按 `@astryxdesign/core` 重构的设计（融入原画板右栏「修改单」面板位置与底部 `LayoutFooter`，并保留宽屏三视图交接弹窗）；
- **不做录音**（无录音按钮与 `R` 键），保留 P3 画板属性写回、P4 真实页面桥、真实滚动坐标标注与评论图片/视频附件。

## 范围与环境

- 分支与起点：当前工作区与分支 `p4-bridge`（基线包含 `ebb4e44` 及本任务书提交）。完成后分多次提交到 `p4-bridge` 并推送 `origin p4-bridge`，不动 `main`，不强推。
- 原画板只读参考目录：路径见本机 `docs/local/p4c-source.txt`（已忽略）。**严禁修改原目录内任何文件**；**严禁将原目录绝对路径或旧项目词表写入任何已跟踪文件**。
- 允许改：`packages/canvas/`、`PROVENANCE.md`、`README.md`、`.gitignore`。
- 不许碰：`docs/plan/`、`docs/tasks/`、`docs/conventions/`、`packages/schema/`、`packages/server/`、`probes/`、`worker/`、`lib/`、`mcp/`、`server/probe-server.mjs`、`orca-plugin.json`、`examples/`、`package-lock.json`。
- 依赖：**不新增任何 npm 依赖**。
- 先读本仓 `CLAUDE.md` 与 `AGENTS.md`，全部「共同约束」均适用。

## 要做的事

### 1. 100% 还原底部工具栏（`packages/canvas/src/canvas-toolbar.jsx` + `workspace.css`）

严格对照原画板 `src/canvas-toolbar.jsx` 与 `src/workspace.css`（168-184 行）：
- 按钮顺序与文案（不含录音键）：
  1. `编辑元素`（`V`，`MousePointer2`）
  2. `添加标注`（`C`，`MessageSquarePlus`；移动端未激活态保持与原画板一致）
  3. **`<Divider orientation="vertical" />`**（严格恢复！）
  4. `ZoomMenu`（`ZoomIn`）
  5. `显示全部`（`⌘0`，`Scan`）
  6. `聚焦当前页面`（`Focus`）
  7. `隐藏/显示侧栏和画布辅助内容`（`EyeOff` / `Eye`）
  - 窄屏抽屉模式下才显示 `打开检查器`（如有需要）。
  - **去掉工具栏里多出来的 `?` 图标按钮**（`?` 快捷键面板仍通过键盘 `?` 键完整可用，并在快捷键一览里保留；确保原工具栏干净一致）。
- 严格恢复原 `workspace.css` 样式：
  - `.canvas-controls .astryx-divider[data-orientation=vertical] { height: var(--spacing-5); }`
  - `.canvas-controls .astryx-button[aria-pressed="true"] { background: var(--color-text-primary); color: var(--color-background-surface); }` 及 `:hover` 态（黑底白字高对比高亮！）
  - `.canvas-controls .astryx-card { overflow: visible; }`
  - `.canvas-shortcut-tip` 与 `aria-disabled="true"` 透明度 `0.45`。

### 2. 100% 还原右栏模式切换架构与 `StyleInspector`（`workspace.jsx` + `style-inspector.jsx` + `style-drafts.jsx` + `style-change-sheet.jsx`）

严格对照原画板 `src/workspace.jsx`（232-240、319-325 行）、`src/review-tools.jsx`（398-407 行）与 `src/style-inspector.jsx`（172-232 行）：

- **彻底删除 `edit` 模式下顶部多出来的「画板 / 元素 / 修改单」三段 `SegmentedControl`、大号「点选页面元素」按钮与元素概要 `Card`！**
- **彻底删除 `preview` 和 `comment` 模式下右栏顶部乱堆的画板标题/尺寸/路径文本！**
- **按原画板的纯净三态面板结构运作**：
  1. **默认/预览态（`mode === 'preview'`）→ 右栏为「修改单」面板**：
     - 使用 `InspectorPanel title="修改单" className="style-handoff"`；
     - **标题栏右侧 `actions` 放 `DeviceSelector`**（原画板精调位置！ghost 变体显示当前设备型号，点开分组选择设备或「自定义尺寸…」，变更仍走 P3 写盘与历史）；
     - 内容区承载 P4-b 重构的 Astryx 修改单内容（无改动时简洁空态；有改动时按页面分组的差异卡片、Token 引用、行内备注、定位/编辑/单项与元素还原）；
     - 底部使用原画板的 `<LayoutFooter padding={3} className="inspector-footer">`，放主次操作按钮（如「查看与导出」打开三视图交接弹窗、`复制修改单`、有改动时的「清空」确认）。
  2. **编辑态（`mode === 'edit'`，按 `V` 或点工具栏「编辑元素」）→ 直接进入元素点选，不再需要二次点击大按钮！**：
     - 切入 `edit` 模式且当前选中画板桥就绪时，**自动开启 `setInspectMode({ active: true })`**（与原画板按 `V` 即刻可悬停点选元素完全一致）；
     - **当已选中页面元素时**：右栏直接渲染原画板 `StyleInspector`：
       - `InspectorPanel title={element.label || element.tag} className="canvas-style-inspector"`；
       - 标题栏右侧 `actions` 只有原画板精调的按钮：**撤销（`Undo2`，带 `⌘ / Ctrl + Z` 提示）**、重做（若需要仅在有重做历史或保持极简）与 **编辑 CSS 值（`Code` 图标，`aria-pressed={css}`）**；
       - 若页面刷新存在待重放草稿，在顶部用紧凑一条提示条提供「重新应用草稿」；
       - 下方直接无缝渲染原画板 6 组 `InspectorSection`（位置 / 布局 / 外观 / 排版 / 填充 / 描边），完全按原画板 `style-inspector.jsx` 布局、间距、字体与 `TokenPicker` 触发器！
     - **当未选中页面元素时**（刚按 `V` 尚未点元素，或点击画布空白清除了元素选中，或当前画板是非实时/占位/图片板）：
       - 右栏渲染 `InspectorPanel title="画板属性"`，标题栏右侧放 `DeviceSelector` + 撤销/重做图标按钮，内容区是 P3 的 `BoardProperties`（标题/设备/状态/主题/连线标签写盘），顶部如当前板为桥就绪实时页可附一行极轻 `caption` 提示「点击页面内元素编辑样式」；
       - 这样既 **100% 保留了原画板点选元素后的纯净 `StyleInspector` UI**，又 **100% 保留了 P3 画板属性写盘与全部回归能力**！
  3. **标注态（`mode === 'comment'`，按 `C` 或点工具栏「添加标注」）→ 右栏为「评审标注」面板**：
     - `InspectorPanel title="评审标注"`；
     - 内容区直接渲染原画板精调的 `CanvasReviewPanel`（`.review-inspector` 内 `List` + `ListItem` 双向联动高亮列表；孤立标注仅在存在时以紧凑小节显示）；
     - **移除占据正文顶部的大号「评论作者」输入框**！改在「评审标注」标题栏右侧放一个极轻量的图标/文字 Popover（如小头像/铅笔图标 `aria-label="设置评论作者"`，点击弹出紧凑 Popover 修改作者名），默认状态下右栏视觉与原画板 100% 一致！

### 3. 100% 还原评注钉、悬浮输入卡、详情卡与回复框 UI（`review-position.jsx` + `canvas-review.jsx` + `workspace.css`）

严格对照原画板 `src/review-tools.jsx`（59-288 行）、`src/canvas-review.jsx`（426-483 行）与 `src/review-tools.css`（1-142 行）：

- **水滴评注钉本体原地变形展开（`ScreenPin`）**：
  - 完整照搬原画板 `ScreenPin` 的 DOM 结构与 CSS（`.canvas-screen-pin`）：
    - `position: fixed; transform: translateY(-100%);` 配合 `left = x - 6, top = y + 6`（夹紧在视口边界内），让左下角 `3px` 尖角精准对准标注坐标；
    - 平时 `28×28`，`border: 2px solid white; border-radius: 14px 14px 14px 3px; background: var(--review-accent-blue); color: white; box-shadow: 0 2px 8px #0005;`；
    - 悬停或聚焦且未选中、非聚合时：`data-expanded="true"`，**按钮本体**通过 `160ms ease` 过渡平滑展开为实际测量尺寸（隐藏 `.canvas-screen-pin-measure` 测量），变为白底 `#ffffff`、灰边框 `#d5dbe4`、深字 `#1c2026`、`border-radius: 12px 12px 12px 3px`，内部 `.canvas-screen-pin-number` 淡出、`.canvas-screen-pin-summary`（`#序号 · 时间` + 最多 3 行内容）淡入！
    - 侧栏悬停对应行时 `data-nudge="true"`：`transform: translateY(-100%) translate(2px,-2px) scale(1.08)`；
    - 保留缩放 `< 0.999` 时屏幕间距 `< 28px` 的聚合钉（`data-cluster="true"`）与点击放大，以及「`…`」停泊草稿钉（保留 `Tooltip`「恢复未提交标注」）和已解决钉的区分样式；
    - 保留 P4-a 真实滚动坐标对齐公式（`docY = (item.scrollY ?? 0) + item.point.y * refH`，显示 `y = docY - currentScrollY`）。
- **悬浮新建输入卡与详情卡（`AnnotationOverlay` + `CanvasDraftForm` + `AnnotationDetail`）**：
  - 宽 `min(20rem, calc(100vw - 16px))`（320px），`z-index: 1000`，入场动画 `canvas-annotation-enter 160ms ease both`；
  - **新建态（`compact`）**：`Card elevation="high" padding={1}`，内含原画板单框 `.canvas-comment-composer` → `.canvas-comment-control` → 无边框透明 `AnnotationInput` + 右下角绝对定位 `.canvas-comment-actions`（紫色发送按钮 `--canvas-highlight: #9533ec`，禁态淡灰），**不另起一行放取消/保存按钮栏**（按 `Esc` 取消/停泊，`Enter` 提交，`Shift+Enter` 换行）；
  - **详情态**：`Card elevation="med" padding={3}`：
    - 顶部行：左 `Text type="supporting" color="secondary"`（`#序号 · 作者 · 时间`），右只放紧凑图标按钮：`Check`/`RotateCcw`（标记已处理 / 重新打开，**删掉灰色大文字按钮**）+ `X`（关闭）；
    - 正文行与每条回复行：左 `.annotation-content`（正文或行内编辑 `.annotation-edit-form`），右 `AnnotationMoreMenu`（`…` 图标触发原画板风格的紧凑菜单：编辑 / 删除）；
    - 回复附件行：还原 `.annotation-images`（横向无滚动条可滚、`gap: var(--spacing-2)`）+ `.annotation-attachment`（圆角 `var(--radius-md)`、浅灰底 `#f2f3f5`、`max-width: 150px`）；
    - 底部常驻回复框：严格还原 `.canvas-reply-composer`（细边框 + `var(--color-background-muted)` 底色，聚焦变紫框 `--canvas-highlight`），单框内右下角绝对定位 `.canvas-comment-actions` 放「添加图片或视频（`secondary` `ImagePlus`）」+「发送回复（紫色 `primary` `ArrowUp`）」两个紧凑图标按钮！
- **侧栏评注列表（`ReviewInspector`）**：
  - 严格还原原画板 `CanvasReviewPanel` 的 `List` / `ListItem` 结构（`onClick` 直接定位，不额外手造奇怪样式的包装按钮），还原 `.review-sidebar-list .astryx-item` 圆角 `6px`、悬停浅灰 `5%`、高亮/选中淡蓝 `9%`、行尾 `.inspector-row-actions` 悬停/聚焦渐显。

### 4. 完整迁回原画板精调 CSS（`packages/canvas/src/workspace.css`）

逐段核对原画板 `src/workspace.css` 与 `src/review-tools.css`，补齐所有遗漏或被改偏的规则：
- `.astryx-selector [role="combobox"]:focus-visible { outline: none !important; }` 及 `html[data-input-modality="pointer"]` 下 `.astryx-selector:focus-within` / `.canvas-token-search:focus-within` 的轮廓抑制；
- `.workspace-inspector` 整套 `--inspector-response`、`--inspector-enter`、`--inspector-shift`、`--inspector-press`、`--inspector-rule` 变量，`.inspector-title` 固定 `min-block-size: calc(var(--size-element-md) + var(--spacing-3))`、`padding: var(--spacing-1) var(--spacing-3)`、`border-bottom: 1px solid var(--inspector-rule)`，`.inspector-footer` 顶边线，按钮与色块按压微动 `translate: 0 var(--inspector-press)`，`.inspector-feedback` 入场动画，以及 `prefers-reduced-motion` 降级；
- `.canvas-inspector-columns` 恢复为 `grid-template-columns: repeat(auto-fit, minmax(min(100%, 6em), 1fr))`；
- `.canvas-inspector-color-plane` 高度恢复 `160px` 与原白色圆点描边；
- `.canvas-pin-layer`（`z-index: 999`）、`.canvas-screen-pin` 全部原地变形规则、`.canvas-annotation-overlay`（`z-index: 1000`）、`.canvas-comment-composer` / `.canvas-comment-input` / `.canvas-reply-composer` 全部规则。

### 5. 更新端到端测试与视觉验收

- 同步更新 `packages/canvas/e2e/edit.mjs`、`bridge.mjs`、`style-handoff.mjs`、`annotations.mjs` 中因 UI 结构还原而变更的选择器（如：工具栏无 `?` 按钮改用键盘 `?`、按 `V` 直接进入元素点选无需点大按钮、评论作者通过标题栏作者入口修改、`preview` 态直接显示修改单面板、水滴钉原地展开断言 `data-expanded="true"` 的宽度变化等），**严禁降低任何功能与数据断言标准**！
- 全量跑通 `npm run build`、`npm test`、`npm run test:e2e`（四套全过）和 `node packages/canvas/check-provenance.mjs "$(cat docs/local/p4c-source.txt)"`（129 项来源哈希全一致）。
- 保存 4 张高清晰视觉验收截图到 `$TMPDIR/miyoo-p4d/shots/`，**逐张对照原画板视觉标准核查**：
  1. `01-preview-handoff.png`：默认预览态（原版工具栏含竖分隔线 + 右栏「修改单」面板含顶栏 `DeviceSelector` 与底部固定操作栏）
  2. `02-edit-style-inspector.png`：编辑元素态（工具栏黑底白字「编辑元素」激活态 + 页面高亮框 + 右栏原版 `StyleInspector`，标题为元素名，顶栏撤销/CSS 开关，直接 6 组双列控件）
  3. `03-comment-pin-and-detail.png`：评审标注态（工具栏黑底白字「添加标注」激活态 + 蓝色水滴钉原地展开白底气泡 + 320px 详情卡含紫色内嵌发送按钮与附件 + 右栏清爽「评审标注」列表）
  4. `04-handoff-dialog.png`：重构后的完整「样式修改单」三视图交接弹窗

## 验收标准

每条给出命令与实际输出，结论标注 **实测** 或 **推测**：

1. 构建与全量测试：`npm run build`、`npm test`（71+ 项全过）、`npm run test:e2e`（`edit.mjs`、`bridge.mjs`、`style-handoff.mjs`、`annotations.mjs` 四套全过）均退出 0。
2. 完整来源哈希核对：`node packages/canvas/check-provenance.mjs "$(cat docs/local/p4c-source.txt)"` 退出 0（129 项来源哈希一致），原只读目录未改动。
3. UI 像素级对齐实测清单：逐项确认并列出截图证据——①工具栏竖分隔线与黑底白字激活态；②`preview` 态右栏标题「修改单」+ 顶栏 `DeviceSelector` + 底部 `LayoutFooter`；③`edit` 态按 `V` 直接点选，选中元素后右栏无缝切为原版 `StyleInspector`（无 Tab 条、无点选大按钮、无元素概要卡）；④`comment` 态右栏清爽「评审标注」列表（无顶部堆叠画板文字与作者大框）；⑤水滴钉 `28×28` 尖角对齐 + 原地变形展开白底气泡；⑥新建/回复单框内嵌紫色发送按钮。
4. 仓库洁净：`git status` 干净，未碰禁止路径与 `package-lock.json`，新增行无用户目录绝对路径及旧项目词表词。

## 产出位置

- 代码分多次提交到 `p4-bridge`（例如：还原工具栏与工作区右栏三态架构 / 还原原版 StyleInspector 与精调 CSS / 还原水滴评注钉原地展开与紫色内嵌输入卡 / 更新端到端验收与来源登记），提交标题简短中文，末尾加 `Co-Authored-By: <你的模型名> <对应地址>`，推送 `origin p4-bridge`。
- 汇总写到 `packages/canvas/.summary-p4d.md`（加入 `.gitignore`，不入库），并在终端输出要点。

Placement: this machine (local), the user requested pixel-faithful restoration of their previously tuned UI.
