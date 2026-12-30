import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  COMPONENT_LIBRARY_FILENAME,
  COMPONENT_LIBRARY_LOCAL_FILENAME,
  COMPONENT_LIBRARY_SCHEMA_VERSION,
  collectAllowedFrameOrigins,
  formatComponentAgentPrompt,
  isPrivateOrLoopbackHost,
  mergeComponentLibrary,
  normalizeComponentLibrary,
  projectPublicComponentLibrary,
  sanitizePreviewImageUrl,
  sanitizeSafeUrl,
  validateComponentLibrary,
} from '../src/component-library.mjs';

const FIXED_NOW = () => '2026-12-28T10:00:00.000Z';
const HOST_PATH = '/' + 'Us' + 'ers' + '/alice/work/design-kit';

test('component-library schema: 常量、URL 安全校验与私网主机识别', () => {
  assert.equal(COMPONENT_LIBRARY_SCHEMA_VERSION, 1);
  assert.equal(COMPONENT_LIBRARY_FILENAME, 'component-library.json');
  assert.equal(COMPONENT_LIBRARY_LOCAL_FILENAME, 'component-library.local.json');

  assert.equal(sanitizeSafeUrl('https://docs.example.com/button'), 'https://docs.example.com/button');
  assert.equal(sanitizeSafeUrl('http://localhost:6006/story'), 'http://localhost:6006/story');
  assert.equal(sanitizeSafeUrl('javascript:alert(1)'), null);
  assert.equal(sanitizeSafeUrl('data:text/html,<script>1</script>'), null);
  assert.equal(sanitizeSafeUrl('file:///etc/passwd'), null);
  assert.equal(sanitizeSafeUrl('https://user:pass@example.com/a'), null);

  assert.equal(sanitizePreviewImageUrl('./assets/components/btn.png'), './assets/components/btn.png');
  assert.equal(sanitizePreviewImageUrl('assets/components/btn.webp'), 'assets/components/btn.webp');
  assert.equal(sanitizePreviewImageUrl('./assets/../secret.png'), null);
  assert.equal(sanitizePreviewImageUrl('blob:https://example.com/123'), null);
  assert.equal(sanitizePreviewImageUrl('data:image/png;base64,aaa'), null);
  assert.equal(sanitizePreviewImageUrl('javascript:void(0)'), null);

  for (const host of ['localhost', 'app.localhost', '127.0.0.1', '::1', '10.1.2.3', '172.16.0.1', '192.168.1.9', 'storybook.local', 'intranet', '169.254.1.1']) {
    assert.equal(isPrivateOrLoopbackHost(host), true, `${host} 应识别为私网或 loopback`);
  }
  assert.equal(isPrivateOrLoopbackHost('ui.example.com'), false);
  assert.equal(isPrivateOrLoopbackHost('8.8.8.8'), false);
});

test('component-library schema: 剥离/拦截 repoPath 与宿主机绝对路径', () => {
  const strictRes = validateComponentLibrary({
    source: { name: 'Kuikly UI', version: '2.4.0', standard: 'kuikly', repoPath: HOST_PATH },
    categories: [{ id: 'base', label: '基础' }],
    components: [{ id: 'btn', name: 'KButton', category: 'base', summary: '主按钮', sourceFile: HOST_PATH + '/btn.kt' }],
  }, { now: FIXED_NOW });
  assert.equal(strictRes.ok, false);
  assert.ok(strictRes.errors.some(e => e.includes('repoPath')));
  assert.ok(strictRes.errors.some(e => e.includes('sourceFile')));

  const looseDoc = normalizeComponentLibrary({
    source: { name: 'Kuikly UI', version: '2.4.0', standard: 'kuikly', repoPath: HOST_PATH, manifestPath: 'manifest.json' },
    categories: [{ id: 'base', label: '基础' }],
    components: [{ id: 'btn', name: 'KButton', category: 'base', summary: '主按钮', sourceFile: HOST_PATH + '/btn.kt', docFile: 'docs/button.md' }],
  }, { now: FIXED_NOW, strict: false });
  assert.equal('repoPath' in looseDoc.source, false);
  assert.equal(looseDoc.source.manifestPath, 'manifest.json');
  assert.equal(looseDoc.components[0].sourceFile, undefined);
  assert.equal(looseDoc.components[0].docFile, 'docs/button.md');
});

