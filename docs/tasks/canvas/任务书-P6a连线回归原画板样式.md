# 任务书 P6a：连线回归原画板样式

选用：codex / gpt-6.2-sol / medium。理由：以已有代码为底原样回退，改动范围明确，主要工作是删除与验收脚本改口径。

## 目标与为什么

用户 2026-12-09 明确要求："连接线需要用我之前的样式，贝塞尔曲线的颜色样式那些。" P5c 把连线改成了灰色圆角折线加绕行，用户不要。本任务把连线整体恢复为原画板样式：紫色三次贝塞尔曲线、两端白点、箭头、紫底白字标签。

## 依据

- `docs/conventions/DESIGN.md` 的「连线与标签」节（已更新，是本任务的规范依据）与「Colors」里的例外条款。
- 原样底版：本仓分支 `p5a-shell` 的 `packages/canvas/src/flow-links.jsx`、`flow-links.css`，以及 `flow-adapter.jsx` 里 `edgeTypes` / 连线数据接入处。用 `git show p5a-shell:<路径>` 读取。
- 原则：**拷贝，不重写**（见 `docs/conventions/DESIGN.md` 的 Components 末段与负责人记忆里的原样迁移规则）。

## 范围

允许改：
- `packages/canvas/src/flow-links.jsx`、`flow-links.css`
- `packages/canvas/src/flow-adapter.jsx`（只改连线构建与 `edgeTypes` 接入）
- 删除 `packages/canvas/src/edge-routing.mjs`，以及只测它的测试
- `packages/canvas/test/design-state.test.mjs` 中与折线路由有关的断言
- `packages/canvas/e2e/design-census.mjs`、`design-screens.mjs`、`design-states.mjs` 中与折线、避障、`.flow-link-group [data-route]` 有关的部分
- `packages/canvas/check-verbatim.json`（给 `flow-links` 登记原样度）
- `docs/results/P6a结果.md`

不许碰：`tokens.css`、`ui/`、`workspace.jsx`、`workspace.css`、面板与检查器相关文件、`packages/server`、`packages/mcp`、`packages/schema`、`design-exemptions.json`（不得新增豁免）。其他 P6 分支同时在改这些文件，越界会造成合并冲突。

## 约束

- 本文件之上的 `CLAUDE.md` 共同约束全部适用；不新增依赖。
- `flow-links.css` 的颜色只读 `var(--canvas-highlight)` 与 `var(--canvas-highlight-width)`，不写色值字面量；这两个变量目前在 `workspace.css` 里定义，**不要改它们**，P6d 会让它们随主题变化。若 `--canvas-highlight-width` 在当前分支缺失，先在 `flow-links.css` 的根选择器里给兜底 `var(--canvas-highlight-width, 1.5px)`。
- 保留 P5c 已有的显示策略：概览档（缩放 < 60%）仅悬停或选中的连线显示标签。该策略在 `flow-adapter.jsx` / `flow-links.jsx` 外层实现即可，**不得改动曲线、颜色、端点、箭头、标签的绘制代码本身**。
- 点击连线与标签跳转到目标画板的行为必须保持（现有 e2e 覆盖）。
- 可访问性：连线与标签的 `aria-label`、键盘可达性保持 `p5a-shell` 的写法。

## 验收标准

1. 原样度（实测）：`git diff p5a-shell -- packages/canvas/src/flow-links.jsx packages/canvas/src/flow-links.css` 只允许出现"概览档隐藏标签"所需的少量增量；贝塞尔路径、圆点、箭头、标签几何函数逐行相同。在结果文档里贴出 diff 行数统计。
2. 普查：`design-census.mjs --strict` 中删除"连线压标题 / 连线压标签"检查并按清单新增"连线样式"检查（连线为 `C` 贝塞尔路径、描边色等于 `--canvas-highlight` 解析值、标签紫底白字），退出码 0。不得放宽任何其他阈值，不得新增豁免。
3. `npm test` 全过；`npm run test:e2e` 全过（`annotations.mjs` 单独跑 3 次均通过）。
4. 截图：用密集夹具拍 S1、S2、S3 各 1440×900 一张，存到 `docs/results/p6a-shots/`（不入库也可，但路径写进结果文档）。
5. 结果文档按「任务 → 结果 → 证据 → 未解决问题」写，每条结论标注 **实测** 或 **推测**。

## 产出位置

- 分支：先 `git branch -m` 改名为 `p6a-edges`（不带人名前缀），`git push -u origin p6a-edges`。
- 结果：`docs/results/P6a结果.md`。
- 起点：`p5c-polish`。不合并、不碰 `main`。
