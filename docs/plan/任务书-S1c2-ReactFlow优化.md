# 任务书：S1c-2 React Flow 优化与复测（执行者：Codex）

**选用**：codex / gpt-6.2-sol / high / 要设计优化消融与重复采样、判断数据可信度，并验证 Astryx 的构建集成，需要取舍；架构决策不在本任务内。

## 目标与原因

长远选型已定：以 React Flow（`@xyflow/react`，MIT）为画布引擎，外加可替换的引擎适配层，Konva 作回退（见 `docs/plan/S1c选型.md`）。S1c 里未优化的 React Flow 在 300 板全景平移/缩放 P95 为 33.5 / 33.4 ms，1000 板 66.7 ms，是主要风险。本任务回答：**优化后的 React Flow 能否在 300 板达到 P95 ≤ 20 ms；Astryx 组件能否在节点里正常构建与运行；适配层接口长什么样。** 通过则定稿；不通过则回退 Konva。

## 范围与环境

- 在 `probes/s1c/` 上扩展（沿用 S1c 的 `setup.mjs`、场景、缩略图、实时页、采样与有效性判据），新分支 `s1c2-flow`（从当前分支 `s1c-engine` 切出）。**不改 S1c 已有候选（A/B/D）的行为**；新增文件加后缀或前缀区分（如 `flow-opt.jsx`、`engine-adapter.js`）。
- 评测依赖只装在仓库外的临时目录 `$TMPDIR/miyoo-s1c/`，由 `setup.mjs` 安装；**仓库内不得有 `node_modules`、`package-lock.json`、构建产物**；`@astryxdesign/core`、`@astryxdesign/theme-neutral`、`@stylexjs/stylex` 等也只装在临时目录。装前用 `npm view` 核对许可证与版本并写进汇报。
- 不许碰：`docs/plan/`、`CLAUDE.md`、`AGENTS.md`、`main`、本仓以外的目录（临时目录除外）。**不要读取、访问或引用 `/Users/vikes/Documents/code/` 下任何其他项目。**
- 浏览器测量：用 Orca 内置浏览器，沿用 S1c 的做法（可见分栏、`orca tab show`、视口统一 1638×1015、DPR 2）。有效性判据沿用：**只有「约 1 秒一帧」才是降频、丢弃重测；P50 高但无 1 秒间隔是真实卡顿，必须保留并标注。**

## 任务一：优化 React Flow（消融）

新增 `A2` 候选，在 S1c 的 A（基线）基础上逐项叠加优化，**每项单独测一次对 300 板全景平移的影响，再给出全部叠加的结果**。至少包含：

1. 全景档（缩放 < 0.12）节点换成**最简节点**：一个 `div`（框 + 标题），无图片、无子组件；页面档（0.12~0.6）才挂缩略图；档位切换用只订阅「档位」的选择器（`useStore` 加相等性判断），避免每一帧重渲染所有节点。
2. `memo` 节点组件与稳定的 `nodeTypes`/`edgeTypes`；视口变化回调里不做 `setState`。
3. 边：全景档隐藏边标签与箭头标记，用最简边，`interactionWidth` 取 0 或最小；保持 `onlyRenderVisibleElements`。
4. 交互开销：全景档关闭 `elevateEdgesOnSelect`、节点可聚焦、选中联动等；平移时只做必要的事。
5. CSS：节点加 `contain: layout paint style`；评估 `content-visibility`、`will-change` 的收益与副作用（缩放时模糊/重绘）。
6. 缩略图：对比 `<img>`（三档 mipmap，异步解码）与现有「节点内 canvas」做法的帧间隔与内存。
7. 其他你发现有效的优化，写清楚做了什么、为什么有效。

**采样要求**：每个组合重复 **3 次**，报告中位数与最小/最大（S1c 单次采样的缺陷）。场景沿用 S1c：全景平移、页面平移、缩放扫描 0.05↔1.0，以及带 4 个实时 iframe（轻页面）的平移与缩放；板数 300 与 1000；同一会话里同时重测 A（基线）、A2、D（Canvas2D + rbush，作参照），B（Konva）若时间允许也测。重页面（S1b `anim`）只在 300 板测一次 A2，用来确认「重页面时引擎不是瓶颈」仍成立。
**通过标准**：A2 在 300 板的全景/页面平移与缩放扫描，中位数 P95 ≤ 20 ms，且 3 次里最大 P95 ≤ 25 ms。1000 板只记录，不设标准。

## 任务二：Astryx 组件在节点里

- 装 `@astryxdesign/core`、`@astryxdesign/theme-neutral`（当前 0.7.21，peer 依赖 `@stylexjs/stylex ^0.19.0`），先读包内 README 与文档，弄清它如何与 esbuild 集成（StyleX 通常需要编译插件）。**如果需要额外的构建插件或 Babel 链，如实写出步骤与体积，不要擅自引入非必要的重型工具链。**
- 用 Astryx 的组件（按其实际提供的组件选，如按钮、徽标、提示、图标等）做一个「板头部」（标题、设备徽标、状态标签、操作按钮）放进 React Flow 节点，页面档与聚焦档使用；全景档仍用最简节点。
- 测：构建是否成功；打包体积（压缩 / gzip，含 Astryx 与 StyleX 产物）；300 个节点同时在页面档时的平移 P95 与首次渲染耗时；亮暗主题能否切换；是否影响 `onlyRenderVisibleElements` 的裁剪。
- 汇总 Astryx 生产依赖树的许可证（沿用 S1c 的方法），非 MIT/Apache-2.0/ISC/BSD 的单列。
验收：能说清「Astryx + React Flow + esbuild 能不能走通、代价多大、卡在哪」。

## 任务三：引擎适配层接口

在 `probes/s1c/engine-adapter.js` 写一份**最小接口**（JSDoc 即可）并用 A2 实现一份。接口覆盖：`setScene(scene)`（板、连线、分组）、`getCamera()/setCamera(cam)`、`focus(boardId)`、`fitView()`、`onViewportChange(cb)`、`onBoardDrop(cb)`（拖板落点，用于写 layout）、`getVisibleBoards()`（供实时页预算调度）、`registerLayer(name, render)`（让实时页层与标注层挂到引擎的坐标系上）。用 3~5 行写出 B（Konva）与 D（自写）各自怎么映射（不需要实现）。
验收：接口不超过 ~60 行；A2 的实现通过 S1c 已有的交互检查（拖板落点、滚轮缩放、拖拽平移、板内标注、程序化聚焦、全景挂 iframe 清空）。

## 提交与汇报

- `git add probes/s1c .gitignore`，确认无依赖与产物入库；提交到 `s1c2-flow`，中文简短标题，末尾 `Co-Authored-By: GPT-6.2-Sol <noreply@openai.com>`；**不推送**。
- 汇总存 `probes/s1c/.summary-2.md`（加入 `.gitignore`，不提交）。
- 汇报（中文）：1. 改了哪些文件；2. 每项的验收命令与结果；3. 消融表（每项优化的单独收益与叠加结果，含 3 次采样的中位数/最小/最大）；4. Astryx 集成结论；5. 适配层接口；6. 数据可信度（重试、降频、被别的进程干扰）；7. 风险与不确定项；8. **是否达到通过标准的事实陈述**（不要给选型结论，选型由 Claude 与用户定）。

## 约束

见根目录 `CLAUDE.md`「共同约束」与「依赖原则：买不造」：全程中文；只在本仓与临时目录工作；仓库内不得出现旧项目的名称、路径、内网域名；每条结论标注实测/推测；失败或没做的如实写；许可证不明的先问。
