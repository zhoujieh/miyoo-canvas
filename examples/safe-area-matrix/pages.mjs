// 安全区场景矩阵的静态页面：纯 HTML，无依赖，不含任何真实业务。
const meta = (cover = true) => `<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1${cover ? ', viewport-fit=cover' : ''}">`;
const base = '*{box-sizing:border-box}body{margin:0;font:14px system-ui,sans-serif;background:#fff;color:#222}.tall{height:2200px;background:linear-gradient(#fff,#d9e6ff)}.nav-label{font-weight:600}';
const doc = ({ cover = true, style = '', body = '', script = '', head = '' }) =>
  `<!doctype html><html lang="zh-CN"><head>${meta(cover)}<title>matrix</title><style>${base}${style}</style>${head}</head><body>${body}${script ? `<script>${script}</script>` : ''}</body></html>`;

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
    // F. 安全区写在跨域 / CDN 样式里：代理与桥都改写不到。
    '/f-cdn': doc({ head: cdnOrigin ? `<link rel="stylesheet" href="${cdnOrigin}${cdnCssPath}">` : '', body: '<div class="nav nav-label" id="nav">F · 跨域样式里的 env()</div><div class="tall"></div><div class="bar" id="bar">底栏</div>' }),
  };
}
