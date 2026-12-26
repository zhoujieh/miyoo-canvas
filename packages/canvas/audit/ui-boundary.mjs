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
const motionAllowlist = new Set([
  'agents/agent-cursors.jsx',
  'agents/effort-elastic-slider.jsx',
  'canvas/canvas-toolbar.jsx',
]);
const inlineStyleAllowlist = new Map([
  ['board/device-frame.jsx', new Set(['borderRadius'])],
]);
const libraryBoundaries = [
  {
    pattern: packageImport('@astryxdesign\\/[^\'"]+'),
    allowed: relative => relative.startsWith('ui/'),
    message: '直接引入基础组件库 @astryxdesign',
  },
  {
    pattern: packageImport('@zhoujieh\\/miyoo-design'),
    allowed: relative => relative.startsWith('ui/'),
    message: '直接引入设计系统扩展包 @zhoujieh/miyoo-design',
  },
  {
    pattern: packageImport('lucide(?:-react)?|morphicons'),
    allowed: relative => relative.startsWith('ui/'),
    message: '直接引入图标库 lucide/morphicons',
  },
  {
    pattern: packageImport('motion'),
    allowed: relative => relative.startsWith('ui/') || motionAllowlist.has(relative),
    message: '在 ui/ 与白名单模块之外直接引入 motion',
  },
  {
    pattern: packageImport('@paper-design\\/shaders-react'),
    allowed: relative => relative.startsWith('ui/') || relative === 'agents/agent-aurora-glow.jsx',
    message: '在 ui/ 与白名单模块之外直接引入 @paper-design/shaders-react',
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
const inlineStyleProp = /(?<![\w$-])(border(?:(?:Top|Bottom|Start|End)(?:Left|Right|Start|End))?Radius|boxShadow|transition(?:Property|Duration|TimingFunction|Delay)?)\s*:/g;
const inlineColorLiteral = /#(?:[0-9a-f]{3,4}|[0-9a-f]{6}|[0-9a-f]{8})\b|\b(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(\s*(?!from\s+var\()/i;
const originalSelectors = [
  { selector: /^\.flow-link/, reason: '连线及标签保留原样度登记' },
  { selector: /^\.(?:board-(?:heading|surface)|device-)/, reason: '画板设备、内容和标题带保留原有形状' },
  { selector: /^\.canvas-screen-pin/, reason: '标注钉保留原有外形' },
];
const astryxClassSelector = /\.astryx-[a-z0-9-]+/g;
const capsuleContainerSelector = /\.(?:ui-tool-capsule|workspace-topbar|workspace-pill)\b/;
const nestedGlassChildSelector = /\.(?:workspace-pill|workspace-connection|ui-glass|ui-tool-capsule)\b/;
function hasForbiddenCapsuleGlass(body) {
  for (const decl of body.split(';')) {
    const colon = decl.indexOf(':');
    if (colon === -1) continue;
    const prop = decl.slice(0, colon).trim().toLowerCase();
    const value = decl.slice(colon + 1).trim().toLowerCase();
    if (!value || value === 'none') continue;
    if (prop === 'backdrop-filter' || prop === '-webkit-backdrop-filter' || prop === 'box-shadow') {
      return true;
    }
  }
  return false;
}

function capsuleNestingViolations(source, relative) {
  const found = [];
  if (/\.[jt]sx$/.test(relative) && /<ToolCapsule\b/.test(source)) {
    const clean = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
    for (const match of clean.matchAll(/<ThemeToggle\b([^>]*)\/?>/g)) {
      if (!/\binCapsule\b/.test(match[1])) {
        found.push(`${relative} 胶囊内 ThemeToggle 须传入 inCapsule 以避免嵌套 .workspace-pill`);
      }
    }
  }
  if (relative.endsWith('.css')) {
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const [, rawSelector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!hasForbiddenCapsuleGlass(body)) continue;
      for (const part of rawSelector.trim().split(/,(?![^()]*\))/)) {
        const trimmed = part.trim();
        const tokens = trimmed.split(/\s+(?![^()]*\))/);
        if (tokens.length < 2) continue;
        const ancestor = tokens.slice(0, -1).join(' ');
        const leaf = tokens[tokens.length - 1];
        if (!capsuleContainerSelector.test(ancestor) || !nestedGlassChildSelector.test(leaf)) continue;
        found.push(`${relative} ${trimmed} 禁止在胶囊或顶栏内叠加毛玻璃或阴影`);
      }
    }
  }
  return found;
}
// 存量 .astryx-* 内部类名覆盖精确基线（只减不增；未登记的任何 CSS 文件上限为 0）。
export const astryxSelectorBaseline = Object.freeze({
  'flow/flow-links.css': 1,
  'review/review-inline.css': 1,
  'ui/icons.css': 5,
  'ui/motion/motion.css': 45,
  'ui/shell.css': 90,
  'workspace.css': 17,
});

