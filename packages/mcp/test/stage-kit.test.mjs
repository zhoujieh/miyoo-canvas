import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseHTML } from 'linkedom';
import { mountMiyooStage, parseStageParams } from '../stage-kit/miyoo-stage-kit.js';

function withDom(search, run, { embedded = false } = {}) {
  const { window, document } = parseHTML('<!doctype html><html><head></head><body><div id="root"></div></body></html>');
  const messages = [];
  const observed = [];
  const disconnected = [];

  class FakeResizeObserver {
    constructor(cb) {
      this.cb = cb;
      observed.push(this);
    }
    observe(target) {
      this.target = target;
    }
    disconnect() {
      disconnected.push(this);
    }
  }

  Object.defineProperty(window, 'location', {
    configurable: true,
    value: { search },
  });
  const parentWin = embedded ? { postMessage: (msg, origin) => messages.push({ msg, origin }) } : window;
  Object.defineProperty(window, 'parent', { configurable: true, value: parentWin });
  Object.defineProperty(window, 'self', { configurable: true, value: window });
  Object.defineProperty(window, 'top', { configurable: true, value: parentWin });

  const prev = {
    window: globalThis.window,
    document: globalThis.document,
    navigatorDesc: Object.getOwnPropertyDescriptor(globalThis, 'navigator'),
    requestAnimationFrame: globalThis.requestAnimationFrame,
    ResizeObserver: globalThis.ResizeObserver,
  };
  globalThis.window = /** @type {any} */ (window);
  globalThis.document = /** @type {any} */ (document);
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText: async () => {} } },
  });
  globalThis.requestAnimationFrame = cb => { cb(0); return 1; };
  globalThis.ResizeObserver = /** @type {any} */ (FakeResizeObserver);

  const root = document.getElementById('root');
  try {
    return run({ window, document, root, messages, observed, disconnected });
  } finally {
    globalThis.window = prev.window;
    globalThis.document = prev.document;
    if (prev.navigatorDesc) {
      Object.defineProperty(globalThis, 'navigator', prev.navigatorDesc);
    }
    globalThis.requestAnimationFrame = prev.requestAnimationFrame;
    globalThis.ResizeObserver = prev.ResizeObserver;
  }
}

test('stage-kit: 导出 mountMiyooStage 与 parseStageParams 并正确解析 URL 查询参数', () => {
  assert.equal(typeof mountMiyooStage, 'function');
  assert.equal(typeof parseStageParams, 'function');

  assert.deepEqual(parseStageParams(''), { storyId: null, variant: null, theme: null, tone: null });
  assert.deepEqual(parseStageParams('?c=button&variant=primary&theme=dark&tone=warm'), {
    storyId: 'button',
    variant: 'primary',
    theme: 'dark',
    tone: 'warm',
  });
  assert.deepEqual(parseStageParams('c=toast&theme=light&tone=sage'), {
    storyId: 'toast',
    variant: null,
    theme: 'light',
    tone: 'sage',
  });
  assert.deepEqual(parseStageParams('?c=%20badge%20&theme=sepia&tone=neon'), {
    storyId: 'badge',
    variant: null,
    theme: null,
    tone: null,
  });
});

test('stage-kit: mountMiyooStage 缺省 root 时抛出明确错误', () => {
  assert.throws(() => mountMiyooStage({ root: /** @type {any} */ (null), stories: [] }), /root/);
});

test('stage-kit DOM: 挂载空舞台与对象形式 stories / defaultStory 回退', () => {
  withDom('', ({ root }) => {
    const handle = mountMiyooStage({ root, stories: [] });
    assert.equal(root.querySelector('.miyoo-stage-empty')?.textContent, '未找到对应组件舞台');
    handle.destroy();
    assert.equal(root.innerHTML, '');
  });

  withDom('?c=missing', ({ root }) => {
    const calls = [];
    const handle = mountMiyooStage({
      root,
      defaultStory: 'badge',
      stories: {
        button: { render: () => calls.push('button') },
        badge: { render: () => calls.push('badge') },
      },
    });
    assert.deepEqual(calls, ['badge']);
    handle.destroy();
  });
});

