// 通用 App 容器适配器：约定「URL 带 client_type / version、预置本地缓存、WebViewJavascriptBridge 返回状态栏与底部安全区」。
// 与具体业务无关；微购相册的同类配置见 examples/container-adapters/。
export async function loadDemoAppContainer() {
  return {
    kind: 'app',
    label: '演示 App（iOS）',
    defaults: { clientType: 'ios', version: '3000' },
    query: { client_type: '${clientType}', version: '${version}' },
    fullscreen: { param: 'navigatorType', value: '2' },
    presentation: { param: 'present' },
    storage: { client_type: '${clientType}', statusBarCache: '{"statusBarHeight":${top},"bottomSafeHeight":${bottom}}' },
    bridge: {
      global: 'WebViewJavascriptBridge',
      readyEvent: 'WebViewJavascriptBridgeReady',
      legacy: { webkitHandler: 'webViewApp', nativeObject: 'native', nativeMethod: 'appclienShare', calls: { 29: { action: 'back', label: '返回上一页' }, 67: { action: 'close', label: '关闭 WebView' } } },
      handlers: { callFromTDWeb: { methodPath: 'param.id', methods: {
        get_status_bar_height: { response: { statusBarHeight: '${top}', bottomSafeHeight: '${bottom}' }, as: 'object', adapts: true },
      } } },
    },
  };
}

// 路径带 ?b=<画板id>，让同一页面出现在多块画板里时也能单独定位各自的 iframe。
const scene = (id, title, device, service, path, extra = {}) => ({ id, title, device, status: 'ready', source: { kind: 'url', service, path: path + (path.includes('?') ? '&' : '?') + 'b=' + id }, ...extra });

export const matrixScenes = [
  ['a-plain', 'A 普通网页', 'iphone-16-pro', 'web', '/a-plain'],
  ['b-env', 'B env()', 'iphone-16-pro', 'web', '/b-env'],
  ['b-constant', "B′ constant()", 'iphone-16-pro', 'web', '/b-constant'],
  ['c-hardcoded', 'C 写死高度（自动）', 'iphone-16-pro', 'web', '/c-hardcoded'],
  ['c-hardcoded-page', 'C 写死高度（声明页面自理）', 'iphone-16-pro', 'web', '/c-hardcoded', { context: { safeAreaMode: 'page' } }],
  ['c-jsbridge', "C′ App 容器 + JSBridge（全屏）", 'iphone-16-pro', 'app', '/c-jsbridge?navigatorType=2'],
  ['d-spa', 'D SPA 路由切换', 'iphone-16-pro', 'web', '/d-spa'],
  ['e-mpa', 'E 整页跳转', 'iphone-16-pro', 'web', '/e-mpa-1'],
  ['f-cdn', 'F 跨域样式', 'iphone-16-pro', 'web', '/f-cdn'],
  ['b-landscape', 'B″ 横屏左右', 'iphone-16-pro', 'web', '/b-env-sides', { context: { orientation: 'landscape' } }],
  ['b-tablet', 'B 平板', 'ipad-air-11', 'web', '/b-env'],
  ['a-tablet', 'A 平板', 'ipad-air-11', 'web', '/a-plain'],
  ['a-pc', 'A PC', 'desktop', 'web', '/a-plain'],
  ['g-titlebar', 'G 老页面（App 原生标题栏）', 'iphone-16-pro', 'app', '/g-titlebar'],
  ['g-fullscreen', 'G 全屏页（App）', 'iphone-16-pro', 'app', '/g-fullscreen?navigatorType=2'],
  ['g-env-app', 'G 用了 env()（App，无全屏参数）', 'iphone-16-pro', 'app', '/g-env-app'],
  ['g-bridge-app', 'G 通过桥取状态栏（App，无全屏参数）', 'iphone-16-pro', 'app', '/g-bridge-app'],
  ['g-ack-app', 'G 主动声明适配（App，无全屏参数）', 'iphone-16-pro', 'app', '/g-ack-app'],
  ['g-browser-old', 'G 老页面（浏览器，不配容器）', 'iphone-16-pro', 'web', '/g-titlebar'],
  ['s3-unadapted-nav', 'S3 自有导航未留状态栏高（App）', 'iphone-16-pro', 'app', '/s3-unadapted-nav'],
  ['s5-hero-bg', 'S5 顶部头图铺满安全区（App）', 'iphone-16-pro', 'app', '/s5-hero-bg'],
  ['s6-centered-empty', 'S6 居中提示页（App）', 'iphone-16-pro', 'app', '/s6-centered-empty'],
  ['s7-spa-pushstate', 'S7 同层 pushState 前进后退（App）', 'iphone-16-pro', 'app', '/s7-spa-pushstate'],
  ['s9-late-load', 'S9 晚加载未适配内容（App）', 'iphone-16-pro', 'app', '/s9-late-load'],
  ['s10-scroll-safe', 'S10 滚动经过状态栏（App）', 'iphone-16-pro', 'app', '/s10-scroll-safe'],
  ['s11-modal-overlay', 'S11 弹窗浮层（App）', 'iphone-16-pro', 'app', '/s11-modal-overlay'],
  ['s14-landscape-app', 'S14 横屏（App）', 'iphone-16-pro', 'app', '/s3-unadapted-nav', { context: { orientation: 'landscape' } }],
  ['s14-tablet-app', 'S14 平板未适配（App）', 'ipad-air-11', 'app', '/s3-unadapted-nav'],
  ['s16-hidden-top', 'S16 顶部隐藏元素（App）', 'iphone-16-pro', 'app', '/s16-hidden-top'],
].map(([id, title, device, service, path, extra]) => scene(id, title, device, service, path, extra));

const nodes = {};
matrixScenes.forEach((item, index) => { nodes[item.id] = { x: (index % 6) * 460, y: Math.floor(index / 6) * 940 }; });
nodes['a-pc'] = { x: 0, y: 3760 };

export async function buildMatrix({ webOrigin, appOrigin, withAdapter = true }) {
  const app = withAdapter ? await loadDemoAppContainer() : undefined;
  return {
    profile: {
      schema: 'miyoo/0', id: 'matrix', policy: { liveBudget: { maxFrames: 16 } },
      services: [
        { id: 'web', origin: webOrigin },
        { id: 'app', origin: appOrigin, ...(app && { container: app }) },
      ],
    },
    canvas: { schema: 'miyoo/0', title: '安全区场景矩阵', scenes: matrixScenes, defaults: { device: 'phone', theme: 'light' } },
    layout: { schema: 'miyoo/0', nodes, view: { x: 40, y: 40, zoom: 0.36 } },
  };
}
