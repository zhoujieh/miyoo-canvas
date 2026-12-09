# 任务书：P4-a 反代注入、页面内桥与真实页面接入（执行者：Codex）

**选用**：codex / gpt-6.2-sol / xhigh / 理由：本任务正式落地 H 形态反向代理、Host/Origin/重定向安全边界、CSP 与 nonce 改写、WebSocket/HMR 隧道以及帧级口令鉴权的页面内桥，属于架构与安全敏感底座，一次做错代价大。

## 目标与原因

P3 的画板只渲染图片与占位板，真实 URL 页面尚未接入。P4 按用户确认拆为两步推进：

1. **P4-a（本任务）**：在 `packages/server/` 正式实现 H 形态同站反向代理与桥脚本注入；**整体重写**页面内桥脚本；在 `packages/canvas/` 接入真实 URL 场景（含像素预算与右键菜单导航/刷新），并按用户确认的「**按真实坐标**」落盘与渲染页面标注（含 `scrollY`、`route` 与内容区视口尺寸）。
2. **P4-b（下一任务，本期不做）**：基于 P4-a 桥底座实现页面元素悬停/点选、样式草稿实时编辑与撤销、以及按设计组件规范重构的修改单界面。

## 范围与环境

- 分支与起点：当前工作区为 `p4-bridge`，分支 `p4-bridge`（基线包含 `e9bb42d` 及本次文档更新提交）。在当前工作区干活，完成后分多次提交到 `p4-bridge` 并 `git push -u origin p4-bridge`，不动 `main`，不强推。
- 允许改：`packages/server/`、`packages/canvas/`、`PROVENANCE.md`（本任务不从旧工程拷贝代码，仅在必要时更新说明）、`README.md`、根 `package.json`（仅 `scripts`，不新增依赖）、`.gitignore`。
- 不许碰：`docs/plan/`、`docs/tasks/`、`docs/conventions/`、`packages/schema/`（若发现 schema 缺口，**先记录进汇总，不擅改 schema 语义**）、`probes/`、`worker/`、`lib/`、`mcp/`、`server/probe-server.mjs`、`orca-plugin.json`、`examples/`（**测试一律在临时拷贝上跑，不得改仓库示例**）。
- 依赖：**不新增任何 npm 依赖**，服务与代理只用 Node 内置模块（`node:http`、`node:net`、`node:crypto` 等）。
- 解耦与重写：桥脚本按 `docs/plan/方案v5.md` §9 **整体重写**，不得从旧工程拷贝；仓库内不得出现旧项目词表与用户目录路径，`npm run check:decoupled` 必须全仓通过。
- 先读本仓 `CLAUDE.md` 与 `AGENTS.md`，全部「共同约束」均适用。

## 要做的事

### 1. H 形态反向代理与服务路由（`packages/server/`）

参考 S0-b（`docs/results/S0b结果.md`）、S1c-2c（`docs/results/S1c2c结果.md`）与 `docs/plan/schema-v0.md` §2、§11.4 的实测结论，将代理能力正式化（建议拆出独立模块如 `packages/server/proxy.mjs` 与 `packages/server/bridge.js`）：

- **Host 路由与项目服务表**：
  - `Host === canvas.localhost:<port>`：走画布静态资源、`/api/*`、`/assets/*`（沿用 P3）。
  - `Host === <serviceId>--<projectId>.canvas.localhost:<port>`（单层子域，严格校验端口与服务表匹配，且该服务 `proxy !== false`）：走反向代理。
  - 其他 `Host` 一律返回 `421`。
  - **服务表安全校验（加载时与代理前）**：
    - 跨服务 `origin` 或 `aliases` 重叠时必须拒绝（返回错误诊断，不静默覆盖）。
    - **仅允许回环上游**（`127.0.0.1`、`localhost`、`[::1]`，按 `new URL(origin)` 精确解析主机判断）；非回环服务不得建立代理转发，避免成为开放代理 / SSRF。
    - `GET /api/canvas` 新增运行时只读摘要（例如 `runtime` 字段：项目 `id`、各登记服务的 `proxy`/`originAgentCluster`/`themeVia`/`themeParam`/`proxyOrigin`、`policy.liveBudget` 等），**不得暴露本机 `codeRoot`、绝对文件路径或敏感配置**。
