import assert from 'node:assert/strict';
import { describe, test } from 'node:test';
import {
  CURATED_VOICE_HOTWORDS,
  VOICE_HOTWORD_LIMITS,
  extractVoiceHotwords,
  formatVoiceHotwordsForPrompt,
  isSensitiveOrPathToken,
  sanitizeHotwordTerm,
} from '../../src/review/voice-hotwords.mjs';

describe('voice-hotwords', () => {
  test('[业务] extractVoiceHotwords：汇总画布上下文并合并精简术语词表 → 返回去重热词数组', () => {
    const words = extractVoiceHotwords({
      sceneTitle: '登录与会话改版',
      visibleBoardTitles: ['首页画板', 'orca 设置'],
      selectedElementText: '调整胶囊按钮的 Padding 和圆角',
      activeBotNames: ['Orca', '设计助手'],
      activeSessionNames: ['会话评审'],
    });

    assert.ok(words.includes('Orca'));
    assert.ok(words.includes('设计助手'));
    assert.ok(words.includes('会话评审'));
    assert.ok(words.includes('登录与会话改版'));
    assert.ok(words.includes('首页画板'));
    assert.ok(words.includes('Padding'));
    // 大小写不敏感去重，保留高优先级 Orca 形态
    assert.equal(words.filter(w => w.toLowerCase() === 'orca').length, 1);
    // 精简词表核心术语存在
    for (const term of ['Hover', 'Tab', 'Bot', 'Margin', 'Flex', 'MiYoo', '画板', '胶囊', '留白', '圆角', '对齐', '会话']) {
      assert.ok(CURATED_VOICE_HOTWORDS.includes(term));
    }
  });

  test('[鉴权] isSensitiveOrPathToken：拦截路径、URL、邮箱、IP 与密钥令牌 → 绝不混入热词表', () => {
    const userHomePrefix = '/' + 'Users';
    const forbidden = [
      `${userHomePrefix}/alice/secret/project`,
      'C:\\Windows\\System32\\cmd.exe',
      '../private/config.json',
      'https://example.com/api?token=abc',
      'file:///etc/passwd',
      'alice@example.com',
      '127.0.0.1:47631',
      'sk-1234567890abcdef',
      'ghp_1234567890abcdef1234',
      'apiKey=mysecretvalue',
      'eyJhbGciOiJIUzI1NiJ9.payload.sig',
      'a1b2c3d4e5f60718293a',
      '13800138000',
    ];

    for (const token of forbidden) {
      assert.equal(isSensitiveOrPathToken(token), true, `应拦截敏感/路径令牌: ${token}`);
      assert.equal(sanitizeHotwordTerm(token), '');
    }

    const extracted = extractVoiceHotwords({
      sceneTitle: `${userHomePrefix}/alice/demo`,
      visibleBoardTitles: ['sk-abcdef1234567890', '商品详情页'],
      selectedText: '调整 https://evil.example/a?x=1，圆角',
      botNames: ['alice@example.com', 'OrcaBot'],
    }, { includeCurated: false });

    assert.ok(extracted.includes('OrcaBot'));
    assert.ok(extracted.includes('商品详情页'));
    assert.ok(extracted.includes('圆角'));
    assert.equal(extracted.some(w => /https|evil|example|alice|sk-|Users|x=1/i.test(w)), false);
  });

  test('[业务] extractVoiceHotwords：超出数量或总字符上限 → 优先保留动态热词并严格截断', () => {
    const dynamic = Array.from({ length: 20 }, (_, idx) => `动态热词${idx + 1}`);
    const byCount = extractVoiceHotwords(
      { visibleBoardTitles: dynamic },
      { maxCount: 5, maxChars: 200 },
    );
    assert.equal(byCount.length, 5);
    assert.deepEqual(byCount, dynamic.slice(0, 5));

    const byChars = extractVoiceHotwords(
      { visibleBoardTitles: ['设置面板', '订单列表页', '用户中心概览', '数据看板标题'] },
      { maxCount: 20, maxChars: 12, includeCurated: false },
    );
    assert.ok(byChars.join('、').length <= 12);
    assert.ok(byChars.includes('设置面板'));

    const formatted = formatVoiceHotwordsForPrompt(
      ['Orca', '/tmp/leak', 'Tab', 'orca', ...CURATED_VOICE_HOTWORDS],
      { maxCount: VOICE_HOTWORD_LIMITS.maxCount, maxChars: VOICE_HOTWORD_LIMITS.maxChars },
    );
    assert.ok(formatted.includes('Orca'));
    assert.ok(!formatted.includes('/tmp/leak'));
    assert.ok([...formatted].length <= VOICE_HOTWORD_LIMITS.maxChars);
  });

  test('[业务] sanitizeHotwordTerm：拒绝纯数字、单字符与控制字符噪音 → 返回空串或清洗结果', () => {
    assert.equal(sanitizeHotwordTerm(''), '');
    assert.equal(sanitizeHotwordTerm('  A  '), '');
    assert.equal(sanitizeHotwordTerm('12345'), '');
    assert.equal(sanitizeHotwordTerm('***'), '');
    assert.equal(sanitizeHotwordTerm('  “圆角”\u200b  '), '圆角');
    assert.equal(sanitizeHotwordTerm('Hover'), 'Hover');
  });
});
