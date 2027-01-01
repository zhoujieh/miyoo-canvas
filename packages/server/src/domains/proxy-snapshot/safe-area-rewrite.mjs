// @ts-check
/** @type {Record<string, string>} */
const safeAreaVars = {
  'safe-area-inset-top': '--miyoo-safe-top',
  'safe-area-inset-right': '--miyoo-safe-right',
  'safe-area-inset-bottom': '--miyoo-safe-bottom',
  'safe-area-inset-left': '--miyoo-safe-left',
};

/**
 * @param {string} source
 * @param {number} start
 * @returns {number}
 */
function scanQuoted(source, start) {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') index += 2;
    else if (source[index] === quote) return index + 1;
    else index += 1;
  }
  return source.length;
}

/**
 * @param {string} css
 * @returns {string}
 */
export function rewriteSafeAreaCss(css) {
  if (typeof css !== 'string' || !/(?:env|constant)\s*\(/i.test(css)) return css;
  let out = '';
  let index = 0;
  while (index < css.length) {
    const ch = css[index];
    if (ch === '/' && css[index + 1] === '*') {
      const end = css.indexOf('*/', index + 2);
      const next = end < 0 ? css.length : end + 2;
      out += css.slice(index, next);
      index = next;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const next = scanQuoted(css, index);
      out += css.slice(index, next);
      index = next;
      continue;
    }
    if ((ch === 'e' || ch === 'E' || ch === 'c' || ch === 'C') && (index === 0 || !/[\w-]/.test(css[index - 1]))) {
      const match = /^(?:env|constant)\s*\(/i.exec(css.slice(index));
      if (match) {
        const openParen = index + match[0].length - 1;
        let scan = openParen + 1;
        let depth = 1;
        let commaAt = -1;
        while (scan < css.length && depth > 0) {
          const cur = css[scan];
          if (cur === '/' && css[scan + 1] === '*') {
            const end = css.indexOf('*/', scan + 2);
            scan = end < 0 ? css.length : end + 2;
            continue;
          }
          if (cur === '"' || cur === "'") {
            scan = scanQuoted(css, scan);
            continue;
          }
          if (cur === '(') depth += 1;
          else if (cur === ')') {
            depth -= 1;
            if (depth === 0) break;
          } else if (cur === ',' && depth === 1 && commaAt < 0) {
            commaAt = scan;
          }
          scan += 1;
        }
        if (depth === 0) {
          const arg = css.slice(openParen + 1, commaAt >= 0 ? commaAt : scan)
            .replace(/\/\*[\s\S]*?\*\//g, '').trim().toLowerCase();
          const token = safeAreaVars[arg];
          if (token) {
            const rawFallback = commaAt >= 0 ? css.slice(commaAt + 1, scan).trim() : '';
            const fallback = rawFallback ? rewriteSafeAreaCss(rawFallback) : '0px';
            out += `var(${token}, ${fallback})`;
          } else {
            out += match[0] + rewriteSafeAreaCss(css.slice(openParen + 1, scan)) + ')';
          }
          index = scan + 1;
          continue;
        }
      }
    }
    out += ch;
    index += 1;
  }
  return out;
}

/**
 * @param {string} html
 * @returns {string}
 */
export function rewriteSafeAreaHtml(html) {
  if (typeof html !== 'string' || !/(?:env|constant)\s*\(/i.test(html)) return html;
  const pattern = /<!--[\s\S]*?-->|<script\b(?:[^>"']|"[^"]*"|'[^']*')*>[\s\S]*?<\/script\s*>|<style\b(?:[^>"']|"[^"]*"|'[^']*')*>([\s\S]*?)<\/style\s*>|<([a-z][\w:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/gi;
  let out = '';
  let last = 0;
  for (const match of html.matchAll(pattern)) {
    out += html.slice(last, match.index);
    const full = match[0];
    if (match[1] !== undefined) {
      const openEnd = full.indexOf('>') + 1;
      const closeStart = full.lastIndexOf('<');
      out += full.slice(0, openEnd) + rewriteSafeAreaCss(match[1]) + full.slice(closeStart);
    } else if (match[2] !== undefined && /\bstyle\s*=/i.test(match[3])) {
      const attrs = match[3].replace(/(^|\s)(style\s*=\s*)("([^"]*)"|'([^']*)')/gi, (all, lead, prefix, quoted, dq, sq) => {
        const quote = dq !== undefined ? '"' : "'";
        const value = dq !== undefined ? dq : sq;
        if (!/(?:env|constant)\s*\(/i.test(value)) return all;
        return lead + prefix + quote + rewriteSafeAreaCss(value) + quote;
      });
      out += '<' + match[2] + attrs + '>';
    } else {
      out += full;
    }
    last = match.index + full.length;
  }
  return out + html.slice(last);
}
