import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { runInNewContext } from 'node:vm';
import test from 'node:test';

const source = await readFile(new URL('../bridge.js', import.meta.url), 'utf8');

function style(initial = {}) {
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

function bridge() {
  const listeners = new Map();
  const replies = [];
  const origin = 'https://canvas.example';
  const parent = { postMessage: message => replies.push(message) };
  const inline = style({ '--space-local': '8px' });
  inline.setProperty('color', 'red', 'important');
  const element = {
    localName: 'p', id: 'target', classList: [], isConnected: true, style: inline,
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
  const window = { parent, addEventListener: (name, fn) => listeners.set(name, fn) };
  runInNewContext(source, {
    window, document, MutationObserver: class { observe() {} }, requestAnimationFrame() {}, location: { href: origin, pathname: '/' }, history: {},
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
  return { apply, inline, bind: () => send({ type: 'init' }) };
}

test('页面桥只在帧鉴权后允许合法变量，保留引用、解析值和原内联优先级', async () => {
  const { apply, bind, inline } = bridge();
  assert.equal(await apply({ color: 'var(--brand-primary)' }), undefined);
  await bind();
  assert.equal(await apply({ color: 'var(--brand-primary)' }, { token: 'wrong' }), undefined);
  const reply = await apply({ color: 'var(--brand-primary)' });
  assert.equal(reply.ok, true);
  const [{ before, after, token }] = reply.result.changes;
  assert.deepEqual([before, after, token.reference, token.value], ['red', 'blue', 'var(--brand-primary)', 'blue']);
  assert.equal(inline.getPropertyValue('color'), 'var(--brand-primary)');
  assert.equal(reply.result.element.tokens.filter(token => token.name === '--brand-primary').length, 1);
  assert.ok(reply.result.element.tokens.some(token => token.name === '--space-local'));
  assert.ok(reply.result.element.tokens.every(token => !['--empty', '--unresolved'].includes(token.name)));
  assert.equal((await apply({ color: null })).ok, true);
  assert.equal(inline.getPropertyValue('color'), 'red');
  assert.equal(inline.getPropertyPriority('color'), 'important');
});

test('危险或无效样式值使整个桥接补丁被拒绝', async () => {
  const { apply, bind, inline } = bridge();
  await bind();
  for (const [prop, value] of [
    ['fill', 'var(--unsafe)'], ['color', 'var(--missing)'], ['color', 'var(--brand-primary,red)'],
    ['fill', 'url(/paint)'], ['fill', 'image(red)'], ['fill', 'attr(data-color)'], ['fill', 'expression(foo)'],
    ['fill', 'javascript:foo'], ['fill', 'blue;display:none'], ['fill', 'blue/* */'],
    ['fill', 'red\u0000'], ['fill', 'u\\72l(/foo)'], ['color', '12px'],
  ]) {
    assert.equal((await apply({ left: '2px', [prop]: value })).ok, false, value);
    assert.equal(inline.getPropertyValue('left'), '');
  }
});
