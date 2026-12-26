import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { canvasRoot, loadBundledModule } from '../helpers/esbuild-test-helper.mjs';
import {
  createPreferencesStore,
  hasPersonalVoiceApiConfig,
  normalizeVoiceApiConfig,
} from '../../src/workspace/preferences.mjs';
import {
  buildVoiceSummarizeHeaders,
  describeVoiceRuntimeSource,
  resolveVoiceAvailability,
  shouldTranscodeVoiceToWav,
} from '../../src/review/voice-comment-model.mjs';

function createMockBrowser(initial = {}) {
  const map = new Map(Object.entries(initial));
  return {
    localStorage: {
      getItem: key => (map.has(key) ? map.get(key) : null),
      setItem: (key, value) => map.set(key, String(value)),
      removeItem: key => map.delete(key),
    },
    document: {
      documentElement: { dataset: {} },
    },
    _map: map,
  };
}

test('[持久化] preferences：评论默认输入与个人语音 API 配置持久化 → 读写与清空行为一致', () => {
  const browser = createMockBrowser();
  const store = createPreferencesStore(browser);

  assert.equal(store.getSnapshot().commentDefaultInput, 'text');
  assert.deepEqual(store.getSnapshot().voiceApiConfig, { apiBaseUrl: '', apiKey: '', model: '' });

  store.setCommentDefaultInput('voice');
  assert.equal(store.getSnapshot().commentDefaultInput, 'voice');
  assert.equal(browser._map.get('miyoo-comment-default-input'), 'voice');

  // 非法值被忽略
  store.setCommentDefaultInput('invalid');
  assert.equal(store.getSnapshot().commentDefaultInput, 'voice');

  store.setVoiceApiConfig({
    apiBaseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-local-only',
    model: 'gpt-4o-audio-preview',
  });
  assert.equal(hasPersonalVoiceApiConfig(store.getSnapshot().voiceApiConfig), true);

  // 新实例从 localStorage 完整恢复
  const restored = createPreferencesStore(browser);
  assert.equal(restored.getSnapshot().commentDefaultInput, 'voice');
  assert.deepEqual(restored.getSnapshot().voiceApiConfig, {
    apiBaseUrl: 'https://api.example.com/v1',
    apiKey: 'sk-test-local-only',
    model: 'gpt-4o-audio-preview',
  });

  // 全部留空时移除本地存储键，自动沿用服务端默认
  restored.setVoiceApiConfig({ apiBaseUrl: '', apiKey: '', model: '' });
  assert.equal(browser._map.has('miyoo-voice-api-config'), false);
  assert.equal(hasPersonalVoiceApiConfig(restored.getSnapshot().voiceApiConfig), false);
  assert.equal(hasPersonalVoiceApiConfig(normalizeVoiceApiConfig({ apiBaseUrl: 'http://127.0.0.1:11434/v1' })), true);
});

test('[鉴权] voice-comment-model：公网评审台隐藏未配语音且物理禁止透传个人 API 头 → 隔离彻底', () => {
  const fakeDoc = {
    querySelector: () => ({ getAttribute: () => 'a'.repeat(64) }),
  };
  const personalConfig = {
    apiBaseUrl: 'https://personal.example.com/v1',
    apiKey: 'personal-secret-key',
    model: 'custom-model',
  };

  // 公网未配服务端语音：直接隐藏入口、不可录音
  const pubDisabled = resolveVoiceAvailability({
    serverMode: 'public-review',
    voiceSummarizeEnabled: false,
    voiceApiConfig: personalConfig,
    recordingSupported: true,
  });
  assert.equal(pubDisabled.visible, false);
  assert.equal(pubDisabled.canRecord, false);

  // 公网已配服务端语音：可见可录，但绝不透传个人 API 头
  const pubEnabled = resolveVoiceAvailability({
    serverMode: 'public-review',
    voiceSummarizeEnabled: true,
    voiceApiConfig: personalConfig,
    recordingSupported: true,
  });
  assert.equal(pubEnabled.visible, true);
  assert.equal(pubEnabled.canRecord, true);

  const pubHeaders = buildVoiceSummarizeHeaders({
    serverMode: 'public-review',
    voiceApiConfig: personalConfig,
    audioMime: 'audio/webm',
    doc: fakeDoc,
  });
  assert.equal(pubHeaders['X-Miyoo-Page-Token'], 'a'.repeat(64));
  assert.equal(pubHeaders['X-Miyoo-Voice-Api-Base-Url'], undefined);
  assert.equal(pubHeaders['X-Miyoo-Voice-Api-Key'], undefined);
  assert.equal(pubHeaders['X-Miyoo-Voice-Model'], undefined);

  // 本机模式：允许透传个人 API 头
  const localHeaders = buildVoiceSummarizeHeaders({
    serverMode: 'local',
    voiceApiConfig: personalConfig,
    audioMime: 'audio/webm',
    doc: fakeDoc,
  });
  assert.equal(localHeaders['X-Miyoo-Page-Token'], 'a'.repeat(64));
  assert.equal(localHeaders['X-Miyoo-Voice-Api-Base-Url'], 'https://personal.example.com/v1');
  assert.equal(localHeaders['X-Miyoo-Voice-Api-Key'], 'personal-secret-key');
  assert.equal(localHeaders['X-Miyoo-Voice-Model'], 'custom-model');

  // 浏览器不支持录音时降级提示
  const unsupported = resolveVoiceAvailability({
    serverMode: 'local',
    voiceSummarizeEnabled: true,
    recordingSupported: false,
  });
  assert.equal(unsupported.canRecord, false);
  assert.equal(unsupported.mode, 'unavailable');
  assert.ok(unsupported.unavailableReason.includes('不支持'));
});

