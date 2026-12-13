# 容器适配器（服务配置片段）

MiYoo 的画板就是一个「容器」：页面在真实环境里怎么拿安全区、怎么判断自己在哪个容器里，画板就按同样的方式模拟，
这样预览和真机走的是同一条分支，数值在页面跳转、返回时也不会跳动。适配器写在**本机 profile** 的 `services[]` 里，核心代码不含任何业务写死。

| 字段 | 作用 |
| --- | --- |
| `container.kind` | `browser`（普通浏览器，只提供 `env()`）或 `app`（自有 App，画板默认全屏，状态栏与底部横条透明叠在页面上，不占位）。 |
| `container.defaults` / 画板 `context.clientType`、`context.version` | 模板变量 `${clientType}`、`${version}` 的取值，画板的值优先。另有 `${top}`、`${right}`、`${bottom}`、`${left}`（当前设备安全区）。 |
| `container.query` | 页面地址缺少这些参数时补上（用 `history.replaceState`，页面脚本执行前生效），例如 `client_type`、`version`。 |
| `container.storage` | 页面脚本执行前预置的 `localStorage`（值为字符串，可含模板变量），设备切换时同步更新。 |
| `container.bridge` | 模拟原生 JSBridge：`global`（挂在 `window` 上的名字）、`readyEvent`、`handlers.<通道>.methodPath`（取方法名的路径）与 `methods.<方法>.response`（返回值模板）。 |
| `container.userAgentAppend` | 追加到页面里读到的 `navigator.userAgent`（请求头不变）。 |

### App 容器行为

画板在 `container.kind: app` 下是一个默认全屏的透明安全区容器，只负责把环境事实如实告诉页面，不自动判断页面是否适配、不做回退或占位：

- 网页占满整块屏幕高度，状态栏和底部横条透明叠在网页上面。
- CSS 的 `env()` 与桥方法返回当前设备框真实的安全区数值，任何时候都不返回 `0`。
- `container.query`、`container.storage` 和 `container.fullscreen.param` 照常补齐；如画板设了 `context.host: browser`，则停用 App 容器行为（不注入 `container`、不写 `localStorage`）。
- 同源多画板（例如 Phone 与 iPad 共用同一服务）仅对 `container.storage` 声明的键按画板 ID 通过 `Storage.prototype.{getItem,setItem,removeItem}` 做前缀隔离；其余业务键保持原生 `localStorage` 完全共享。注意：直接使用属性语法（如 `localStorage.key` / `localStorage['key']`）或 `localStorage.clear()` 不会被隔离。

| 字段 | 作用 |
| --- | --- |
| `container.fullscreen.param` | 在 App 容器下按 `container.fullscreen.value`（默认 `1`）如实补到页面 URL 查询串里，告诉页面「你在全屏容器里」。 |
| `container.presentation.param` | URL 带这个参数的新页面用「弹出」转场（从底部移入，关闭时向下退出）；其余新页面从右侧移入、返回时向右退出。 |

适配器声明 `kind: app` 后，整页跳转（链接、`location.href`、`window.open`）会像 App 新开 WebView 一样压成新的一层，返回弹栈；画板上写 `context.host: browser` 可关闭。

### 模拟原生方法

`container.bridge` 里声明页面会调用的原生通道，**没声明的方法不会被静默吞掉**：页面控制台告警 `[MiYoo] 未模拟的原生方法 xxx`。

- `handlers.<通道>.methods.<方法>`：`response`（返回值模板）和/或 `action`（`back` 返回、`close` 关闭当前 WebView、`openPage` 打开新页面（配 `urlPath`）、`none`），可加 `presentation: "present"`。
- `legacy`：旧的「数字编号」通道。iOS 是 `window.webkit.messageHandlers.<webkitHandler>.postMessage({ type, shareData })`，安卓是 `window.<nativeObject>.<nativeMethod>(type, data)`；`calls.<编号>` 里写 `action`。
- `back`（含旧通道 `29`、画板标题旁返回箭头、画板右键「返回上一页」、`history.back()`）走同一个返回逻辑：先消费当前页自己的历史，用尽后弹栈；`close`（如旧通道 `67`）直接弹出当前层，不消费层内历史。

- `wego-app-ios.service-fragment.json`：微购 App（iOS）。依据：业务页用 `client_type=ios`、`version` 判定 App，`navigatorType=2` 表示全屏 WebView（页面自画导航栏），原生通过 `callFromTDWeb` 通道的 `get_status_bar_height` 返回 `{ statusBarHeight, bottomSafeHeight }`（iOS 为对象，安卓为 JSON 字符串，单位同 CSS px）；页面里的返回按钮调旧通道 `appShare(29)`（iOS 的 `WAWebViewJSFunctionType_GoBack`，kb-server 查证），关闭 WebView 是 67。
- `wechat-webview.service-fragment.json`：微信 WebView（`container.kind: browser`，追加 UA 标识）。

用法：把片段里的字段合并进 profile 里对应服务即可。
