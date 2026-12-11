# 任务书 P26：画布与预览域名统一改为 `miyoo.localhost`

选用：antigravity / gemini-4-hydrogen / high / 理由：改动本身是机械替换，但它落在 **Host 校验正则（防 DNS 重绑定的边界）、代理主机名解析、服务关闭与状态探测** 上，属「代理 / 隔离 / 权限边界」档，原本该用最高等级；antigravity 不支持 `xhigh`，按用户已定的做法降为 `high`，由负责人逐行读 Host 校验的 diff 兜底。

## 目标与为什么

用户要求：对外可见的地址一律以 `miyoo` 开头，不要出现 `canvas`。即画布入口由 `http://canvas.localhost:47631` 改为 **`http://miyoo.localhost:47631`**，代理出来的页面主机名由 `<服务id>--<项目id>.canvas.localhost:<端口>` 改为 **`<服务id>--<项目id>.miyoo.localhost:<端口>`**（P23b 的二级子域同理，前缀换成 `miyoo.localhost`）。同时符合 `docs/conventions/命名规范.md` 「协议、环境变量、MCP 名、命令统一 `miyoo` 前缀」。

现状（**实测**，`git grep canvas.localhost`）：
- 服务端：`packages/server/server.mjs:424-425`（允许的 Host 与代理主机名正则）、`control.mjs:328/434/491`（状态与关闭地址）、`proxy.mjs`（`baseHost` 解析，不含字面量但依赖主机后缀）。
- MCP：`packages/mcp/init-project.mjs:228`、`server.mjs:816/1049`（默认服务地址与允许主机）。
- 插件：`worker/main.mjs:24`。
- 测试与 e2e：`packages/server/test/{control,previews,open-external,board-snapshots}.test.mjs`、`packages/mcp/test/{server,runtime-drop}.test.mjs`、`packages/canvas/test/live-budget.test.mjs`、`packages/canvas/e2e/multi-preview.mjs`。
- `README.md` 里 2 处。

## 范围

起点：当前 `main`。新建子工作树，分支 `p26-miyoo-host`，`new-child` 挂在主检出目录下。

允许改：`packages/server/`（含测试）、`packages/mcp/`（`init-project.mjs`、`server.mjs`、`guide.md` 里出现旧域名的地方、测试）、`worker/main.mjs`、`packages/canvas/` 里出现旧域名的测试与 e2e、`README.md`、各包 `dist/`（重新构建）、结果文档 `docs/results/server-bridge/P26结果.md`。

不许碰：`docs/` 其余一切（命名规范、方案、schema 文档由我同步；`docs/tasks/`、`docs/results/` 里的历史文档保持原样，不改）、`probes/`（历史探针，保持原样）、`orca-plugin.json`、P24b 正在改的界面与桥逻辑（`packages/canvas/src/`、`bridge.js` 除非出现旧域名字面量）。

## 要做的事

### A. 单一来源
每个包内（server、mcp、worker）只允许**一处**定义画布主机名常量，其余引用它，不再散落字面量。常量值 `miyoo.localhost`。允许的 Host 与代理主机名正则都由该常量拼出（注意对点号转义），**不要手抄第二份**。

### B. 服务端（安全边界，逐字小心）
1. 画布主机：`miyoo.localhost:<实际端口>`；代理主机：`<服务id>--<项目id>.miyoo.localhost:<实际端口>`；P23b 的预览二级子域按同一后缀。
2. **服务端不再接受 `canvas.localhost`**：旧主机名请求一律按「未知 Host」处理，返回与现有拒绝路径一致的状态码，不做重定向（重定向会把旧主机名当可信输入）。
3. Host 校验必须严格匹配整串：补反向用例并实测会被拒——`miyoo.localhost.evil.com`、`evilmiyoo.localhost`、`miyoo.localhost` 缺端口或端口不符、`x.miyoo.localhost.evil.com`、大小写变体按现有规则处理（不放宽）、带 userinfo 的主机。
4. `/api/status`、`/api/shutdown` 的 Host 校验沿用既有规则，只换主机名。

