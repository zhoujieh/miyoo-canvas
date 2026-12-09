# 任务书：S1d 站点形态与重页面隔离（执行者：Codex）

**选用**：codex / gpt-6.2-sol / high / 要自己搭对照实验、判断数据可信度、在几种方案间取舍并给证据；不改架构决策，只出数据与建议。

## 目标与原因

S1b 实测：画布与项目页「同站」（`canvas.localhost` + `*.canvas.localhost`，S0-b 因 `SameSite=Lax` Cookie 必须同站）时，重 JS 的实时 iframe 与画布**共用主线程**（4 个 CPU 约 30% 的页面，画布掉到约 10 fps）；跨站则被隔离。本任务**用数据回答：保持同站的前提下，有没有办法让重页面不拖垮画布**，并比较三条路线：

- **a. 跨站 + 代理改写 `Set-Cookie`**：画布与项目页放不同站点，代理把项目的 Cookie 改成 `SameSite=None; Secure`（S0-b 已实测此类 Cookie 在 Orca 内置浏览器跨站可通）。
- **b. 同站 + `Origin-Agent-Cluster` 响应头**：让浏览器按「源」而非「站点」隔离进程，验证 Chromium 是否因此把 iframe 放到独立进程/线程（推测，未测）。
- **c. 同站 + 页内长任务检测并降级**：桥脚本用 `PerformanceObserver`（`longtask`）监测被嵌页面，超阈值就通知画布把该页降级（换缩略图 / 暂停 / 失焦）；画布侧按「可见实时像素 + 页面重量」预算而非固定个数。
- **d. 组合**：b + c，或 a + c，给出最小可行组合。

## 范围与环境

- 分支 `s1d-site`（Orca 为你建的独立工作区，从当前分支切出）。在 `probes/` 下新建目录 `probes/site/`，**复用**已有探针：`probes/embed/`（H 形态反代 + 桥脚本，含 Cookie 靶子）、`probes/perf/`（重页面 `heavy-page.js`、`s1b-heavy.js` 的 CPU 负载设计）、`probes/s1c/`（A2 的 React Flow 画布与实时层）。**不改这些已有文件的行为**，需要扩展就复制到 `probes/site/` 再改。
- 画布页用 A2（React Flow 优化版，见 `docs/plan/S1c选型.md` 末尾）或 S1 的纯探针画布，二选一并写明；测量动作沿用 S1b：同屏 K=4 个实时 iframe，重页面 CPU 占比 0/10/30/60%，记录画布帧间隔 P50/P95/P99、长任务数。
- 依赖只装在仓库外临时目录 `$TMPDIR/miyoo-s1d/`；仓库内不得有 `node_modules`、`package-lock.json`、构建产物。能用 Node 内置模块就不装依赖。
- 端口只用 **47740–47749**；其他端口（47710/47720/47730 与 47750–47759）属于别的任务，不得占用或停止。
- 不许碰：`docs/plan/`、`CLAUDE.md`、`AGENTS.md`、`main`、本仓以外的目录（临时目录除外）。**不要读取、访问或引用 `/Users/vikes/Documents/code/` 下任何其他项目。**

## 与另一个 worker 共用浏览器：测量锁（重要）

另有一个 worker（S1c-2b 真实场景）同时在用 Orca 内置浏览器。性能数据要求**页签在前台且机器无其他负载**，所以**所有计时测量必须互斥**：

- 测量前取锁：`mkdir "$TMPDIR/miyoo-bench.lock"`（失败说明对方在测，等 30 秒重试，最多等 40 分钟；超时用 `ask` 告诉我）；取到后在其中写一个 `owner` 文件，内容写 `s1d`。
- 测量结束（含失败退出）立即 `rm -r "$TMPDIR/miyoo-bench.lock"`。每次持锁不超过约 15 分钟，分批测。
- 持锁期间才可以 `orca tab show --page <id>` 切到你的页签并采样；不测量时（写代码、构建、读结果）不要占用前台，**不要关闭或改动别人的页签**。
- 搭建、构建、静态检查不需要锁，可与对方并行；这是并行的意义所在。
- 有效性判据沿用：只有「约 1 秒一帧」才是降频，丢弃重测；P50 高但无 1 秒间隔是真实卡顿，必须保留并标注。若持锁期间发现系统有明显外部负载（`ps` 看到异常 CPU 占用），记录在汇总里。

