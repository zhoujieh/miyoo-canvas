import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  blankNonFontCssUrls,
  buildFontSrc,
  cssPlaceholderMarker,
  escapeXmlText,
  fillCssPlaceholder,
  fontMimeFor,
  inlineCssImports,
  isSafeFontDataUrl,
  isSnapshotDirtyReason,
  isSnapshotToken,
  pickFontSource,
  rewriteFontFaces,
  snapshotToken,
  TRANSPARENT_PIXEL,
} from '../src/snapshot-css.mjs';

test('[业务] snapshot-css：生成与校验三类快照占位符 → 格式严格匹配（#210）', () => {
  const nonce = '0123456789abcdef';
  const imgTok = snapshotToken('img', 0, nonce);
  const fontTok = snapshotToken('font', 2, nonce);
  const cssTok = snapshotToken('css', 1, nonce);

  assert.equal(imgTok, 'data:miyoo-snapshot-img-0-0123456789abcdef');
  assert.equal(fontTok, 'data:miyoo-snapshot-font-2-0123456789abcdef');
  assert.equal(cssTok, 'miyoo-snapshot-css-1-0123456789abcdef');

  assert.equal(isSnapshotToken('img', imgTok), true);
  assert.equal(isSnapshotToken('font', fontTok), true);
  assert.equal(isSnapshotToken('css', cssTok), true);
  assert.equal(isSnapshotToken('img', cssTok), false);
  assert.equal(isSnapshotToken('css', 'miyoo-snapshot-css-1-short'), false);
  assert.throws(() => snapshotToken('unknown', 0, nonce));
  assert.throws(() => snapshotToken('img', -1, nonce));

  assert.equal(isSnapshotDirtyReason('safe-area'), true);
  assert.equal(isSnapshotDirtyReason('unknown'), false);
});

test('[业务] snapshot-css：样式表非字体 url 换透明 → 保留字体与安全内联图（#210）', () => {
  const safePng = 'data:image/png;base64,iVBORw0KGgo=';
  const css = `
    @font-face {
      font-family: "iconfont";
      src: url("https://cdn.example.com/icon.woff2?t=1") format("woff2");
    }
    .hero { background-image: url("https://cdn.example.com/banner.jpg"); }
    .inline { background-image: url("${safePng}"); }
    .clip { clip-path: url(#mask-id); }
  `;
  const out = blankNonFontCssUrls(css);
  assert.ok(out.includes('https://cdn.example.com/icon.woff2?t=1'));
  assert.ok(out.includes(safePng));
  assert.ok(out.includes('url(#mask-id)'));
  assert.ok(!out.includes('banner.jpg'));
  assert.ok(out.includes(TRANSPARENT_PIXEL));
});

test('[业务] snapshot-css：递归内联 @import → 限制 2 层并累计未解析数（#210）', async () => {
  const files = new Map([
    ['https://cdn.example.com/a/root.css', '@import "./level1.css" screen;\n.root{background:url(./r.png)}'],
    ['https://cdn.example.com/a/level1.css', '@import "../b/level2.css";\n.l1{background:url(l1.png)}'],
    ['https://cdn.example.com/b/level2.css', '@import "./level3.css";\n.l2{color:red}'],
    ['https://cdn.example.com/b/level3.css', '.l3{color:blue}'],
  ]);

  const res = await inlineCssImports({
    css: files.get('https://cdn.example.com/a/root.css'),
    baseHref: 'https://cdn.example.com/a/root.css',
    fetchCss: url => files.get(url) ?? null,
    maxDepth: 2,
  });

  assert.equal(res.unresolved, 1, '超出 2 层的 level3 @import 应停止递归并计入 unresolved');
  assert.ok(res.css.includes('@media screen{'));
  assert.ok(res.css.includes('https://cdn.example.com/a/r.png'));
  assert.ok(res.css.includes('https://cdn.example.com/a/l1.png'));
  assert.ok(res.css.includes('.l2{color:red}'));
  assert.ok(!res.css.includes('.l3'));
});

test('[业务] snapshot-css：改写 @font-face → 筛除未用字体并保留内联字体（#210）', () => {
  const inlineFont = 'data:font/woff2;base64,d09GMgABAAAAAA==';
  const css = `
    @font-face {
      font-family: "UnusedSans";
      src: url("https://cdn.example.com/unused.woff2") format("woff2");
    }
    @font-face {
      font-family: "IconFont";
      src: local("IconFont"), url("https://cdn.example.com/icon.eot"), url("${inlineFont}") format("woff2");
    }
  `;
  const used = new Set(['iconfont']);
  const rewritten = rewriteFontFaces(css, face => {
    if (!used.has(face.family)) return null;
    const picked = pickFontSource(face.sources);
    assert.ok(picked && isSafeFontDataUrl(picked.url));
    const locals = face.sources.filter(item => item.local).map(item => item.text);
    return [...locals, buildFontSrc(picked.url, picked.format)].join(', ');
  });

  assert.ok(!rewritten.includes('UnusedSans'));
  assert.ok(!rewritten.includes('icon.eot'));
  assert.ok(rewritten.includes('local("IconFont")'));
  assert.ok(rewritten.includes(inlineFont));
  assert.equal(fontMimeFor('https://cdn.example.com/f?v=1', 'application/font-woff2'), 'font/woff2');
  assert.equal(fontMimeFor('https://cdn.example.com/icon.ttf?x=1', ''), 'font/ttf');
});

test('[业务] snapshot-css：回填外部样式占位 → 转义 XML 特殊字符防注入（#210）', () => {
  const token = snapshotToken('css', 0, 'abcdef0123456789');
  const rawCss = '.card > .title::before { content: "<tag>&"; }\u0000';
  const escaped = escapeXmlText(rawCss);
  assert.ok(!escaped.includes('\u0000'));
  assert.ok(escaped.includes('&lt;tag&gt;&amp;'));

  const svgWithComment = `<svg><style data-miyoo-ext-css="${token}">${cssPlaceholderMarker(token)}</style></svg>`;
  const filledA = fillCssPlaceholder(svgWithComment, token, escaped);
  assert.ok(!filledA.includes(cssPlaceholderMarker(token)));
  assert.ok(filledA.includes(`.card &gt; .title::before`));

  const svgEmptyStyle = `<svg><style data-miyoo-ext-css="${token}"></style></svg>`;
  const filledB = fillCssPlaceholder(svgEmptyStyle, token, escaped);
  assert.ok(filledB.includes(`<style data-miyoo-ext-css="${token}">${escaped}</style>`));
});
