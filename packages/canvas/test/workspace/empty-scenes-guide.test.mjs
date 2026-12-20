import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAndStop, canvasRoot } from '../helpers/esbuild-test-helper.mjs';

const HARNESS_KEY = '__miyooEmptyScenesGuideHarness';
let cachedModulePromise = null;

async function loadEmptyScenesGuide() {
  if (!cachedModulePromise) {
    cachedModulePromise = (async () => {
      const result = await buildAndStop({
        absWorkingDir: canvasRoot,
        entryPoints: ['src/workspace/empty-scenes-guide.jsx'],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'node',
        jsx: 'automatic',
        plugins: [{
          name: 'empty-scenes-guide-harness',
          setup(plugin) {
            plugin.onResolve({ filter: /^react(\/jsx-runtime)?$/ }, args => ({ path: args.path, namespace: 'stub-react' }));
            plugin.onLoad({ filter: /^react$/, namespace: 'stub-react' }, () => ({
              loader: 'js',
              contents: `
                const getH = () => globalThis.${HARNESS_KEY};
                export function useState(init) { return getH().useState(init); }
                export function useRef(init) { return getH().useRef(init); }
                export function useEffect(fn, deps) { return getH().useEffect(fn, deps); }
                export default { useState, useRef, useEffect };
              `,
            }));
            plugin.onLoad({ filter: /^react\/jsx-runtime$/, namespace: 'stub-react' }, () => ({
              loader: 'js',
              contents: `
                export const Fragment = Symbol('Fragment');
                export function jsx(type, props) { return { type, props }; }
                export const jsxs = jsx;
              `,
            }));
            plugin.onResolve({ filter: /^\.\.\/ui\/controls$/ }, () => ({ path: 'controls', namespace: 'stub-ui' }));
            plugin.onLoad({ filter: /^controls$/, namespace: 'stub-ui' }, () => ({
              loader: 'js',
              contents: `
                export const Button = 'Button';
                export const LibraryEmptyState = 'LibraryEmptyState';
              `,
            }));
            plugin.onResolve({ filter: /^\.\.\/ui\/icons$/ }, () => ({ path: 'icons', namespace: 'stub-ui' }));
            plugin.onLoad({ filter: /^icons$/, namespace: 'stub-ui' }, () => ({
              loader: 'js',
              contents: 'export const Glyph = "Glyph";',
            }));
          },
        }],
      });
      const code = result.outputFiles[0].text;
      return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
    })();
  }
  return cachedModulePromise;
}

function findAiButton(node) {
  if (!node || typeof node !== 'object') return null;
  if (node.props?.['data-testid'] === 'empty-scenes-ai-btn') return node;
  if (node.props?.actions) {
    const found = findAiButton(node.props.actions);
    if (found) return found;
  }
  const children = node.props?.children;
  if (Array.isArray(children)) {
    for (const child of children) {
      const found = findAiButton(child);
      if (found) return found;
    }
  } else if (children) {
    return findAiButton(children);
  }
  return null;
}

function mountGuide(mod, props) {
  const states = [];
  const refs = [];
  const effects = [];
  let cleanups = [];
  let stateUpdates = 0;

  function render() {
    let stateIndex = 0;
    let refIndex = 0;
    let effectIndex = 0;
    globalThis[HARNESS_KEY] = {
      useState(init) {
        const idx = stateIndex++;
        if (!(idx in states)) states[idx] = typeof init === 'function' ? init() : init;
        const setState = next => {
          stateUpdates += 1;
          states[idx] = typeof next === 'function' ? next(states[idx]) : next;
        };
        return [states[idx], setState];
      },
      useRef(init) {
        const idx = refIndex++;
        if (!(idx in refs)) refs[idx] = { current: init };
        return refs[idx];
      },
      useEffect(fn) {
        const idx = effectIndex++;
        if (!(idx in effects)) {
          effects[idx] = fn;
          const cleanup = fn();
          if (typeof cleanup === 'function') cleanups.push(cleanup);
        }
      },
    };
    return findAiButton(mod.EmptyScenesGuide(props));
  }

  return {
    render,
    unmount() {
      const toRun = cleanups;
      cleanups = [];
      for (const fn of toRun) fn();
      delete globalThis[HARNESS_KEY];
    },
    getStateUpdates: () => stateUpdates,
  };
}

