import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import { CANVAS_HOSTNAME } from '../../src/domains/kernel/control.mjs';

export const appOrigin = `https://app--proj.${CANVAS_HOSTNAME}:47631`;
export const source = await readFile(new URL('../../dist/bridge.js', import.meta.url), 'utf8');

export function style(initial = {}) {
  const declarations = new Map(Object.entries(initial).map(([name, value]) => [name, [value, '']]));
  return {
    get length() { return declarations.size; },
    item: index => [...declarations.keys()][index],
    getPropertyValue: name => declarations.get(name)?.[0] ?? '',
    getPropertyPriority: name => declarations.get(name)?.[1] ?? '',
    setProperty: (name, value, priority) => declarations.set(name, [value, priority]),
    removeProperty: name => declarations.delete(name),
  };
}

export function bridge(tag = 'p') {
  const listeners = new Map();
  const replies = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => replies.push(message) };
  const inline = style({ '--space-local': '8px' });
  inline.setProperty('color', 'red', 'important');
  const element = {
    localName: tag, id: 'target', classList: [], isConnected: true, style: inline,
    closest: () => null, getAttribute: () => null, getBoundingClientRect: () => ({ x: 0, y: 0, width: 50, height: 20 }),
    getClientRects: () => [1],
  };
  const inherited = style({ '--brand-primary': 'blue', '--empty': '', '--unresolved': 'var(--absent)', '--unsafe': 'url(/paint)' });
  const documentElement = {
    hasAttribute: () => false, setAttribute() {},
    append() {},
    style: style({ '--brand-primary': 'blue' }), scrollWidth: 50, scrollHeight: 20,
  };
  const document = {
    documentElement, currentScript: { dataset: { miyooCanvasOrigin: origin } },
    querySelector: selector => selector === '#target' ? element : null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [
      { get cssRules() { throw new Error('跨域'); } },
      { cssRules: [{ cssRules: [{ style: inherited }] }] },
    ],
  };
  const location = { href: origin + '/', pathname: '/', search: '', hash: '' };
  const history = { pushState(_state, _title, hash) {
    location.hash = hash;
    location.href = origin + '/' + hash;
  } };
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location, history,
    devicePixelRatio: 1,
    CSS: { supports: (prop, value) => prop !== 'color' || /^(red|blue|var\()/.test(value) },
    getComputedStyle: () => ({
      getPropertyValue(name) {
        const value = inline.getPropertyValue(name) || inherited.getPropertyValue(name);
        return value === 'var(--brand-primary)' ? 'blue' : value;
      },
    }),
  });
  const send = data => listeners.get('message')({ source: parent, origin, data: {
    channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data,
  } });
  async function apply(patch, options = {}) {
    const id = String(replies.length);
    await send({ id, type: 'request', cmd: 'applyStyles', payload: { selector: '#target', patch }, ...options });
    return replies.find(reply => reply.id === id);
  }
  return { apply, inline, bind: () => send({ type: 'init' }), navigate: hash => history.pushState({}, '', hash) };
}