### C. 升级期兼容（只在控制端，服务端不兼容）
用户机器上可能有正在跑的**旧版服务**（只认 `canvas.localhost`）。新版 `control.mjs` 要能把它关掉再拉起新版：
- 读状态与关闭时，先用 `miyoo.localhost` 地址，**得不到有效 `/api/status` 时再用 `canvas.localhost` 地址试一次**，两者其一返回同 pid、同端口才当作该服务；之后仍走既有的第二证据与身份核验（P23c 的规则不变，不得因此放宽 kill 条件）。
- 这是一次性的过渡路径，代码里写清楚注释与移除条件（「旧版服务已不存在后删除」），日志里标明是旧主机名路径。
- **验收用真旧服务**：从 `main` 当前提交（改动前）拿一份 `packages/server/dist/server.mjs`（放系统临时目录，不进仓库）启动在临时端口，用新版 `stopRunningServer` 能把它关掉；并做反向验证（去掉旧主机名回退，该测试应变红）。

### D. MCP 与插件
- MCP 默认服务地址改为 `http://miyoo.localhost:<端口>`；`MIYOO_SERVER` 显式设置的值仍原样使用（用户自己写旧地址则按旧地址，不替换、不报错）。
- `server.mjs:816` 的允许主机列表换成新主机名；是否同时允许旧名由你按「只服务本机回环」的初衷判断，**默认不允许旧名**，结果文档写明取舍。
- `worker/main.mjs` 的 `CANVAS_ORIGIN` 改新名；插件在用户机器上升级时，旧服务按 C 节被关掉。
- 长驻的旧 MCP 会话仍指向旧地址，升级后需要重开会话——写进结果文档的「已知影响」。

### E. 防回潮
新增一条单测或静态检查（纳入 `npm test`）：在 `packages/`（排除 `dist/`、`node_modules/`）、`worker/`、`README.md` 里检索 `canvas.localhost`，唯一允许出现的位置是 C 节的旧主机名回退常量及其测试；其它出现即失败。反向验证：临时在某源文件写回旧域名，检查应变红。

## 约束

- `AGENTS.md` 共同约束全部适用；不引入新依赖；不改 `47631` 默认端口；不关闭 `MiYoo Preview` 终端、不占用 `47631`，测试用临时端口与独立 `MIYOO_HOME`。
- 不改既有校验的拒绝范围（不得因为换域名而放宽任何一条）；所有新增拒绝用例做反向验证。
- 与 P24b 并行：P24b 主要改 `board/`、`bridge.js`；你只在它们出现旧域名字面量时才碰，其余不动，减少合流冲突。

## 验收标准（结论分「实测」「推测」）

1. `npm run build`、`npm test`、`npm run test:e2e` 全过；`check:decoupled` 缺词表跑不了就如实写。
2. 临时端口、独立 `MIYOO_HOME` 实测：
   - `curl -H 'Host: miyoo.localhost:<端口>' http://127.0.0.1:<端口>/api/status` 正常；`Host: canvas.localhost:<端口>` 被拒；B.3 列的伪造主机全部被拒。
   - 无头 Chrome 访问 `http://miyoo.localhost:<端口>/` 能打开画布，代理出来的画板（`<服务>--<项目>.miyoo.localhost`）能加载；多预览 e2e（`multi-preview.mjs`）全过。
3. C 节用真旧服务的升级关闭测试通过，含反向验证。
4. E 节防回潮检查通过，含反向验证。
5. 全仓检索：除 C 节常量及其测试外，`packages/`、`worker/`、`README.md` 无 `canvas.localhost`。
6. 如实写：Safari / Firefox 对 `*.miyoo.localhost` 的解析**未测**（推测与 Chrome 一致，因 `*.localhost` 由浏览器本地解析）；长驻旧 MCP 会话的影响；任何没做到的。

## 产出位置

- 分支 `p26-miyoo-host`，提交并推送，不在 `main` 上提交，不强推；提交标题用简短中文，如 `P26：画布与预览域名统一为 miyoo.localhost`，末尾 `Co-Authored-By:` 写你自己的模型名。
- 结果文档 `docs/results/server-bridge/P26结果.md`：改动文件、验收命令与实测输出、旧服务升级关闭的实测、取舍说明、已知影响。
