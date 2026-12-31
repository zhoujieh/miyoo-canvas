import { build } from 'esbuild';
import { readdir, readFile } from 'node:fs/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import path from 'node:path';
import { apiPathRatchetViolations, layeringImportViolations } from './layering-boundary.mjs';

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
// 存量 .astryx-* 内部类名覆盖精确基线（已清零；任何 CSS 文件上限为 0）。
export const astryxSelectorBaseline = Object.freeze({});

// L1：存量 ui/ CSS 视觉外观/颜色字面量/过渡与 keyframes 棘轮基线（已清零；新文件上限为 0）。
export const uiStyleBaseline = Object.freeze({});

// L2：存量字阶违规（裸 font-size/em/rem/calc、font 简写字号、裸数字 font-weight、硬编码 font-family）棘轮基线（已清零）。
export const fontTokenBaseline = Object.freeze({});

// L3a：存量局部暗色主题补丁（[data-theme="dark"] / .dark）棘轮基线（已清零）。
export const darkThemePatchBaseline = Object.freeze({});

// L3b：存量双套 Token 混用（--color-* 与 --colors-*、--radius-* 与 --rounded-*、--font-size-base 与 --typography-*）棘轮基线（已清零）。
export const dualTokenBaseline = Object.freeze({});

// L4a：存量 !important 棘轮基线（已清零）。
export const importantBaseline = Object.freeze({});

// L4b：存量可见 border 盒框与硬分割线棘轮基线（仅保留画布几何缩放角标/Section 与自由文本 Markdown 引用/表格 4 处合理例外）。
export const visibleBorderBaseline = Object.freeze({
  'workspace.css': 4,
});

// L5：存量未包裹 MiYooProvider/OverlayPortal 的裸 createPortal 调用棘轮基线（已清零）。
export const rawPortalBaseline = Object.freeze({});

// tokens.css 画布专属领域前缀白名单（仅允许这些领域令牌保留裸色值，通用色必须引用 @zhoujieh/miyoo-design）。
export const TOKENS_DOMAIN_COLOR_PREFIXES = Object.freeze([
  '--colors-device-',
  '--theme-preview-',
  '--flow-link-',
  '--aurora-rainbow-',
  '--miyoo-avatar-',
  '--canvas-',
  '--pin-elevation',
  '--colors-pin-',
  '--colors-cursor-',
  '--colors-inspect',
  '--colors-review-guide',
]);

// tokens.css 暂待 @zhoujieh/miyoo-design 补齐的通用令牌裸色值只降不升棘轮（待上游补齐后逐项清零）。
export const tokensMissingDesignTokensBaseline = Object.freeze({
  '--fill-thumb': 2,
  '--colors-black': 1,
  '--colors-white': 1,
  '--colors-on-accent': 1,
  '--colors-mask-solid': 1,
  '--colors-shade-dark': 1,
  '--colors-shade-light': 1,
  '--glass-card-border': 1,
  '--liquid-glass-surface': 2,
  '--liquid-glass-shadow': 2,
  '--liquid-glass-bubble-bg': 2,
  '--liquid-glass-bubble-shadow': 2,
  '--edge-scroll': 1,
  '--edge-shadow-soft': 1,
});

function isAllowedTokensDomainColor(propName) {
  return TOKENS_DOMAIN_COLOR_PREFIXES.some(prefix =>
    prefix.endsWith('-') ? propName.startsWith(prefix) : propName === prefix,
  );
}

