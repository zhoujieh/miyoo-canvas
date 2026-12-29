import assert from 'node:assert/strict';
import test from 'node:test';
import {
  compileSafeAreaAdaptCss,
  validate,
  validateSafeAreaAdapt,
} from '../src/index.mjs';

test('[业务] safeAreaAdapt：rules 全部 5 种 mode 与 base 叠加编译正确', () => {
  const input = {
    rules: [
      { selector: '.nav-bar', edge: 'top', mode: 'padding' },
      { selector: '.nav-bar-base', edge: 'top', mode: 'padding', base: 12 },
      { selector: '.card', edge: 'bottom', mode: 'margin', base: 8 },
      { selector: '.fab', edge: 'bottom', mode: 'offset', base: 16 },
      { selector: '.header-top', edge: 'top', mode: 'translate' },
      { selector: '.footer-bottom', edge: 'bottom', mode: 'translate' },
      { selector: '.drawer-left', edge: 'left', mode: 'translate' },
      { selector: '.drawer-right', edge: 'right', mode: 'translate' },
      { selector: '.top-bar', edge: 'top', mode: 'height-add', base: 44 },
      { selector: '.side-bar', edge: 'left', mode: 'height-add' },
    ],
    css: '.extra { padding-top: var(--miyoo-safe-top, 0px) !important; }',
  };
  const checked = validateSafeAreaAdapt(input, '/context/safeAreaAdapt');
  assert.equal(checked.ok, true);

  const css = compileSafeAreaAdaptCss(input);
  assert.match(css, /\.nav-bar\{padding-top: var\(--miyoo-safe-top, 0px\) !important;\}/);
  assert.match(css, /\.nav-bar-base\{padding-top: calc\(12px \+ var\(--miyoo-safe-top, 0px\)\) !important;\}/);
  assert.match(css, /\.card\{margin-bottom: calc\(8px \+ var\(--miyoo-safe-bottom, 0px\)\) !important;\}/);
  assert.match(css, /\.fab\{bottom: calc\(16px \+ var\(--miyoo-safe-bottom, 0px\)\) !important;\}/);
  assert.match(css, /\.header-top\{transform: translateY\(var\(--miyoo-safe-top, 0px\)\) !important;\}/);
  assert.match(css, /\.footer-bottom\{transform: translateY\(calc\(-1 \* var\(--miyoo-safe-bottom, 0px\)\)\) !important;\}/);
  assert.match(css, /\.drawer-left\{transform: translateX\(var\(--miyoo-safe-left, 0px\)\) !important;\}/);
  assert.match(css, /\.drawer-right\{transform: translateX\(calc\(-1 \* var\(--miyoo-safe-right, 0px\)\)\) !important;\}/);
  assert.match(css, /\.top-bar\{height: calc\(44px \+ var\(--miyoo-safe-top, 0px\)\) !important;\}/);
  assert.match(css, /\.side-bar\{width: calc\(0px \+ var\(--miyoo-safe-left, 0px\)\) !important;\}/);
  assert.match(css, /\.extra \{ padding-top: var\(--miyoo-safe-top, 0px\) !important; \}/);
});

test('[安全] safeAreaAdapt：反向拦截危险 CSS 与非法结构', async () => {
  const dangerousCssCases = [
    '.a { background: url(https://evil.example/x.png); }',
    '.a { background: URL("data:image/svg+xml,1"); }',
    '@import url("https://evil.example/a.css");',
    '@charset "utf-8"; .a { color: red; }',
    '@namespace svg "http://www.w3.org/2000/svg";',
    '@font-face { font-family: X; }',
    '.a { background-image: image-set("a.png" 1x); }',
    '.a { width: expression(alert(1)); }',
    '.a { behavior: url(x.htc); }',
    '.a { -moz-binding: none; }',
    '.a { background: javascript:alert(1); }',
    '.a { background: vbscript:msgbox(1); }',
    '.a { background: data:text/plain,abc; }',
    '.a { color: red; }</style><script>alert(1)</script>',
    '.a { color: red; } <!--',
    '.a { color: red; } -->',
    '.a { color: red;\0 }',
    '.a { content: "\\75rl(x)"; }',
    '.a { padding-top: var(--miyoo-safe-top, 0px);',
    '.a { padding-top: 0px; }}',
    '.a { content: "unclosed; }',
    '/* unclosed comment .a { color: red; }',
  ];
  for (const css of dangerousCssCases) {
    const res = validateSafeAreaAdapt({ css }, '/context/safeAreaAdapt');
    assert.equal(res.ok, false, `应拒绝危险 css: ${css}`);
    assert.equal(compileSafeAreaAdaptCss({ css }), '');
  }

  const badRuleCases = [
    {},
    null,
    [],
    { unknown: true },
    { rules: [] },
    { rules: Array.from({ length: 17 }, () => ({ selector: '.a', edge: 'top', mode: 'padding' })) },
    { rules: [{ selector: '', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '   ', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a'.repeat(130), edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a{color:red}', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a;color:red', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a</style>', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a\nb', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a\\b', edge: 'top', mode: 'padding' }] },
    { rules: [{ selector: '.a', edge: 'center', mode: 'padding' }] },
    { rules: [{ selector: '.a', edge: 'top', mode: 'skew' }] },
    { rules: [{ selector: '.a', edge: 'top', mode: 'padding', base: -1 }] },
    { rules: [{ selector: '.a', edge: 'top', mode: 'padding', base: 2001 }] },
    { rules: [{ selector: '.a', edge: 'top', mode: 'padding', base: Number.NaN }] },
    { rules: [{ selector: '.a', edge: 'top', mode: 'padding', extra: 1 }] },
    { css: '   ' },
    { css: '.a{top:0}' + '/*x*/'.repeat(820) },
  ];
  for (const payload of badRuleCases) {
    const res = validateSafeAreaAdapt(payload, '/context/safeAreaAdapt');
    assert.equal(res.ok, false, `应拒绝非法配置: ${JSON.stringify(payload)}`);
    assert.equal(compileSafeAreaAdaptCss(payload), '');
  }

  // 验证 canvas schema 校验入口联动拦截
  const doc = {
    canvas: {
      schema: 'miyoo/0',
      scenes: [{
        id: 's1',
        source: { kind: 'placeholder' },
        context: {
          safeAreaMode: 'cover',
          safeAreaAdapt: { css: '@import "bad.css";' },
        },
      }],
    },
  };
  const issues = await validate(doc);
  assert.ok(issues.some(issue => issue.level === 'error' && issue.path.includes('/safeAreaAdapt/css')));
});
