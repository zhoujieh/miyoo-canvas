// 安全区场景矩阵的静态页面：纯 HTML，无依赖，不含任何真实业务。
const meta = (cover = true) => `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1${cover ? ', viewport-fit=cover' : ''}">`;
const base = '*{box-sizing:border-box}body{margin:0;font:14px system-ui,sans-serif;background:#fff;color:#222}.tall{height:2200px;background:linear-gradient(#fff,#d9e6ff)}.nav-label{font-weight:600}';
const doc = ({ cover = true, style = '', body = '', script = '', head = '', title = 'matrix' }) =>
  `<!doctype html><html lang="zh-CN"><head>${meta(cover)}<title>${title}</title><style>${base}${style}</style>${head}</head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;

export const cdnCssPath = '/safe.css';
export const cdnCss = '.nav{padding-top:env(safe-area-inset-top,0px);background:#ededed;height:calc(44px + env(safe-area-inset-top,0px))}.bar{position:fixed;left:0;right:0;bottom:0;padding-bottom:env(safe-area-inset-bottom,0px);background:#f2f2f2}';

export function createPages({ cdnOrigin = '' } = {}) {
  return {
    // A. 完全不处理安全区的普通网页：画布代垫。
    '/a-plain': doc({ cover: false, style: '.nav{height:44px;background:#ededed;padding:12px 16px}', body: '<div class="nav nav-label" id="nav">A · 普通网页</div><div class="tall"></div>' }),
    // B. viewport-fit=cover + env()：画布只提供数值，不代垫。
    '/b-env': doc({
      style: '.nav{padding:env(safe-area-inset-top,0px) 16px 0;height:calc(44px + env(safe-area-inset-top,0px));background:#ededed}.bar{position:fixed;left:0;right:0;bottom:0;height:calc(50px + env(safe-area-inset-bottom,0px));padding-bottom:env(safe-area-inset-bottom,0px);background:#f2f2f2;text-align:center;line-height:50px}',
      body: '<div class="nav nav-label" id="nav">B · cover + env()</div><div class="tall"></div><div class="bar" id="bar">底栏（env 底部）</div>',
    }),
    // B'. 旧写法 constant()。
    '/b-constant': doc({
      style: '.nav{padding-top:constant(safe-area-inset-top);height:calc(44px + constant(safe-area-inset-top));background:#ededed}.bar{position:fixed;left:0;right:0;bottom:0;height:50px;padding-bottom:constant(safe-area-inset-bottom);background:#f2f2f2}',
      body: '<div class="nav nav-label" id="nav">B′ · constant()</div><div class="tall"></div><div class="bar" id="bar">底栏（constant 底部）</div>',
    }),
    // B''. 横屏左右安全区：env(left/right)。
    '/b-env-sides': doc({
      style: '.nav{padding:env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) 0 env(safe-area-inset-left,0px);height:calc(44px + env(safe-area-inset-top,0px));background:#ededed}',
      body: '<div class="nav nav-label" id="nav">B″ · 左右安全区</div><div class="tall"></div>',
    }),
    // C. 写死高度（不读 env）。
    '/c-hardcoded': doc({ style: '.nav{height:calc(47px + 44px);padding-top:47px;background:#ededed}', body: '<div class="nav nav-label" id="nav">C · 写死 47px 状态栏</div><div class="tall"></div>' }),
    // C'. 模拟 App 内 WebView：通过 JSBridge 读状态栏高度（App 标识来自 URL 参数 client_type）。
    '/c-jsbridge': doc({
      style: '.nav{background:#ededed;padding:0 16px}',
      body: '<div class="nav nav-label" id="nav" data-sbh="">C′ · JSBridge 状态栏</div><div class="tall"></div>',
      script: `(function(){
        var app = new URLSearchParams(location.search).get('client_type');
        var nav = document.getElementById('nav');
        function render(sbh){ nav.dataset.sbh = String(sbh); nav.style.paddingTop = sbh + 'px'; nav.style.height = (sbh + 44) + 'px'; }
        render(0);
        if (!app) return;
        function ask(){ window.WebViewJavascriptBridge.callHandler('callFromTDWeb', { param: { id: 'get_status_bar_height', content: '' } }, function(res){
          if (typeof res === 'string') res = JSON.parse(res);
          render(res.statusBarHeight);
        }); }
        if (window.WebViewJavascriptBridge) ask(); else document.addEventListener('WebViewJavascriptBridgeReady', ask);
      })();`,
    }),
    // D. 同一 SPA：#/home 用 env()，#/list 不用，来回切换。
    '/d-spa': doc({
      style: '.nav{height:44px;background:#ededed;padding:12px 16px}.nav.env{padding-top:env(safe-area-inset-top,0px);height:calc(44px + env(safe-area-inset-top,0px))}button{margin:8px}',
      body: '<div id="root"></div>',
      script: `(function(){
        var root = document.getElementById('root');
        function render(){
          var home = (location.hash || '#/home') === '#/home';
          root.innerHTML = '<div class="nav nav-label ' + (home ? 'env' : '') + '" id="nav">D · SPA ' + (home ? '首页（env）' : '列表（不用 env）') + '</div>' +
            '<button id="go-list" onclick="location.hash=\\'#/list\\'">去列表</button><button id="go-home" onclick="location.hash=\\'#/home\\'">回首页</button><div class="tall"></div>';
        }
        window.addEventListener('hashchange', render); render();
      })();`,
    }),
    // E. 多页应用整页跳转：1（普通）→ 2（env）。
    '/e-mpa-1': doc({ cover: false, style: '.nav{height:44px;background:#ededed;padding:12px 16px}', body: '<div class="nav nav-label" id="nav">E1 · 一级（普通）</div><button id="next" onclick="location.href=\'/e-mpa-2\'">进入二级</button><div class="tall"></div>' }),
    '/e-mpa-2': doc({
      style: '.nav{padding-top:env(safe-area-inset-top,0px);height:calc(44px + env(safe-area-inset-top,0px));background:#ededed;padding-left:16px}',
      body: '<div class="nav nav-label" id="nav">E2 · 二级（cover + env）</div><button id="back" onclick="history.back()">返回</button><div class="tall"></div>',
    }),
    // G. 老页面（App 里最常见的一类）：完全没适配安全区、没有 viewport-fit，靠 App 的原生标题栏撑起顶部。
    '/g-titlebar': doc({
      cover: false, title: '老页面标题',
      style: '.page{padding:16px}button{display:block;margin:8px 0;padding:8px 12px}',
      body: `<div class="page"><div class="nav-label" id="nav">G · 老页面（不适配安全区）</div>
        <button id="to-full" onclick="location.href='/g-fullscreen?navigatorType=2'">跳到全屏页</button>
        <button id="to-title" onclick="location.href='/g-titlebar-2'">跳到另一个标题栏页</button>
        <button id="open-present" onclick="location.href='/g-titlebar-2?present=1'">弹出页（从底部移入）</button>
        <button id="native-unknown" onclick="window.WebViewJavascriptBridge.callHandler('callFromTDWeb',{param:{id:'get_device_id',content:''}},function(){})">调用未模拟的原生方法</button>
        <button id="back29" onclick="window.webkit.messageHandlers.webViewApp.postMessage({type:29,shareData:''})">原生返回（appShare 29）</button></div><div class="tall"></div>`,
    }),
    '/g-titlebar-2': doc({
      cover: false, title: '第二个标题栏页',
      style: '.page{padding:16px}button{display:block;margin:8px 0;padding:8px 12px}',
      body: `<div class="page"><div class="nav-label" id="nav">G2 · 另一个老页面</div>
        <button id="back29" onclick="window.webkit.messageHandlers.webViewApp.postMessage({type:29,shareData:''})">原生返回（appShare 29）</button>
        <button id="close67" onclick="window.webkit.messageHandlers.webViewApp.postMessage({type:67,shareData:''})">关闭 WebView（67）</button></div><div class="tall"></div>`,
    }),
    // 适配了安全区、但 URL 没有全屏参数的页面：画布要靠证据判断（用 env() / 通过桥取状态栏高度 / 主动声明），而不是只看参数。
    '/g-env-app': doc({
      title: '用了 env 的页面',
      style: '.nav{padding-top:env(safe-area-inset-top,0px);height:calc(44px + env(safe-area-inset-top,0px));background:#ededed;padding-left:16px}',
      body: '<div class="nav nav-label" id="nav">G · 用了 env()</div><div class="tall"></div>',
    }),
    '/g-bridge-app': doc({
      title: '用桥取状态栏的页面',
      style: '.nav{background:#ededed;padding:0 16px}',
      body: '<div class="nav nav-label" id="nav" data-sbh="">G · 通过桥取状态栏高度</div><div class="tall"></div>',
      script: `(function(){
        var nav = document.getElementById('nav');
        function render(sbh){ nav.dataset.sbh = String(sbh); nav.style.paddingTop = sbh + 'px'; nav.style.height = (sbh + 44) + 'px'; }
        function ask(){ window.WebViewJavascriptBridge.callHandler('callFromTDWeb', { param: { id: 'get_status_bar_height', content: '' } }, function(res){ if (typeof res === 'string') res = JSON.parse(res); render(res.statusBarHeight); }); }
        if (window.WebViewJavascriptBridge) ask(); else document.addEventListener('WebViewJavascriptBridgeReady', ask);
      })();`,
    }),
    '/g-ack-app': doc({
      title: '主动声明适配的页面',
      style: '.nav{height:91px;padding-top:47px;background:#ededed}',
      body: '<div class="nav nav-label" id="nav">G · 写死高度 + 主动声明</div><div class="tall"></div>',
      script: 'window.__miyooSafeAreaAck && window.__miyooSafeAreaAck({ top: true, bottom: true });',
    }),
    // 全屏 WebView（URL 带 navigatorType=2）：页面自己画导航栏，状态栏高度从桥里取；返回 / 关闭走原生。
    '/g-fullscreen': doc({
      title: '全屏页',
      style: '.nav{background:#ededed;padding:0 16px;display:flex;align-items:flex-end}button{margin:8px}',
      body: `<div class="nav nav-label" id="nav" data-sbh="">G · 全屏页（自己画导航栏）</div>
        <button id="back29" onclick="window.webkit.messageHandlers.webViewApp.postMessage({type:29,shareData:''})">原生返回（29）</button>
        <button id="close67" onclick="window.webkit.messageHandlers.webViewApp.postMessage({type:67,shareData:''})">关闭 WebView（67）</button>
        <button id="to-title" onclick="location.href='/g-titlebar-2'">跳到标题栏页</button><div class="tall"></div>`,
      script: `(function(){
        var nav = document.getElementById('nav');
        function render(sbh){ nav.dataset.sbh = String(sbh); nav.style.height = (sbh + 44) + 'px'; nav.style.paddingBottom = '12px'; }
        render(0);
        if (!new URLSearchParams(location.search).get('client_type')) return;
        function ask(){ window.WebViewJavascriptBridge.callHandler('callFromTDWeb', { param: { id: 'get_status_bar_height', content: '' } }, function(res){ if (typeof res === 'string') res = JSON.parse(res); render(res.statusBarHeight); }); }
        if (window.WebViewJavascriptBridge) ask(); else document.addEventListener('WebViewJavascriptBridgeReady', ask);
      })();`,
    }),
    // F. 安全区写在跨域 / CDN 样式里：代理与桥都改写不到。
    '/f-cdn': doc({ head: cdnOrigin ? `<link rel="stylesheet" href="${cdnOrigin}${cdnCssPath}">` : '', body: '<div class="nav nav-label" id="nav">F · 跨域样式里的 env()</div><div class="tall"></div><div class="bar" id="bar">底栏</div>' }),
    // S3. 有自己导航栏但没留状态栏高度的老页面（第三层同类结构）：即使带全屏参数，也必须退回非全屏。
    '/s3-unadapted-nav': doc({
      title: '第三层打开方式',
      style: '.nav{height:44px;background:#ffffff;display:flex;align-items:center;justify-content:space-between;padding:0 12px;border-bottom:1px solid #eee}',
      body: '<div class="nav" id="nav"><button id="s3-back">返回</button><span id="s3-title">打开方式</span><span id="s3-right">小程序</span></div><div class="tall"></div>',
    }),
    // S5. 顶部背景大图故意铺到状态栏下面、但文字与按钮在安全区下方：必须保持全屏。
    '/s5-hero-bg': doc({
      title: '沉浸头图页',
      style: '.hero{position:relative;width:100%;height:180px;background:#1e293b}.hero img{display:block;width:100%;height:180px;object-fit:cover}.hero-title{position:absolute;left:16px;top:76px;color:#fff;font-weight:600}',
      body: `<div class="hero"><img alt="头图" src="data:image/svg+xml;utf8,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="390" height="180"><rect width="390" height="180" fill="#0f172a"/></svg>')}" /><div class="hero-title" id="s5-title">S5 · 沉浸头图（文字在安全区下方）</div></div><div class="tall"></div>`,
    }),
    // S6. 居中提示页 / 空状态页：顶部纯背景，无前景内容入侵 → 保持全屏。
    '/s6-centered-empty': doc({
      title: '居中提示页',
      style: '.center{height:100vh;display:flex;align-items:center;justify-content:center;color:#555}',
      body: '<div class="center" id="s6-msg">暂无内容或登录已过期</div>',
    }),
    // S7. 同层 SPA pushState 前进后退：步 1 已适配全屏 → pushState 步 2 未留状态栏高度的导航栏（退回非全屏）→ back() 回步 1（恢复全屏）。
    '/s7-spa-pushstate': doc({
      title: 'SPA pushState',
      style: '.nav-ok{padding-top:env(safe-area-inset-top,0px);height:calc(44px + env(safe-area-inset-top,0px));background:#e2e8f0;padding-left:16px}.nav-bad{height:44px;background:#fee2e2;padding:12px 16px}',
      body: '<div id="app"></div><div class="tall"></div>',
      script: `(function(){
        var app = document.getElementById('app');
        function render(){
          if (location.pathname.endsWith('/step2')) {
            app.innerHTML = '<div class="nav-bad" id="s7-nav">S7 步2 · 未适配导航栏</div><button id="s7-back" onclick="history.back()">返回步1</button>';
          } else {
            app.innerHTML = '<div class="nav-ok" id="s7-nav">S7 步1 · 已适配导航栏</div><button id="s7-next" onclick="history.pushState({},\\'\\',\\'/s7-spa-pushstate/step2\\' + location.search)">pushState 到步2</button>';
          }
        }
        window.addEventListener('popstate', render);
        var origPush = history.pushState;
        history.pushState = function(){ var r = origPush.apply(this, arguments); render(); return r; };
        render();
      })();`,
    }),
    // S9. 内容晚加载页面：初始空白，450ms 后才渲染出顶进状态栏的标题。
    '/s9-late-load': doc({
      title: '晚加载页',
      body: '<div id="late-root"></div>',
      script: 'setTimeout(function(){ document.getElementById("late-root").innerHTML = "<div id=\\"s9-text\\" style=\\"padding:12px 16px\\">S9 · 接口返回后渲染的正文</div>"; }, 450);',
    }),
    // S10. 滚动后内容经过状态栏下方：已适配页面向下滚动后不得误判退回非全屏。
    '/s10-scroll-safe': doc({
      title: '长列表滚动页',
      style: '.nav{padding-top:env(safe-area-inset-top,0px);height:calc(44px + env(safe-area-inset-top,0px));background:#ededed;padding-left:16px}.item{padding:16px;border-bottom:1px solid #eee}',
      body: '<div class="nav" id="nav">S10 · 顶部已适配</div>' + Array.from({ length: 30 }, (_, i) => `<div class="item">列表项 ${i + 1}</div>`).join(''),
    }),
    // S11. 弹窗 / 浮层：初始已适配，打开全屏半透明弹窗后不推翻原判定。
    '/s11-modal-overlay': doc({
      title: '弹窗页',
      style: '.nav{padding-top:env(safe-area-inset-top,0px);height:calc(44px + env(safe-area-inset-top,0px));background:#ededed;padding-left:16px}.modal{position:fixed;inset:0;background:rgba(0,0,0,.45);display:none;align-items:center;justify-content:center}.modal.open{display:flex}.dialog{background:#fff;padding:20px;border-radius:12px}',
      body: '<div class="nav" id="nav">S11 · 主页面</div><button id="open-modal" onclick="document.getElementById(\'m\').classList.add(\'open\')">打开弹窗</button><div id="m" class="modal"><div class="dialog">弹窗内容</div></div><div class="tall"></div>',
    }),
    // S16. 顶部隐藏元素（display:none / visibility:hidden / opacity:0）：不误判，保持全屏。
    '/s16-hidden-top': doc({
      title: '隐藏元素页',
      style: '.ghost1{display:none;position:fixed;top:0}.ghost2{visibility:hidden;position:fixed;top:10px}.ghost3{opacity:0;position:fixed;top:20px}.nav{padding-top:env(safe-area-inset-top,0px);height:calc(44px + env(safe-area-inset-top,0px));background:#ededed;padding-left:16px}',
      body: '<div class="ghost1">隐藏1</div><div class="ghost2">隐藏2</div><div class="ghost3">隐藏3</div><div class="nav" id="nav">S16 · 可见导航在安全区下</div><div class="tall"></div>',
    }),
  };
}