- **写请求策略（`service.writes`）**：
  - `GET`、`HEAD`、`OPTIONS` 默认放行。
  - 默认（未配置 `writes` 或 `writes.mode === 'block'`）：拒绝写方法（`POST`/`PUT`/`PATCH`/`DELETE` 等），返回 `405` 与 `Allow: GET, HEAD, OPTIONS`。
  - `writes.mode === 'allow'`：若 `allow[]` 存在，仅放行匹配 `method` + 规范化 `pathname`（支持 `exact` 与 `prefix`；`prefix` 须按路径边界匹配，避免 `/api` 误放 `/api2`）且同源 `Origin === 'http://' + req.headers.host` 的请求；若 `mode === 'allow'` 且未提供 `allow`，明确仅放行同源写请求或拒绝并在汇总中写明口径。
- **请求头与响应头改写**：
  - 上游请求强制 `accept-encoding: identity`（以便 HTML 注入）；`Host` 改为上游 `host`；当 `Origin` / `Referer` 属于当前代理来源时改写为上游 `origin`（保留路径）。
  - `policy.stripFrameHeaders !== false`（默认 `true`）：删除 `X-Frame-Options`；从 `Content-Security-Policy`（兼容数组头与逗号分隔多策略）剥离 `frame-ancestors` 指令并保留其余指令，剥空则删头。
  - `policy.stripCspSandbox === true`（默认 `false`）：仅在显式为 `true` 时剥离 CSP 中的 `sandbox` 指令；默认保留，让沙箱页以不透明来源加载。
  - `service.originAgentCluster !== false`（默认 `true`）：设置 `Origin-Agent-Cluster: ?1`；为 `false` 时删除该头。
  - `Location` 重定向改写与**上游来源复验**：解析相对/绝对 `Location`，仅当目标 `URL.origin` 严格等于该服务 `origin` 或任一 `aliases`（精确 origin 比较，不做字符串前缀）时，改写为代理同路径；指向外部 origin 时**绝不代发或改写成代理地址**，原样透传或阻止（在测试里明确覆盖行为）。
  - `Set-Cookie`：移除 `Domain=...` 属性（大小写不敏感），支持多条 `Set-Cookie` 数组，使 Cookie 绑定到当前 `<serviceId>--<projectId>.canvas.localhost`（与 `canvas.localhost` 同站不同源）。
- **HTML 桥脚本注入与流式透传**：
  - 桥脚本端点：`GET /__miyoo/bridge.js` 由代理主机直接返回（`Content-Type: text/javascript; charset=utf-8`、`Cache-Control: no-store`、`X-Content-Type-Options: nosniff`），不转发到上游；仅允许 `GET`/`HEAD`。
  - 仅对非 `HEAD`、响应 `Content-Type` 为 `text/html`、未压缩（无 `content-encoding` 或 `identity`）的响应，在 `<head>` 首位注入 `<script src="/__miyoo/bridge.js" ...></script>`（若无 `<head>` 则插在文档开头）。
  - **CSP `nonce` 复制**：从响应头 CSP 的 `script-src`/`default-src` 或 HTML `<script nonce="...">` 提取有效 nonce，转义后加到注入 `<script>` 标签上，确保 nonce 型 CSP 页面桥脚本可执行。
  - HTML 改写后删除 `transfer-encoding` 并按 UTF-8 字节长度重设 `content-length`。
  - 非 HTML（JS、CSS、JSON、图片、SSE 等）一律**流式透传**，不整包缓冲；上游连接失败返回 `502`，不崩溃进程。
- **WebSocket / HMR 隧道**：
  - 在 HTTP 服务 `upgrade` 事件上按代理 `Host` 路由（仅允许已登记的代理服务，其他 `Host` 直接销毁连接），向回环上游发起原始 HTTP/1.1 升级转发（改写 `Host` 与代理来源的 `Origin`），双向 `pipe` 套接字并在任意一端出错或关闭时清理两端连接。
- **画布页 CSP 精确放行 `frame-src`**：
  - 修改 `packages/server/server.mjs` 中画布 HTML 的 `Content-Security-Policy`：原 `frame-src 'none'` 改为**精确白名单**（列出当前项目已登记服务的代理 origin 与显式直连场景的 origin；若无任何 URL 场景/服务则保持 `frame-src 'none'`），**严禁出现 `frame-src *` 或 `http:` 通配**。

### 2. 整体重写页面内桥脚本（`miyoo-bridge/1`）