test('stage-kit DOM: 多 variant 挂载、四类控件改参重绘、5 旋钮上限与代码片段联动', () => {
  withDom('?c=button&variant=primary', ({ root, document }) => {
    const renders = [];
    const handle = mountMiyooStage({
      root,
      stories: [
        {
          id: 'button',
          defaultState: { size: 'sm', disabled: false, label: '提交' },
          variants: { primary: { size: 'lg', label: '立即保存' } },
          controls: [
            { type: 'enum', key: 'size', label: '尺寸', options: ['sm', 'lg'] },
            { type: 'boolean', key: 'disabled', label: '禁用', onLabel: '已禁用', offLabel: '可用' },
            { type: 'text', key: 'label', label: '文案', placeholder: '输入文案' },
            { type: 'action', key: 'replay', label: '重放' },
            { type: 'boolean', key: 'fifth', label: '第五项' },
            { type: 'boolean', key: 'sixth', label: '超出上限' },
          ],
          render(el, state, meta) {
            el.textContent = `${state.size}:${state.disabled}:${state.label}`;
            renders.push({ state, trigger: meta.trigger });
          },
          code: state => `<Button size="${state.size}" disabled={${Boolean(state.disabled)}}>${state.label}</Button>`,
        },
      ],
    });

    const mountEl = root.querySelector('.miyoo-stage-mount');
    assert.equal(mountEl.textContent, 'lg:false:立即保存');
    assert.equal(root.querySelectorAll('.miyoo-stage-control').length, 5);
    assert.equal(root.querySelector('.miyoo-stage-code-text').textContent, '<Button size="lg" disabled={false}>立即保存</Button>');

    // enum 控件切换
    const smBtn = root.querySelector('.miyoo-stage-seg-btn[data-value="sm"]');
    smBtn.click();
    assert.equal(smBtn.dataset.active, 'true');
    assert.equal(renders.at(-1).trigger, 'size');
    assert.equal(mountEl.textContent, 'sm:false:立即保存');

    // boolean 控件切换
    const toggleBtn = root.querySelector('.miyoo-stage-toggle');
    assert.equal(toggleBtn.textContent, '可用');
    toggleBtn.click();
    assert.equal(toggleBtn.dataset.active, 'true');
    assert.equal(toggleBtn.textContent, '已禁用');
    assert.equal(renders.at(-1).trigger, 'disabled');

    // text 控件输入
    const input = root.querySelector('.miyoo-stage-input');
    input.value = '确定';
    input.dispatchEvent(new document.defaultView.Event('input', { bubbles: true }));
    assert.equal(renders.at(-1).trigger, 'label');
    assert.equal(mountEl.textContent, 'sm:true:确定');

    // action 控件触发
    const actionBtn = root.querySelector('.miyoo-stage-action');
    actionBtn.click();
    assert.equal(renders.at(-1).trigger, 'replay');

    // setState 同步回刷 enum/boolean/text 控件 UI 状态并触发重绘
    handle.setState({ size: 'lg', disabled: false, label: '外部更新' });
    assert.equal(mountEl.textContent, 'lg:false:外部更新');
    assert.equal(renders.at(-1).trigger, null);
    assert.equal(root.querySelector('.miyoo-stage-seg-btn[data-value="lg"]').dataset.active, 'true');
    assert.equal(root.querySelector('.miyoo-stage-seg-btn[data-value="sm"]').dataset.active, 'false');
    assert.equal(toggleBtn.dataset.active, 'false');
    assert.equal(toggleBtn.textContent, '可用');
    assert.equal(input.value, '外部更新');

    handle.destroy();
  });
});

