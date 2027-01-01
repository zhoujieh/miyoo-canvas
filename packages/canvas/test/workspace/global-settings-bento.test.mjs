import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { parseHTML } from 'linkedom';
import { buildAndStop, canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { summarizeLocalVoiceRuntime } from '../../src/workspace/global-settings-runtime.mjs';
import { createCapabilityGate, filterShortcutGroups } from '../../src/workspace/capabilities.mjs';

describe('全局设置单层面板、快捷键编排、渲染隔离与语音运行态摘要', () => {
  test('[业务] summarizeLocalVoiceRuntime：覆盖就绪/下载中/失败/不支持/部分就绪/待准备全部状态', () => {
    const ready = summarizeLocalVoiceRuntime(
      { state: 'ready', supported: true },
      { state: 'ready', supported: true },
    );
    assert.equal(ready.state, 'ready');
    assert.equal(ready.tone, 'success');
    assert.equal(ready.actionKind, null);

    const downloading = summarizeLocalVoiceRuntime(
      { state: 'downloading', downloadedBytes: 150, totalBytes: 300 },
      { state: 'downloading', downloadedBytes: 150, totalBytes: 300 },
    );
    assert.equal(downloading.state, 'downloading');
    assert.equal(downloading.tone, 'active');
    assert.equal(downloading.progressPercent, 50);
    assert.match(downloading.detail, /50%/);

    const failed = summarizeLocalVoiceRuntime(
      { state: 'error', error: '校验失败' },
      { state: 'not_installed' },
    );
    assert.equal(failed.state, 'error');
    assert.equal(failed.tone, 'danger');
    assert.equal(failed.actionKind, 'retry');
    assert.equal(failed.detail, '校验失败');

    const unsupported = summarizeLocalVoiceRuntime(
      { state: 'unsupported', supported: false },
      { state: 'not_installed', supported: false },
    );
    assert.equal(unsupported.state, 'unsupported');
    assert.equal(unsupported.isUnsupported, true);
    assert.equal(unsupported.actionKind, null);

    const partial = summarizeLocalVoiceRuntime(
      { state: 'ready', supported: true },
      { state: 'not_installed', supported: true },
    );
    assert.equal(partial.state, 'partial');
    assert.equal(partial.tone, 'warning');
    assert.equal(partial.actionKind, 'prepare');

    const idle = summarizeLocalVoiceRuntime({ state: 'idle' }, { state: 'not_installed' });
    assert.equal(idle.state, 'idle');
    assert.equal(idle.actionKind, 'prepare');
  });

  test('[业务] GlobalSettingsMenu / SETTINGS_CATEGORIES：4 分类编排清晰、公网能力门控收敛且关闭态零重算', async () => {
    const mod = await loadBundledModule(`${canvasRoot}/src/workspace/global-settings-menu.jsx`, {
      shimReactDom: true,
      jsx: 'automatic',
    });

    assert.deepEqual(
      mod.SETTINGS_CATEGORIES.map(item => item.id),
      ['appearance', 'ai-voice', 'shortcuts', 'profile'],
    );

    let sections = [];
    function Probe() {
      sections = mod.useGlobalSettingsSections({ serverMode: 'local' });
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    assert.ok(sections.some(s => s.id === 'theme' && s.categoryId === 'appearance' && s.groupId === 'appearance-display'));
    assert.ok(sections.some(s => s.id === 'canvas-bg' && s.categoryId === 'appearance' && s.groupId === 'appearance-display' && s.label === '界面配色'));
    assert.ok(sections.some(s => s.id === 'font-size' && s.categoryId === 'appearance' && s.groupId === 'appearance-display'));
    const appearanceIds = sections.filter(s => s.groupId === 'appearance-display').map(s => s.id);
    assert.deepEqual(appearanceIds, ['theme', 'canvas-bg', 'font-size']);
    assert.ok(sections.some(s => s.id === 'hide-device-notch' && s.categoryId === 'appearance'));
    assert.ok(sections.some(s => s.id === 'board-glow' && s.categoryId === 'appearance' && s.groupId === 'appearance-canvas'));
    assert.ok(sections.some(s => s.id === 'companion-pill' && s.categoryId === 'appearance' && s.groupId === 'appearance-canvas'));
    assert.ok(sections.some(s => s.id === 'toolbar-position' && s.categoryId === 'appearance' && s.groupId === 'appearance-canvas'));
    assert.ok(sections.some(s => s.id === 'toolbar-dock-magnify' && s.categoryId === 'appearance' && s.groupId === 'appearance-canvas'));
    assert.ok(sections.some(s => s.id === 'comment-default-input' && s.categoryId === 'ai-voice'));
    assert.ok(sections.some(s => s.id === 'voice-polish-toggles' && s.categoryId === 'ai-voice'));
    assert.ok(sections.some(s => s.id === 'voice-api-config' && s.categoryId === 'ai-voice'));

    const publicSections = [];
    function PublicProbe() {
      publicSections.push(...mod.useGlobalSettingsSections({ serverMode: 'public-review' }));
      return null;
    }
    renderToStaticMarkup(React.createElement(PublicProbe));
    assert.ok(!publicSections.some(s => s.id === 'voice-api-config'));
    assert.ok(!publicSections.some(s => s.id === 'voice-polish-toggles'));
    assert.ok(!publicSections.some(s => s.id === 'comment-default-input'));

    // 关闭态仅渲染轻量触发按钮，彻底零空壳、零设置主体与零运行时拉取
    let fetchBotsCalls = 0;
    const closedHtml = renderToStaticMarkup(React.createElement(mod.GlobalSettingsMenu, {
      profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
      serverMode: 'local',
      appVersion: '0.15.0',
      agentLaunch: { fetchBots: () => { fetchBotsCalls += 1; return []; } },
    }));
    assert.match(closedHtml, /global-settings-trigger/);
    assert.doesNotMatch(closedHtml, /global-settings-drawer/);
    assert.doesNotMatch(closedHtml, /global-settings-panel/);
    assert.doesNotMatch(closedHtml, /global-settings-nav-appearance/);
    assert.equal(fetchBotsCalls, 0, '关闭态绝不触发 Bot 列表拉取');

    // 外观与画布分组（浅色 vs 深色）：3 列主题预览卡、3 列 Aa 字阶卡、浅色禁深炭、深色含 6 档深色预设、个人语音 API 零冗余来源说明
    const lightSectionsHtml = renderToStaticMarkup(React.createElement(function LightSections() {
      const items = mod.useGlobalSettingsSections({ serverMode: 'local', themeModeOverride: 'light' });
      return React.createElement('div', null, items.map(item => React.createElement('div', { key: item.id }, item.content)));
    }));
    assert.match(lightSectionsHtml, /data-testid="global-settings-theme"/);
    assert.match(lightSectionsHtml, /aria-label="跟随系统"[^>]*data-theme-option="system"[\s\S]*aria-label="浅色"[^>]*data-theme-option="light"[\s\S]*aria-label="深色"[^>]*data-theme-option="dark"/);
    assert.doesNotMatch(lightSectionsHtml, />(?:跟随系统|浅色|深色|标准|大号|超大|默认|极简|柔灰|暖灰|冷灰|青灰)</, '外观与画布图形选项不展示冗余文字，仅保留 aria-label 与 title');
    assert.match(lightSectionsHtml, /data-testid="global-settings-font-size"/);
    assert.match(lightSectionsHtml, /aria-label="标准"[^>]*data-font-size-option="standard"[\s\S]*>Aa<[\s\S]*aria-label="大号"[^>]*data-font-size-option="large"[\s\S]*>Aa<[\s\S]*aria-label="超大"[^>]*data-font-size-option="xlarge"[\s\S]*>Aa</);
    assert.doesNotMatch(lightSectionsHtml, /ui-choice-card/, '外观与画布图形项不再多包一层 ChoiceCard 套娃框');
    assert.doesNotMatch(lightSectionsHtml, /global-settings-option-check/, '图形选中态统一用外框选择，不再叠加圆圈勾选角标');
    assert.match(lightSectionsHtml, /class="global-settings-row"/, '设置项采用左右布局（左选项名 + 右控件）');
    assert.match(lightSectionsHtml, /data-bg="sage"[^>]*data-canvas-bg-swatch="sage"/, '浅色模式包含青灰画布背景预设');
    assert.doesNotMatch(lightSectionsHtml, /data-bg="charcoal"|data-canvas-bg-swatch="charcoal"/, '浅色模式严禁出现深炭画布背景选项');
    assert.equal((lightSectionsHtml.match(/data-canvas-bg-swatch="/g) ?? []).length, 6, '浅色模式包含 6 套画布背景预设');
    assert.match(lightSectionsHtml, /data-testid="global-settings-toolbar-position"[\s\S]*?data-layout="intrinsic"[\s\S]*?data-shape="rounded"/);
    assert.match(lightSectionsHtml, /data-testid="global-settings-toolbar-magnify"/);
    assert.doesNotMatch(lightSectionsHtml, /global-settings-voice-source/, '个人语音 API 不再展示顶部冗余长来源说明');
    assert.doesNotMatch(lightSectionsHtml, /astryx-segmented-control/, '外观与画布分类不再使用 SegmentedControl 切换主题或字号');

    const darkSectionsHtml = renderToStaticMarkup(React.createElement(function DarkSections() {
      const items = mod.useGlobalSettingsSections({ serverMode: 'local', themeModeOverride: 'dark' });
      return React.createElement('div', null, items.map(item => React.createElement('div', { key: item.id }, item.content)));
    }));
    assert.match(darkSectionsHtml, /data-bg="sage"[^>]*data-canvas-bg-swatch="sage"/, '深色模式包含青灰画布背景预设');
    assert.doesNotMatch(darkSectionsHtml, /data-bg="charcoal"|data-canvas-bg-swatch="charcoal"/, '深色模式不再包含深炭预设');
    assert.equal((darkSectionsHtml.match(/data-canvas-bg-swatch="/g) ?? []).length, 6, '深色模式包含 6 套画布背景预设');
  });

  test('[业务] ShortcutGroupsList：复用单一快捷键真相源并按能力门控过滤', async () => {
    const reviewTools = await loadBundledModule(`${canvasRoot}/src/review/review-tools.jsx`, {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const gate = createCapabilityGate({ serverMode: 'public-review', capabilities: ['canvas:view'] });
    const filteredGroups = filterShortcutGroups(reviewTools.resolvePlatformShortcutGroups(true), gate);
    const shortcutHtml = renderToStaticMarkup(React.createElement(reviewTools.ShortcutGroupsList, {
      groups: filteredGroups,
      className: 'global-settings-shortcuts',
    }));
    assert.match(shortcutHtml, /class="global-settings-shortcuts"/);
    assert.match(shortcutHtml, /显示全部/);
    assert.doesNotMatch(shortcutHtml, /元素编辑/, '公网只读能力门控下应过滤编辑类快捷键');
  });

  test('[业务] useGlobalSettingsRuntime：默认打开外观页零网络请求，切到 AI 与语音页才拉取且支持短暂缓存', async () => {
    const built = await buildAndStop({
      absWorkingDir: canvasRoot,
      entryPoints: ['src/workspace/global-settings-runtime.mjs'],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      plugins: [{
        name: 'runtime-hook-harness',
        setup(plugin) {
          plugin.onResolve({ filter: /^react$/ }, () => ({ path: 'mock-react', namespace: 'mock-react' }));
          plugin.onLoad({ filter: /.*/, namespace: 'mock-react' }, () => ({
            contents: `
              const g = () => globalThis.__miyooSettingsRuntimeReact;
              export const useState = (...a) => g().useState(...a);
              export const useRef = (...a) => g().useRef(...a);
              export const useEffect = (...a) => g().useEffect(...a);
              export const useMemo = (...a) => g().useMemo(...a);
              export const useCallback = (...a) => g().useCallback(...a);
              export default { useState, useRef, useEffect, useMemo, useCallback };
            `,
            loader: 'js',
          }));
        },
      }],
    });
    const mod = await import(`data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text, 'utf8').toString('base64')}`);

    const createHookRunner = () => {
      const states = [];
      const refs = [];
      const memos = [];
      const effects = [];
      const cleanups = [];
      let sIdx = 0;
      let rIdx = 0;
      let mIdx = 0;
      let eIdx = 0;
      const depsChanged = (prev, next) => {
        if (!prev || !next || prev.length !== next.length) return true;
        return next.some((v, i) => !Object.is(v, prev[i]));
      };
      return {
        render(fn) {
          sIdx = 0;
          rIdx = 0;
          mIdx = 0;
          eIdx = 0;
          const pendingEffects = [];
          const prev = globalThis.__miyooSettingsRuntimeReact;
          globalThis.__miyooSettingsRuntimeReact = {
            useState: init => {
              const i = sIdx++;
              if (!(i in states)) states[i] = typeof init === 'function' ? init() : init;
              return [states[i], next => {
                states[i] = typeof next === 'function' ? next(states[i]) : next;
              }];
            },
            useRef: init => {
              const i = rIdx++;
              if (!(i in refs)) refs[i] = { current: init };
              return refs[i];
            },
            useMemo: (factory, deps) => {
              const i = mIdx++;
              if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
                memos[i] = { deps, value: factory() };
              }
              return memos[i].value;
            },
            useCallback: (cb, deps) => {
              const i = mIdx++;
              if (!(i in memos) || depsChanged(memos[i].deps, deps)) {
                memos[i] = { deps, value: cb };
              }
              return memos[i].value;
            },
            useEffect: (effect, deps) => {
              const i = eIdx++;
              if (!(i in effects) || depsChanged(effects[i].deps, deps)) {
                effects[i] = { deps };
                pendingEffects.push({ i, effect });
              }
            },
          };
          try {
            const result = fn();
            for (const { i, effect } of pendingEffects) {
              if (typeof cleanups[i] === 'function') cleanups[i]();
              cleanups[i] = effect();
            }
            return result;
          } finally {
            globalThis.__miyooSettingsRuntimeReact = prev;
          }
        },
        unmount() {
          for (const cleanup of cleanups) {
            if (typeof cleanup === 'function') cleanup();
          }
        },
      };
    };

    const fetchUrls = [];
    let fetchBotsCalls = 0;
    const mockFetch = async url => {
      fetchUrls.push(String(url));
      return { ok: true, json: async () => ({ state: 'ready', supported: true }) };
    };
    const mockFetchBots = async () => {
      fetchBotsCalls += 1;
      return { bots: [{ id: 'bot-a', name: '总管 A' }], selectedBot: { botId: 'bot-a' } };
    };

    const runner = createHookRunner();
    try {
      // 1) 面板打开默认停在「外观与画布」页（active: false）→ 0 次网络请求
      runner.render(() => mod.useGlobalSettingsRuntime({
        open: true,
        active: false,
        isPublicReview: false,
        fetchBots: mockFetchBots,
        fetchImpl: mockFetch,
      }));
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.equal(fetchUrls.length, 0, '默认停在外观与画布页不得发 /api/voice/* 请求');
      assert.equal(fetchBotsCalls, 0, '默认停在外观与画布页不得发 fetchBots 请求');

      // 2) 切换到「AI 与语音」页（active: true）→ 触发 voice status 与 bots 拉取
      runner.render(() => mod.useGlobalSettingsRuntime({
        open: true,
        active: true,
        isPublicReview: false,
        fetchBots: mockFetchBots,
        fetchImpl: mockFetch,
      }));
      await new Promise(resolve => setTimeout(resolve, 10));
      assert.ok(fetchUrls.some(u => u.includes('/api/voice/stream/status')), '切到 AI 与语音页应请求流式听写状态');
      assert.ok(fetchUrls.some(u => u.includes('/api/voice/polish/status')), '切到 AI 与语音页应请求顺句模型状态');
      assert.equal(fetchBotsCalls, 1, '切到 AI 与语音页应触发一次 fetchBots');

      const afterLoad = runner.render(() => mod.useGlobalSettingsRuntime({
        open: true,
        active: true,
        isPublicReview: false,
        fetchBots: mockFetchBots,
        fetchImpl: mockFetch,
      }));
      assert.equal(afterLoad.voiceSummary.state, 'ready');
      assert.equal(afterLoad.bots.length, 1);
      assert.equal(afterLoad.activeBotId, 'bot-a');
    } finally {
      runner.unmount();
      mod.resetGlobalSettingsRuntimeCache();
    }

    // 3) useLocalVoiceStatus 在开关已开且服务端返回 idle 时自动触发一次 prepare 并更新为 downloading
    const idlePrepareCalls = [];
    const idleFetch = async (url, init = {}) => {
      const target = String(url);
      if (init.method === 'POST' && target.includes('/prepare')) {
        idlePrepareCalls.push(target);
        if (target.includes('/stream/prepare')) {
          return { ok: true, json: async () => ({ state: 'downloading', downloadedBytes: 10, totalBytes: 100 }) };
        }
        return { ok: true, json: async () => ({ state: 'downloading', downloadedBytes: 0, totalBytes: 100 }) };
      }
      if (target.includes('/api/voice/stream/status')) {
        return { ok: true, json: async () => ({ state: 'idle' }) };
      }
      if (target.includes('/api/voice/polish/status')) {
        return { ok: true, json: async () => ({ state: 'not_installed' }) };
      }
      return { ok: false, json: async () => ({}) };
    };
    const autoRunner = createHookRunner();
    try {
      autoRunner.render(() => mod.useLocalVoiceStatus({
        enabled: true,
        isPublicReview: false,
        projectId: 'proj-auto-ok',
        fetchImpl: idleFetch,
      }));
      await new Promise(resolve => setTimeout(resolve, 20));
      autoRunner.render(() => mod.useLocalVoiceStatus({
        enabled: true,
        isPublicReview: false,
        projectId: 'proj-auto-ok',
        fetchImpl: idleFetch,
      }));
      await new Promise(resolve => setTimeout(resolve, 20));
      const afterPrepare = autoRunner.render(() => mod.useLocalVoiceStatus({
        enabled: true,
        isPublicReview: false,
        projectId: 'proj-auto-ok',
        fetchImpl: idleFetch,
      }));
      assert.equal(idlePrepareCalls.length, 2, 'idle 状态应自动调用 stream/prepare 与 polish/prepare 各一次');
      assert.equal(afterPrepare.voiceSummary.state, 'downloading', '自动 prepare 后应更新为 downloading 进度态');
    } finally {
      autoRunner.unmount();
      mod.resetGlobalSettingsRuntimeCache();
    }

    // 4) prepare 失败时仍保持每作用域仅触发一次，不死循环重试
    const failPrepareCalls = [];
    const failFetch = async (url, init = {}) => {
      const target = String(url);
      if (init.method === 'POST' && target.includes('/prepare')) {
        failPrepareCalls.push(target);
        return { ok: true, json: async () => ({ state: 'error', error: 'network failed' }) };
      }
      if (target.includes('/api/voice/stream/status')) {
        return { ok: true, json: async () => ({ state: 'idle' }) };
      }
      if (target.includes('/api/voice/polish/status')) {
        return { ok: true, json: async () => ({ state: 'idle' }) };
      }
      return { ok: false, json: async () => ({}) };
    };
    const failRunner = createHookRunner();
    try {
      failRunner.render(() => mod.useLocalVoiceStatus({
        enabled: true,
        isPublicReview: false,
        projectId: 'proj-auto-fail',
        fetchImpl: failFetch,
      }));
      await new Promise(resolve => setTimeout(resolve, 20));
      failRunner.render(() => mod.useLocalVoiceStatus({
        enabled: true,
        isPublicReview: false,
        projectId: 'proj-auto-fail',
        fetchImpl: failFetch,
      }));
      await new Promise(resolve => setTimeout(resolve, 20));
      assert.equal(failPrepareCalls.length, 2, 'prepare 失败后不得再次自动重试');
    } finally {
      failRunner.unmount();
      mod.resetGlobalSettingsRuntimeCache();
    }
  });

  test('[业务] 4 个 Tab 结构一致性、在线 Bot 过滤、语音输入统一分组卡、画布色块内置标签与 localVoiceEnabled 持久化', async () => {
    const mod = await loadBundledModule(`${canvasRoot}/src/workspace/global-settings-menu.jsx`, {
      shimReactDom: true,
      jsx: 'automatic',
    });
    const { createPreferencesStore } = await import('../../src/workspace/preferences.mjs');

    // 1) 过滤不在线 Bot：仅保留在线/可用态
    const filteredBots = mod.filterOnlineBots([
      { id: 'b-online', status: 'online' },
      { id: 'b-avail', status: 'available' },
      { id: 'b-busy', status: 'busy' },
      { id: 'b-offline', status: 'offline' },
      { id: 'b-paused', status: 'away' },
      { id: 'b-err', status: 'error' },
    ]);
    assert.deepEqual(filteredBots.map(b => b.id), ['b-online', 'b-avail', 'b-busy']);

    // 2) localVoiceEnabled 偏好持久化
    const storageMap = new Map();
    const fakeBrowser = {
      document: { documentElement: { dataset: {} } },
      localStorage: {
        getItem: key => storageMap.get(key) ?? null,
        setItem: (key, val) => storageMap.set(key, String(val)),
        removeItem: key => storageMap.delete(key),
      },
    };
    const prefStore = createPreferencesStore(fakeBrowser);
    assert.equal(prefStore.getSnapshot().localVoiceEnabled, true);
    prefStore.setLocalVoiceEnabled(false);
    assert.equal(prefStore.getSnapshot().localVoiceEnabled, false);
    assert.equal(createPreferencesStore(fakeBrowser).getSnapshot().localVoiceEnabled, false);

    // 3) 已移除的 charcoal 不再被接受，sage 在浅/深色下均保留
    const darkBrowser = {
      document: { documentElement: { dataset: { theme: 'dark' } } },
      localStorage: {
        getItem: key => storageMap.get(key) ?? null,
        setItem: (key, val) => storageMap.set(key, String(val)),
        removeItem: key => storageMap.delete(key),
      },
    };
    const themeAwarePref = createPreferencesStore(darkBrowser);
    themeAwarePref.setCanvasBg('sage');
    assert.equal(themeAwarePref.getSnapshot().canvasBg, 'sage');
    themeAwarePref.setCanvasBg('charcoal');
    assert.equal(themeAwarePref.getSnapshot().canvasBg, 'sage', '已移除的 charcoal 不再被接受');
    darkBrowser.document.documentElement.dataset.theme = 'light';
    themeAwarePref.reconcileThemeMode('light');
    assert.equal(themeAwarePref.getSnapshot().canvasBg, 'sage', '青灰预设在浅色与深色模式下均保留');
    assert.equal(darkBrowser.document.documentElement.dataset.canvasBg, 'sage');

    // 4) SettingsGroup 复用底座 ui-settings-group 原语，语音开关按序排布且无多余按钮
    const groupHtml = renderToStaticMarkup(React.createElement(mod.SettingsGroup, {
      title: '外观',
      groupId: 'appearance-display',
    }, React.createElement('span', null, '测试内容')));
    assert.match(groupHtml, /class="ui-settings-group global-settings-group"/);
    assert.match(groupHtml, /class="ui-settings-group-title"/);
    assert.match(groupHtml, /class="ui-settings-group-card"/);
    assert.doesNotMatch(groupHtml, /ui-section-header/);

    const aiSectionsHtml = renderToStaticMarkup(React.createElement(function AiSections() {
      const items = mod.useGlobalSettingsSections({ serverMode: 'local' });
      return React.createElement('div', null, items.filter(i => i.categoryId === 'ai-voice').map(item => React.createElement('div', { key: item.id }, item.content)));
    }));
    const appearanceSectionsHtml = renderToStaticMarkup(React.createElement(function AppearanceSections() {
      const items = mod.useGlobalSettingsSections({ serverMode: 'local', themeModeOverride: 'light' });
      return React.createElement('div', null, items.filter(i => i.categoryId === 'appearance').map(item => React.createElement('div', { key: item.id }, item.content)));
    }));
    assert.match(appearanceSectionsHtml, /data-bg="sage"[^>]*data-canvas-bg-swatch="sage"/);
    assert.equal((appearanceSectionsHtml.match(/data-canvas-bg-swatch="/g) ?? []).length, 6, '外观与画布页包含 6 套画布背景预设');
    assert.doesNotMatch(appearanceSectionsHtml, /data-bg="charcoal"|data-canvas-bg-swatch="charcoal"/, '浅色深炭预设已移除');

    assert.doesNotMatch(aiSectionsHtml, /astryx-segmented-control/, '默认使用语音评论不再使用分段条');
    assert.doesNotMatch(aiSectionsHtml, /global-settings-voice-runtime-action/, '本地实时语音不再使用右侧立即准备按钮');
    assert.doesNotMatch(aiSectionsHtml, /global-settings-voice-source/, '个人语音 API 不再展示冗余长来源说明');
    const defaultVoiceIdx = aiSectionsHtml.indexOf('data-testid="global-settings-comment-input"');
    const autoPolishIdx = aiSectionsHtml.indexOf('data-testid="global-settings-voice-auto-polish"');
    const autoStructureIdx = aiSectionsHtml.indexOf('data-testid="global-settings-voice-auto-structure"');
    assert.ok(defaultVoiceIdx > 0 && autoPolishIdx > defaultVoiceIdx && autoStructureIdx > autoPolishIdx,
      '语音输入开关应按序排布');
  });

  test('[回归] 全局设置本地实时语音标题行点击转发至真实 Switch input，且 Portal 外层容器 stopPropagation 会拦截受控 Switch', async () => {
    const { document, window } = parseHTML('<!doctype html><html><body><div id="root"></div></body></html>');
    const prevDescriptors = {};
    const keys = [
      'window', 'document', 'navigator', 'HTMLElement', 'Element', 'Node',
      'Event', 'MouseEvent', 'IS_REACT_ACT_ENVIRONMENT',
      'requestAnimationFrame', 'cancelAnimationFrame', 'matchMedia', 'ResizeObserver', 'getComputedStyle',
    ];
    for (const key of keys) {
      prevDescriptors[key] = Object.getOwnPropertyDescriptor(globalThis, key);
    }

    const storageMap = new Map();
    if (!window.location) {
      Object.defineProperty(window, 'location', {
        configurable: true,
        value: { protocol: 'http:', host: 'miyoo.localhost:47632', hostname: 'miyoo.localhost', pathname: '/miyoo-album/', href: 'http://miyoo.localhost:47632/miyoo-album/' },
      });
    }
    Object.defineProperty(window, 'localStorage', {
      configurable: true,
      value: {
        getItem: key => storageMap.get(key) ?? null,
        setItem: (key, val) => storageMap.set(key, String(val)),
        removeItem: key => storageMap.delete(key),
      },
    });
    window.requestAnimationFrame = cb => setTimeout(() => cb(Date.now()), 0);
    window.cancelAnimationFrame = id => clearTimeout(id);
    window.matchMedia = () => ({
      matches: false,
      media: '',
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    });
    window.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    };

    const nextGlobals = {
      window,
      document,
      navigator: window.navigator,
      HTMLElement: window.HTMLElement,
      Element: window.Element,
      Node: window.Node,
      Event: window.Event,
      MouseEvent: window.MouseEvent,
      IS_REACT_ACT_ENVIRONMENT: true,
      requestAnimationFrame: window.requestAnimationFrame,
      cancelAnimationFrame: window.cancelAnimationFrame,
      matchMedia: window.matchMedia,
      ResizeObserver: window.ResizeObserver,
      getComputedStyle: window.getComputedStyle?.bind(window) ?? (() => ({ paddingInlineStart: '0px', paddingLeft: '0px' })),
    };
    for (const [k, v] of Object.entries(nextGlobals)) {
      Object.defineProperty(globalThis, k, { configurable: true, writable: true, value: v });
    }

    const prevFetch = globalThis.fetch;
    globalThis.fetch = async () => ({ ok: true, json: async () => ({ state: 'ready', supported: true }) });

    try {
      const { createRoot } = await import('react-dom/client');
      const { act } = React;
      const mod = await loadBundledModule(`${canvasRoot}/src/workspace/global-settings-menu.jsx`, {
        jsx: 'automatic',
      });

      const rootEl = document.getElementById('root');
      let root = createRoot(rootEl);

      // 1) 正常无 stopPropagation 的 Portal：点击 Switch 本体及「本地实时语音」标题行均应触发状态切换并写入 localStorage
      await act(async () => {
        root.render(React.createElement(mod.GlobalSettingsMenu, {
          profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
          serverMode: 'local',
          appVersion: '0.15.0',
          storage: window.localStorage,
        }));
      });

      const dispatchClick = el => {
        if (el.tagName === 'INPUT' && el.type === 'checkbox') {
          el.checked = !el.checked;
        }
        el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }));
      };

      const trigger = rootEl.querySelector('[data-testid="global-settings-trigger"]');
      assert.ok(trigger, '应渲染全局设置触发器');
      await act(async () => {
        dispatchClick(trigger);
      });

      const aiTab = document.body.querySelector('[data-testid="global-settings-nav-ai-voice"]');
      assert.ok(aiTab, '打开面板后应渲染 AI 与语音 Tab');
      await act(async () => {
        dispatchClick(aiTab);
      });

      const localVoiceLabel = document.body.querySelector('[data-testid="global-settings-voice-runtime-label"]');
      const localVoiceInput = document.body.querySelector('[data-testid="global-settings-local-voice"] input[type="checkbox"]');
      assert.ok(localVoiceLabel && localVoiceInput, '应渲染本地实时语音标题与开关 input');
      // linkedom 的 checkbox.click() 不模拟浏览器的默认 checked 翻转，补齐最小激活行为以走真实 React click/onChange。
      localVoiceInput.click = () => dispatchClick(localVoiceInput);
      const initialLocalVoice = localVoiceInput.checked;
      await act(async () => {
        dispatchClick(localVoiceLabel);
      });
      assert.equal(localVoiceInput.checked, !initialLocalVoice, '点击「本地实时语音」标题行应切换开关状态');
      assert.equal(window.localStorage.getItem('miyoo-local-voice-enabled'), String(!initialLocalVoice));

      const commentInput = document.body.querySelector('[data-testid="global-settings-comment-input"] input[type="checkbox"]');
      assert.ok(commentInput, '应渲染默认使用语音评论开关 input');
      const initialCommentVoice = commentInput.checked;
      await act(async () => {
        dispatchClick(commentInput);
      });
      assert.equal(commentInput.checked, !initialCommentVoice, '点击默认使用语音评论开关应立即切换');
      assert.equal(window.localStorage.getItem('miyoo-comment-default-input'), !initialCommentVoice ? 'voice' : 'text');

      const autoPolishInput = document.body.querySelector('[data-testid="global-settings-voice-auto-polish"] input[type="checkbox"]');
      assert.ok(autoPolishInput, '应渲染自动顺句润色开关 input');
      const initialAutoPolish = autoPolishInput.checked;
      await act(async () => {
        dispatchClick(autoPolishInput);
      });
      assert.equal(autoPolishInput.checked, !initialAutoPolish, '点击自动顺句润色开关应立即切换');
      assert.equal(window.localStorage.getItem('miyoo-voice-auto-polish'), String(!initialAutoPolish));

      const autoStructureInput = document.body.querySelector('[data-testid="global-settings-voice-auto-structure"] input[type="checkbox"]');
      assert.ok(autoStructureInput, '应渲染语音后自动整理修改单开关 input');
      const initialAutoStructure = autoStructureInput.checked;
      await act(async () => {
        dispatchClick(autoStructureInput);
      });
      assert.equal(autoStructureInput.checked, !initialAutoStructure, '点击语音后自动整理修改单开关应立即切换');
      assert.equal(window.localStorage.getItem('miyoo-voice-auto-structure'), String(!initialAutoStructure));

      const appearanceTab = document.body.querySelector('[data-testid="global-settings-nav-appearance"]');
      assert.ok(appearanceTab, '应渲染外观与画布 Tab');
      await act(async () => {
        dispatchClick(appearanceTab);
      });
      const notchInput = document.body.querySelector('[data-testid="global-settings-hide-device-notch"] input[type="checkbox"]');
      assert.ok(notchInput, '应渲染隐藏设备刘海开关 input');
      const initialNotch = notchInput.checked;
      await act(async () => {
        dispatchClick(notchInput);
      });
      assert.equal(notchInput.checked, !initialNotch, '点击隐藏设备刘海开关应立即切换');
      assert.equal(window.localStorage.getItem('miyoo-hide-device-notch'), String(!initialNotch));

      const boardGlowInput = document.body.querySelector('[data-testid="global-settings-board-glow"] input[type="checkbox"]');
      assert.ok(boardGlowInput, '应渲染画板光效开关 input');
      assert.equal(boardGlowInput.checked, true, '画板光效开关应默认开启');
      await act(async () => {
        dispatchClick(boardGlowInput);
      });
      assert.equal(boardGlowInput.checked, false, '点击画板光效开关应立即关闭');
      assert.equal(window.localStorage.getItem('miyoo-board-glow-enabled'), 'false');
      assert.equal(document.documentElement.dataset.boardGlow, 'off');

      const companionPillInput = document.body.querySelector('[data-testid="global-settings-companion-pill"] input[type="checkbox"]');
      assert.ok(companionPillInput, '应渲染随行 AI 悬浮球开关 input');
      assert.equal(companionPillInput.checked, false, '随行 AI 悬浮球开关应默认关闭');
      await act(async () => {
        dispatchClick(companionPillInput);
      });
      assert.equal(companionPillInput.checked, true, '点击随行 AI 悬浮球开关应立即开启');
      assert.equal(window.localStorage.getItem('miyoo-companion-pill-enabled'), 'true');
      assert.equal(document.documentElement.dataset.companionPill, 'on');

      await act(async () => {
        root.unmount();
      });

      // 2) 复现回归前提：Portal 外层容器若调用 stopPropagation，原生 click 会在到达 document 冒泡阶段前被截断
      root = createRoot(rootEl);
      await act(async () => {
        root.render(React.createElement(
          'div',
          { 'data-testid': 'comment-author-chip', onClick: event => event.stopPropagation() },
          React.createElement(mod.GlobalSettingsMenu, {
            profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
            serverMode: 'local',
            appVersion: '0.15.0',
            storage: window.localStorage,
          }),
        ));
      });
      await act(async () => {
        dispatchClick(rootEl.querySelector('[data-testid="global-settings-trigger"]'));
      });
      await act(async () => {
        dispatchClick(document.body.querySelector('[data-testid="global-settings-nav-ai-voice"]'));
      });
      let docBubbleSawClick = false;
      const onDocBubbleClick = () => { docBubbleSawClick = true; };
      document.addEventListener('click', onDocBubbleClick, false);
      try {
        const blockedInput = document.body.querySelector('[data-testid="global-settings-comment-input"] input[type="checkbox"]');
        await act(async () => {
          dispatchClick(blockedInput);
        });
      } finally {
        document.removeEventListener('click', onDocBubbleClick, false);
      }
      assert.equal(docBubbleSawClick, false, '复现前提：Portal 外层 stopPropagation 会截断 click 向 document 冒泡');
      await act(async () => {
        root.unmount();
      });
    } finally {
      globalThis.fetch = prevFetch;
      for (const key of keys) {
        if (prevDescriptors[key]) Object.defineProperty(globalThis, key, prevDescriptors[key]);
        else delete globalThis[key];
      }
    }
  });
});