test('[业务] voice-comment-model：模式区分、来源文案 5 态与 OpenAI WAV 重采样判定 → 行为一致（#186）', () => {
  // 1. resolveVoiceAvailability：ai-summarize / browser-dictation / unavailable（公网禁降级）
  const aiMode = resolveVoiceAvailability({
    serverMode: 'local',
    voiceSummarizeEnabled: true,
    recordingSupported: true,
    browserDictationSupported: true,
  });
  assert.equal(aiMode.mode, 'ai-summarize');
  assert.equal(aiMode.canRecord, true);

  const dictationMode = resolveVoiceAvailability({
    serverMode: 'local',
    voiceSummarizeEnabled: false,
    recordingSupported: false,
    browserDictationSupported: true,
  });
  assert.equal(dictationMode.mode, 'browser-dictation');
  assert.equal(dictationMode.canRecord, true);

  const pubNoFallback = resolveVoiceAvailability({
    serverMode: 'public-review',
    voiceSummarizeEnabled: false,
    recordingSupported: true,
    browserDictationSupported: true,
  });
  assert.equal(pubNoFallback.visible, false);
  assert.equal(pubNoFallback.canRecord, false);
  assert.equal(pubNoFallback.mode, 'unavailable');

  // 2. describeVoiceRuntimeSource 5 种状态文案
  assert.equal(
    describeVoiceRuntimeSource({ voiceApiConfig: { apiKey: 'sk-personal' }, voiceSummarizeSource: 'env-gemini' }),
    '当前使用：个人语音 API',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'env-gemini' }),
    '当前使用：本机通用 API（已自动连接）',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'env-openai' }),
    '当前使用：本机通用 API（已自动连接）',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'local-config' }),
    '当前使用：本机配置文件语音服务',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'none', browserDictationSupported: true }),
    '当前使用：浏览器原生听写（仅转文字，配置 API 可开启 AI 提炼）',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'none', browserDictationSupported: false }),
    '未配置语音服务（填入下方 API 即可启用）',
  );

  // 2.1 STT 组合链路文案（#189）
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'env-gemini', voiceSttSource: 'local-whisper' }),
    '当前使用：本地离线转写 + 本机通用 API 提炼',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'env-openai', voiceSttSource: 'env-stt' }),
    '当前使用：Whisper 转写 + 通用 API 提炼',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'env-voice', voiceSttSource: 'local-config-stt' }),
    '当前使用：Whisper 转写 + 通用 API 提炼',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceApiConfig: { apiKey: 'sk-personal' }, voiceSummarizeSource: 'none', voiceSttSource: 'local-whisper' }),
    '当前使用：本地离线转写 + 个人语音 API 提炼',
  );
  assert.equal(
    describeVoiceRuntimeSource({ voiceSummarizeSource: 'local-config', voiceSttSource: 'env-stt' }),
    '当前使用：Whisper 转写 + 本机配置文件提炼',
  );

  // 3. 服务端 voiceSummarizeProtocol === 'openai' 且未填自定义 apiBaseUrl 时自动走 WAV 重采样
  assert.equal(shouldTranscodeVoiceToWav({
    serverMode: 'local',
    voiceApiConfig: { apiBaseUrl: '', apiKey: '', model: '' },
    voiceSummarizeProtocol: 'openai',
    baseMime: 'audio/webm',
  }), true);
  assert.equal(shouldTranscodeVoiceToWav({
    serverMode: 'local',
    voiceApiConfig: { apiBaseUrl: '', apiKey: '', model: '' },
    voiceSummarizeProtocol: 'gemini',
    baseMime: 'audio/webm',
  }), false);
});

test('[业务] global-settings-menu：个人语音 API 折叠区无个人配置时默认收起', async () => {
  const mod = await loadBundledModule(
    `${canvasRoot}/src/workspace/global-settings-menu.jsx`,
    { shimReactDom: true },
  );
  let sections = [];
  function Probe() {
    sections = mod.useGlobalSettingsSections({ serverMode: 'local' });
    return null;
  }
  renderToStaticMarkup(React.createElement(Probe));
  const voiceApiSection = sections.find(section => section.id === 'voice-api-config');
  assert.ok(voiceApiSection, '应包含个人语音 API 设置区');
  assert.equal(voiceApiSection.content.props['data-testid'], 'global-settings-voice-api');
  assert.equal(voiceApiSection.content.props.defaultIsOpen, false);
});

test('[持久化] preferences：语音停顿自动顺句与发送前自动结构化默认开启并支持持久化', () => {
  const browser = createMockBrowser();
  const store = createPreferencesStore(browser);
  assert.equal(store.getSnapshot().voiceAutoPolish, true);
  assert.equal(store.getSnapshot().voiceAutoStructure, true);

  store.setVoiceAutoPolish(false);
  assert.equal(store.getSnapshot().voiceAutoPolish, false);
  assert.equal(browser._map.get('miyoo-voice-auto-polish'), 'false');

  store.setVoiceAutoStructure(false);
  assert.equal(store.getSnapshot().voiceAutoStructure, false);
  assert.equal(browser._map.get('miyoo-voice-auto-structure'), 'false');

  const reloaded = createPreferencesStore(browser);
  assert.equal(reloaded.getSnapshot().voiceAutoPolish, false);
  assert.equal(reloaded.getSnapshot().voiceAutoStructure, false);
});

