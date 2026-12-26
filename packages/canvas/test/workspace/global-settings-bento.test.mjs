import assert from 'node:assert/strict';
import test, { describe } from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import { summarizeLocalVoiceRuntime } from '../../src/workspace/global-settings-runtime.mjs';

describe('全局设置三卡 Bento 栈与本地语音运行状态摘要', () => {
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

  test('[业务] GlobalSettingsMenu / SETTINGS_CATEGORIES：分类结构清晰且保留自定义扩展项', async () => {
    const mod = await loadBundledModule(`${canvasRoot}/src/workspace/global-settings-menu.jsx`, {
      shimReactDom: true,
      jsx: 'automatic',
    });

    assert.deepEqual(
      mod.SETTINGS_CATEGORIES.map(item => item.id),
      ['general', 'ai-voice'],
    );

    let sections = [];
    function Probe() {
      sections = mod.useGlobalSettingsSections({ serverMode: 'local' });
      return null;
    }
    renderToStaticMarkup(React.createElement(Probe));
    assert.ok(sections.some(s => s.id === 'theme' && s.categoryId === 'general'));
    assert.ok(sections.some(s => s.id === 'font-size' && s.categoryId === 'general'));
    assert.ok(sections.some(s => s.id === 'canvas-bg' && s.categoryId === 'general'));
    assert.ok(sections.some(s => s.id === 'hide-device-notch' && s.categoryId === 'general'));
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

    const customHtml = renderToStaticMarkup(React.createElement(mod.GlobalSettingsMenu, {
      profile: { name: '阿杰', avatar: { kind: 'preset', id: 'p1' } },
      serverMode: 'public-review',
      appVersion: '0.15.0',
      sections: [{ id: 'custom-ext', label: '扩展项', content: React.createElement('span', null, '自定义') }],
    }));
    assert.match(customHtml, /global-settings-drawer/);
    assert.match(customHtml, /data-state="closing"/);
  });
});
