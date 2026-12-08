# S0-b 嵌入探针结果

日期：2026-12-08　环境：macOS arm64、Orca 1.4.297 内置浏览器（Chromium 156）、Node 24.19.0、真实 Vite 6.4.6（装在仓库外的临时目录，仓库无新增依赖）。
标记同 S0-a：**【实测】** 本机在真实浏览器里跑出来；**【推测】** 据文档或旁证；**【未测】** 没做。
探针代码：`probes/embed/`（`app.mjs` 假项目与跨域 API、`canvas.mjs` 画布+反向代理、`bridge.js` 桥脚本、`harness.html` 自动化场景页）。复现：`node probes/embed/canvas.mjs`，然后在 Orca 内置浏览器打开 `http://canvas.localhost:47710/harness`（跨站对照用 `http://127.0.0.1:47710/harness`），结果写入 `probes/embed/.results.json`（已 `.gitignore`，因含本机其他应用的 Cookie 名）。

## 结论

| 方案问题 | 结论 |
| --- | --- |
| 反代注入（A）是否可行 | **可行**。主机名分域形态（H）下：桥脚本注入、元素点选/点击/读文本、409 接口模拟、WebSocket/HMR、重定向、Cookie、CSP、X-Frame-Options 全部实测通过。 |
| 元素级检查（二期） | **可做**，走「H 形态 + postMessage 桥」，不需要同源。 |
| 模拟数据（二期） | **可做，有边界**：桥层规则覆盖 fetch/XHR（含页面直连的跨域 API 与写死的上游绝对地址）；代理层规则只拦经过代理的同域请求。Worker/Service Worker/表单提交/资源加载拦不到（推测，未测）。 |
| 直连能做什么 | 只能「显示 + 坐标标注」；读不到 DOM，没有桥；被 `X-Frame-Options` / `frame-ancestors` 拦的页面直接空白。 |
| 同源（路径前缀 P 形态） | **不采用**：Cookie 与本地存储与画布、其他项目共用一个来源，实测会把本机其他应用的 Cookie 发给被代理的项目。 |
| 画布来源与项目来源的「站点」关系 | **关键**：必须同站，否则项目的 `SameSite=Lax`（默认）登录 Cookie 在嵌入里被丢。实测同站布局（`canvas.localhost` + `app.canvas.localhost`）通过，跨站布局（`127.0.0.1` + `app.localhost`）丢 Cookie。 |

## 测试靶子（假项目，端口 47701/47702）

Cookie 三种（`sid` HttpOnly+Lax、`pref` 由页面 JS 写入、`xsite` SameSite=None+Secure）；`/csp`（`script-src 'self'`+`frame-ancestors 'none'`）、`/csp-nonce`（nonce 型 CSP）、`/xfo`（`X-Frame-Options: DENY`）；`/redirect`（302 到绝对 URL）；校验 `Origin` 的 `POST /api/order`；自写 WebSocket（HMR 式推送）与 SSE；页面直连的跨域 API（`:47702`，带 CORS）；写死上游绝对地址的脚本与 `fetch`。页面加载后自动跑 8 步（fetch、XHR、跨域、绝对上游、Cookie、本地存储、WS、SSE）。

## 1. 直连（iframe 直接指向项目地址）

- 【实测】`contentDocument` 为 `null`（跨源），向页面 `postMessage` 无响应（没有桥）。无法点选元素、无法拦接口、无法在页面内截图。
- 【实测】`X-Frame-Options: DENY` 与 `frame-ancestors 'none'` 两类页面在 iframe 里**空白**（截图确认），其余正常渲染并正常运行（8 步全部 200）。控制台未捕获到拒绝提示（`orca console` 返回空），只能靠渲染结果判断。
- 【推测】项目用 `localhost:5173` 而画布来源是 `127.0.0.1`（或反过来）时是**跨站**，`SameSite=Lax` Cookie 会被丢（依据：下文 H 形态跨站布局的实测）。同为 `127.0.0.1` 则同站（端口不算）。
- 结论：首期「直连 + 坐标标注」成立，零改动；遇到 XFO/frame-ancestors 的项目必须走反代，或让项目放行。

## 2. 反代注入 · H 形态（主机名分域，推荐）

画布在 `http://canvas.localhost:47710`，项目页面在 `http://<名>.canvas.localhost:47710`（反代到上游整站，根路径不变）。Orca 内置浏览器自动把 `*.localhost` 解析到本机。

**实测通过**

| 项 | 结果 |
| --- | --- |
| 桥脚本注入 | 在 `<head>` 首位插入同源外链脚本；页面 8 步中最早的请求也被桥覆盖 |
| `X-Frame-Options` | 代理删除后，XFO 页面可嵌入并运行 |
| CSP | `script-src 'self'` 时同源外链桥脚本直接放行；`frame-ancestors` 需剥掉（只剩它时整条头删除）；**nonce 型必须把页面里已有的 nonce 复制给桥脚本标签，否则桥完全不加载**（关掉复制后 `ready=false`） |
| 重定向 | 上游绝对 URL 的 `Location` 被改写回代理来源，页面仍停留在代理主机 |
| Origin/Referer | 代理把它们改写成上游来源，上游的 `Origin` 校验（POST 返回 403 的规则）通过 |
| WebSocket | 自写 WS 的 `Upgrade` 原样隧道转发，推送正常；SSE 流式透传（首条数据到达） |
| **真实 Vite 6 HMR** | 页面经代理加载，改源码后标题 `HMR-0 → HMR-1` 且 `window` 上的标记保留（**无整页刷新**），说明 `vite-hmr` 子协议与 WS 升级都通过 |
| 元素级 | 桥响应 `pick`（坐标 → 选择器、标签、文本、矩形）、`click`、`text`、`dump`、`cookie`（仅名称）；全部经 `postMessage`，不需要同源 |
| 409 模拟 · 代理层规则 | `POST /api/order` 的 fetch 与 XHR 都返回 409；**跨域 API 不受影响**（仍 200）——代理只拦经过自己的请求 |
| 409 模拟 · 桥层规则 | fetch 与 XHR 都 409，**同时拦住跨域 API 与写死的上游绝对地址**；点击按钮触发的请求同样被拦，并向画布上报 `intercepted` 事件 |
| 排除项 | 压缩：代理强制 `accept-encoding: identity` 以便改 HTML；响应改后去掉 `transfer-encoding` 并重设 `content-length` |

