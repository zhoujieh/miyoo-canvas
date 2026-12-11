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

- `wego-app-ios.service-fragment.json`：微购 App（iOS）。依据：业务页用 `client_type=ios`、`version` 判定 App，`navigatorType=2` 表示全屏 WebView（页面自画导航栏），原生通过 `callFromTDWeb` 通道的 `get_status_bar_height` 返回 `{ statusBarHeight, bottomSafeHeight }`（iOS 为对象，安卓为 JSON 字符串，单位同 CSS px）。
- `wechat-webview.service-fragment.json`：微信 WebView。页面在原生标题栏下方，由画布代垫。

用法：把片段里的字段合并进 profile 里对应服务即可。