test('stage-kit DOM: theme/tone 挂载写入 dataset 并动态响应 miyoo-stage:theme 消息，destroy 后停止响应', () => {
  withDom('?c=demo&theme=dark&tone=warm', ({ window, root, document }) => {
    const handle = mountMiyooStage({ root, stories: [{ id: 'demo', render: () => {} }] });
    const stage = root.querySelector('.miyoo-stage');
    assert.equal(stage.dataset.theme, 'dark');
    assert.equal(stage.dataset.tone, 'warm');
    assert.equal(document.documentElement.style.colorScheme, 'dark');
    assert.equal(document.documentElement.dataset.theme, 'dark');
    assert.equal(document.documentElement.dataset.canvasBg, 'warm');

    const msgEvent = new window.Event('message');
    msgEvent.data = { type: 'miyoo-stage:theme', theme: 'light', tone: 'sage' };
    window.dispatchEvent(msgEvent);
    assert.equal(stage.dataset.theme, 'light');
    assert.equal(stage.dataset.tone, 'sage');
    assert.equal(document.documentElement.style.colorScheme, 'light');
    assert.equal(document.documentElement.dataset.theme, 'light');
    assert.equal(document.documentElement.dataset.canvasBg, 'sage');

    handle.destroy();
    const afterDestroyEvent = new window.Event('message');
    afterDestroyEvent.data = { type: 'miyoo-stage:theme', theme: 'dark', tone: 'cool' };
    window.dispatchEvent(afterDestroyEvent);
    assert.equal(document.documentElement.dataset.canvasBg, 'sage');
  });

  withDom('?c=demo&theme=invalid&tone=unknown', ({ root, document }) => {
    const handle = mountMiyooStage({ root, stories: [{ id: 'demo', render: () => {} }] });
    assert.equal(root.querySelector('.miyoo-stage').dataset.theme, 'light');
    assert.equal(root.querySelector('.miyoo-stage').dataset.tone, 'default');
    assert.equal(document.documentElement.style.colorScheme, 'light');
    assert.equal(document.documentElement.dataset.canvasBg, 'default');
    handle.destroy();
  });
});

test('stage-kit DOM: embed=1 启用内嵌标记、上报去重高度并在 destroy 断开 ResizeObserver', () => {
  withDom('?c=demo&embed=1', ({ root, messages, observed, disconnected }) => {
    const origCreate = globalThis.document.createElement.bind(globalThis.document);
    let currentHeight = 240.2;
    globalThis.document.createElement = tag => {
      const el = origCreate(tag);
      if (tag === 'div') {
        el.getBoundingClientRect = () => ({ height: currentHeight });
      }
      return el;
    };

    const handle = mountMiyooStage({ root, stories: [{ id: 'demo', render: () => {} }] });
    const stage = root.querySelector('.miyoo-stage');
    assert.equal(stage.dataset.embed, 'true');
    assert.equal(observed.length, 1);
    assert.deepEqual(messages, [{ msg: { type: 'miyoo-stage:resize', height: 241 }, origin: '*' }]);

    // 高度不变不重复发送
    observed[0].cb();
    assert.equal(messages.length, 1);

    // 高度变化再次发送
    currentHeight = 312;
    observed[0].cb();
    assert.equal(messages.length, 2);
    assert.deepEqual(messages[1], { msg: { type: 'miyoo-stage:resize', height: 312 }, origin: '*' });

    handle.destroy();
    assert.equal(disconnected.length, 1);
  }, { embedded: true });
});

test('stage-kit DOM: 组件 render 抛错被隔离并输出错误提示，修正状态后可恢复渲染', () => {
  withDom('?c=boom', ({ root }) => {
    const handle = mountMiyooStage({
      root,
      stories: [{
        id: 'boom',
        defaultState: { broken: true },
        controls: [{ type: 'boolean', key: 'broken', label: '故障' }],
        render(el, state) {
          if (state.broken) throw new Error('组件渲染异常');
          el.textContent = '已恢复';
        },
        code(state) {
          if (state.broken) throw new Error('代码片段异常');
          return '<Demo />';
        },
      }],
    });

    const errEl = root.querySelector('.miyoo-stage-error');
    assert.ok(errEl);
    assert.equal(errEl.getAttribute('role'), 'alert');
    assert.match(errEl.textContent, /组件渲染异常/);
    assert.equal(root.querySelector('.miyoo-stage-code').hidden, true);
    assert.ok(root.querySelector('.miyoo-stage-toggle'));

    handle.setState({ broken: false });
    assert.equal(root.querySelector('.miyoo-stage-error'), null);
    assert.equal(root.querySelector('.miyoo-stage-mount').textContent, '已恢复');
    assert.equal(root.querySelector('.miyoo-stage-toggle').dataset.active, 'false');
    assert.equal(root.querySelector('.miyoo-stage-code-text').textContent, '<Demo />');
    assert.equal(root.querySelector('.miyoo-stage-code').hidden, false);

    handle.destroy();
  });
});