export function linkBridge({ route = '/home', viewport = { w: 390, h: 844 }, elements = [], nested = null } = {}) {
  const listeners = new Map();
  const signals = [];
  const rafQueue = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => signals.push(message) };
  const makeCss = (props = {}) => ({
    display: 'block', visibility: 'visible', opacity: '1', overflowX: 'visible', overflowY: 'visible', ...props,
    getPropertyValue: name => props[name] ?? '',
  });
  const docEl = {
    isConnected: true, nodeType: 1, tagName: 'HTML', style: makeCss(), parentElement: null,
    hasAttribute: () => false, setAttribute() {}, getAttribute: () => null, append() {},
    scrollWidth: viewport.w, scrollHeight: viewport.h,
    getBoundingClientRect: () => ({ left: 0, top: 0, right: viewport.w, bottom: viewport.h, width: viewport.w, height: viewport.h }),
  };
  const bodyEl = {
    isConnected: true, nodeType: 1, tagName: 'BODY', style: makeCss(), parentElement: docEl,
    hasAttribute: () => false, getAttribute: () => null, closest: () => null, append() {},
    getBoundingClientRect: () => ({ left: 0, top: 0, right: viewport.w, bottom: viewport.h, width: viewport.w, height: viewport.h }),
  };
  const allElements = [docEl, bodyEl, ...elements];
  for (const el of elements) {
    el.isConnected ??= true;
    el.nodeType ??= 1;
    el.parentElement ??= bodyEl;
    el.style ??= makeCss();
    el.id ??= '';
    el.classList ??= [];
    el.localName ??= (el.tagName || 'button').toLowerCase();
    el.hasAttribute ??= name => Boolean(el.attrs && Object.hasOwn(el.attrs, name));
    el.getAttribute ??= name => el.attrs?.[name] ?? null;
    el.closest ??= sel => sel === '[data-miyoo-overlay]' ? null : null;
    el.matches ??= sel => sel.includes('button') && (el.tagName === 'BUTTON' || el.localName === 'button');
    el.contains ??= other => other === el;
    el.addEventListener ??= () => {};
    el.removeEventListener ??= () => {};
  }
  const document = {
    documentElement: docEl, body: bodyEl, title: 'Test', readyState: 'loading',
    currentScript: { dataset: { miyooCanvasOrigin: origin }, src: 'https://canvas.example/__miyoo_bridge.js' },
    querySelector: sel => elements.find(el => el.selectors?.includes(sel)) ?? null,
    querySelectorAll: sel => sel === 'iframe' ? (nested ? [nested.frame] : []) : (sel === '*' ? elements : []),
    elementsFromPoint: (x, y) => allElements.filter(el => {
      const r = el.getBoundingClientRect();
      return x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
    }).reverse(),
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  const window = {
    parent, top: parent, origin, innerWidth: viewport.w, innerHeight: viewport.h, scrollX: 0, scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
  };
  const parsedUrl = new URL(origin + route);
  runInNewContext(source, {
    window, document, innerWidth: viewport.w, innerHeight: viewport.h, scrollX: 0, scrollY: 0,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { rafQueue.push(fn); return rafQueue.length; },
    cancelAnimationFrame() {},
    location: { href: parsedUrl.href, pathname: parsedUrl.pathname, search: parsedUrl.search, hash: parsedUrl.hash },
    history: { pushState() {}, replaceState() {} },
    devicePixelRatio: 1, CSS: { escape: s => s, supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: el => el.style ?? makeCss(),
  });
  const send = (data, sourceObj = parent, msgOrigin = origin) => listeners.get('message')({
    source: sourceObj, origin: msgOrigin, data: { channel: 'miyoo-bridge/1', frameId: 'frame', token: 'secret', ...data },
  });
  const flushRaf = () => {
    const batch = rafQueue.splice(0, rafQueue.length);
    for (const fn of batch) fn();
  };
  const plain = value => JSON.parse(JSON.stringify(value));
  return { send, signals, flushRaf, rafQueue, listeners, plain, window };
}

export function stackBridge({ route = '/home', canGoBackValues = [], navigationEvents = [] } = {}) {
  const listeners = new Map();
  const docListeners = new Map();
  const signals = [];
  const origin = appOrigin;
  const canvasOrigin = 'http://127.0.0.1:47631';
  const parent = { postMessage: message => signals.push(message) };
  let nativeBackCalls = 0;
  let openCalls = [];
  let canGoBackIdx = 0;
  const parsed = new URL(origin + route);
  const history = {
    back() { nativeBackCalls += 1; },
    forward() {},
    go() { nativeBackCalls += 1; },
    pushState() {},
    replaceState() {},
  };
  const window = {
    parent, origin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
    open(url, target) { openCalls.push({ url, target }); return {}; },
    navigation: {
      get canGoBack() { return canGoBackValues[Math.min(canGoBackIdx, Math.max(0, canGoBackValues.length - 1))] ?? false; },
      addEventListener: (name, fn) => navigationEvents.push([name, fn]),
    },
  };
  const document = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style(), scrollWidth: 390, scrollHeight: 844 },
    body: { style: style(), append() {} },
    title: 'App', readyState: 'loading',
    currentScript: { dataset: { miyooCanvasOrigin: canvasOrigin, miyooThemeParam: 'theme', miyooTestHooks: 'true' } },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener: (name, fn) => docListeners.set(name, fn),
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  const sandbox = {
    window, document, URL,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    location: { href: parsed.href, pathname: parsed.pathname, search: parsed.search, hash: parsed.hash, origin },
    history, devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  };
  runInNewContext(source, sandbox);
  const send = data => listeners.get('message')({
    source: parent, origin: canvasOrigin, data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data },
  });
  return {
    send, signals, docListeners, navigationEvents, window, history,
    classify: (...a) => JSON.parse(JSON.stringify(sandbox.__miyooClassifyStackNavigation(...a))),
    getNativeBackCalls: () => nativeBackCalls,
    getOpenCalls: () => openCalls,
    setCanGoBackIndex: i => { canGoBackIdx = i; },
  };
}

