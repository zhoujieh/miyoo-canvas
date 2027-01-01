// @ts-check
// 代理在原文档最前面运行此函数，不依赖编辑器、load 或父页 init。
// 该函数会被序列化注入浏览器执行，仅引用浏览器全局对象。
export function startFrameLoader() {
  const script = /** @type {HTMLScriptElement} */ (document.currentScript);
  const { miyooCanvasOrigin: canvas, miyooFrame: nonce } = /** @type {{ miyooCanvasOrigin: string, miyooFrame?: string, miyooLoadFailed?: string }} */ (script.dataset);
  const channel = 'miyoo-bridge/1';
  const origin = window.origin;
  if (!nonce || origin === 'null' || parent === window) return;

  // 逐段验证真实的同源窗口链。中间文档可以没有任何脚本，但不能跨过异源、沙箱或已移除的帧。
  /** @param {any} source */
  function boardWindow(source) {
    try {
      while (source && source !== top && source.origin === origin) {
        if (source.parent === top) return source;
        const frame = source.frameElement;
        if (!frame?.isConnected || frame.contentWindow !== source || frame.contentDocument !== source.document ||
            frame.ownerDocument !== source.parent.document) return null;
        source = source.parent;
      }
    } catch { /* 跨源或导航中失去访问权限。 */ }
    return null;
  }
  /**
   * @param {any} marker
   * @param {any} target
   * @param {any} targetOrigin
   */
  function releaseOnce(marker, target, targetOrigin) {
    const key = marker.dataset.miyooRelease;
    if (typeof key !== 'string' || !/^[a-f0-9]{36}$/.test(key)) return;
    delete marker.dataset.miyooRelease;
    target.postMessage({ channel, type: 'nested-release', nonce: key }, targetOrigin);
  }

  document.documentElement.setAttribute('data-miyoo-loader', '');
  const direct = parent === top;
  const board = direct ? window : boardWindow(window);
  const target = direct ? parent : board;
  const targetOrigin = direct ? canvas : origin;
  if (!direct) {
    // 业务子页只保留原有的零安全区。放行消息直接交给同源画板，永不转交身份 UUID。
    for (const edge of ['top', 'right', 'bottom', 'left']) {
      document.documentElement.style.setProperty('--miyoo-safe-' + edge, '0px');
    }
    if (!board?.document.documentElement.hasAttribute('data-miyoo-loader')) return;
    releaseOnce(script, target, targetOrigin);
  } else if (location.ancestorOrigins?.length && location.ancestorOrigins[0] !== canvas) return;

  if (direct) addEventListener('message', (/** @type {any} */ event) => {
    const data = event.data;
    if (event.origin !== origin || data?.channel !== channel || data.type !== 'nested-release' ||
        typeof data.nonce !== 'string' || !/^[a-f0-9]{36}$/.test(data.nonce) ||
        event.source === window || boardWindow(event.source) !== window) return;
    parent.postMessage({ channel, type: 'nested-release', nonce: data.nonce }, canvas);
  });

  // 外部引导脚本也可能在等连接。画板在子页执行引导前即可读取放行标记。
  // 只跨过没有加载器的同源文档。已带加载器的文档自行观察，避免跨窗口遍历其业务节点。
  const observed = new WeakSet();
  /** @type {Map<any, number>} */
  const pending = new Map();
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @param {any} frame */
  function inspect(frame) {
    try {
      const doc = frame.contentDocument;
      if (!doc || boardWindow(frame.contentWindow) !== board) return false;
      const marker = doc.querySelector('script[data-miyoo-frame]');
      if (marker) {
        if (doc.readyState !== 'loading') return false;
        releaseOnce(marker, target, targetOrigin);
        return true;
      }
      if (doc.body) observe(doc);
      return false;
    } catch { return false; }
  }
  function check() {
    timer = null;
    for (const [frame, deadline] of pending) {
      if (!frame.isConnected || Date.now() >= deadline || inspect(frame)) pending.delete(frame);
    }
    if (pending.size) timer = setTimeout(check, 16);
  }
  /** @param {any} frame */
  function watch(frame) {
    if (!frame.isConnected) return;
    pending.set(frame, Date.now() + 2000);
    if (timer == null) timer = setTimeout(check, 0);
  }
  /** @param {any} doc */
  function observe(doc) {
    if (observed.has(doc)) return;
    observed.add(doc);
    const observer = new MutationObserver((/** @type {any[]} */ records) => {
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
    observer.observe(doc, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'srcdoc'] });
    doc.querySelectorAll('iframe').forEach(watch);
    doc.addEventListener('load', (/** @type {any} */ event) => {
      if (event.target.localName !== 'iframe') return;
      inspect(event.target);
      pending.delete(event.target);
    }, true);
    if (doc !== document) {
      const owner = doc.defaultView.frameElement;
      doc.defaultView.addEventListener('pagehide', () => { if (owner) watch(owner); });
    }
  }
  /** @type {ReturnType<typeof setTimeout> | null} */
  let retryTimer = null;
  let retryCount = 0;
  let retryStopped = false;
  function stopBoardRetry() {
    retryStopped = true;
    if (retryTimer != null) {
      if (typeof clearTimeout === 'function') clearTimeout(retryTimer);
      retryTimer = null;
    }
  }
  observe(document);
  addEventListener('pagehide', () => {
    pending.clear();
    if (typeof clearTimeout === 'function' && timer != null) clearTimeout(timer);
    timer = null;
    stopBoardRetry();
  });
  if (!direct) return;
  const requestBoard = () => parent.postMessage({ channel, type: 'board-request', nonce }, canvas);
  const scheduleBoardRetry = () => {
    if (retryStopped || typeof setTimeout !== 'function') return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (retryStopped || document.documentElement.hasAttribute('data-miyoo-bridge') || ++retryCount >= 20) {
        stopBoardRetry();
        return;
      }
      requestBoard();
      scheduleBoardRetry();
    }, 150);
  };
  requestBoard();
  scheduleBoardRetry();
  document.addEventListener('DOMContentLoaded', () => {
    stopBoardRetry();
    if (!script.dataset.miyooLoadFailed) {
      /** @type {string | undefined} */
      let viewportFit;
      try {
        const fitScript = /** @type {any} */ (document.querySelector?.('script[data-miyoo-viewport-fit]'));
        const rawFit = fitScript?.dataset?.miyooViewportFit ?? fitScript?.getAttribute?.('data-miyoo-viewport-fit');
        if (rawFit === 'cover' || rawFit === 'contain' || rawFit === 'auto') {
          viewportFit = rawFit;
        } else {
          const metas = document.querySelectorAll?.('meta[name="viewport" i]') ?? [];
          for (const meta of metas) {
            const content = meta.getAttribute?.('content') || '';
            const match = /(?:^|[,\s;])viewport-fit\s*=\s*(cover|contain|auto)(?:$|[,\s;])/i.exec(content);
            if (match) viewportFit = match[1].toLowerCase();
          }
        }
      } catch { /* 忽略异常 DOM 查询。 */ }
      parent.postMessage({ channel, type: 'content-ready', nonce, ...(viewportFit ? { viewportFit } : {}) }, canvas);
    }
  }, { once: true });
}
