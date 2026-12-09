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

  const properties = Object.fromEntries([
    'fontSize', 'fontWeight', 'lineHeight', 'color', 'textAlign', 'width', 'height',
    'padding', 'margin', 'backgroundColor', 'borderRadius', 'border', 'opacity', 'display', 'gap',
  ].map(prop => [prop, prop.replace(/[A-Z]/g, letter => '-' + letter.toLowerCase())]));
  const originals = new WeakMap();
  const modified = new Set();
  let inspecting = false;
  let selected;
  let hovered;
  let overlay;
  let overlayObserver;
  let hoverFrame = 0;

  function find(selector) {
    if (typeof selector !== 'string') return null;
    try {
      const element = document.querySelector(selector);
      return element?.closest('[data-miyoo-overlay]') ? null : element;
    } catch {
      return null;
    }
  }

  function selectorOf(element) {
    const unique = candidate => find(candidate) === element && document.querySelectorAll(candidate).length === 1;
    if (element.id) {
      const id = '#' + CSS.escape(element.id);
      if (unique(id)) return id;
    }
    if (element.hasAttribute('data-testid')) {
      const testId = '[data-testid="' + CSS.escape(element.getAttribute('data-testid')) + '"]';
      if (unique(testId)) return testId;
    }
    let path = '';
    for (let node = element; node; node = node.parentElement) {
      const tag = CSS.escape(node.localName);
      const classes = [...node.classList].map(name => '.' + CSS.escape(name)).join('');
      const siblings = [...(node.parentElement?.children ?? [])].filter(sibling => sibling.localName === node.localName);
      const suffix = siblings.length > 1 ? ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : '';
      const tail = path ? ' > ' + path : '';
      if (unique(tag + classes + tail)) return tag + classes + tail;
      path = tag + classes + suffix + tail;
      if (unique(path)) return path;
    }
    return null;
  }

  function describe(element, selector = selectorOf(element)) {
    if (!selector || !element.isConnected) return null;
    const { x, y, width: w, height: h } = element.getBoundingClientRect();
    const computed = getComputedStyle(element);
    const text = element.getClientRects().length && computed.visibility === 'visible'
      ? (element.innerText ?? element.textContent ?? '').trim().replace(/\s+/g, ' ').slice(0, 80) : '';
    return {
      selector, tag: element.localName, id: element.id, classes: [...element.classList],
      text,
      rect: { x, y, w, h },
      styles: Object.fromEntries(Object.entries(properties).map(([prop, css]) => [prop, {
        computed: computed.getPropertyValue(css), inline: element.style?.getPropertyValue(css) ?? '',
      }])),
    };
  }

  function renderOverlay() {
    if (!overlay) {
      if (!inspecting && !selected) return;
      overlay = document.createElement('div');
      overlay.setAttribute('data-miyoo-overlay', '');
      overlay.setAttribute('aria-hidden', 'true');
      overlay.style.cssText = 'all:initial;position:fixed;inset:0;pointer-events:none!important;z-index:2147483647';
      for (const kind of ['hover', 'selected']) {
        const box = document.createElement('div');
        box.dataset.highlight = kind;
        const label = document.createElement('div');
        label.style.cssText = 'all:initial;position:absolute;left:0;padding:2px 4px;color:white;background:#1761b5;font:11px system-ui;white-space:nowrap;pointer-events:none';
        box.append(label);
        overlay.append(box);
      }
      document.documentElement.append(overlay);
      window.addEventListener('scroll', renderOverlay, true);
      window.addEventListener('resize', renderOverlay);
    }
    [hovered === selected ? null : hovered, selected].forEach((element, index) => {
      const box = overlay.children[index];
      if (!element?.isConnected || !element.getClientRects().length) {
        box.style.display = 'none';
        return;
      }
      const { x, y, width, height } = element.getBoundingClientRect();
      Object.assign(box.style, {
        all: 'initial', display: 'block', position: 'absolute', boxSizing: 'border-box',
        pointerEvents: 'none', left: x + 'px', top: y + 'px', width: width + 'px', height: height + 'px',
        border: index ? '2px solid #1761b5' : '1px dashed #2876cc',
        backgroundColor: index ? 'transparent' : '#2876cc19',
      });
      box.firstChild.style.top = y >= 20 ? '-20px' : '0';
      box.firstChild.textContent = element.localName + ' · ' + Math.round(width) + '×' + Math.round(height);
    });
  }

  function targetAt(x, y) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error('点选坐标无效');
    return document.elementsFromPoint(x, y).find(element => !element.closest('[data-miyoo-overlay]'));
  }

  function select(element, selector) {
    selected = element;
    overlayObserver?.disconnect();
    if (element) {
      overlayObserver ??= new ResizeObserver(renderOverlay);
      overlayObserver.observe(element);
    }
    renderOverlay();
    return element ? describe(element, selector) : null;
  }

  function inspectPointer(event) {
    if (space) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type === 'pointermove') {
      cancelAnimationFrame(hoverFrame);
      hoverFrame = requestAnimationFrame(() => {
        const element = targetAt(event.clientX, event.clientY);
        if (hovered === element) return;
        hovered = element;
        renderOverlay();
        signal('inspect-hover', { element: hovered ? describe(hovered) : null });
      });
    } else if (event.type === 'click' && event.button === 0) {
      signal('inspect-select', { element: select(targetAt(event.clientX, event.clientY)) });
    }
  }

  function leaveViewport() {
    cancelAnimationFrame(hoverFrame);
    hovered = undefined;
    renderOverlay();
    signal('inspect-hover', { element: null });
  }

  function setInspectMode({ active }) {
    inspecting = active === true;
    for (const name of ['pointermove', 'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'auxclick', 'dblclick']) {
      if (inspecting) window.addEventListener(name, inspectPointer, { capture: true, passive: false });
      else window.removeEventListener(name, inspectPointer, true);
    }
    if (inspecting) {
      document.documentElement.addEventListener('pointerleave', leaveViewport);
      renderOverlay();
    } else {
      document.documentElement.removeEventListener('pointerleave', leaveViewport);
      cancelAnimationFrame(hoverFrame);
      overlayObserver?.disconnect();
      selected = hovered = undefined;
      overlay?.remove();
      overlay = undefined;
      window.removeEventListener('scroll', renderOverlay, true);
      window.removeEventListener('resize', renderOverlay);
    }
  }

  // 展开简写属性，保留混用长写与 !important 的内联声明。
  const shorthandParts = {
    padding: ['top', 'right', 'bottom', 'left'].map(side => 'padding-' + side),
    margin: ['top', 'right', 'bottom', 'left'].map(side => 'margin-' + side),
    borderRadius: ['top-left', 'top-right', 'bottom-right', 'bottom-left'].map(corner => 'border-' + corner + '-radius'),
    border: ['top', 'right', 'bottom', 'left'].flatMap(side =>
      ['width', 'style', 'color'].map(part => 'border-' + side + '-' + part))
      .concat(['source', 'slice', 'width', 'outset', 'repeat'].map(part => 'border-image-' + part)),
    gap: ['row-gap', 'column-gap'],
  };

  function restore(style, css, original) {
    if (original.parts) {
      for (const [name] of original.parts) style.removeProperty(name);
      for (const [name, value, priority] of original.parts) {
        if (value) style.setProperty(name, value, priority);
      }
    } else if (original.hadInline) {
      style.setProperty(css, original.prevValue, original.prevPriority);
    } else {
      style.removeProperty(css);
    }
  }

  function applyStyles({ selector, patch = {}, reset = false }) {
    const element = find(selector);
    if (!element?.style) return null;
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) throw new Error('样式草稿格式无效');
    const entries = Object.entries(patch);
    for (const [prop, value] of entries) {
      if (!Object.hasOwn(properties, prop) || (value !== null && value !== '' &&
          (typeof value !== 'string' || /[;\\\x00-\x1f\x7f]|\/\*|url\s*\(|expression\s*\(|javascript\s*:/i.test(value) ||
          !CSS.supports(properties[prop], value)))) throw new Error('样式值或属性无效：' + prop);
    }
    const style = element.style;
    const tracked = originals.get(element) ?? new Map();
    const computed = getComputedStyle(element);
    // 同一批次所有属性的基线都在写入前读取。
    for (const [prop, value] of entries) {
      if (reset || !value || tracked.has(prop)) continue;
      const css = properties[prop];
      const prevValue = style.getPropertyValue(css);
      tracked.set(prop, {
        hadInline: prevValue !== '',
        prevValue,
        prevPriority: style.getPropertyPriority(css),
        baselineComputed: computed.getPropertyValue(css),
        parts: shorthandParts[prop]?.map(name => [name, style.getPropertyValue(name), style.getPropertyPriority(name)]),
      });
    }
    for (const [prop, value] of (reset ? [...tracked.keys()].map(prop => [prop, null]) : entries)) {
      const original = tracked.get(prop);
      if (!original) continue;
      const css = properties[prop];
      if (value && value.trim() !== original.baselineComputed) {
        style.setProperty(css, value, 'important');
        original.value = value;
        if (computed.getPropertyValue(css) !== original.baselineComputed) continue;
      }
      restore(style, css, original);
      tracked.delete(prop);
    }
    if (tracked.size) {
      originals.set(element, tracked);
      modified.add(element);
    } else {
      modified.delete(element);
      originals.delete(element);
    }
    renderOverlay();
    const snapshot = describe(element, selector);
    return { element: snapshot, changes: [...tracked].map(([prop, original]) => ({
      prop, before: original.baselineComputed, after: snapshot.styles[prop].computed, value: original.value,
    })) };
  }

  function resetAllStyles() {
    for (const element of modified) {
      for (const [prop, original] of originals.get(element)) restore(element.style, properties[prop], original);
      originals.delete(element);
    }
    modified.clear();
    renderOverlay();
  }

  const navigation = {
    back: () => history.back(),
    forward: () => history.forward(),
    reload: () => location.reload(),
  };
  const commands = {
    setInspectMode,
    pickAt: ({ x, y }) => select(targetAt(x, y)),
    selectElement({ selector }) {
      const element = find(selector);
      element?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      return select(element, selector);
    },
    clearSelection() {
      select(undefined);
      if (!inspecting) setInspectMode({ active: false });
    },
    applyStyles,
    resetAllStyles,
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
    setInspectMode({ active: false });
    resetAllStyles();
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
    if (binding && selected && !event.defaultPrevented && !event.isComposing && !event.altKey &&
        (event.key === 'Escape' || (event.metaKey !== event.ctrlKey && event.key.toLowerCase() === 'z')) &&
        (inspecting || !event.target.closest?.('input,textarea,select,[contenteditable]'))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      signal('inspect-key', { key: event.key === 'Escape' ? 'escape' : 'z', redo: event.shiftKey });
      return;
    }
    if (!binding || event.code !== 'Space' || event.altKey || event.ctrlKey || event.metaKey ||
        event.isComposing || event.defaultPrevented || (!inspecting && event.target.closest?.('input,textarea,select,button,a,[contenteditable],[role="button"]'))) return;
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