**Cookie 与「站点」（本次最重要的实测）**

| 布局 | `sid`（Lax，HttpOnly） | `pref`（JS 写入，默认 Lax） | `xsite`（None；Secure） |
| --- | --- | --- | --- |
| 画布 `127.0.0.1` + 项目 `app.localhost`（跨站） | **丢** | **丢** | 通 |
| 画布 `canvas.localhost` + 项目 `app.canvas.localhost`（同站） | 通 | 通 | 通 |

- `Secure` Cookie 在 `http://*.localhost` 上被接受（Chromium 把 localhost 当安全上下文）。
- 含义：想让项目的登录会话在嵌入里正常工作，**画布必须部署在项目代理域名的同站父域下**。方案 §7 里「固定 `127.0.0.1:47631`」需要改为 `canvas.localhost:<固定端口>`（或同类），否则通过代理嵌入的项目会"登录不上"。

**边界与未覆盖**

- 【实测】项目页面里**写死上游绝对地址**的 `fetch`（如 `http://127.0.0.1:47701/api/…`）在代理后变成跨源，被浏览器 CORS 拦掉（`ERR TypeError`；直连时同源是通的）。桥层规则可以替它返回 409，但真实转发时需要桥把「上游来源 → 代理来源」改写（本探针**未实现**）。写死上游地址的 `<script>` 标签会绕过代理直接加载（功能不受影响）。
- 【推测·未测】Worker/Service Worker 内的请求、`<form>` 原生提交、图片/脚本等资源请求，桥的 fetch/XHR 补丁拦不到；Service Worker 还可能与代理缓存冲突。
- 【未测】HTTPS 上游与自签证书、HTTP/2、CSP 的 hash/`strict-dynamic`、`<base>` 标签、页面内嵌套 iframe、WebSocket 大流量、大体积 HTML 缓冲的延迟、Safari/Firefox 对 `*.localhost` 的解析（只测了 Orca 内置 Chromium）。
- 【未测】桥内截图：没有引入截图库，缩略图仍要在 S1 选来源。`orca screenshot` 对 Orca 内置浏览器页面可用（本次 harness 截图确认）。

## 3. 反代注入 · P 形态（路径前缀，与画布同源）

画布 `…:47710/` 下用 `/p/app/` 前缀代理项目，所以与画布**同源**。

- 【实测】能做：父页面直接读 `contentDocument` 与点击；桥 + 对 HTML 属性（`src`/`href`/`action`）和 `fetch`/XHR/WebSocket/EventSource 的根路径改写后，409、WS、SSE、HMR 式推送都能跑。
- 【实测】**Cookie 与本地存储与画布及所有被代理项目共用**：画布在 `127.0.0.1` 时，被代理项目收到了浏览器里 `127.0.0.1` 来源的**其他本机应用的全部 Cookie**（其中 4 个是别的应用的 Cookie，含令牌类；值未记录，已删除探针产生的结果文件）。即使画布在 `canvas.localhost`，多个项目也会共用一个 Cookie 罐与 `localStorage` 而互相串号。
- 【实测】根路径资源要重写，探针只处理了 HTML 属性与 fetch/XHR/WS/ES；【推测】JS 动态 `import('/x')`、CSS `url(/x)`、`<base>`、路由库的 base 路径都会出问题（依赖路径重写的天然脆弱性，未逐项测）。
- 结论：**不采用 P**。要的元素级能力 H 形态用 postMessage 桥已经全部满足。

## 4. 对方案 v5 的修订建议

1. §4 以 **H 形态**为反代方案：`<项目>.canvas.localhost:<固定端口>`，画布自己也在 `canvas.localhost:<固定端口>`（同站）。S1 之前定下，因为它影响固定端口来源（S0-a 里浏览器按来源保存的状态也随之变）。
2. 桥脚本走 `postMessage`，**不要求同源**；父页面只信任来自自己 iframe 的消息（探针用 `event.source === window.parent` 判定，正式版还应校验来源与口令）。
3. 模拟数据首期仍不承诺，**二期可做**：以桥层规则为主（覆盖跨域 API），代理层规则作补充；文档里写明拦不到的几类请求。
4. 反代的必做清单：强制 `accept-encoding: identity`；改写 `Origin`/`Referer`/`Host`/`Location`/`Set-Cookie`；删 `X-Frame-Options` 与 `frame-ancestors`；nonce 复制；WS 隧道；流式透传非 HTML；桥脚本要最先执行。
5. 还要补的实现项：桥里把「上游来源 → 代理来源」改写；Service Worker 策略；HTTPS 上游。
6. 缩略图来源在 S1 选：可选 Orca 内置浏览器截图（实测可用）或无头浏览器；桥内截图需要引入库，不建议。

## 副作用与清理

- 探针进程（47701/47702/47710/5173）已全部停止；临时 Vite 在仓库外，未入库。
- `probes/embed/.results.json` 已删除并加入 `.gitignore`（含本机其他应用的 Cookie 名，不应入库）。
- 仓库新增 `probes/embed/`（约 5 个文件）。不打新标签，已安装的插件仍是 0.0.3。
