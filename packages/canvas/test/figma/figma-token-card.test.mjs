import test from 'node:test';
import assert from 'node:assert/strict';
import { loadBundledModule } from '../helpers/esbuild-test-helper.mjs';

test('formatFigmaConnectedSummary formats handle and env suffix without status dot chrome', async () => {
  const { formatFigmaConnectedSummary } = await loadBundledModule(
    'src/figma/figma-token-card.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );
  assert.equal(formatFigmaConnectedSummary(null), '');
  assert.equal(formatFigmaConnectedSummary({ configured: false }), '');
  assert.equal(
    formatFigmaConnectedSummary({ configured: true, account: { handle: 'jee.zhou' }, source: 'file' }),
    '已连接 · jee.zhou',
  );
  assert.equal(
    formatFigmaConnectedSummary({ configured: true, account: { handle: 'jee.zhou' }, source: 'env' }),
    '已连接 · jee.zhou（环境变量）',
  );
  assert.equal(
    formatFigmaConnectedSummary({ configured: true, source: 'file' }),
    '已连接 Figma',
  );
});

test('shouldAutoSubmitFigmaToken only triggers for plausible complete figd_ tokens', async () => {
  const { shouldAutoSubmitFigmaToken } = await loadBundledModule(
    'src/figma/figma-token-card.jsx',
    { shimReactDom: true, jsx: 'automatic' },
  );
  assert.equal(shouldAutoSubmitFigmaToken(''), false);
  assert.equal(shouldAutoSubmitFigmaToken('figd_short'), false);
  assert.equal(shouldAutoSubmitFigmaToken('not_a_figma_token_1234567890'), false);
  assert.equal(shouldAutoSubmitFigmaToken('figd_1234567890abcdef1234'), true);
  assert.equal(shouldAutoSubmitFigmaToken('  figd_AbCdEf_12345678-901234  '), true);
});