export function tokensBareColorViolations(css, relative = 'tokens.css') {
  const errors = [];
  const counts = new Map();
  for (const [, body] of css.matchAll(/\{([^{}]*)\}/g)) {
    for (const rawDecl of body.split(';')) {
      const colon = rawDecl.indexOf(':');
      if (colon === -1) continue;
      const prop = rawDecl.slice(0, colon).trim();
      const value = rawDecl.slice(colon + 1).trim();
      if (!prop.startsWith('--') || !value) continue;
      // 剥离 var(--token-name 里的变量名片段，避免 --colors-black / --colors-white 触发命名色误报，同时保留 fallback 中的裸色检测。
      const valueWithoutVarNames = value.replace(/var\(\s*--[\w-]+/g, 'var(');
      if (!paint.test(valueWithoutVarNames)) continue;
      if (isAllowedTokensDomainColor(prop)) continue;
      counts.set(prop, (counts.get(prop) ?? 0) + 1);
    }
  }
  for (const [prop, count] of counts) {
    const limit = Object.hasOwn(tokensMissingDesignTokensBaseline, prop)
      ? tokensMissingDesignTokensBaseline[prop]
      : 0;
    if (count > limit) {
      errors.push(
        limit === 0
          ? `${relative} ${prop} 禁止使用裸色值（请引用 @zhoujieh/miyoo-design 语义令牌，仅白名单画布领域前缀允许裸色）`
          : `${relative} ${prop} 裸色值超出待上游补齐棘轮上限（当前 ${count} 处，上限 ${limit} 处）`,
      );
    }
  }
  return errors;
}

function checkRatchet(errors, { count, baseline, relative, label }) {
  const limit = Object.hasOwn(baseline, relative) ? baseline[relative] : 0;
  if (count > limit) {
    errors.push(
      limit === 0
        ? `${relative} 禁止新增 ${label}（发现 ${count} 处）`
        : `${relative} ${label}超出存量棘轮上限（当前 ${count} 处，上限 ${limit} 处）`,
    );
  }
}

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

const fontLiteralSize = /(?:^|[\s(,])(?:\d+(?:\.\d+)?|\.\d+)(?:px|em|rem)\b|\bcalc\s*\(/i;
const bareNumericWeight = /^\d+(?:\.\d+)?$/;

export function fontTokenViolations(css, relative) {
  const found = [];
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const parts = selector.trim().split(/,(?![^()]*\))/);
    // 设备仿真状态栏（.device-*）使用固定物理像素模拟真机外观，不随工作台字号缩放。
    if (parts.every(part => /^\.device-/.test(part.trim()))) continue;
    for (const rawDecl of body.split(';')) {
      const colon = rawDecl.indexOf(':');
      if (colon < 0) continue;
      const prop = rawDecl.slice(0, colon).trim().toLowerCase();
      const val = rawDecl.slice(colon + 1).trim();
      const cleanVal = val.replace(/!\s*important\b/gi, '').trim();
      if (!cleanVal) continue;
      if (prop === 'font-family' && !/^(?:inherit|initial|unset|revert|var\(--typography-)/.test(cleanVal)) {
        found.push(`${relative} ${selector.trim()} 硬编码 font-family`);
      } else if ((prop === 'font-size' || prop === '--bm-font') && fontLiteralSize.test(cleanVal)) {
        found.push(`${relative} ${selector.trim()} 使用裸字号或 calc() 字号`);
      } else if (prop === 'font' && fontLiteralSize.test(cleanVal) && !/^var\(--typography-/.test(cleanVal)) {
        found.push(`${relative} ${selector.trim()} 在 font 简写中使用裸字号`);
      } else if (prop === 'font-weight' && bareNumericWeight.test(cleanVal)) {
        found.push(`${relative} ${selector.trim()} 使用裸数字 font-weight`);
      }
    }
  }
  return found;
}

const darkThemeSelectorRe = /\[data-theme=["']dark["']\]|(?:^|[^a-zA-Z0-9_-])\.dark(?![a-zA-Z0-9_-])/;

export function darkThemePatchViolations(css, relative) {
  if (relative === 'tokens.css') return [];
  const found = [];
  for (const [, rawSelector] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = rawSelector.trim();
    if (darkThemeSelectorRe.test(sel)) {
      found.push(`${relative} ${sel} 禁止在 tokens.css 之外写局部暗色主题补丁`);
    }
  }
  return found;
}

export function dualTokenViolations(css, relative) {
  if (relative === 'tokens.css') return [];
  const found = [];
  if (/--color-[a-z0-9-]+/.test(css) && /--colors-[a-z0-9-]+/.test(css)) {
    found.push(`${relative} 混用 Astryx 色板 (--color-*) 与旧 Canvas 色板 (--colors-*)`);
  }
  if (/--radius-[a-z0-9-]+/.test(css) && /--rounded-[a-z0-9-]+/.test(css)) {
    found.push(`${relative} 混用 Astryx 圆角 (--radius-*) 与旧 Canvas 圆角 (--rounded-*)`);
  }
  if (/--font-size-base\b/.test(css) && /--typography-[a-z0-9-]+/.test(css)) {
    found.push(`${relative} 混用 --font-size-base 与 --typography-* 语义字阶`);
  }
  return found;
}

export function importantViolations(css, relative) {
  const matches = css.match(/!\s*important\b/gi) ?? [];
  return matches.map(() => `${relative} 禁止使用 !important`);
}

const borderAllowSelectors = [
  /^\.board-/,
  /^\.device-/,
  /^\.canvas-screen-pin/,
  /^\.canvas-inspector-color-plane/,
  /^\.flow-link/,
];
const borderPropRe = /^border(?:-(?:top|bottom|left|right|block|block-start|block-end|inline|inline-start|inline-end))?$/;

function isZeroOrTransparentBorder(value) {
  const clean = value.replace(/!\s*important\b/gi, '').trim().toLowerCase();
  if (!clean || clean === 'none' || clean === '0' || clean === '0px' || clean === 'transparent' || clean === 'inherit' || clean === 'initial' || clean === 'unset') {
    return true;
  }
  if (/^0(?:px|rem|em)?(?:\s|$)/.test(clean)) return true;
  if (/^(?:(?:\d+(?:\.\d+)?|\.\d+)(?:px|rem|em)?\s+)?(?:solid|dashed|dotted|double)?\s*transparent$/.test(clean)) {
    return true;
  }
  return false;
}

export function visibleBorderViolations(css, relative) {
  if (relative === 'tokens.css') return [];
  const found = [];
  for (const [, rawSelector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const sel = rawSelector.trim();
    const parts = sel.split(/,(?![^()]*\))/);
    if (parts.every(part => borderAllowSelectors.some(re => re.test(part.trim())))) continue;
    for (const rawDecl of body.split(';')) {
      const colon = rawDecl.indexOf(':');
      if (colon < 0) continue;
      const prop = rawDecl.slice(0, colon).trim().toLowerCase();
      const val = rawDecl.slice(colon + 1).trim();
      if (!borderPropRe.test(prop) || isZeroOrTransparentBorder(val)) continue;
      found.push(`${relative} ${sel} 禁止声明可见 ${prop}`);
    }
  }
  return found;
}

function extractBalancedCallArgs(source, openParenIndex) {
  const len = source.length;
  let i = openParenIndex + 1;
  let depth = 1;
  while (i < len && depth > 0) {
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
      const q = ch;
      i++;
      while (i < len && source[i] !== q) {
        if (source[i] === '\\') i++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') depth--;
    i++;
  }
  return source.slice(openParenIndex + 1, i - 1);
}

export function rawPortalViolations(source, relative) {
  const clean = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, ' ');
  const found = [];
  for (const match of clean.matchAll(/\bcreatePortal\s*\(/g)) {
    const openIdx = match.index + match[0].length - 1;
    const args = extractBalancedCallArgs(clean, openIdx);
    if (!/<MiYooProvider\b/.test(args)) {
      found.push(`${relative} 禁止裸调 createPortal（须改用 OverlayPortal/AnchoredPanel/SettingsSheet 或包裹 <MiYooProvider>）`);
    }
  }
  return found;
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

export function nestedHasViolations(source, relative) {
  const found = [];
  const len = source.length;
  const parenStack = [];
  let hasDepth = 0;
  let line = 1;
  let i = 0;
  while (i < len) {
    const ch = source[i];
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }
    if (ch === '/' && source[i + 1] === '*') {
      i += 2;
      while (i < len && !(source[i] === '*' && source[i + 1] === '/')) {
        if (source[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const q = ch;
      i++;
      while (i < len && source[i] !== q) {
        if (source[i] === '\\') {
          if (source[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (source[i] === '\n') line++;
        i++;
      }
      i++;
      continue;
    }
    if (ch === ':' && (i === 0 || source[i - 1] !== '\\') && source.slice(i, i + 5).toLowerCase() === ':has(') {
      if (hasDepth > 0) {
        found.push(`${relative}:${line} 非法嵌套 :has() 选择器（CSS Selectors L4 禁止，Chromium 会静默丢弃分支）`);
      }
      parenStack.push(true);
      hasDepth++;
      i += 5;
      continue;
    }
    if (ch === '(') {
      parenStack.push(false);
    } else if (ch === ')' && parenStack.length > 0) {
      if (parenStack.pop()) hasDepth--;
    }
    i++;
  }
  return found;
}

export const INPUT_SINGLE_SURFACE_OUTLET_FILE = 'ui/shell-overlays.css';
const magicInputExclusionRe = /\.ui-input\b[^,{]*:not\(\s*:has\(/;
const magicInputNestedExclusionRe = /:not\(\s*:is\([^)]*\)\s*[^)]*\.ui-input\b/;
const compositeInputShellPatchRe = /\.(?:ui-board-select|canvas-inspector-color-field|canvas-comment-input|ui-field)\b[^{,]*\.ui-input\b/;
const unifiedInputContractSelectorRe = /:is\([^)]*\.ui-field[^)]*\.canvas-comment-input[^)]*\)/;
const transparentBgDeclRe = /(?:^|;)\s*background(?:-color)?\s*:\s*(?:transparent|none)\b/i;

function splitTopLevelSelectors(rawSelector) {
  const parts = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < rawSelector.length; i++) {
    const ch = rawSelector[i];
    if (ch === '(') depth++;
    else if (ch === ')' && depth > 0) depth--;
    else if (ch === ',' && depth === 0) {
      parts.push(rawSelector.slice(start, i).trim());
      start = i + 1;
    }
  }
  parts.push(rawSelector.slice(start).trim());
  return parts.filter(Boolean);
}

const LIST_HOVER_ITEM_RE = /(?:\[role=["'](?:option|menuitem|menuitemcheckbox|menuitemradio)["']\]|\.ui-preset-option\b|\.canvas-token-option\b|\.scene-icon-picker-item\b|\.ui-list-row\b|\.bm-item(?:-row)?\b|\.slash-command-item\b|\.agent-picker-(?:model|bot|session)-item\b|\.agent-picker-session-row-wrap\b|\.agent-bind-picker-option\b|\.agent-link-candidate\b|\.agent-avatar-popover-item\b|\.agent-hover-popover-row\b|\.agent-send-picker-item\b|\.ui-settings-sheet-tab\b)/;
const LIST_HOVER_STATE_RE = /:hover\b|\[data-highlighted\b/;
const FORBIDDEN_HOVER_FILL_RE = /var\(\s*--fill-(?:selected|control)\s*\)/;

function stripNotPseudoArgs(selector) {
  let out = '';
  let i = 0;
  while (i < selector.length) {
    if (selector.slice(i, i + 5) === ':not(') {
      let depth = 1;
      i += 5;
      while (i < selector.length && depth > 0) {
        if (selector[i] === '(') depth++;
        else if (selector[i] === ')') depth--;
        i++;
      }
      continue;
    }
    out += selector[i];
    i++;
  }
  return out;
}

export function listHoverFillViolations(css, relative) {
  if (relative === 'tokens.css') return [];
  const found = [];
  for (const [, rawSelector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const hasForbiddenFill = body.split(';').some(rawDecl => {
      const colon = rawDecl.indexOf(':');
      if (colon < 0) return false;
      const prop = rawDecl.slice(0, colon).trim().toLowerCase();
      if (prop !== 'background' && prop !== 'background-color') return false;
      const val = rawDecl.slice(colon + 1);
      return FORBIDDEN_HOVER_FILL_RE.test(val);
    });
    if (!hasForbiddenFill) continue;
    for (const sel of splitTopLevelSelectors(rawSelector.trim())) {
      const positiveSel = stripNotPseudoArgs(sel);
      if (LIST_HOVER_ITEM_RE.test(positiveSel) && LIST_HOVER_STATE_RE.test(positiveSel)) {
        found.push(`${relative} ${sel} 禁止在选择列表项的 :hover / [data-highlighted] 上错用 --fill-selected 或 --fill-control（须使用 --fill-hover 滑动胶囊与独立已选态分离）`);
      }
    }
  }
  return found;
}

export function inputSingleSurfaceViolations(css, relative) {
  const found = [];
  for (const [, rawSelector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const hasTransparentBg = transparentBgDeclRe.test(body);
    for (const sel of splitTopLevelSelectors(rawSelector.trim())) {
      if (magicInputExclusionRe.test(sel) && magicInputNestedExclusionRe.test(sel)) {
        found.push(`${relative} ${sel} 禁止重新引入高特异性 .ui-input 黑名单排除链（请走 :where(.ui-input) 与单一源头契约）`);
        continue;
      }
      if (!hasTransparentBg) continue;
      if (!compositeInputShellPatchRe.test(sel)) continue;
      const isUnifiedOutlet = relative === INPUT_SINGLE_SURFACE_OUTLET_FILE && unifiedInputContractSelectorRe.test(sel);
      if (!isUnifiedOutlet) {
        found.push(`${relative} ${sel} 禁止散落局部透明 .ui-input 补丁（复合输入壳清零须收敛至 ${INPUT_SINGLE_SURFACE_OUTLET_FILE} 单一源头契约）`);
      }
    }
  }
  return found;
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
      errors.push(...layeringImportViolations(relative, paths));
      errors.push(...apiPathRatchetViolations(source, relative));
      errors.push(...astryxJsOverrideViolations(source, relative));
    }
    if (relative.endsWith('.css')) {
      const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
      const cssImports = [];
      for (const [, specifier] of css.matchAll(/@import\s+(?:url\(\s*)?['"]?([^'"\s)]+)/gi)) {
        cssImports.push(specifier);
        for (const boundary of libraryBoundaries) {
          if (!boundary.allowed(relative) && boundary.pattern.test(specifier)) {
            errors.push(relative + ' ' + boundary.message);
          }
        }
      }
      errors.push(...layeringImportViolations(relative, cssImports));
      const astryxCount = css.match(astryxClassSelector)?.length ?? 0;
      checkRatchet(errors, {
        count: astryxCount,
        baseline: astryxSelectorBaseline,
        relative,
        label: '.astryx-* 内部类名覆盖',
      });
      errors.push(...capsuleNestingViolations(source, relative));
      errors.push(...focusRingViolations(css, relative));
      errors.push(...inputSingleSurfaceViolations(css, relative));
      errors.push(...listHoverFillViolations(css, relative));
      errors.push(...nestedHasViolations(source, relative));
      checkRatchet(errors, {
        count: importantViolations(css, relative).length,
        baseline: importantBaseline,
        relative,
        label: '!important 声明',
      });
      if (relative === 'tokens.css') {
        errors.push(...tokensBareColorViolations(css, relative));
      } else {
        checkRatchet(errors, {
          count: fontTokenViolations(css, relative).length,
          baseline: fontTokenBaseline,
          relative,
          label: '字阶违规（裸字号/calc()/裸数字 font-weight/硬编码字体族）',
        });
        checkRatchet(errors, {
          count: darkThemePatchViolations(css, relative).length,
          baseline: darkThemePatchBaseline,
          relative,
          label: '局部暗色主题补丁',
        });
        checkRatchet(errors, {
          count: dualTokenViolations(css, relative).length,
          baseline: dualTokenBaseline,
          relative,
          label: '双套 Token 混用',
        });
        checkRatchet(errors, {
          count: visibleBorderViolations(css, relative).length,
          baseline: visibleBorderBaseline,
          relative,
          label: '可见 border 盒框/硬分割线',
        });
      }
    }
    if (/\.[jt]sx$/.test(relative)) {
      errors.push(...capsuleNestingViolations(source, relative));
      checkRatchet(errors, {
        count: rawPortalViolations(source, relative).length,
        baseline: rawPortalBaseline,
        relative,
        label: '未包裹 MiYooProvider 的裸 createPortal 调用',
      });
    }
    if (/\.[cm]?[jt]sx?$/.test(relative)) {
      errors.push(...inlineStyleViolations(source, relative));
    }
    if (!relative.endsWith('.css') || relative === 'tokens.css' || relative === 'flow/flow-links.css') continue;
    const css = source.replace(/\/\*[\s\S]*?\*\//g, '');
    const styleViolations = [];
    const exemptMotion = relative === 'ui/motion/motion.css';
    const exemptAppearance = relative === 'ui/primitives.css';
    if (!exemptMotion) {
      for (const [, property] of css.matchAll(motionDeclaration)) {
        styleViolations.push(relative + ' 使用 ' + property);
      }
      if (keyframes.test(css)) styleViolations.push(relative + ' 使用 @keyframes');
    }
    for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const parts = selector.trim().split(/,(?![^()]*\))/);
      const original = parts.every(part => originalSelectors.some(item => item.selector.test(part.trim())));
      if (original) continue;
      if (!exemptAppearance && appearance.test(body)) {
        styleViolations.push(relative + ' ' + selector.trim() + ' 使用 ' + body.match(appearance)[1]);
      }
      if (body.split(';').some(declaration => paint.test(declaration.split(':').slice(1).join(':')))) {
        styleViolations.push(relative + ' ' + selector.trim() + ' 使用颜色字面量');
      }
    }
    if (relative.startsWith('ui/')) {
      checkRatchet(errors, {
        count: styleViolations.length,
        baseline: uiStyleBaseline,
        relative,
        label: 'ui/ 样式外观/颜色字面量/过渡与 keyframes 违例',
      });
    } else {
      errors.push(...styleViolations);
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
