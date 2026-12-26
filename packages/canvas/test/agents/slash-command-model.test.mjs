import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  applySlashSelection,
  filterSlashItems,
  handleSlashKeyDown,
  parseSlashTrigger,
  prepareSlashCandidates,
  SLASH_ITEM_KINDS,
} from '../../src/agents/slash-command-model.mjs';

const sampleSkills = [
  { id: 'design-review', name: '设计走查', description: '检查排版、对比度与间距' },
  { id: 'code-audit', name: '代码审查', description: '排查边界缺陷与性能问题' },
  { id: 'miyoo-guide', name: 'MiYoo 指南', description: '画布操作说明' },
];

const sampleMcps = [
  { id: 'figma-mcp', scope: 'user', transport: 'stdio', description: '读取 Figma 设计稿' },
  { id: 'canvas-mcp', scope: 'project', transport: 'http' },
];

describe('slash-command-model & SlashCommandMenu（#130）', () => {
  test('[业务] parseSlashTrigger：准确识别行首或空白后的 /<query>，忽略 URL 与词中斜杠', () => {
    assert.deepEqual(parseSlashTrigger('/', 1), { active: true, query: '', start: 0, end: 1 });
    assert.deepEqual(parseSlashTrigger('/des', 4), { active: true, query: 'des', start: 0, end: 4 });
    assert.deepEqual(parseSlashTrigger('帮我 /fi', 6), { active: true, query: 'fi', start: 3, end: 6 });
    assert.deepEqual(parseSlashTrigger('第一行\n/审查', 7), { active: true, query: '审查', start: 4, end: 7 });
    assert.deepEqual(parseSlashTrigger('先看 /fig 再继续', 7), { active: true, query: 'fig', start: 3, end: 7 });

    assert.equal(parseSlashTrigger('', 0), null);
    assert.equal(parseSlashTrigger('hello', 5), null);
    assert.equal(parseSlashTrigger('https://example.com/a', 21), null);
    assert.equal(parseSlashTrigger('a/b', 3), null);
    assert.equal(parseSlashTrigger('/des done', 9), null);
  });

  test('[业务] filterSlashItems：统一归一化、支持中英文模糊过滤、去重并遵守上限', () => {
    const all = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '' });
    assert.equal(all.length, 5);
    assert.equal(all[0].typeLabel, 'Skill');
    assert.equal(all[3].typeLabel, 'MCP');
    assert.equal(all[4].description, 'project · http');

    const byZh = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '走查' });
    assert.deepEqual(byZh.map(item => item.id), ['design-review']);

    const bySubseq = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: 'drev' });
    assert.equal(bySubseq[0]?.id, 'design-review');

    const byMcp = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: 'figma' });
    assert.deepEqual(byMcp.map(item => item.id), ['figma-mcp']);
    assert.equal(byMcp[0].kind, SLASH_ITEM_KINDS.MCP);

    const deduped = filterSlashItems({
      skills: [{ id: 'dup', name: 'A' }, { id: 'dup', name: 'B' }, { id: '  ' }],
      mcps: [{ id: 'dup', scope: 'user' }],
      query: '',
    });
    assert.equal(deduped.length, 2);

    const limited = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '', limit: 2 });
    assert.equal(limited.length, 2);
  });

  test('[业务] applySlashSelection：精准移除 /<query> 触发词并清理多余空格与光标位置', () => {
    const t1 = parseSlashTrigger('/fig', 4);
    assert.deepEqual(applySlashSelection('/fig', t1), { nextText: '', nextCaret: 0 });

    const t2 = parseSlashTrigger('帮我 /fig 看看', 7);
    assert.deepEqual(applySlashSelection('帮我 /fig 看看', t2), { nextText: '帮我 看看', nextCaret: 3 });

    const t3 = parseSlashTrigger('第一行\n/des  第二行', 8);
    assert.deepEqual(applySlashSelection('第一行\n/des  第二行', t3), { nextText: '第一行\n第二行', nextCaret: 4 });

    assert.deepEqual(applySlashSelection('普通文本', null), { nextText: '普通文本', nextCaret: 4 });
  });

  test('[业务] handleSlashKeyDown：支持 ArrowUp/ArrowDown/Enter/Tab/Escape 并忽略输入法组合态', () => {
    const items = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '' });
    const calls = [];
    const makeEvent = (key, extra = {}) => {
      let prevented = false;
      return {
        key,
        ...extra,
        preventDefault: () => { prevented = true; },
        wasPrevented: () => prevented,
      };
    };

    const down = makeEvent('ArrowDown');
    assert.equal(handleSlashKeyDown(down, {
      items,
      activeIndex: items.length - 1,
      onMove: idx => calls.push(['move', idx]),
    }), true);
    assert.equal(down.wasPrevented(), true);
    assert.deepEqual(calls.at(-1), ['move', 0]);

    const up = makeEvent('ArrowUp');
    assert.equal(handleSlashKeyDown(up, {
      items,
      activeIndex: 0,
      onMove: idx => calls.push(['move', idx]),
    }), true);
    assert.equal(up.wasPrevented(), true);
    assert.deepEqual(calls.at(-1), ['move', items.length - 1]);

    const enter = makeEvent('Enter');
    assert.equal(handleSlashKeyDown(enter, {
      items,
      activeIndex: 1,
      onSelect: item => calls.push(['select', item.id]),
    }), true);
    assert.deepEqual(calls.at(-1), ['select', items[1].id]);

    const tab = makeEvent('Tab');
    assert.equal(handleSlashKeyDown(tab, {
      items,
      activeIndex: 0,
      onSelect: item => calls.push(['select', item.id]),
    }), true);
    assert.deepEqual(calls.at(-1), ['select', items[0].id]);

    const esc = makeEvent('Escape');
    assert.equal(handleSlashKeyDown(esc, {
      items,
      activeIndex: 0,
      onClose: () => calls.push(['close']),
    }), true);
    assert.deepEqual(calls.at(-1), ['close']);

    const composing = makeEvent('Enter', { isComposing: true });
    assert.equal(handleSlashKeyDown(composing, { items, activeIndex: 0 }), false);

    const other = makeEvent('a');
    assert.equal(handleSlashKeyDown(other, { items, activeIndex: 0 }), false);
  });

  test('[业务] SlashCommandMenu：渲染 Skill/MCP 分组、选中态、激活项与空状态', async () => {
    const { SlashCommandMenu } = await loadBundledModule('src/agents/slash-command-menu.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const items = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '' });
    const html = renderToStaticMarkup(React.createElement(SlashCommandMenu, {
      items,
      activeIndex: 1,
      selectedIds: ['design-review'],
      placement: 'bottom',
    }));

    assert.match(html, /data-testid="slash-command-menu"/);
    assert.match(html, /data-placement="bottom"/);
    assert.match(html, /role="listbox"/);
    assert.match(html, /aria-label="Skill"/);
    assert.match(html, /aria-label="MCP"/);
    assert.match(html, new RegExp(`data-active="true"[^>]*data-slash-item-id="${items[1].id}"`));
    assert.match(html, /data-selected="true"[^>]*data-slash-item-id="design-review"/);
    assert.doesNotMatch(html, /slash-command-item-badge/, '已有分组头下不再每行重复贴 Skill/MCP badge');
    assert.match(html, /data-glyph="Check"/);
    assert.match(html, /data-glyph="Package"/);

    const emptyHtml = renderToStaticMarkup(React.createElement(SlashCommandMenu, {
      items: [],
      query: 'notfound',
    }));
    assert.match(emptyHtml, /data-testid="slash-command-empty"/);
    assert.match(emptyHtml, /\/notfound/);
  });

  test('[业务] #130Y：防御性清洗英文触发词、哈希 ID 回退可读 name 与无 query 默认相关性排序', () => {
    const items = filterSlashItems({
      skills: [
        { id: 'dc447f4c8d6b9f96', name: 'zebra-tool', description: 'Use when user mentions zebra. 斑马运维工具', scope: 'orca' },
        { id: '9f8e7d6c5b4a3210', name: 'motion-animate', description: 'Use this skill whenever adding transitions. 动效交互规范', scope: 'orca' },
        { id: 'local-guide', name: 'local-guide', description: 'Read this before coding: 项目本地规范', scope: 'project' },
      ],
      mcps: [],
      query: '',
    });
    assert.deepEqual(items.map(i => i.id), ['local-guide', 'motion-animate', 'zebra-tool']);
    assert.equal(items[0].description, '项目本地规范');
    assert.equal(items[1].description, '动效交互规范');
    assert.equal(items[2].description, '斑马运维工具');
  });

  test('[业务] computeSlashMenuPortalPosition：顶层 Portal 视口定位、靠近顶边自动翻转与水平钳位', async () => {
    const { computeSlashMenuPortalPosition } = await loadBundledModule('src/agents/slash-command-menu.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const above = computeSlashMenuPortalPosition(
      { left: 420, top: 520, right: 788, bottom: 568, width: 368, height: 48 },
      { width: 1440, height: 900 },
      { preferredPlacement: 'top' },
    );
    assert.equal(above.placement, 'top');
    assert.equal(above.width, 368, '368px 胶囊下斜杠菜单应精确等宽');
    assert.equal(above.left, 420);
    assert.equal(above.style.bottom, `${900 - 520 + 6}px`);

    // 420px 会话卡与 560px 空画布全局 Chat 均精确等宽（受视口安全内边距钳位）
    assert.equal(computeSlashMenuPortalPosition({ left: 100, top: 500, width: 420, height: 60 }, { width: 1440, height: 900 }).width, 420);
    assert.equal(computeSlashMenuPortalPosition({ left: 100, top: 500, width: 560, height: 60 }, { width: 1440, height: 900 }).width, 560);
    assert.equal(computeSlashMenuPortalPosition({ left: 10, top: 500, width: 560, height: 60 }, { width: 400, height: 900 }).width, 400 - 24);

    // 锚点靠近顶边（top < 240）且下方空间充足 → 自动翻转向下
    const flipped = computeSlashMenuPortalPosition(
      { left: 1320, top: 100, right: 1420, bottom: 148, width: 368, height: 48 },
      { width: 1440, height: 900 },
      { preferredPlacement: 'top' },
    );
    assert.equal(flipped.placement, 'bottom');
    assert.equal(flipped.style.top, `${148 + 6}px`);
    assert.equal(flipped.left, 1440 - 368 - 12);
  });

  test('[业务] bindSlashMenuDismissListeners：外部/输入框点击、右键、外部 focusin、window blur、非菜单 wheel、Escape 均关闭且不阻塞聚焦', async () => {
    const { bindSlashMenuDismissListeners } = await loadBundledModule('src/agents/slash-command-menu.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const makeBus = () => {
      const map = new Map();
      return {
        addEventListener(t, fn) { const l = map.get(t) ?? []; l.push(fn); map.set(t, l); },
        removeEventListener(t, fn) { map.set(t, (map.get(t) ?? []).filter(x => x !== fn)); },
        emit(t, ev = {}) { for (const fn of map.get(t) ?? []) fn(ev); },
      };
    };
    const doc = makeBus();
    const win = makeBus();
    const menuNode = { id: 'menu' };
    const inputNode = { id: 'input' };
    const otherNode = { id: 'other' };
    const menuRef = { current: { contains: t => t === menuNode } };
    const inputRef = { current: { contains: t => t === inputNode } };
    const reasons = [];
    const dispose = bindSlashMenuDismissListeners({
      doc,
      win,
      menuRef,
      inputRef,
      onClose: reason => reasons.push(reason),
    });

    // 菜单内部点击与滚动不关闭；输入框内部 focusin（键盘打字过滤）不误关
    doc.emit('pointerdown', { type: 'pointerdown', target: menuNode });
    win.emit('wheel', { target: menuNode });
    doc.emit('focusin', { target: inputNode });
    assert.deepEqual(reasons, []);

    // 点击输入框本身立即关闭，且不 preventDefault / stopPropagation 吞掉聚焦
    let prevented = false;
    let stopped = false;
    doc.emit('pointerdown', {
      type: 'pointerdown',
      target: inputNode,
      preventDefault() { prevented = true; },
      stopPropagation() { stopped = true; },
    });
    assert.deepEqual(reasons, ['outside']);
    assert.equal(prevented, false);
    assert.equal(stopped, false);

    // 外部点击、右键、外部 focusin、window blur、画布 wheel、Escape 均关闭
    for (const [label, fire, expected] of [
      ['outside pointerdown', () => doc.emit('pointerdown', { type: 'pointerdown', target: otherNode }), 'outside'],
      ['contextmenu', () => doc.emit('contextmenu', { type: 'contextmenu', target: otherNode }), 'outside'],
      ['external focusin', () => doc.emit('focusin', { target: otherNode }), 'outside'],
      ['window blur', () => win.emit('blur', {}), 'outside'],
      ['outside wheel', () => win.emit('wheel', { target: otherNode }), 'outside'],
      ['escape', () => doc.emit('keydown', { key: 'Escape', preventDefault() {}, stopPropagation() {} }), 'escape'],
    ]) {
      reasons.length = 0;
      fire();
      assert.deepEqual(reasons, [expected], label);
    }

    dispose();
    reasons.length = 0;
    doc.emit('pointerdown', { type: 'pointerdown', target: otherNode });
    win.emit('blur', {});
    assert.deepEqual(reasons, [], '卸载后应清理所有监听');
  });

  test('[业务] SlashCommandMenu：自治 activeIndex、纯 DOM 激活态（零 layoutId 伪层）与键盘导航自动滚动列表', async () => {
    const { SlashCommandMenu, scrollSlashActiveItemIntoView } = await loadBundledModule('src/agents/slash-command-menu.jsx', {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const items = filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '' });
    // 未传受控 activeIndex 时自治默认激活首项，且不挂载额外伪背景层
    const defaultHtml = renderToStaticMarkup(React.createElement(SlashCommandMenu, {
      items,
      selectedIds: [],
    }));
    assert.match(defaultHtml, new RegExp(`data-active="true"[^>]*data-slash-item-id="${items[0].id}"`));
    assert.match(defaultHtml, /class="slash-command-item-desc"/);
    assert.doesNotMatch(defaultHtml, /slash-command-active-bg/);

    const html = renderToStaticMarkup(React.createElement(SlashCommandMenu, {
      items,
      activeIndex: 1,
      selectedIds: [],
    }));
    assert.doesNotMatch(html, /slash-command-active-bg/);

    // 向下选中超出底部的条目 → 自动滚到底部留 4px 余量
    const makeList = (scrollTop, itemTop, itemBottom) => ({
      scrollTop,
      getBoundingClientRect: () => ({ top: 100, bottom: 340, height: 240 }),
      querySelector: sel => (sel === '[data-active="true"]' ? {
        getBoundingClientRect: () => ({ top: itemTop, bottom: itemBottom, height: itemBottom - itemTop }),
      } : null),
    });
    const belowList = makeList(0, 350, 392);
    assert.equal(scrollSlashActiveItemIntoView(belowList, 5), true);
    assert.equal(belowList.scrollTop, 392 - (340 - 4));

    // 向上选中超出顶部的条目 → 自动滚到顶部留 4px 余量
    const aboveList = makeList(120, 82, 124);
    assert.equal(scrollSlashActiveItemIntoView(aboveList, 2), true);
    assert.equal(aboveList.scrollTop, 120 - (104 - 82));

    // 已完全在可视区内的条目 → 不抖动滚动条
    const visibleList = makeList(40, 140, 182);
    assert.equal(scrollSlashActiveItemIntoView(visibleList, 3), false);
    assert.equal(visibleList.scrollTop, 40);

    // 回绕到第 0 项 → 直接回到顶部露出首组标题
    const wrapTopList = makeList(180, 100, 142);
    assert.equal(scrollSlashActiveItemIntoView(wrapTopList, 0), true);
    assert.equal(wrapTopList.scrollTop, 0);

    // 入场 scale(0.96) 动画期间按未缩放 clientHeight 精确换算 scrollTop，杜绝欠冲跳动
    const scaledList = {
      scrollTop: 0,
      clientHeight: 250,
      getBoundingClientRect: () => ({ top: 100, bottom: 340, height: 240 }), // scale = 0.96
      querySelector: sel => (sel === '[data-active="true"]' ? {
        getBoundingClientRect: () => ({ top: 349.6, bottom: 388, height: 38.4 }),
      } : null),
    };
    assert.equal(scrollSlashActiveItemIntoView(scaledList, 5), true);
    assert.equal(Math.round(scaledList.scrollTop), Math.round((388 - (340 - 4 * 0.96)) / 0.96));
  });

  test('[业务] prepareSlashCandidates：预归一化检索索引与直接调用 filterSlashItems 结果严格一致', () => {
    const candidates = prepareSlashCandidates({ skills: sampleSkills, mcps: sampleMcps });
    assert.deepEqual(
      filterSlashItems({ candidates, query: '' }),
      filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '' }),
    );
    assert.deepEqual(
      filterSlashItems({ candidates, query: '走查' }),
      filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: '走查' }),
    );
    assert.deepEqual(
      filterSlashItems({ candidates, query: 'figma' }),
      filterSlashItems({ skills: sampleSkills, mcps: sampleMcps, query: 'figma' }),
    );
  });
});