- 幂等注入，不污染业务页面全局变量，统一 `miyoo` 前缀。
- **帧级随机口令与严格鉴权**（落实 `docs/plan/schema-v0.md` 与 `docs/results/S1c2c结果.md`）：
  - 画布为每个挂载的 iframe 实例生成高熵随机口令 `token`（`crypto.randomUUID()`）与 `frameId`。
  - 握手流程：
    - 子帧加载完成后向 `window.parent` 发送 `{ channel: 'miyoo-bridge/1', type: 'hello', sandboxed: location.origin === 'null' }`（正常页目标 origin 为配置里的 `canvasOrigin`，沙箱页因不透明来源须能送达画布）。
    - 父页面收到 `hello`（或 iframe `load` 触发重试）时，**先校验 `event.source === iframe.contentWindow`**（非沙箱页再校验 `event.origin === expectedProxyOrigin`），确认是该 iframe 后单次下发 `{ channel: 'miyoo-bridge/1', type: 'init', frameId, token }`（正常页用精确代理 origin，沙箱页用 `'*'`）。
    - 绑定完成后，**双向所有消息必须携带一致的 `channel`、`frameId`、`token`**；父页面始终强制校验 `event.source === iframe.contentWindow && data.token === expectedToken && data.frameId === expectedFrameId`（非沙箱页同时校验 `event.origin === expectedProxyOrigin`；沙箱页允许 `event.origin === 'null'` 但绝不放松 `event.source` 与 `token` 校验）。子帧收到指令也必须校验 `event.source === window.parent`、非沙箱时 `event.origin === canvasOrigin`、`token` 与 `frameId` 一致。
- **P4-a 桥协议能力（同时为 P4-b 预留 `request`/`response` 指令分发扩展点）**：
  - `state` 事件（握手完成后立即发一次，之后在 `scroll`（rAF 节流）、`resize`、`hashchange`、`popstate` 以及包装 `history.pushState`/`replaceState` 后发更新）：
    - `{ url, route, title, scrollX, scrollY, viewport: { w, h }, documentSize: { w, h }, sandboxed }`，其中 `route` 为 `location.pathname + location.search + location.hash`。
  - 指令（`type: 'request'`, `{ id, cmd, payload }` → `type: 'response'`, `{ id, ok, result | error }`）：
    - `ping` → `'pong'`
    - `getState` → 返回最新 `state` 快照
    - `navigate`：`{ action: 'back' | 'forward' | 'reload' }`（`history.back()` / `history.forward()` / `location.reload()`）
    - `scrollTo`：`{ x, y }`（同步/平滑滚动到指定文档坐标并返回滚动后的 `scrollX`/`scrollY`）
    - `setTheme`：`{ theme }`（通过自定义事件 `miyoo:theme` 派发给页面，供 `themeVia: 'bridge'` 场景预留）
  - **不做** P4-b 的元素高亮覆盖层与样式修改指令（只留干净的指令注册表结构）。

### 3. 画布真实页面接入、右键菜单与按真实坐标标注（`packages/canvas/`）

- **真实 URL 场景渲染与像素预算**：
  - 在 `device-frame.jsx` 与新模块（如 `board-bridge.jsx` / `live-budget.mjs`）中：
    - 当 `board.source.kind === 'url'`：
      - 若为 `service + path` 且 `runtime` 中有对应服务：
        - 代理模式（`service.proxy !== false`）：拼接 `proxyOrigin + path`（当 `service.themeVia === 'query'` 且有 `themeParam` 时追加主题查询参数，保持 hash 完整）。
        - 直连模式（`service.proxy === false`）：拼接上游地址，标记直连无桥。
      - 若为未登记的 `source.url`：直连渲染，标记无桥。
      - 若未加载 `profile` 或找不到对应 `service`：继续优雅显示占位提示（兼容 `start({ project })` 不传 `profile` 的 P2/P3 用法，不崩溃）。
    - **实时页预算（按 `policy.liveBudget`，默认 `{ areaRatio: 0.14, maxFrames: 4 }`）**：
      - 计算视口内 URL 画板在屏幕上的覆盖面积与预算上限，选中/聚焦画板与离视口中心最近的画板优先挂载实时 `<iframe>`；
      - 超出预算的画板**真卸载** iframe（**禁止**用 `display: none` 隐藏），显示 `poster`（若有）或占位卡片，并支持点击选中后立刻激活为实时页。
    - `board.embed?.bridge === false` 时不启用桥握手。
    - 交互模式协调：
      - `preview` 模式下选中画板时，允许用户直接与 iframe 内真实页面交互（点击、滚动）；未选中画板点击先选中；`Space` 拖动平移与 `comment` 标注模式期间由画布命中层接管指针，不让 iframe 吞掉手势。