function installGlobals(t, { navigatorValue, documentValue }) {
  const prevNav = Object.getOwnPropertyDescriptor(globalThis, 'navigator');
  const prevDoc = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'navigator', { configurable: true, value: navigatorValue });
  Object.defineProperty(globalThis, 'document', { configurable: true, value: documentValue });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.after(() => {
    t.mock.timers.reset();
    delete globalThis[HARNESS_KEY];
    if (prevNav) Object.defineProperty(globalThis, 'navigator', prevNav);
    else delete globalThis.navigator;
    if (prevDoc) Object.defineProperty(globalThis, 'document', prevDoc);
    else delete globalThis.document;
  });
}

async function flushMicrotasks() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

test('[业务] empty-scenes-guide：Clipboard API 失败时回退 execCommand → 文案切为已复制提示词（#180）', async t => {
  const mod = await loadEmptyScenesGuide();
  let fallbackValue = '';
  let removed = false;
  const notices = [];

  installGlobals(t, {
    navigatorValue: { clipboard: { writeText: async () => { throw new Error('denied'); } } },
    documentValue: {
      body: { appendChild: () => {} },
      createElement: () => ({
        value: '',
        style: {},
        setAttribute() {},
        select() { fallbackValue = this.value; },
        remove() { removed = true; },
      }),
      execCommand: cmd => cmd === 'copy',
    },
  });

  const guide = mountGuide(mod, {
    canEditCanvas: true,
    onNotify: msg => notices.push(msg),
  });
  const btn = guide.render();
  assert.equal(btn.props.label, '用 AI 创建');

  btn.props.onClick();
  await flushMicrotasks();

  assert.equal(fallbackValue, mod.EMPTY_SCENES_AI_PROMPT);
  assert.equal(removed, true);
  assert.equal(guide.render().props.label, '已复制提示词');
  assert.deepEqual(notices, ['已复制 AI 创建场景提示词']);

  guide.unmount();
});

test('[业务] empty-scenes-guide：复制后 1.8s 自动复位，连续点击重新计时（#180）', async t => {
  const mod = await loadEmptyScenesGuide();
  let copyCalls = 0;

  installGlobals(t, {
    navigatorValue: { clipboard: { writeText: async () => { copyCalls += 1; } } },
    documentValue: null,
  });

  const guide = mountGuide(mod, { canEditCanvas: true });
  guide.render().props.onClick();
  await flushMicrotasks();
  assert.equal(guide.render().props.label, '已复制提示词');

  t.mock.timers.tick(1000);
  assert.equal(guide.render().props.label, '已复制提示词');

  // 连续点击应清理旧 timer 并从本次点击重新计 1800ms
  guide.render().props.onClick();
  await flushMicrotasks();
  assert.equal(copyCalls, 2);

  t.mock.timers.tick(1000);
  assert.equal(guide.render().props.label, '已复制提示词', '旧 timer 应已被清理');

  t.mock.timers.tick(800);
  assert.equal(guide.render().props.label, '用 AI 创建', '新 timer 满 1.8s 后应自动复位');

  guide.unmount();
});

test('[业务] empty-scenes-guide：卸载时清理复位定时器且忽略卸载后完成的异步复制（#180）', async t => {
  const mod = await loadEmptyScenesGuide();
  let resolveSecondCopy;
  let callIndex = 0;

  installGlobals(t, {
    navigatorValue: {
      clipboard: {
        writeText: () => {
          callIndex += 1;
          if (callIndex === 1) return Promise.resolve();
          return new Promise(resolve => { resolveSecondCopy = resolve; });
        },
      },
    },
    documentValue: null,
  });

  const guide1 = mountGuide(mod, { canEditCanvas: true });
  guide1.render().props.onClick();
  await flushMicrotasks();
  assert.equal(guide1.render().props.label, '已复制提示词');
  const updatesBeforeUnmount = guide1.getStateUpdates();
  guide1.unmount();
  t.mock.timers.tick(mod.EMPTY_SCENES_COPY_RESET_MS + 100);
  assert.equal(guide1.getStateUpdates(), updatesBeforeUnmount, '卸载后 timer 不应再触发 setState');

  const notices = [];
  const guide2 = mountGuide(mod, {
    canEditCanvas: true,
    onNotify: msg => notices.push(msg),
  });
  guide2.render().props.onClick();
  guide2.unmount();
  resolveSecondCopy();
  await flushMicrotasks();
  assert.equal(guide2.getStateUpdates(), 0, '卸载后完成的复制不应触发 setState');
  assert.deepEqual(notices, [], '卸载后完成的复制不应再触发通知');
});