export function layerHistoryBridge({ container = null, initialState = null, stackHint = false } = {}) {
  const listeners = new Map();
  const signals = [];
  const origin = appOrigin;
  const canvasOrigin = 'http://127.0.0.1:47631';
  const parent = { postMessage: message => signals.push(message) };
  const entries = [{ url: `${origin}/home`, state: initialState }];
  const received = [];
  const nativeGo = [];
  let index = 0;
  let nativeBackCalls = 0;
  const location = {
    get href() { return entries[index].url; },
    get pathname() { return new URL(entries[index].url).pathname; },
    get search() { return new URL(entries[index].url).search; },
    get hash() { return new URL(entries[index].url).hash; },
    origin,
  };
  const history = {
    get state() { return entries[index].state; },
    pushState(state, _title, url) {
      received.push({ name: 'pushState', state });
      const nextUrl = new URL(String(url), entries[index].url).href;
      entries.splice(index + 1, entries.length - index - 1, { url: nextUrl, state: state ?? null });
      index += 1;
    },
    replaceState(state, _title, url) {
      received.push({ name: 'replaceState', state });
      const nextUrl = url ? new URL(String(url), entries[index].url).href : entries[index].url;
      entries[index] = { url: nextUrl, state: state ?? null };
    },
    back() {
      nativeBackCalls += 1;
      if (index > 0) {
        const prevHash = location.hash;
        index -= 1;
        listeners.get('popstate')?.({ state: entries[index].state });
        if (location.hash !== prevHash) listeners.get('hashchange')?.({});
      }
    },
    forward() {},
    go(delta) { nativeGo.push(delta); },
  };
  const windowObj = {
    parent, origin, innerWidth: 390, innerHeight: 844, scrollX: 0, scrollY: 0,
    addEventListener: (name, fn) => listeners.set(name, fn),
    removeEventListener() {},
  };
  const dataset = { miyooCanvasOrigin: canvasOrigin, miyooThemeParam: 'theme', miyooTestHooks: 'true' };
  if (container) dataset.miyooContainer = JSON.stringify(container);
  if (stackHint) dataset.miyooStack = 'true';
  const documentObj = {
    documentElement: { hasAttribute: () => false, setAttribute() {}, append() {}, style: style(), scrollWidth: 390, scrollHeight: 844 },
    body: { style: style(), append() {} },
    title: 'App', readyState: 'loading',
    currentScript: { dataset },
    querySelector: () => null,
    querySelectorAll: () => [],
    addEventListener() {},
    createElement: () => ({ attachShadow: () => ({ append() {} }), setAttribute() {} }),
    styleSheets: [],
  };
  runInNewContext(source, {
    window: windowObj, document: documentObj, URL, location, history,
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    setTimeout: fn => { fn(); return 1; },
    clearTimeout() {},
    devicePixelRatio: 1, CSS: { supports: () => true }, crypto: globalThis.crypto,
    getComputedStyle: () => style(),
  });
  const send = data => listeners.get('message')({
    source: parent, origin: canvasOrigin, data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data },
  });
  const bind = async stack => {
    await send({ type: 'init' });
    await send({
      type: 'safeAreaUpdate', safeArea: { top: 47, right: 0, bottom: 0, left: 0 }, isPc: false, ...stack,
    });
  };
  // 模拟浏览器自行新增 hash 条目后触发 hashchange。
  const hashTo = hash => {
    entries.splice(index + 1, entries.length - index - 1, { url: `${origin}/home${hash}`, state: null });
    index += 1;
    listeners.get('hashchange')?.({});
  };
  const navigateBack = () => send({ type: 'request', id: `nav-${Math.random()}`, cmd: 'navigate', payload: { action: 'back' } });
  return {
    entries, received, history, signals, bind, hashTo, navigateBack,
    popCount: () => signals.filter(m => m.type === 'pop-page').length,
    boundaryCount: () => signals.filter(m => m.type === 'back-boundary').length,
    nativeGoCalls: () => nativeGo.slice(),
    nativeBackCalls: () => nativeBackCalls,
    current: () => entries[index],
  };
}