- **右键菜单启用（`board-context.jsx`）**：
  - 对实时 URL 画板启用「返回上一页」「前进」「刷新当前画板」：
    - 桥就绪时发送 `navigate` 指令（`back`/`forward`/`reload`）；
    - 无桥但已挂载直连 iframe 时，「刷新当前画板」可重载 iframe，`back`/`forward` 置灰并保持语义明确；
    - 占位/图片板仍保持三项置灰。
- **按真实坐标的页面标注（用户 2026-12-09 确认，见 `docs/plan/schema-v0.md` §5 与 §12.3）**：
  - **基准统一为设备内容区（`device-content`，不含状态栏与底部指示条）**：
    - 评论命中层覆盖在 `device-content` 区域内（注意：对于 `kind === 'none'` 的自定义尺寸设备如 `360×640`，`top=bottom=left=right=0`，内容区与整板完全重合，P3 既有行为与端到端断言完全兼容）。
    - 在实时页面画板打评论时：
      - 点击位置换算为相对 `device-content` 的归一化坐标 `point: { x, y }`（0～1）；
      - 若桥已就绪，先取最新页面状态（`getState` 或最新 `state` 快照），写入 `annotations.json`：`point`、`device: { w, h }`（内容区视口 CSS 尺寸）、`scrollY`（当前滚动像素，非负）、`route`（当前 `pathname + search + hash`）、`sceneTitle`。
      - 占位/图片/无桥板仍写 `scrollY: 0` 与内容区尺寸，不破坏既有流程。
  - **钉子随页面真实滚动对齐**：
    - 某条标注在画板内容区里的文档 Y 位置为 `docY = (item.scrollY ?? 0) + item.point.y * refH`（`refH = item.device?.h ?? contentH`）。
    - 当实时页面当前滚动位置为 `currentScrollY` 时，钉子显示在内容区 `y = docY - currentScrollY`（相对画板左上角再加 `board.device.top` 与 `board.device.left`）；当钉子滚出内容区可视范围时隐藏钉子（避免浮到画板外面）。
    - 在右栏检查器的评论列表中点击某条评论时：若目标画板桥已就绪且该标注有 `scrollY`，自动发送 `scrollTo` 将页面滚动到 `item.scrollY`，再展开该标注详情。
  - **漂移提示**：当标注快照的 `device`、`route` 或 `sceneTitle` 与当前画板/页面实时状态不一致时，在标注详情卡中给出明确提示（如「页面路由或尺寸已变化，标注可能已漂移」）。

### 4. 测试与验证

- **服务端单元测试（`packages/server/test/`，`node:test`）**：
  - 新增代理与安全测试文件（如 `packages/server/test/proxy.test.mjs`），覆盖：
    1. H 形态代理路由（`<service>--<project>.canvas.localhost:<port>` 正常透传，非法 Host 返回 `421`）；
    2. 跨服务 `origin`/`aliases` 重叠拒绝、非回环上游拒绝代理；
    3. `X-Frame-Options` 与多策略 CSP `frame-ancestors` 剥离（其余 CSP 指令完整保留）；`policy.stripCspSandbox` 默认不剥离、开启后剥离；`Origin-Agent-Cluster: ?1` 按服务配置开关；
    4. `Set-Cookie` 去掉 `Domain`（含多条 Cookie 数组）；
    5. `Location` 指向本服务 `origin` 与 `aliases` 时正确改写，指向第三方 origin 时不改写不代发；
    6. HTML `<head>` 首位注入 `/__miyoo/bridge.js`、CSP `nonce` 复制（含特殊字符转义防注入）、非 HTML（JSON/二进制/SSE 流）原样流式透传；
    7. `writes` 写请求策略：默认 `block` 拦截 POST 返回 405；`allow` 白名单精确/前缀放行同源 POST，拒绝未列路径、前缀越界（如 `/api2`）及跨源 `Origin`；
    8. WebSocket 升级隧道双向收发消息，非法 Host 升级连接被拒绝；
    9. 画布 HTML 的 `Content-Security-Policy` 精确包含允许的 `frame-src`，不包含 `*`。
  - 原有 `packages/server/test/edits.test.mjs` 全部继续通过。
