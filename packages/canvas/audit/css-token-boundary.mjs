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

// ui/primitives/*.css 选择器级外观白名单（替代整文件豁免：仅登记原语与组件命名空间允许声明 border-radius / box-shadow）。
export const PRIMITIVE_APPEARANCE_SELECTOR_ALLOWLIST = /^(?:html\b|dialog\b|button\b|\[popover\]|\[role="tooltip"\]|\[data-(?:theme|font-size|control-density|input-modality|canvas-bg|motion-surface)\b|:(?:is|where)\(|\.(?:ui-|global-settings-|workspace|canvas-|agent-|bm-|companion-|csc-|miyoo-|service-login-|slash-command-|spotlight-|voice-|comp-lib-|comp-spec-|pane-dock-|req-board-|req-empty-|scene-|section-surface|scenario-board|side-pane-|board-|change-sheet-|review-|annotation-|desktop-panel|effort-elastic-|element-color-|empty-canvas-|empty-scene-|unified-avatar-|project-board-|runner-|figma-|inspector-|device-|flow-link))/;

// ui/motion/motion.css 选择器与 @keyframes 命名空间白名单（替代整文件豁免，且禁止 transition: all）。
export const MOTION_SELECTOR_ALLOWLIST = /^(?:html\b|dialog\b|button\b|\[popover\]|\[data-(?:link|motion|theme)\b|:(?:is|where)\(|\.(?:ui-|workspace|canvas-|agent-|bm-|companion-|csc-|miyoo-|comp-lib-|pane-dock-|req-board-|scene-|section-title|board-|change-sheet-|review-|comment-entry|desktop-panel|device-|effort-elastic-|flow-link|unified-avatar-|project-board-|runner-|figma-|inspector-))/;

export const MOTION_KEYFRAMES_ALLOWLIST = /^(?:ui-|flow-link-|workspace-|req-board-|agent-|scene-|bm-|miyoo-|canvas-|status-)/;

export function isAllowedPrimitiveAppearanceSelector(parts) {
  return parts.length > 0 && parts.every(part => PRIMITIVE_APPEARANCE_SELECTOR_ALLOWLIST.test(part.trim()));
}

export function isAllowedMotionSelector(parts) {
  return parts.length > 0 && parts.every(part => MOTION_SELECTOR_ALLOWLIST.test(part.trim()));
}

function isAllowedTokensDomainColor(propName) {
  return TOKENS_DOMAIN_COLOR_PREFIXES.some(prefix =>
    prefix.endsWith('-') ? propName.startsWith(prefix) : propName === prefix,
  );
}

export function tokensBareColorViolations(css, paintRegex, relative = 'tokens.css') {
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
      if (!paintRegex.test(valueWithoutVarNames)) continue;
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

export function collectCssStyleViolations(css, relative, {
  appearance,
  keyframes,
  motionDeclaration,
  originalSelectors,
  paint,
}) {
  const styleViolations = [];
  const isMotionFile = relative === 'ui/motion/motion.css';
  const isPrimitivesFile = relative === 'ui/primitives.css' || /^ui\/primitives\/[^/]+\.css$/.test(relative);
  if (!isMotionFile) {
    for (const [, property] of css.matchAll(motionDeclaration)) {
      styleViolations.push(relative + ' 使用 ' + property);
    }
    if (keyframes.test(css)) styleViolations.push(relative + ' 使用 @keyframes');
  } else {
    for (const [, kfName] of css.matchAll(/@(?:-\w+-)?keyframes\s+([\w-]+)/g)) {
      if (!MOTION_KEYFRAMES_ALLOWLIST.test(kfName)) {
        styleViolations.push(`${relative} @keyframes ${kfName} 未在动效命名空间白名单内`);
      }
    }
  }
  for (const [, selector, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    const trimmedSelector = selector.trim();
    if (/^(?:from|to|\d+(?:\.\d+)?%)(?:\s*,\s*(?:from|to|\d+(?:\.\d+)?%))*$/i.test(trimmedSelector)) continue;
    const parts = trimmedSelector.split(/,(?![^()]*\))/);
    const original = parts.every(part => originalSelectors.some(item => item.selector.test(part.trim())));
    if (original) continue;
    if (isMotionFile && /(?:^|;)\s*transition(?:-[\w-]+)?\s*:/.test(body)) {
      if (/(?:^|;)\s*transition(?:-(?:property))?\s*:[^;]*\ball\b/i.test(body)) {
        styleViolations.push(`${relative} ${trimmedSelector} 禁止使用 transition: all`);
      }
      if (!isAllowedMotionSelector(parts)) {
        styleViolations.push(`${relative} ${trimmedSelector} 未在动效选择器白名单内`);
      }
    }
    const allowAppearanceHere = isPrimitivesFile && isAllowedPrimitiveAppearanceSelector(parts);
    if (!allowAppearanceHere && appearance.test(body)) {
      styleViolations.push(relative + ' ' + trimmedSelector + ' 使用 ' + body.match(appearance)[1]);
    }
    if (body.split(';').some(declaration => paint.test(declaration.split(':').slice(1).join(':')))) {
      styleViolations.push(relative + ' ' + trimmedSelector + ' 使用颜色字面量');
    }
  }
  return styleViolations;
}
