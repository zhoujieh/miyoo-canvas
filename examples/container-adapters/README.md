# 容器适配器（服务配置片段）

MiYoo 的画板就是一个「容器」：页面在真实环境里怎么拿安全区、怎么判断自己在哪个容器里，画板就按同样的方式模拟，
这样预览和真机走的是同一条分支，数值在页面跳转、返回时也不会跳动。适配器写在**本机 profile** 的 `services[]` 里，核心代码不含任何业务写死。

| 字段 | 作用 |
| --- | --- |
| `safeAreaMode` | `auto`（默认，自动检测）/ `page`（页面自理：状态栏与底部横条叠在页面上）/ `host`（画布代垫：内容区缩进）。画板 `context.safeAreaMode` 可逐板覆盖。 |
| `container.kind` | `browser`（普通浏览器，只提供 `env()`）或 `app`（自有 App，默认页面自理）。 |
| `container.defaults` / 画板 `context.clientType`、`context.version` | 模板变量 `${clientType}`、`${version}` 的取值，画板的值优先。另有 `${top}`、`${right}`、`${bottom}`、`${left}`（当前设备安全区）。 |
| `container.query` | 页面地址缺少这些参数时补上（用 `history.replaceState`，页面脚本执行前生效），例如 `client_type`、`version`。 |
| `container.storage` | 页面脚本执行前预置的 `localStorage`（值为字符串，可含模板变量），设备切换时同步更新。 |
| `container.bridge` | 模拟原生 JSBridge：`global`（挂在 `window` 上的名字）、`readyEvent`、`handlers.<通道>.methodPath`（取方法名的路径）与 `methods.<方法>.response`（返回值模板）。 |
| `container.userAgentAppend` | 追加到页面里读到的 `navigator.userAgent`（请求头不变）。 |

### App 容器的两种 WebView 形态

真实 App 里，每个页面是一个独立的 WebView，**由页面自己的 URL 决定形态**，适配器只声明「我在 App 里」这类全局身份，不替页面决定：

| 字段 | 作用 |
| --- | --- |
| `container.fullscreen.param` | URL 查询串里带这个参数（如微购的 `navigatorType`）→ **全屏形态**：页面自己画导航栏，状态栏与底部横条叠在页面上，状态栏高度通过桥拿。不带 → **原生标题栏形态**：画布画原生状态栏 + 标题栏（返回键、标题取页面 `document.title`），网页从标题栏下面开始，顶部 `env()` 为 0，页面不需要适配。没写这个字段时一律按全屏处理。 |
| `container.presentation.param` | URL 带这个参数的新页面用「弹出」转场（从底部移入，关闭时向下退出）；其余新页面从右侧移入、返回时向右退出。 |

适配器声明 `kind: app` 后，整页跳转（链接、`location.href`、`window.open`）会像 App 新开 WebView 一样压成新的一层，返回弹栈；画板上写 `context.host: browser` 可关闭。

### 全屏 / 非全屏怎么判定（App 容器）

画板默认全屏（页面铺满设备框，状态栏盖在页面上）。页面桥按**适配证据**判定页面有没有适配安全区：

- 有证据 → 保持全屏：页面用了 `env()` / `constant()`；页面调用了 `__miyooSafeAreaAck`；页面调用了声明了 `adapts: true` 的桥方法（例如通过桥取状态栏高度——**只有适配器声明了才算**：微购每个页面启动都会调这个方法，调用本身不能说明页面已适配，所以微购适配器不声明）；画板 / 服务显式声明（`safeAreaMode: page` = 全屏、`host` = 非全屏）；网址带 `container.fullscreen.param`（快速提示，不是唯一依据）。
- 没有证据 → 页面渲染完、安静 1s、连续两次一致后自动退回非全屏：画布模拟原生状态栏 + 标题栏（返回键，标题取页面 `document.title`），网页在标题栏下面。
- 判定结果按路由记忆；判定期间整页留在加载遮罩后面，露出时已是最终形态（超过 3s 按全屏放出）。检查器「安全区」区块显示「全屏（检测到适配：…）」或「非全屏（未检测到适配，已退回）」，三选一（自动 / 全屏 / 非全屏）可手动覆盖。

### 模拟原生方法

`container.bridge` 里声明页面会调用的原生通道，**没声明的方法不会被静默吞掉**：页面控制台告警 `[MiYoo] 未模拟的原生方法 xxx`，检查器「安全区」区块里也会列出。

- `handlers.<通道>.methods.<方法>`：`response`（返回值模板）和/或 `action`（`back` 返回、`close` 关闭当前 WebView、`openPage` 打开新页面（配 `urlPath`）、`none`），可加 `presentation: "present"`。
- `legacy`：旧的「数字编号」通道。iOS 是 `window.webkit.messageHandlers.<webkitHandler>.postMessage({ type, shareData })`，安卓是 `window.<nativeObject>.<nativeMethod>(type, data)`；`calls.<编号>` 里写 `action`。
- 返回 / 关闭 / 标题栏返回键 / 画板右键「返回上一页」走同一个返回逻辑：先消费当前页自己的历史，用尽后弹栈。

- `wego-app-ios.service-fragment.json`：微购 App（iOS）。依据：业务页用 `client_type=ios`、`version` 判定 App，`navigatorType=2` 表示全屏 WebView（页面自画导航栏），原生通过 `callFromTDWeb` 通道的 `get_status_bar_height` 返回 `{ statusBarHeight, bottomSafeHeight }`（iOS 为对象，安卓为 JSON 字符串，单位同 CSS px）；页面里的返回按钮调旧通道 `appShare(29)`（iOS 的 `WAWebViewJSFunctionType_GoBack`，kb-server 查证），关闭 WebView 是 67；URL 带 `navigatorType` 的页面是全屏 WebView，其余页面在原生标题栏下面。
- `wechat-webview.service-fragment.json`：微信 WebView。页面在原生标题栏下方，由画布代垫。

用法：把片段里的字段合并进 profile 里对应服务即可。