test('component-library schema: mergeComponentLibrary 增量合并与 removeComponentIds', () => {
  const base = validateComponentLibrary({
    source: { name: 'Base Kit', version: '1.0.0', standard: 'v2' },
    categories: [{ id: 'form', label: '表单' }],
    components: [
      { id: 'btn', name: 'Button', category: 'form', summary: '按钮', whenToUse: ['提交'], whenNotToUse: ['导航'] },
      { id: 'old-btn', name: 'LegacyButton', category: 'form', summary: '老按钮' },
    ],
  }, { now: FIXED_NOW }).data;

  const merged = mergeComponentLibrary(base, {
    source: { version: '1.1.0' },
    categories: [{ id: 'feedback', label: '反馈' }],
    components: [
      { id: 'btn', summary: '统一主次按钮', previewUrl: 'https://ui.example.com/btn' },
      { id: 'toast', name: 'Toast', category: 'feedback', summary: '轻量提示' },
    ],
  }, {
    now: () => '2026-12-28T11:00:00.000Z',
    removeComponentIds: ['old-btn'],
  });

  assert.equal(merged.source.name, 'Base Kit');
  assert.equal(merged.source.version, '1.1.0');
  assert.equal(merged.categories.length, 2);
  assert.deepEqual(merged.components.map(c => c.id), ['btn', 'toast']);
  assert.equal(merged.components[0].summary, '统一主次按钮');
  assert.equal(merged.components[0].previewUrl, 'https://ui.example.com/btn');
  assert.deepEqual(merged.components[0].whenToUse, ['提交']);
});

test('component-library schema: projectPublicComponentLibrary 白名单投影与 CSP origins', () => {
  const doc = {
    source: {
      name: 'Wego UI',
      version: '3.0.0',
      standard: 'latest',
      repoPath: HOST_PATH,
      manifestPath: 'packages/ui/manifest.json',
      previewBaseUrl: 'http://localhost:6006',
      docsUrl: 'https://docs.example.com/ui',
      updatedAt: FIXED_NOW(),
    },
    categories: [{ id: 'layout', label: '布局', order: 1 }],
    components: [{
      id: 'card',
      name: 'WCard',
      zhName: '卡片',
      category: 'layout',
      summary: '通用内容卡片',
      whenToUse: ['信息分组'],
      whenNotToUse: ['全屏容器'],
      sourceFile: 'packages/ui/src/card.tsx',
      docFile: 'docs/card.md',
      previewUrl: 'https://192.168.10.5:8443/card',
      previewDemos: [
        { label: '内网态', url: 'https://192.168.10.5:8443/card-lan' },
        { label: 'HTTP态', url: 'http://demo.example.com/card-http' },
        { label: '公网态', url: 'https://demo.example.com/card-pub' },
        { label: '重复公网', url: 'https://demo.example.com/card-pub' },
      ],
      docUrl: 'https://docs.example.com/card',
      previewImages: [
        { url: './assets/components/card.png', label: '默认态' },
        { url: 'http://127.0.0.1:9000/local.png', label: '本地图' },
        { url: 'https://cdn.example.com/card.webp', label: '公网图' },
      ],
    }],
  };

  const pub = projectPublicComponentLibrary(doc);
  assert.equal('repoPath' in pub.source, false);
  assert.equal('manifestPath' in pub.source, false);
  assert.equal('previewBaseUrl' in pub.source, false);
  assert.equal(pub.source.docsUrl, 'https://docs.example.com/ui');

  const comp = pub.components[0];
  assert.equal('sourceFile' in comp, false);
  assert.equal('docFile' in comp, false);
  assert.equal('previewUrl' in comp, false);
  assert.deepEqual(comp.previewDemos, [{ url: 'https://demo.example.com/card-pub', label: '公网态' }]);
  assert.equal(comp.docUrl, 'https://docs.example.com/card');
  assert.deepEqual(comp.previewImages.map(i => i.url), ['./assets/components/card.png', 'https://cdn.example.com/card.webp']);

  const localOrigins = collectAllowedFrameOrigins(doc, { isPublicReview: false, localPreviewBaseUrl: 'http://127.0.0.1:6007' });
  assert.deepEqual(localOrigins.sort(), ['http://127.0.0.1:6007', 'http://demo.example.com:80', 'http://localhost:6006', 'https://192.168.10.5:8443', 'https://demo.example.com:443']);
  assert.deepEqual(collectAllowedFrameOrigins(doc, { isPublicReview: true }), ['https://demo.example.com:443']);
});

