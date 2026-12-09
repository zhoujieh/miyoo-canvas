(() => {
  'use strict';
  const script = document.currentScript;
  const canvasOrigin = script?.dataset.miyooCanvasOrigin;
  if (!canvasOrigin || window.parent === window || document.documentElement.hasAttribute('data-miyoo-bridge')) return;
  document.documentElement.setAttribute('data-miyoo-bridge', '');

  const channel = 'miyoo-bridge/1';
  const sandboxed = window.origin === 'null';
  let binding;
  let scheduled = false;

  const send = message => window.parent.postMessage({ channel, ...message }, canvasOrigin);
  const snapshot = () => {
    const root = document.documentElement;
    return {
      url: location.href, route: location.pathname + location.search + location.hash,
      title: document.title, scrollX: window.scrollX, scrollY: window.scrollY,
      viewport: { w: window.innerWidth, h: window.innerHeight },
      documentSize: { w: root.scrollWidth, h: root.scrollHeight }, sandboxed,
    };
  };
  function publish() {
    if (!binding || scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      if (binding) send({ type: 'state', ...binding, state: snapshot() });
    });
  }

  const navigation = {
    back: () => history.back(),
    forward: () => history.forward(),
    reload: () => location.reload(),
  };
  const commands = {
    ping: () => 'pong',
    getState: snapshot,
    navigate({ action }) {
      if (!Object.hasOwn(navigation, action)) throw new Error('导航操作无效');
      setTimeout(navigation[action], 0);
    },
    scrollTo({ x, y }) {
      if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('滚动坐标无效');
      window.scrollTo({ left: x, top: y, behavior: 'instant' });
      publish();
      return { scrollX: window.scrollX, scrollY: window.scrollY };
    },
    setTheme({ theme }) {
      if (typeof theme !== 'string') throw new Error('主题无效');
      window.dispatchEvent(new CustomEvent('miyoo:theme', { detail: { theme } }));
    },
  };

  function announce() {
    setTimeout(() => send({ type: 'hello', sandboxed }), 0);
  }

  for (const name of ['scroll', 'resize', 'hashchange', 'popstate']) {
    window.addEventListener(name, publish, { passive: true });
  }
  for (const name of ['pushState', 'replaceState']) {
    const original = history[name];
    history[name] = function (...args) {
      const result = Reflect.apply(original, this, args);
      publish();
      return result;
    };
  }
  window.addEventListener('pageshow', event => {
    if (event.persisted) binding = undefined;
    announce();
  });
  if (document.readyState === 'complete') announce();

  function signal(type, detail) {
    if (binding) send({ type, ...binding, ...detail });
  }
  window.addEventListener('pagehide', () => {
    signal('pagehide');
    binding = undefined;
  });
  window.addEventListener('contextmenu', event => {
    if (!binding || event.defaultPrevented) return;
    event.preventDefault();
    signal('contextmenu', { x: event.clientX, y: event.clientY });
  });
  let space = false;
  function releaseSpace() {
    if (!space) return;
    space = false;
    signal('space', { active: false });
  }
  window.addEventListener('keydown', event => {
    if (!binding || event.code !== 'Space' || event.altKey || event.ctrlKey || event.metaKey ||
        event.isComposing || event.defaultPrevented || event.target.closest?.('input,textarea,select,button,a,[contenteditable],[role="button"]')) return;
    event.preventDefault();
    space = true;
    signal('space', { active: true });
  });
  window.addEventListener('keyup', event => { if (event.code === 'Space') releaseSpace(); });
  window.addEventListener('blur', releaseSpace);

  window.addEventListener('message', async event => {
    const data = event.data;
    if (event.source !== window.parent || event.origin !== canvasOrigin || data?.channel !== channel) return;
    if (!binding && data.type === 'init' && typeof data.frameId === 'string' && typeof data.token === 'string') {
      binding = { frameId: data.frameId, token: data.token };
      signal('state', { state: snapshot() });
      return;
    }
    if (!binding || data.frameId !== binding.frameId || data.token !== binding.token ||
        data.type !== 'request' || typeof data.id !== 'string') return;
    const received = binding;
    let reply;
    try {
      if (!Object.hasOwn(commands, data.cmd)) throw new Error('桥接指令不受支持');
      reply = { ok: true, result: await commands[data.cmd](data.payload ?? {}) };
    } catch (error) {
      reply = { ok: false, error: error.message };
    }
    if (received === binding) signal('response', { id: data.id, ...reply });
  });
})();