## 任务

1. **基线**：同站（`canvas.localhost` + `app.canvas.localhost`），K=4 重页面，CPU 占比 0/10/30/60% 各测 3 次（中位数 / 最小 / 最大），作为后续对照。顺带记录各情形下 Orca 渲染进程数量变化（`ps` 按进程名统计即可），用来旁证隔离。
2. **路线 a 跨站 + Cookie 改写**：画布 `canvas.localhost:<端口>`，项目页放在**不同站点**（如 `127.0.0.1` 或另一个 `*.localhost` 注册域，写明所用布局，并用实测确认它被浏览器视为跨站）。代理对项目的 `Set-Cookie` 改写为 `SameSite=None; Secure`（并保留 HttpOnly 等其它属性），沿用 `probes/embed` 的 Cookie 靶子验证 `sid`（Lax、HttpOnly）与 `pref`（JS 写入）在改写后能带上；再测 K=4 重页面的画布帧间隔与进程数。另测并写明：改写后项目页自身的行为有无变化（比如项目自己读 `document.cookie`、同站判定相关逻辑）；**Safari 与禁用第三方 Cookie 的浏览器无法在本机验证，标「推测」**；可选加分：用本机 Chrome 以 `--test-third-party-cookie-phaseout` 之类的开关复测，若开关可用并通过，记录命令。
3. **路线 b `Origin-Agent-Cluster`**：同站，代理给项目页响应加 `Origin-Agent-Cluster: ?1`（必要时画布页也加），确认头确实生效（页内 `window.originAgentClustered` 为 `true`），再测 K=4 重页面的帧间隔与进程数；同时记录它带来的副作用（`document.domain` 失效、同源跨文档同步访问受限等，与桥脚本的 `postMessage` 通信是否仍正常）。
4. **路线 c 动态降级**：在桥脚本里加一个最小实现：`PerformanceObserver({type:'longtask'})` 累计滑窗内长任务总时长，超过阈值（建议 200 ms/秒，可调）通过 `postMessage` 上报；画布收到后把该页降级（先试「换缩略图并卸载 iframe」，再试「`display:none` 暂停」）。测：重页面出现后到画布恢复流畅的**反应时间**，降级后的画布帧间隔，页面恢复后的回升策略（回迁滞回，避免抖动），误降级率（轻页面 0/10% CPU 是否被误降）。同时测「按可见实时像素预算」的简化版：预算 = 视口面积的若干倍，超出的页按距离降级。
5. **组合**：测 b + c（和 a + c，若 a 可行）的最终表现。
6. **证据汇总**：每个路线一张表（CPU 占比 × 帧间隔 P50/P95/P99 × 长任务数 × 进程数），3 次重复，注明有效记录数与被丢弃的重测数。

## 验收标准

- `probes/site/` 可复现：`node probes/site/setup.mjs`（或写明的命令）能装依赖到临时目录、构建、起服务；文档写清楚如何在 Orca 内置浏览器打开与采样。
- 汇总文件 `probes/site/.summary.md`（加入 `.gitignore`，不提交）含：环境、各路线对照表、每个结论标「实测」或「推测」、副作用与风险、**你的推荐（含理由）**、未解决问题。结论先行。
- 提交到分支 `s1d-site`（不推送），提交标题用简短中文，末尾加 `Co-Authored-By: <你的模型名> <noreply@anthropic.com>`。仓库无依赖、无构建产物、无 Cookie 值；不含旧项目的名称、路径、内网域名。
- 结束前清理：停掉你起的服务、关掉你开的页签与终端、释放测量锁、删除不再需要的临时目录内容（保留结果文件）。
- 完成后用 `worker_done` 汇报：一两句结论 + 汇总文件路径。需要我判断时用 `ask`（例如测量锁等待超时、发现必须改动已有文件）。
