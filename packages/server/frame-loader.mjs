// 由代理直接发给浏览器，在每个业务文档开始解析时运行。不要依赖编辑器、load 或父页 init。
export function startFrameLoader() {
  const script = document.currentScript;
  const { miyooCanvasOrigin: canvas, miyooFrame: nonce } = script.dataset;
  const channel = 'miyoo-bridge/1';
  const origin = window.origin;
  const direct = parent !== window && parent === top && origin !== 'null' &&
    (!location.ancestorOrigins?.length || location.ancestorOrigins[0] === canvas);
  if (!nonce || origin === 'null' || parent === window) return;
  const target = direct ? canvas : origin;
  const release = key => {
    if (typeof key === 'string' && /^[a-f0-9]{36}$/.test(key)) {
      parent.postMessage({ channel, type: 'nested-release', nonce: key }, target);
    }
  };

  // 只转发同源直接子窗口的单用途放行凭据。绑定画板的 UUID 不走这条路径。
  addEventListener('message', event => {
    if (event.source?.parent !== window || event.origin !== origin ||
        event.data?.channel !== channel || event.data.type !== 'nested-release') return;
    release(event.data.nonce);
  });

  // 每份文档只负责自己的直接子页。外部引导脚本可能排在阻塞脚本请求后面，
  // 此时父页可以先从已解析的同源标签取走放行凭据，不用再等同源连接。
  function releaseOnce(marker) {
    const key = marker.dataset.miyooRelease;
    if (!key) return;
    delete marker.dataset.miyooRelease;
    release(key);
  }
  const pending = new Map();
  let timer;
  function check() {
    timer = null;
    for (const [frame, deadline] of pending) {
      if (!frame.isConnected || Date.now() >= deadline) {
        pending.delete(frame);
        continue;
      }
      try {
        const doc = frame.contentDocument;
        if (doc?.readyState !== 'loading' || frame.contentWindow.origin !== origin) continue;
        const marker = doc.querySelector('script[data-miyoo-frame]');
        if (!marker) continue;
        pending.delete(frame);
        releaseOnce(marker);
      } catch { pending.delete(frame); }
    }
    if (pending.size) timer = setTimeout(check, 16);
  }
  function watch(frame) {
    if (!frame.src || frame.hasAttribute('srcdoc') || !frame.isConnected) return;
    try { if (new URL(frame.src).origin !== origin) return; } catch { return; }
    pending.set(frame, Date.now() + 2000);
    if (timer == null) timer = setTimeout(check, 0);
  }
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes') {
        if (record.target.localName === 'iframe') watch(record.target);
      } else {
        for (const node of record.addedNodes) {
          if (node.localName === 'iframe') watch(node);
          else if (node.nodeType === 1) node.querySelectorAll('iframe').forEach(watch);
        }
      }
    }
  });
  observer.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ['src'] });
  document.addEventListener('load', event => pending.delete(event.target), true);
  addEventListener('pagehide', () => {
    pending.clear();
    clearTimeout(timer);
    timer = null;
    if (!direct) parent.postMessage({ channel, type: 'nested-unload' }, origin);
  });
  addEventListener('message', event => {
    if (event.origin !== origin || event.source?.parent !== window ||
        event.data?.channel !== channel || event.data.type !== 'nested-unload') return;
    try { if (event.source.frameElement) watch(event.source.frameElement); } catch { /* 已跨源。 */ }
  });

  document.documentElement.setAttribute('data-miyoo-loader', '');
  if (direct) {
    parent.postMessage({ channel, type: 'board-request', nonce }, canvas);
    // HTML 解析完成即可展示。设计工具握手依旧使用带令牌的 init/state。
    if (!script.dataset.miyooLoadFailed) {
      document.addEventListener('DOMContentLoaded', () => {
        parent.postMessage({ channel, type: 'content-ready', nonce }, canvas);
      }, { once: true });
    }
    return;
  }
  // 子页只保留原有的零安全区，不取得设备、App 环境或画板存储。
  for (const edge of ['top', 'right', 'bottom', 'left']) {
    document.documentElement.style.setProperty('--miyoo-safe-' + edge, '0px');
  }
  if (parent !== top) {
    try {
      if (parent.origin === origin && parent.document.documentElement.hasAttribute('data-miyoo-loader')) {
        releaseOnce(script);
        return;
      }
    } catch { /* 不给跨源父窗口发送凭据。 */ }
  }
}
