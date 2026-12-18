import { readFile } from 'node:fs/promises';
import path from 'node:path';

const VERSION_HEADER_RE = /^##\s+\[?v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\]?(?:\s*(?:-\s*([^\s]+)|[（(]\s*([^）)]+?)\s*[）)]))?\s*$/;
const SUB_HEADING_RE = /^###\s+(.+?)\s*$/;
const BULLET_RE = /^[-*]\s+(.+)$/;

const FIX_PREFIX_RE = /^(?:修复|解决|优化|恢复|改进|修正|完善|避免|防止|消除|拿掉|去掉|清理|缓解|兼容)/;
const FEATURE_PREFIX_RE = /^(?:新增|支持|升级|合并|重构|统一|分离|建立|首个|提供|接入|实现|引入|开放|改用|改为|项目|画板|容器|流程|评论|元素|右侧|开发|画布|插件|根地址|安装版|验证)/;
const UPGRADE_TIP_RE = /^(?:升级提示|升级须知)[：:]/;

/**
 * 将单条更新说明按语义归类为 features（新增功能）、fixes（优化与修复）或 upgradeTips（升级提示）。
 */
export function classifyChangelogItem(text, sectionHint = null) {
  const cleaned = String(text ?? '').trim();
  if (!cleaned) return null;
  if (UPGRADE_TIP_RE.test(cleaned)) {
    return { bucket: 'upgradeTips', text: cleaned.replace(UPGRADE_TIP_RE, '').trim() || cleaned };
  }
  if (sectionHint === 'features' || sectionHint === 'fixes') {
    return { bucket: sectionHint, text: cleaned };
  }
  if (FIX_PREFIX_RE.test(cleaned)) {
    return { bucket: 'fixes', text: cleaned };
  }
  if (FEATURE_PREFIX_RE.test(cleaned)) {
    return { bucket: 'features', text: cleaned };
  }
  if (/(?:修复|解决|优化|恢复|改进)/.test(cleaned)) {
    return { bucket: 'fixes', text: cleaned };
  }
  return { bucket: 'features', text: cleaned };
}

function detectSectionHint(heading) {
  const normalized = String(heading ?? '').trim();
  if (/(?:修复|优化|改进|bug|fix)/i.test(normalized)) return 'fixes';
  if (/(?:新增|功能|特性|feature)/i.test(normalized)) return 'features';
  return null;
}

/**
 * 将单版本正文（如 GitHub Release body）归类为「新增功能」「优化与修复」「升级提示」。
 */
export function categorizeReleaseNotes(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) {
    return { features: [], fixes: [], upgradeTips: [] };
  }
  const features = [];
  const fixes = [];
  const upgradeTips = [];
  let sectionHint = null;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const subMatch = SUB_HEADING_RE.exec(line);
    if (subMatch) {
      sectionHint = detectSectionHint(subMatch[1]);
      continue;
    }
    const bulletMatch = BULLET_RE.exec(line);
    if (!bulletMatch) continue;
    const classified = classifyChangelogItem(bulletMatch[1], sectionHint);
    if (!classified) continue;
    if (classified.bucket === 'features') features.push(classified.text);
    else if (classified.bucket === 'fixes') fixes.push(classified.text);
    else upgradeTips.push(classified.text);
  }
  return { features, fixes, upgradeTips };
}

/**
 * 解析 CHANGELOG.md，返回按文档顺序排列的版本条目列表。
 */
export function parseChangelogEntries(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return [];
  const entries = [];
  let current = null;
  let sectionHint = null;

  const flush = () => {
    if (!current) return;
    entries.push({
      version: current.version,
      date: current.date,
      ...categorizeReleaseNotes(current.lines.join('\n')),
    });
    current = null;
    sectionHint = null;
  };

  for (const rawLine of markdown.split(/\r?\n/)) {
    const headerMatch = VERSION_HEADER_RE.exec(rawLine.trim());
    if (headerMatch) {
      flush();
      current = {
        version: headerMatch[1],
        date: (headerMatch[2] || headerMatch[3] || '').trim() || null,
        lines: [],
      };
      continue;
    }
    if (!current) continue;
    const subMatch = SUB_HEADING_RE.exec(rawLine.trim());
    if (subMatch) {
      sectionHint = detectSectionHint(subMatch[1]);
    }
    if (sectionHint || rawLine.trim()) {
      current.lines.push(rawLine);
    }
  }
  flush();
  return entries;
}

/**
 * 从插件根目录读取并解析 CHANGELOG.md。
 */
export async function loadPluginChangelog(pluginRoot, currentVersion) {
  try {
    const content = await readFile(path.join(pluginRoot, 'CHANGELOG.md'), 'utf8');
    const entries = parseChangelogEntries(content);
    const current = entries.find(item => item.version === currentVersion) ?? entries[0] ?? null;
    const history = entries.filter(item => item !== current);
    return { current, history };
  } catch {
    return { current: null, history: [] };
  }
}
