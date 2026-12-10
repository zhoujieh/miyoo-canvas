# 任务书 P6d：深浅两套主题与毛玻璃质感

选用：codex / gpt-6.2-sol / high。理由：改动面横跨全部样式，需要自行取舍变量化方案，且要重做对比度口径与普查，回归面最大。

## 目标与为什么

用户 2026-12-09 要求："全局样式我需要有毛玻璃的质感，还需要有深浅模式。" 此前规范明确"不使用毛玻璃"，现已改为规范内的明文要求。本任务让所有浮层成为毛玻璃，并提供浅色、深色、跟随系统三档主题。

## 依据

- `docs/conventions/DESIGN.md`：「Elevation & Depth」（毛玻璃参数、可读性硬规则、回退）、「Dark mode」（三档切换、实现原则、深色取值表）、「Colors」的主题一段。
- `docs/conventions/设计验收清单.md`：S12（深色 5 张）、普查新增项「深色主题」「毛玻璃」。
- 现状：`packages/canvas/src/tokens.css`（浅色 token）、`workspace.jsx` 的 `App` 里 `<Theme theme={neutralTheme} mode="light">`、`workspace.css` 里已有 `.workspace-glass`、`status-bar.jsx`、`packages/canvas/e2e/design-census.mjs`。

## 范围

允许改：
- `packages/canvas/src/tokens.css`（浅色与深色两组变量，含玻璃用的 `--glass-*` 变量）
- `workspace.jsx` 中 `App` 的 `Theme`、新增 `theme.mjs`（主题状态、`localStorage`、`prefers-color-scheme` 监听）与 `theme-toggle.jsx`、`status-bar.jsx`（把主题切换放进状态栏控件区）
- `packages/canvas/src/ui/primitives.css` 与 `workspace.css`、`agent-presence.css`、`flow-links.css`（**只改颜色、背景、阴影、模糊、边框色**，把字面量颜色换成 token 变量；不改布局与间距）
- 入口 HTML（`packages/canvas/` 下的页面模板，若有）：在首屏脚本里同步设置 `data-theme`，避免闪白
- `packages/canvas/e2e/design-census.mjs`、`design-screens.mjs`、`design-states.mjs`（普查加主题维度与玻璃口径对比度；S12 截图）与 `test/` 里的新增测试
- `docs/results/P6d结果.md`

不许碰：`flow-links.jsx` 的绘制逻辑与 `edge-routing.mjs`（P6a）、`inspector-panel.jsx`、`style-inspector.jsx`、`board-properties.jsx` 与 `workspace.jsx` 的 `inspector` 组装（P6b）、`PanelHeader` 的布局与 `workspace-header.jsx`（P6c）、页面桥相关代码、`packages/server`、`packages/mcp`、`packages/schema`、`design-exemptions.json`（不得新增豁免）。

## 要做的事

1. **变量化**：全部外壳样式只读 token 变量，清掉样式表里的浅色字面量（`#fff`、`#9533ec`、`rgba(24,24,27,…)` 等）。`--canvas-highlight` 改为 `var(--colors-inspect)`（`workspace.css` 里目前有两处定义，合并为一处），使连线、选中框随主题。页面桥注入的悬停高亮与测量叠层属于原样度登记，**不动**。
2. **深色 token**：按 DESIGN.md 的深色取值表落地 `[data-theme="dark"]`。逐项实测对比度；不达标可调整，但**每个调整值与实测对比度写入结果文档**，由负责人回写规范。协作者色板在深色下重新验证"一眼分出"（沿用规范规则，给出 3 个光标的实测 ΔE 或明度差）。
3. **主题切换**：三档（跟随系统 / 浅色 / 深色），默认跟随系统；控件放在左下状态栏控件区（图标按钮，悬停提示"主题：跟随系统/浅色/深色"，点击循环或弹小菜单均可，**用 `ui/` 原语**）。选择写入 `localStorage`（`try/catch`，读不到就用默认）。入口首屏同步应用，**不得出现先白后黑的闪烁**。`Theme` 的 `mode` 与 `data-theme` 同步。
4. **毛玻璃**：全部浮层（场景面板、检查器、评审、修改单面板、工具胶囊、顶栏胶囊、状态栏、菜单、气泡、对话框、抽屉）按 DESIGN.md 参数：半透明面、`backdrop-filter: blur(20px) saturate(1.4)`（含 `-webkit-`）、内外描边、规定阴影。`@supports not (backdrop-filter: …)` 与 `@media (prefers-reduced-transparency: reduce)` 回退不透明 `surface`。玻璃内的输入框与选中行用不透明或更高不透明度底，不做"玻璃套玻璃"。画布底与画板内容**不加模糊**。
5. **普查口径**：对比度按"浮层面叠在纯白与纯黑上取更差者"计算；`--theme light|dark` 两套都跑；`design-census.mjs --strict` 浅、深都 0 违例。普查 token 色表同时包含两套取值；新增变量同步进色表。

## 约束

- `CLAUDE.md` 共同约束全部适用；**不新增依赖**。
- 性能：`backdrop-filter` 不得套在随画布缩放平移的节点上；只放在固定定位的浮层。给出一次实测（Chrome 性能面板或 `Performance` API 的帧时间，密集夹具、35% 缩放下平移 3 秒）并写入结果文档，掉帧明显时降低模糊半径并说明。
- 不改变任何功能与布局；视觉之外的行为改动一律视为越界。
- 画板（设计稿）内容颜色不受外壳主题影响。

## 验收标准

1. `npm test` 全过；`npm run test:e2e` 全过；`annotations.mjs` 单独跑 3 次均通过。
2. `node packages/canvas/e2e/design-census.mjs --strict` 浅色与深色各退出码 0，不放宽阈值、不新增豁免；样式表内浅色字面量个数（`grep` 统计）改动前后对比写入结果文档，外壳样式文件中应降到 0（页面桥与原样度登记项除外，逐条列出）。
3. 截图：S1、S2、S4a、S6、S7 的浅色与深色各一张（1440×900），另加 S4a 玻璃细节的局部放大一张，存 `docs/results/p6d-shots/`。
4. 实测：刷新页面不闪白（用 CDP 在 `DOMContentLoaded` 前后各取一次根背景色并写入结果）；切到"跟随系统"后改变系统外观，页面实时跟随（可用 CDP `Emulation.setEmulatedMedia` 模拟）。
5. 结果文档按「任务 → 结果 → 证据 → 未解决问题」写，每条结论标注 **实测** 或 **推测**。

## 产出位置

- 分支：先 `git branch -m` 改名为 `p6d-theme`，`git push -u origin p6d-theme`。
- 结果：`docs/results/P6d结果.md`。
- 起点：`p5c-polish`。不合并、不碰 `main`。