- **前端 + 桥端到端测试（CDP，`packages/canvas/e2e/bridge.mjs`）**：
  - 在临时拷贝与临时端口上运行（不动 47631 服务、不改仓库示例），启动一个内置测试上游服务（HTTP + WS），提供：
    - 正常可滚动长页（含多个锚点区域、路由切换按钮、读 `document.cookie` 与同源 `fetch` 校验 `SameSite=Lax` Cookie）；
    - 带 `X-Frame-Options: DENY` + `Content-Security-Policy: script-src 'self' 'nonce-...' ; frame-ancestors 'none'` 的页面；
    - 带 `Content-Security-Policy: sandbox allow-scripts` 的沙箱隔离页；
    - WebSocket 回声端点（验证代理 WS 隧道）。
  - 端到端断言：
    1. 真实页面与受 XFO/CSP nonce 限制的页面均在画布内正常渲染且桥握手成功；
    2. 同站代理下 `SameSite=Lax` Cookie 可在页面内读取并随同源 API 请求带回；
    3. 沙箱页（`origin === 'null'`）凭 `event.source + token` 完成握手与指令通信；从非法来源或带错误 `token` 伪造的 `postMessage` 被画布拒绝；
    4. 右键菜单「返回上一页」「前进」「刷新当前画板」真实驱动页面导航与刷新；
    5. **真实坐标标注**：长页面滚动到 `scrollY >= 300` 且切到子路由后在内容区打评论，验证写入 `annotations.json` 的 `point`、`scrollY`、`route`、`device` 准确；继续滚动页面时钉子随文档坐标位移/滚出可视区隐藏；点击检查器里的该评论自动滚回并打开详情；重载后仍在；
    6. 像素预算生效：超出 `maxFrames` / 预算的 URL 画板真实卸载 iframe（DOM 中不存在隐藏 iframe）；
    7. 截图保存到 `$TMPDIR/miyoo-p4a/shots/`（至少包含：真实页面嵌入画布、滚动后真实坐标评论打开态、沙箱/CSP 页嵌入态），不入库。
  - 把 `node packages/canvas/e2e/bridge.mjs` 纳入 `npm run test:e2e`（与既有 `edit.mjs` 一起跑，两者均须通过）。

## 验收标准

每条给出命令与实际输出，结论逐条标注 **实测** 或 **推测**：

1. 构建与全量测试：`npm run build`、`npm test`（`packages/schema` 37 项 + `packages/server` 原有与新增测试全部通过）、`npm run test:e2e`（`edit.mjs` 与 `bridge.mjs` 均通过）全部退出 0。
2. 解耦与来源检查：`npm run check:decoupled`（带私有词表）与 `node packages/canvas/check-provenance.mjs` 退出 0。
3. 仓库洁净：跑完所有测试后 `git status` 干净，未改动 `examples/` 及任何不许碰的路径；`git diff --stat` 与允许范围一致。
4. 安全实测：服务仍仅监听 `127.0.0.1`；非回环上游拒绝代理；跨服务来源重叠拒绝；默认只读拦截写请求；画布 `frame-src` 为精确白名单；伪造 `postMessage`（错误 token/source）被拒；沙箱页 `null` 来源凭 `source + token` 通信通过。
5. 真实坐标标注实测：给出写入 `annotations.json` 的真实字段片段（含 `point`、`scrollY`、`route`、`device`），验证滚动对齐与点击评论自动滚回。
6. 截图：列出 `$TMPDIR/miyoo-p4a/shots/` 下的截图路径与视觉核查结论。

## 产出位置

- 代码分多次提交到 `p4-bridge`（例如：代理与路由 / 桥脚本与协议 / 画布接入与真实坐标标注 / 服务端与端到端测试），提交标题用简短中文，末尾加 `Co-Authored-By: <你的模型名> <对应地址>`，推送 `git push -u origin p4-bridge`。
- 汇总写到 `packages/canvas/.summary-p4a.md`（加入 `.gitignore`，不入库），并在终端输出要点：改动文件、代理/桥协议摘要、验收命令与实测结果、遗留问题与对 P4-b 的接口说明。

Placement: this machine (local), the user confirmed to proceed here.