function extractJsxStyleExpressions(source) {
  const expressions = [];
  const len = source.length;
  let i = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '/' && source[i + 1] === '/') {
      i += 2;
      while (i < len && source[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      const quote = ch;
      i++;
      while (i < len && source[i] !== quote) {
        if (source[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    if (source.startsWith('style', i) && (i === 0 || !/[\w$-]/.test(source[i - 1]))) {
      let j = i + 5;
      while (j < len && /\s/.test(source[j])) j++;
      if (source[j] === '=') {
        j++;
        while (j < len && /\s/.test(source[j])) j++;
        if (source[j] === '{') {
          const start = j + 1;
          let depth = 1;
          j++;
          while (j < len && depth > 0) {
            const c = source[j];
            if (c === '/' && source[j + 1] === '/') {
              j += 2;
              while (j < len && source[j] !== '\n') j++;
              continue;
            }
            if (c === '/' && source[j + 1] === '*') {
              j += 2;
              while (j < len && !(source[j] === '*' && source[j + 1] === '/')) j++;
              j += 2;
              continue;
            }
            if (c === "'" || c === '"' || c === '`') {
              const q = c;
              j++;
              while (j < len && source[j] !== q) {
                if (source[j] === '\\') j++;
                j++;
              }
              j++;
              continue;
            }
            if (c === '{') depth++;
            else if (c === '}') depth--;
            j++;
          }
          expressions.push(source.slice(start, j - 1));
          i = j;
          continue;
        }
      }
    }
    i++;
  }
  return expressions;
}

const astryxJsStyleRule = /\.astryx-[a-z0-9-]+[^;{}\n]*\{/;
const astryxJsInsertRule = /\binsertRule\s*\([^)]*\.astryx-[a-z0-9-]+/;
const styleAssignCall = /Object\.assign\s*\(\s*[^,)]+\.style\s*,\s*\{([^{}]*)\}/g;

function astryxJsOverrideViolations(source, relative) {
  const found = new Set();
  const clean = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  for (const m of clean.matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g)) {
    const literal = m[1] ?? m[2] ?? m[3] ?? '';
    if (astryxJsStyleRule.test(literal)) {
      found.add(`${relative} 禁止在脚本内通过样式规则覆写 .astryx-* 内部类名`);
    }
  }
  if (astryxJsInsertRule.test(clean)) {
    found.add(`${relative} 禁止通过 insertRule 覆写 .astryx-* 内部类名`);
  }
  return [...found];
}

function inlineStyleViolations(source, relative) {
  const found = new Set();
  const allowedProps = inlineStyleAllowlist.get(relative);
  const expressions = [
    ...extractJsxStyleExpressions(source),
    ...[...source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ').matchAll(styleAssignCall)].map(match => match[1]),
  ];
  for (const expr of expressions) {
    const clean = expr.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
    for (const [, prop] of clean.matchAll(inlineStyleProp)) {
      if (!allowedProps?.has(prop)) {
        found.add(`${relative} 内联 style 使用 ${prop}`);
      }
    }
    for (const m of clean.matchAll(/'((?:\\.|[^'\\])*)'|"((?:\\.|[^"\\])*)"|`((?:\\.|[^`\\])*)`/g)) {
      const value = m[1] ?? m[2] ?? m[3] ?? '';
      if (inlineColorLiteral.test(value)) {
        found.add(`${relative} 内联 style 使用颜色字面量`);
      }
    }
  }
  return [...found];
}

function fontTokenViolations(css, relative) {
  const found = new Set();
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const parts = selector.trim().split(/,(?![^()]*\))/);
    // 设备仿真状态栏（.device-*）使用固定物理像素模拟真机外观，不随工作台字号缩放。
    if (parts.every(part => /^\.device-/.test(part.trim()))) continue;
    for (const rawDecl of body.split(';')) {
      const colon = rawDecl.indexOf(':');
      if (colon < 0) continue;
      const prop = rawDecl.slice(0, colon).trim().toLowerCase();
      const val = rawDecl.slice(colon + 1).trim();
      if (!val) continue;
      if (prop === 'font-family' && !/^(?:inherit|initial|unset|revert|var\(--typography-)/.test(val)) {
        found.add(`${relative} ${selector.trim()} 硬编码 font-family`);
      } else if ((prop === 'font-size' || prop === '--bm-font') && /\b\d+(?:\.\d+)?px\b/.test(val) && !val.includes('--ui-font-scale')) {
        found.add(`${relative} ${selector.trim()} 使用未缩放的裸像素字号`);
      } else if (prop === 'font' && /\b\d+(?:\.\d+)?px\b/.test(val) && !val.includes('--ui-font-scale') && !/^var\(--typography-/.test(val)) {
        found.add(`${relative} ${selector.trim()} 在 font 简写中使用裸像素字号`);
      }
    }
  }
  return [...found];
}

const FOCUS_RING_LIST_SELECTORS = [
  '.bm-item',
  '.bm-item-row',
  '.slash-command-item',
  '.agent-picker-model-item',
  '.agent-picker-session-row',
  '.agent-picker-footer-action',
  '[role="menuitem"]',
  '[role="option"]',
  '[role="treeitem"]',
];
function isVisibleOutlineValue(value) {
  const v = value.replace(/!\s*important\b/gi, '').trim().toLowerCase();
  if (!v || v === 'none' || v === '0' || v === '0px' || v === 'transparent') return false;
  if (/^0(?:px|rem|em)?(?:\s|$)/.test(v)) return false;
  return true;
}
function hasFocusRingDeclaration(body) {
  for (const rawDecl of body.split(';')) {
    const colon = rawDecl.indexOf(':');
    if (colon < 0) continue;
    const prop = rawDecl.slice(0, colon).trim().toLowerCase();
    const val = rawDecl.slice(colon + 1).trim();
    if (prop === 'outline' && isVisibleOutlineValue(val)) return { kind: 'outline', val };
    if (prop === 'box-shadow' && /--focus-ring\b/.test(val)) return { kind: 'box-shadow', val };
  }
  return null;
}
export const FOCUS_RING_OUTLET_FILE = 'ui/shell.css';
const OUTLINE_NON_FOCUS_ALLOWLIST = new Set([
  '.ui-board-selection',
  '.board-surface',
  '.canvas-free-element[data-element-selected="true"]:not([data-element-editing="true"])',
]);

export function focusRingViolations(css, relative) {
  const found = new Set();
  const isOutletFile = relative === FOCUS_RING_OUTLET_FILE;
  for (const [, rawSelector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const hit = hasFocusRingDeclaration(body);
    if (!hit) continue;
    for (const rawPart of rawSelector.trim().split(/,(?![^()]*\))/)) {
      const part = rawPart.trim();
      if (!part) continue;
      const isFocusSel = /:focus(?:-visible)?\b/.test(part);
      // 单一出口：除 ui/shell.css 外，禁止任何业务 CSS 声明非 none/0 的 outline 或 :focus 焦点环 box-shadow
      if (!isOutletFile && !OUTLINE_NON_FOCUS_ALLOWLIST.has(part)) {
        if (hit.kind === 'outline' || isFocusSel) {
          found.add(`${relative} [单一出口] ${part} 禁止在 ${FOCUS_RING_OUTLET_FILE} 之外声明可见 ${hit.kind}`);
        }
      }
      // C1：含 :focus / :focus-visible 且声明非 none/0 的 outline 或 focus-ring box-shadow，必须带 html[data-input-modality="keyboard"] 或显式 html[data-a11y="true"] 门控
      if (isFocusSel && !/html(?:\[data-input-modality="keyboard"\]|\[data-a11y="true"\]|:is\([^)]*data-input-modality="keyboard")/.test(part)) {
        found.add(`${relative} [C1] ${part} 声明可见 ${hit.kind} 必须带 html[data-input-modality="keyboard"] 前置门控`);
      }
      // C2：自带高亮胶囊/选中底色的列表与菜单项禁止声明非 none/0 的 outline（剥离 :not(...) 排除清单防误报）
      const positivePart = part.replace(/:not\([^)]*\)/g, '');
      if (hit.kind === 'outline' && FOCUS_RING_LIST_SELECTORS.some(sel => {
        if (sel.startsWith('[')) return positivePart.includes(sel);
        return new RegExp(`(?:^|[^\\w-])${sel.replace('.', '\\.')}(?![\\w-])`).test(positivePart);
      })) {
        found.add(`${relative} [C2] ${part} 已有高亮胶囊/选中底色，禁止声明非 none/0 outline`);
      }
    }
  }
  return [...found];
}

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
      errors.push(...astryxJsOverrideViolations(source, relative));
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
      const astryxCount = css.match(astryxClassSelector)?.length ?? 0;
      const astryxLimit = Object.hasOwn(astryxSelectorBaseline, relative) ? astryxSelectorBaseline[relative] : 0;
      if (astryxCount > astryxLimit) {
        errors.push(
          astryxLimit === 0
            ? `${relative} 禁止新增 .astryx-* 内部类名覆盖（发现 ${astryxCount} 处）`
            : `${relative} .astryx-* 内部类名覆盖超出存量棘轮上限（当前 ${astryxCount} 处，上限 ${astryxLimit} 处）`,
        );
      }
      errors.push(...capsuleNestingViolations(source, relative));
      errors.push(...focusRingViolations(css, relative));
      if (relative !== 'tokens.css') errors.push(...fontTokenViolations(css, relative));
    }
    if (/\.[jt]sx$/.test(relative)) {
      errors.push(...capsuleNestingViolations(source, relative));
    }
    if (relative.startsWith('ui/')) continue;
    if (/\.[cm]?[jt]sx?$/.test(relative)) {
      errors.push(...inlineStyleViolations(source, relative));
    }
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
