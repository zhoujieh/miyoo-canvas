import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
const foundation = /(?:\bfrom\s*|\bimport\s*(?:\(\s*)?|\brequire\s*\(\s*)['"](?:@astryxdesign\/[^'"]+|lucide(?:-react)?|morphicons)(?:\/[^'"]*)?['"]/;
const appearance = /(?:^|;)\s*((?:border-[\w-]*radius|box-shadow))\s*:/;
const motionDeclaration = /(?:^|[;{])\s*(transition(?:-[\w-]+)?)\s*:/g;
const keyframes = /@(?:-\w+-)?keyframes\b/;
const paint = /#(?:[0-9a-f]{3,8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\((?!\s*(?:from\s+)?var\()|\b(?:white|black|red|green|blue|gray|grey|silver|purple|orange|yellow|rebeccapurple)\b/i;
const originalSelectors = [
  { selector: /^\.flow-link/, reason: '连线及标签保留原样度登记' },
  { selector: /^\.(?:board-(?:heading|surface)|device-)/, reason: '画板设备、内容和标题带保留原有形状' },
  { selector: /^\.canvas-screen-pin/, reason: '标注钉保留原有外形' },
];

export async function uiBoundaryViolations(root = sourceRoot) {
  const errors = [];
  const entries = await readdir(root, { recursive: true, withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const file = path.join(entry.parentPath, entry.name);
    const relative = path.relative(root, file).replaceAll('\\', '/');
    if (relative.startsWith('ui/')) continue;
    const source = await readFile(file, 'utf8');
    if (/\.[cm]?[jt]sx?$/.test(relative) && foundation.test(source)) errors.push(relative + ' 直接引入基础组件或图标库');
    if (!relative.endsWith('.css') || relative === 'tokens.css' || relative === 'flow/flow-links.css') continue;
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, property] of css.matchAll(motionDeclaration)) errors.push(relative + ' 使用 ' + property);
    if (keyframes.test(css)) errors.push(relative + ' 使用 @keyframes');
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const parts = selector.trim().split(/,(?![^()]*\))/);
      const original = parts.every(part => originalSelectors.some(item => item.selector.test(part.trim())));
      if (original) continue;
      if (appearance.test(body)) errors.push(relative + ' ' + selector.trim() + ' 使用 ' + body.match(appearance)[1]);
      if (body.split(';').some(declaration => paint.test(declaration.split(':').slice(1).join(':')))) {
        errors.push(relative + ' ' + selector.trim() + ' 使用颜色字面量');
      }
    }
  }
  return errors.sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const errors = await uiBoundaryViolations(process.argv[2]);
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('实测 组件与样式静态边界检查通过');
  }
}