export function gestureBridge() {
  const origin = `https://app--proj.${CANVAS_HOSTNAME}:47631`;
  const canvasOrigin = 'https://canvas.example';
  const winListeners = new Map();
  const docListeners = new Map();
  const signals = [];
  const replies = [];
  const openCalls = [];
  const parent = {
    postMessage(msg) {
      if (msg.type === 'response') replies.push(msg);
      else signals.push(msg);
    },
  };

  class MockElement {
    constructor({ id = '', tag = 'div', attrs = {}, rect = { left: 10, top: 10, width: 100, height: 40 }, isContentEditable = false, role = '' } = {}) {
      this.id = id;
      this.localName = tag;
      this.tagName = tag.toUpperCase();
      this.classList = [];
      this.children = [];
      this.parentElement = null;
      this.isConnected = true;
      this.isContentEditable = isContentEditable;
      this._attrs = new Map(Object.entries(attrs));
      if (role) this._attrs.set('role', role);
      this._rect = { ...rect, right: rect.left + rect.width, bottom: rect.top + rect.height, x: rect.left, y: rect.top };
      this.style = style();
      this.scrollWidth = rect.width;
      this.clientWidth = rect.width;
      this.scrollHeight = rect.height;
      this.clientHeight = rect.height;
    }
    set parent(node) { this.parentElement = node; }
    append(...nodes) {
      for (const node of nodes) {
        if (node && typeof node === 'object') {
          node.parentElement = this;
          this.children.push(node);
        }
      }
    }
    hasAttribute(name) { return this._attrs.has(name); }
    getAttribute(name) { return this._attrs.get(name) ?? null; }
    setAttribute(name, val = '') { this._attrs.set(name, String(val)); }
    removeAttribute(name) { this._attrs.delete(name); }
    toggleAttribute(name, force) {
      const next = force === undefined ? !this._attrs.has(name) : Boolean(force);
      if (next) this._attrs.set(name, '');
      else this._attrs.delete(name);
      return next;
    }
    matches(selector) {
      return selector.split(',').some(part => {
        const s = part.trim();
        if (!s) return false;
        if (s === 'a[href]') return this.localName === 'a' && this._attrs.has('href');
        if (s === '[contenteditable]:not([contenteditable="false"])') return this._attrs.has('contenteditable') && this._attrs.get('contenteditable') !== 'false';
        if (s.startsWith('#')) return '#' + this.id === s;
        const roleMatch = /^\[role="([^"]+)"\]$/.exec(s);
        if (roleMatch) return this._attrs.get('role') === roleMatch[1];
        const attrMatch = /^\[([^\]=]+)\]$/.exec(s);
        if (attrMatch) return this._attrs.has(attrMatch[1]);
        return this.localName === s;
      });
    }
    closest(selector) {
      for (let cur = this; cur; cur = cur.parentElement) {
        if (cur.matches(selector)) return cur;
      }
      return null;
    }
    contains(other) {
      for (let cur = other; cur; cur = cur.parentElement) {
        if (cur === this) return true;
      }
      return false;
    }
    getBoundingClientRect() { return this._rect; }
    getClientRects() { return [this._rect]; }
    attachShadow() { return { append() {} }; }
  }

  const documentElement = new MockElement({ tag: 'html', rect: { left: 0, top: 0, width: 390, height: 844 } });
  const body = new MockElement({ tag: 'body', rect: { left: 0, top: 0, width: 390, height: 844 } });
  documentElement.append(body);
  const normalBtn = new MockElement({ id: 'normal-btn', tag: 'button', rect: { left: 20, top: 20, width: 120, height: 40 } });
  normalBtn.textContent = '普通按钮';
  const linkedBtn = new MockElement({ id: 'linked-btn', tag: 'button', rect: { left: 20, top: 80, width: 120, height: 40 } });
  linkedBtn.textContent = '去详情页';
  const linkAnchor = new MockElement({ id: 'ext-link', tag: 'a', attrs: { href: '/detail', target: '_blank' }, rect: { left: 20, top: 140, width: 120, height: 40 } });
  linkAnchor.textContent = '详情链接';
  const textInput = new MockElement({ id: 'page-input', tag: 'input', rect: { left: 20, top: 200, width: 200, height: 36 } });
  const textArea = new MockElement({ id: 'page-textarea', tag: 'textarea', rect: { left: 20, top: 250, width: 200, height: 60 } });
  const selectEl = new MockElement({ id: 'page-select', tag: 'select', rect: { left: 20, top: 320, width: 200, height: 36 } });
  const editableDiv = new MockElement({ id: 'page-ce', tag: 'div', attrs: { contenteditable: 'true' }, isContentEditable: true, rect: { left: 20, top: 370, width: 200, height: 40 } });
  const ceFalseChild = new MockElement({ id: 'ce-island', tag: 'div', attrs: { contenteditable: 'false' }, isContentEditable: false, rect: { left: 25, top: 375, width: 40, height: 20 } });
  editableDiv.append(ceFalseChild);
  const roleTextbox = new MockElement({ id: 'role-textbox', tag: 'div', role: 'textbox', rect: { left: 20, top: 430, width: 200, height: 36 } });
  const allElements = [normalBtn, linkedBtn, linkAnchor, textInput, textArea, selectEl, editableDiv, ceFalseChild, roleTextbox];
  for (const el of [normalBtn, linkedBtn, linkAnchor, textInput, textArea, selectEl, editableDiv, roleTextbox]) body.append(el);

  const hitAt = (x, y) => {
    for (let i = allElements.length - 1; i >= 0; i -= 1) {
      const r = allElements[i]._rect;
      if (x >= r.left && x < r.right && y >= r.top && y < r.bottom) return allElements[i];
    }
    return body;
  };

  let hidden = false;
  const documentObj = {
    documentElement,
    body,
    get hidden() { return hidden; },
    activeElement: body,
    title: 'Gestures',
    readyState: 'loading',
    currentScript: { dataset: { miyooCanvasOrigin: canvasOrigin, miyooBoard: 'b1' } },
    elementFromPoint: (x, y) => hitAt(x, y),
    elementsFromPoint: (x, y) => [hitAt(x, y), body, documentElement],
    querySelector: sel => allElements.find(el => el.matches(sel)) ?? null,
    querySelectorAll: sel => allElements.filter(el => el.matches(sel)),
    addEventListener(name, fn) {
      if (!docListeners.has(name)) docListeners.set(name, []);
      docListeners.get(name).push(fn);
    },
    createElement: tag => new MockElement({ tag }),
    styleSheets: [],
  };

  const windowObj = {
    parent,
    origin,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    open(url, target) { openCalls.push([url, target]); return null; },
    addEventListener(name, fn) {
      if (!winListeners.has(name)) winListeners.set(name, []);
      winListeners.get(name).push(fn);
    },
    removeEventListener() {},
  };

  runInNewContext(source, {
    Element: MockElement,
    window: windowObj,
    document: documentObj,
    URL,
    innerWidth: 390,
    innerHeight: 844,
    scrollX: 0,
    scrollY: 0,
    performance: globalThis.performance,
    location: { href: `${origin}/home`, pathname: '/home', search: '', hash: '' },
    history: { state: null, back() {}, forward() {}, go() {}, pushState() {}, replaceState() {} },
    MutationObserver: class { observe() {} disconnect() {} },
    ResizeObserver: class { observe() {} disconnect() {} },
    requestAnimationFrame: fn => { fn(); return 1; },
    cancelAnimationFrame() {},
    devicePixelRatio: 1,
    CSS: { escape: s => s, supports: () => true },
    crypto: globalThis.crypto,
    getComputedStyle: el => el.style ?? style(),
  });

  const emitWindow = (name, props = {}) => {
    const path = props.composedPath ? props.composedPath() : (props.target ? [props.target, body, documentElement] : [documentObj, windowObj]);
    let defaultPrevented = false;
    let stopped = false;
    let stoppedImmediate = false;
    const event = {
      type: name,
      button: 0,
      isTrusted: true,
      cancelable: true,
      metaKey: false,
      ctrlKey: false,
      shiftKey: false,
      altKey: false,
      repeat: false,
      isComposing: false,
      ...props,
      get defaultPrevented() { return defaultPrevented; },
      get propagationStopped() { return stopped; },
      get immediateStopped() { return stoppedImmediate; },
      preventDefault() { defaultPrevented = true; },
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stoppedImmediate = true; },
      composedPath: () => path,
    };
    for (const fn of winListeners.get(name) ?? []) {
      fn(event);
      if (stoppedImmediate) break;
    }
    return event;
  };

  let reqId = 0;
  const send = data => {
    for (const fn of winListeners.get('message') ?? []) {
      fn({
        source: parent,
        origin: canvasOrigin,
        data: { channel: 'miyoo-bridge/1', frameId: 'f1', token: 't1', ...data },
      });
    }
  };
  const request = async (cmd, payload) => {
    const id = `r-${++reqId}`;
    await send({ type: 'request', id, cmd, payload });
    return replies.find(item => item.id === id);
  };

  return {
    send,
    request,
    emitWindow,
    signals,
    openCalls,
    documentObj,
    documentElement,
    setHidden(value) { hidden = value; },
    elements: { normalBtn, linkedBtn, linkAnchor, textInput, textArea, selectEl, editableDiv, ceFalseChild, roleTextbox },
  };
}
