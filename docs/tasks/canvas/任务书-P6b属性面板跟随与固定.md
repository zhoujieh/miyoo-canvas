# 任务书 P6b：属性面板跟随选中对象、可固定右侧，并整理内边距与冗余文案

选用：codex / gpt-6.2-sol / high。理由：涉及画布坐标、缩放平移同步、与页面桥选中事件的联动，需要自行取舍实现，回归面广。

## 目标与为什么

用户 2026-12-09 的四条要求：
1. 属性编辑面板改为**跟随当前选中的元素**，同时支持**固定在右侧**显示。
2. 面板内间距缩进太多，需要优化；冗余提示文案需要去掉。
3. 没选中任何画板时，**不显示**属性面板（现状会显示一个只有"选择画板以查看信息"的空面板）。

## 依据

- `docs/conventions/DESIGN.md`：Layout 的「间距」（面板内边距统一 16px，标题、分组头、字段、列表行共用同一条左右边缘，分组箭头放右端）与「面板的位置与显示」两小节（本任务的规范依据，逐条照做）。
- `docs/conventions/设计验收清单.md`：S10、S11 两个新状态，普查新增项「面板内边距」「无选中无面板」「面板说明句」。
- 现状入口：`packages/canvas/src/workspace.jsx` 的 `inspector` 组装与 `#canvas-inspector` 容器；`inspector-panel.jsx`、`style-inspector.jsx`、`board-properties.jsx`、`canvas-inspector-controls.jsx`、`style-change-sheet.jsx`、`style-drafts.jsx`、`viewport-insets.mjs`。

## 范围

允许改：
- `packages/canvas/src/workspace.jsx`（仅限 `inspector`、`#canvas-inspector` 及与面板位置相关的状态；`App` 里的 `Theme` 不要动）
- `inspector-panel.jsx`、`style-inspector.jsx`、`board-properties.jsx`、`canvas-inspector-controls.jsx`、`style-change-sheet.jsx`、`style-drafts.jsx`、`viewport-insets.mjs`，新增 `floating-panel.jsx`（或同类命名）与对应 `.mjs` 纯函数
- `packages/canvas/src/workspace.css` 中**与检查器面板布局、内边距、分组头、字段排布有关的规则**（不要改颜色、背景、阴影、模糊，那些归 P6d）
- `packages/canvas/src/ui/primitives.css` 中 `SectionHeader`、`Field` 的间距与箭头位置（不要改 `PanelHeader` 与任何颜色类规则，那些归 P6c、P6d）
- `packages/canvas/e2e/design-states.mjs`、`design-census.mjs`、`design-screens.mjs`、`style-handoff.mjs`、`edit.mjs` 及 `test/` 中与面板有关的断言与新增断言
- `docs/results/P6b结果.md`

不许碰：`flow-links.*`、`edge-routing.mjs`（P6a）、`workspace-header.jsx`、`ui/index.jsx` 的 `PanelHeader`（P6c）、`tokens.css` 与主题相关（P6d）、`packages/server`、`packages/mcp`、`packages/schema`、`design-exemptions.json`。

## 要做的事

1. **跟随**：编辑模式下，选中页面内元素时面板贴在该元素旁（页面桥已提供选中元素的矩形，在父画布坐标中换算）；只选中画板时贴在该画板旁。位置策略、避让、平移缩放随动、对象出视口时的停靠，全部按 DESIGN.md 「面板的位置与显示」。位置计算写成纯函数（输入对象矩形、视口、需避让的矩形，输出面板位置与所在侧），放在 `.mjs` 里单测。
2. **固定**：面板头新增"固定到右侧 / 取消固定"图钉按钮（算在 3 个图标之内，关闭仍在最右）。固定即现有右侧停靠行为（保留调宽）。默认未固定（跟随）。状态存 `localStorage`，读写包 `try/catch`。抽屉布局（窄屏）不显示图钉，始终为抽屉。
3. **无选中无面板**：编辑模式且无选中画板时，不渲染属性面板（含固定状态），不留空壳与占位；工具栏的"属性 / 修改单"按钮保持可点，选中画板后面板出现。**预览模式的修改单面板、标注模式的评审面板不受影响**，仍按现有逻辑显示。
4. **内边距**：按 DESIGN.md 把面板内边距统一为 16px；去掉分组与字段外层的第二层缩进，使标题、分组头文字、字段左缘对齐；分组折叠箭头移到右端。检查器、画板属性、修改单侧栏、评审面板、场景面板的内容区都按此办（场景面板与评审面板只改内边距，不改结构）。
5. **删冗余文案**：删除"点击页面内元素编辑样式"与"选择画板以查看信息"，并全面巡检所有面板里的操作说明句（检查器、画板属性、修改单、评审、场景），按 DESIGN.md "面板里不写操作说明"处理：只保留对象名、数据、错误与状态提示、带真实入口的空状态。把**删除的每一句原文**列在结果文档里，保留的疑似说明句也列出并写明保留理由。

## 约束

- `CLAUDE.md` 共同约束全部适用；不新增依赖；原样度登记项（页面桥、标注钉等）不动。
- 面板定位不得引入每帧强制重排；平移缩放时用 `requestAnimationFrame` 合并更新，禁止在 React 渲染里读取布局造成抖动。
- 对象被面板遮住的情况必须避让；面板不得盖住工具胶囊、顶栏、状态栏。
- `tabIndex`、焦点管理与 `Esc` 行为保持：`Esc` 先取消元素选择再取消画板选择（沿用 `styles.dismissSelection` 逻辑）。
- 不改已有 e2e 的断言语义来迁就实现；只有因为"默认未固定、位置变化"导致选择器变化时才改，并在结果文档说明每处改动原因。

## 验收标准

1. `npm test` 全过，含新增的位置计算纯函数单测（覆盖：右侧放得下、右侧放不下换左侧、两侧都放不下贴边、避让工具胶囊、对象出视口）。
2. `node packages/canvas/e2e/design-census.mjs --strict` 退出码 0，且新增并通过：「面板内边距」「无选中无面板」「面板说明句」黑名单检查；S10、S11 两个新状态进入截图矩阵（S10 两个视口各一张；S11 先未固定、再固定各 1440×900 一张）。
3. `npm run test:e2e` 全过；`annotations.mjs` 单独跑 3 次均通过。
4. 实测：在带真实页面的画板（`examples/dense-v0/inspect.html`，起法见 `packages/canvas/e2e/design-states.mjs` 中 `runDesignStates` 的 upstream 做法）里选中 `#detail-3`，面板出现在元素旁；拖动画布平移、滚轮缩放，面板随动；点图钉后回到右侧；刷新后保持固定。截图存 `docs/results/p6b-shots/`。
5. 结果文档按「任务 → 结果 → 证据 → 未解决问题」写，每条结论标注 **实测** 或 **推测**。

## 产出位置

- 分支：先 `git branch -m` 改名为 `p6b-panels`，`git push -u origin p6b-panels`。
- 结果：`docs/results/P6b结果.md`。
- 起点：`p5c-polish`。不合并、不碰 `main`。
