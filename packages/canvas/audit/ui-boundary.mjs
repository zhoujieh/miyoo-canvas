import { build } from 'esbuild';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';

const sourceRoot = fileURLToPath(new URL('../src/', import.meta.url));
const packageImport = pkg => new RegExp(`^(?:${pkg})(?:/|$)`);

// 仅解析单文件；不追踪依赖、不写产物，也不执行被检查模块。
async function modulePaths(source, relative) {
  const loader = relative.endsWith('tsx') ? 'tsx' : /\.([cm]?ts)$/.test(relative) ? 'ts' : 'jsx';
  const { metafile } = await build({
    stdin: { contents: source, loader, sourcefile: relative },
    bundle: true, external: ['*'], write: false, metafile: true, logLevel: 'silent',
    treeShaking: false, tsconfigRaw: { compilerOptions: { verbatimModuleSyntax: true } },
  });
  const paths = Object.values(metafile.inputs).flatMap(input => input.imports.map(item => item.path));
  // TypeScript 的纯类型声明在生成导入表之前已被擦除。
  if (loader !== 'jsx') {
    const text = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
    for (const [, specifier] of text.matchAll(/\b(?:import|export)\s+type\b[^;'"]*?\bfrom\s*['"]([^'"]+)['"]/g)) {
      paths.push(specifier);
    }
  }
  return paths;
}
const libraryBoundaries = [
  {
    pattern: packageImport('@astryxdesign\\/[^\'"]+'),
    allowed: relative => relative.startsWith('ui/'),
    message: '直接引入基础组件库 @astryxdesign',
  },
  {
    pattern: packageImport('lucide(?:-react)?|morphicons'),
    allowed: relative => relative.startsWith('ui/'),
    message: '直接引入图标库 lucide/morphicons',
  },
  {
    pattern: packageImport('@xyflow\\/react'),
    allowed: relative => relative === 'flow/flow-adapter.jsx' || relative === 'flow/link-anchors.jsx',
    message: '在白名单模块之外直接引入 @xyflow/react',
  },
  {
    pattern: packageImport('@dnd-kit\\/[^\'"]+'),
    allowed: relative => relative === 'workspace/scene-nav.jsx',
    message: '在 workspace/scene-nav.jsx 之外直接引入 @dnd-kit',
  },
  {
    pattern: packageImport('perfect-cursors'),
    allowed: relative => relative === 'agents/agent-cursors.jsx',
    message: '在 agents/agent-cursors.jsx 之外直接引入 perfect-cursors',
  },
];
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
    const source = await readFile(file, 'utf8');
    if (/\.[cm]?[jt]sx?$/.test(relative)) {
      const paths = await modulePaths(source, relative);
      for (const boundary of libraryBoundaries) {
        if (!boundary.allowed(relative) && paths.some(value => boundary.pattern.test(value))) {
          errors.push(relative + ' ' + boundary.message);
        }
      }
    }
    if (relative.endsWith('.css')) {
      const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
      for (const [, specifier] of css.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'"\s)]+)/gi)) {
        for (const boundary of libraryBoundaries) {
          if (!boundary.allowed(relative) && boundary.pattern.test(specifier)) {
            errors.push(relative + ' ' + boundary.message);
          }
        }
      }
    }
    if (relative.startsWith('ui/')) continue;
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
