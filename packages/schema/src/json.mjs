import { isDeepStrictEqual } from 'node:util';

export function pointerPart(key) {
  return String(key).replaceAll('~', '~0').replaceAll('/', '~1');
}

export function parseJson(raw) {
  const pattern = /\s*("(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null|[{}\[\]:,])/y;
  const duplicates = [];
  let offset = 0;
  let token;

  function next() {
    pattern.lastIndex = offset;
    const match = pattern.exec(raw);
    token = match && {
      text: match[1],
      start: pattern.lastIndex - match[1].length,
      end: pattern.lastIndex,
    };
    if (token) offset = token.end;
  }

  function take(expected) {
    if (!token || (expected !== undefined && token.text !== expected)) {
      throw new SyntaxError('JSON 语法错误');
    }
    const value = token;
    next();
    return value;
  }

  function scan(at) {
    const first = take();
    if (first.text !== '{' && first.text !== '[') {
      if (']}:,'.includes(first.text)) throw new SyntaxError('缺少 JSON 值');
      return first;
    }
    const object = first.text === '{';
    const closing = object ? '}' : ']';
    const seen = new Set();
    const entries = [];
    if (token?.text !== closing) {
      do {
        const start = token?.start;
        let key = entries.length;
        if (object) {
          const name = take();
          if (!name.text.startsWith('"')) throw new SyntaxError('JSON 属性名必须是字符串');
          key = JSON.parse(name.text);
          take(':');
        }
        const childPath = at + '/' + pointerPart(key);
        if (seen.has(key)) duplicates.push(childPath);
        seen.add(key);
        entries.push({ key, start, node: scan(childPath) });
        if (token?.text !== ',') break;
        take(',');
      } while (true);
    }
    return { start: first.start, end: take(closing).end, object, entries };
  }

  next();
  const root = scan('');
  const data = JSON.parse(raw);
  return { data, root, duplicates };
}

function positionsById(items) {
  const positions = new Map();
  for (const [index, item] of items.entries()) {
    if (!item || typeof item !== 'object' || Array.isArray(item) ||
        typeof item.id !== 'string' || positions.has(item.id)) return null;
    positions.set(item.id, index);
  }
  return positions;
}

export function updateJson(raw, { data, root }, next, intended) {
  function lineIndent(start) {
    const lineBreak = raw.lastIndexOf('\n', start - 1);
    const indent = raw.slice(lineBreak + 1, start);
    return lineBreak >= 0 && /^[ \t]*$/.test(indent) ? indent : undefined;
  }

  const fileIndent = root.entries?.map(entry => lineIndent(entry.start)).find(Boolean) ?? '  ';
  const lineBreak = raw.includes('\r\n') ? '\r\n' : '\n';

  function render(node, before, after, input, depth) {
    // 原始 JSON 数字可超出 JS 数值范围，序列化会把无穷值变为 null、把 -0 变为 0。
    if (isDeepStrictEqual(before, after) || (typeof before === 'number' && Object.is(before, input))) {
      return raw.slice(node.start, node.end);
    }
    const indented = value => JSON.stringify(value, null, 2).replaceAll('\n', '\n' + '  '.repeat(depth));
    const afterObject = after !== null && typeof after === 'object' && !Array.isArray(after);
    if (!node.entries || (node.object ? !afterObject : !Array.isArray(after))) return indented(after);

    const entries = node.entries;
    const addresses = new Map(entries.map((entry, index) => [String(entry.key), index]));
    const identities = !node.object && positionsById(after) && positionsById(before);
    const keys = entries.filter(entry => Object.hasOwn(after, entry.key)).map(entry => String(entry.key));
    keys.push(...Object.keys(after).filter(key => !addresses.has(key)));
    if (keys.length === 0) {
      if (entries.length === 0) return raw.slice(node.start, node.end);
      return node.object ? '{}' : '[]';
    }

    const arrayParentIndent = node.object ? undefined : lineIndent(node.end - 1) ?? fileIndent.repeat(depth);
    const arrayChildIndent = node.object ? undefined : entries.map(entry => lineIndent(entry.start)).find(indent => indent !== undefined);
    const arrayIndentUnit = arrayChildIndent?.startsWith(arrayParentIndent)
      ? arrayChildIndent.slice(arrayParentIndent.length) || fileIndent : fileIndent;
    const childIndent = node.object ? '\n' + '  '.repeat(depth + 1)
      : lineBreak + (arrayChildIndent ?? arrayParentIndent + arrayIndentUnit);
    let result = raw[node.start];
    let previous = -1;
    for (const [index, key] of keys.entries()) {
      const position = identities ? identities.get(after[key].id) : addresses.get(key);
      const entry = entries[position];
      if (identities && entry) {
        const prefix = position === 0 ? raw.slice(node.start + 1, entry.start)
          : raw.slice(entries[position - 1].node.end, entry.start);
        result += position === 0 ? (index ? ',' : '') + prefix
          : index ? prefix : prefix.replace(',', '');
      } else if (index === 0) {
        result += entries.length && position === 0 ? raw.slice(node.start + 1, entry.start) : childIndent;
      } else {
        result += position !== undefined && previous === position - 1 && previous >= 0
          ? raw.slice(entries[previous].node.end, entry.start)
          : ',' + childIndent;
      }
      if (entry) {
        result += raw.slice(entry.start, entry.node.start) +
          render(entry.node, before[entry.key], after[key], input?.[key], depth + 1);
      } else {
        const value = JSON.stringify(after[key], null, node.object ? 2 : arrayIndentUnit).replaceAll('\n', childIndent);
        result += node.object ? JSON.stringify(key) + ': ' + value : value;
      }
      previous = position;
    }
    const last = entries.at(-1);
    const tail = last ? raw.slice(last.node.end, node.end - 1)
      : node.object ? '\n' + '  '.repeat(depth) : lineBreak + arrayParentIndent;
    return result + tail + raw[node.end - 1];
  }

  return raw.slice(0, root.start) + render(root, data, next, intended, 0) + raw.slice(root.end);
}