test('component-library schema: previewDemos 校验、去重与上限截断', () => {
  const bad = validateComponentLibrary({
    source: { name: 'Demo Kit', version: '1.0.0', standard: 'v1' },
    categories: [{ id: 'base', label: '基础' }],
    components: [{
      id: 'sheet',
      name: 'ActionSheet',
      category: 'base',
      summary: '底部操作面板',
      previewDemos: [{ label: '非法协议', url: 'javascript:alert(1)' }],
    }],
  }, { now: FIXED_NOW });
  assert.equal(bad.ok, false);
  assert.ok(bad.errors.some(e => e.includes('previewDemos[0].url')));

  const manyDemos = Array.from({ length: 15 }, (_, idx) => ({ label: `D${idx + 1}`, url: `https://demo.example.com/${idx + 1}` }));
  const valid = validateComponentLibrary({
    source: { name: 'Demo Kit', version: '1.0.0', standard: 'v1' },
    categories: [{ id: 'base', label: '基础' }],
    components: [{
      id: 'sheet',
      name: 'ActionSheet',
      category: 'base',
      summary: '底部操作面板',
      previewDemos: [{ label: '重复1', url: 'https://demo.example.com/1' }, ...manyDemos],
    }],
  }, { now: FIXED_NOW });
  assert.equal(valid.ok, true);
  assert.equal(valid.data.components[0].previewDemos.length, 11);
  assert.equal(valid.data.components[0].previewDemos[0].label, '重复1');
});

test('component-library schema: formatComponentAgentPrompt 三态输出', () => {
  const source = { name: 'Wego UI', version: '3.1.0', standard: 'kuikly' };
  const comp = {
    id: 'btn',
    name: 'WButton',
    zhName: '主按钮',
    summary: '关键操作按钮',
    sourceFile: 'src/WButton.kt',
    docFile: 'docs/WButton.md',
    whenToUse: ['主流程提交'],
    whenNotToUse: ['纯文字跳转'],
    usageNotes: '替换旧 LegacyBtn 并统一主色调',
    rules: [{ id: 'r1', severity: 'error', summary: '单页主按钮不超过 1 个' }],
  };

  const summaryText = formatComponentAgentPrompt(comp, source, { mode: 'summary' });
  assert.ok(summaryText.includes('主按钮（WButton）'));
  assert.ok(summaryText.includes('Wego UI · v3.1.0 · kuikly'));
  assert.ok(summaryText.includes('源码: src/WButton.kt'));

  const selectText = formatComponentAgentPrompt(comp, source, { mode: 'select', activeScene: '订单详情' });
  assert.ok(selectText.includes('订单详情'));
  assert.ok(selectText.includes('优先选用'));
  assert.ok(selectText.includes('[error] 单页主按钮不超过 1 个'));

  const fixText = formatComponentAgentPrompt(comp, source, { mode: 'fix', activeScene: '结算页' });
  assert.ok(fixText.includes('走查并修正'));
  assert.ok(fixText.includes('改造要点：替换旧 LegacyBtn'));
});

test('component-library schema: source.stage 校验、去重、合并与公网投影透传', () => {
  const valid = validateComponentLibrary({
    source: { name: 'Stage UI', version: '1.0.0', stage: { viewport: 'mobile', themes: ['dark', 'light', 'dark'] } },
    categories: [{ id: 'base', label: '基础' }],
    components: [{ id: 'btn', name: 'Button', category: 'base', summary: '主按钮' }],
  }, { now: FIXED_NOW });
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.data.source.stage, { viewport: 'mobile', themes: ['dark', 'light'] });

  const invalid = validateComponentLibrary({
    source: { name: 'Stage UI', version: '1.0.0', stage: { viewport: 'tablet', themes: ['sepia'] } },
    categories: [],
    components: [],
  }, { now: FIXED_NOW });
  assert.equal(invalid.ok, false);
  assert.ok(invalid.errors.some(e => e.includes('source.stage.viewport')));
  assert.ok(invalid.errors.some(e => e.includes('source.stage.themes')));

  const looseEmpty = normalizeComponentLibrary({
    source: { name: 'Stage UI', version: '1.0.0', stage: { viewport: 'invalid', themes: ['sepia'] } },
    categories: [],
    components: [],
  }, { now: FIXED_NOW, strict: false });
  assert.equal('stage' in looseEmpty.source, false);

  const merged = mergeComponentLibrary(valid.data, {
    source: { stage: { viewport: 'auto' } },
  }, { now: FIXED_NOW });
  assert.deepEqual(merged.source.stage, { viewport: 'auto', themes: ['dark', 'light'] });

  const pub = projectPublicComponentLibrary(valid.data);
  assert.deepEqual(pub.source.stage, { viewport: 'mobile', themes: ['dark', 'light'] });
});
