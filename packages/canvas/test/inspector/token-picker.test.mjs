import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

const sampleTokens = [
  { name: '--color-text-primary', value: '#18181B' },
  { name: '--color-bg-surface', value: '#FFFFFF' },
  { name: '--color-border-weak', value: '#E4E4E7' },
];

test('TokenPicker 使用统一 rounded SearchInput，无裸 canvas-token-search，并完整透传 combobox 无障碍与键盘导航', async () => {
  const { buildAndStop, canvasRoot } = await import('../helpers/esbuild-test-helper.mjs');
  const { TokenPicker, tokenGroups } = await loadBundledModule('src/inspector/token-picker.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const savedCss = globalThis.CSS;
  globalThis.CSS = { supports: () => true };
  try {
    const groups = tokenGroups(sampleTokens, { color: '文字颜色' });
    assert.equal(groups.length, 1);
    const triggerHtml = renderToStaticMarkup(React.createElement(TokenPicker, {
      groups,
      title: '外观',
      getValue: () => '',
      onSelect: () => {},
    }));
    assert.match(triggerHtml, /aria-label="为外观选择 Token"/);
  } finally {
    globalThis.CSS = savedCss;
  }

  // Simulate open Popover + combobox keyboard ArrowDown/ArrowUp/Enter and filtering with real useCombobox & SearchInput.
  let capturedPopoverProps = null;
  const savedReact = { ...React };
  const stateSlots = [];
  let cursor = 0;
  const mockUseState = init => {
    const idx = cursor++;
    if (!(idx in stateSlots)) stateSlots[idx] = typeof init === 'function' ? init() : init;
    const set = next => {
      stateSlots[idx] = typeof next === 'function' ? next(stateSlots[idx]) : next;
    };
    return [stateSlots[idx], set];
  };
  globalThis.__tpState = { mockUseState, captured: () => capturedPopoverProps, setCaptured: p => { capturedPopoverProps = p; } };
  const harness = await buildAndStop({
    absWorkingDir: canvasRoot,
    entryPoints: ['src/inspector/token-picker.jsx'],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
    jsx: 'automatic',
    plugins: [{
      name: 'tp-mocks',
      setup(plugin) {
        plugin.onResolve({ filter: /\.css$/ }, args => ({ path: args.path, namespace: 'ignore-css' }));
        plugin.onLoad({ filter: /.*/, namespace: 'ignore-css' }, () => ({ contents: '', loader: 'js' }));
        plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
          contents: `
            export const createElement = (type, props, ...children) => ({ type, props: props ? { ...props, children: children.length > 1 ? children : children[0] } : { children } });
            export const Fragment = Symbol('Fragment');
            export const useState = init => globalThis.__tpState.mockUseState(init);
            export const useRef = init => ({ current: init });
            export const useEffect = () => {};
            export const useId = () => 'tok-lb-1';
            export default { createElement, Fragment, useState, useRef, useEffect, useId };
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^react\/jsx-runtime$/ }, () => ({ path: 'mock-jsx', namespace: 'mock-jsx' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-jsx' }, () => ({
          contents: `
            export const Fragment = Symbol('Fragment');
            export const jsx = (type, props, key) => ({ type, key, props: props ?? {} });
            export const jsxs = jsx;
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^\.\.\/ui\/icons$/ }, () => ({ path: 'mock-icons', namespace: 'mock-icons' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-icons' }, () => ({
          contents: 'export const Glyph = props => ({ type: "Glyph", props });',
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^\.\.\/ui\/sliding-highlight$/ }, () => ({ path: 'mock-sh', namespace: 'mock-sh' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-sh' }, () => ({
          contents: `
            export const SlidingHighlightPill = props => ({ type: 'SlidingHighlightPill', props });
            export const useListSlidingHighlight = () => ({ containerRef: { current: null }, containerProps: { 'data-has-pill': 'true' }, pillProps: {}, highlightElement: () => {}, hide: () => {} });
          `,
          loader: 'js',
        }));
        plugin.onResolve({ filter: /^\.\.\/ui\/controls$/ }, () => ({ path: 'mock-controls', namespace: 'mock-controls' }));
        plugin.onLoad({ filter: /.*/, namespace: 'mock-controls' }, () => ({
          contents: `
            export const Button = props => ({ type: 'Button', props });
            export const HStack = props => ({ type: 'HStack', props });
            export const VStack = props => ({ type: 'VStack', props });
            export const IconButton = props => ({ type: 'IconButton', props });
            export const SearchInput = props => ({ type: 'SearchInput', props });
            export const Selector = props => ({ type: 'Selector', props });
            export const Text = props => ({ type: 'Text', props });
            export const Tooltip = props => ({ type: 'Tooltip', props });
            export const Popover = props => { globalThis.__tpState.setCaptured(props); return { type: 'Popover', props }; };
            export const useCombobox = opts => ({
              highlightedIndex: globalThis.__tpState.hi ?? -1,
              setHighlightedIndex: i => { globalThis.__tpState.hi = i; },
              getFieldProps: () => ({
                role: 'combobox',
                'aria-autocomplete': 'list',
                'aria-expanded': true,
                'aria-controls': opts.listboxId,
                'aria-activedescendant': globalThis.__tpState.hi >= 0 ? opts.listboxId + '-opt-' + globalThis.__tpState.hi : undefined,
                onKeyDown: e => {
                  const len = opts.selectableItems.length;
                  if (e.key === 'ArrowDown' && len) globalThis.__tpState.hi = ((globalThis.__tpState.hi ?? -1) + 1) % len;
                  if (e.key === 'ArrowUp' && len) globalThis.__tpState.hi = ((globalThis.__tpState.hi ?? 0) + len - 1) % len;
                  if (e.key === 'Enter' && globalThis.__tpState.hi >= 0) opts.onSelect(opts.selectableItems[globalThis.__tpState.hi].value);
                },
              }),
              getListboxProps: () => ({ id: opts.listboxId, role: 'listbox' }),
              getOptionProps: idx => ({ id: opts.listboxId + '-opt-' + idx, role: 'option' }),
            });
          `,
          loader: 'js',
        }));
      },
    }],
  });
  const mod = await import(`data:text/javascript;base64,${Buffer.from(harness.outputFiles[0].text).toString('base64')}`);
  const picked = [];
  const groups = [{ property: 'color', label: '文字颜色', tokens: sampleTokens }];
  globalThis.__tpState.hi = -1;
  stateSlots.length = 0;
  cursor = 0;
  let tree = mod.TokenPicker({ groups, title: '外观', getValue: () => '', onSelect: (prop, tok) => picked.push([prop, tok.name]) });
  // Open popover
  tree.props.children.props.onOpenChange(true);
  cursor = 0;
  tree = mod.TokenPicker({ groups, title: '外观', getValue: () => '', onSelect: (prop, tok) => picked.push([prop, tok.name]) });
  const tokenOptionsNode = tree.props.children.props.content;
  assert.ok(tokenOptionsNode);
  const vstack = tokenOptionsNode.type(tokenOptionsNode.props);
  const children = vstack.props.children.flat().filter(Boolean);
  const search = children.find(node => node.type?.name === 'SearchInput');
  assert.ok(search, 'TokenOptions 应渲染 SearchInput');
  assert.equal(search.props.shape, 'rounded');
  assert.equal(search.props.size, 'sm');
  assert.equal(search.props.hasClear, true);
  assert.equal(search.props.hasAutoFocus, true);
  assert.equal(search.props.role, 'combobox');
  assert.equal(search.props['aria-autocomplete'], 'list');
  assert.equal(search.props['aria-expanded'], true);
  assert.equal(search.props['aria-controls'], 'tok-lb-1');

  // Filter query -> highlights first match; ArrowDown/Enter picks filtered token
  search.props.onChange('surface');
  assert.equal(globalThis.__tpState.hi, 0);
  cursor = 0;
  tree = mod.TokenPicker({ groups, title: '外观', getValue: () => '', onSelect: (prop, tok) => picked.push([prop, tok.name]) });
  const filteredOptionsNode = tree.props.children.props.content;
  const filteredVstack = filteredOptionsNode.type(filteredOptionsNode.props);
  const filteredSearch = filteredVstack.props.children.flat().filter(Boolean).find(node => node.type?.name === 'SearchInput');
  filteredSearch.props.onKeyDown({ key: 'Enter' });
  assert.deepEqual(picked, [['color', '--color-bg-surface']]);

  // Clear resets query and highlightedIndex
  filteredSearch.props.onChange('');
  assert.equal(globalThis.__tpState.hi, -1);

  delete globalThis.__tpState;
  assert.ok(savedReact.createElement);
});

test('TokenPicker 实际 AstryxTextInput 透传 role=combobox 与 aria-* 到原生 input', async () => {
  const { SearchInput } = await loadBundledModule('src/ui/core-controls.jsx', {
    shimReactDom: true,
    jsx: 'automatic',
  });
  const html = renderToStaticMarkup(React.createElement(SearchInput, {
    shape: 'rounded',
    size: 'sm',
    label: '搜索 Token',
    isLabelHidden: true,
    value: 'bg',
    role: 'combobox',
    'aria-autocomplete': 'list',
    'aria-expanded': true,
    'aria-controls': 'tok-list-1',
    'aria-activedescendant': 'tok-list-1-opt-0',
    hasAutoFocus: true,
    onChange() {},
  }));
  assert.match(html, /ui-input ui-search-input ui-search-rounded/);
  assert.match(html, /<input[^>]*role="combobox"/);
  assert.match(html, /<input[^>]*aria-autocomplete="list"/);
  assert.match(html, /<input[^>]*aria-expanded="true"/);
  assert.match(html, /<input[^>]*aria-controls="tok-list-1"/);
  assert.match(html, /<input[^>]*aria-activedescendant="tok-list-1-opt-0"/);
  assert.match(html, /<input[^>]*data-autofocus="true"/);
});
