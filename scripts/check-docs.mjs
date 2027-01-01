import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { countLines, IGNORED_SYSTEM_FILES, sha256File, walkFiles as walkFilesBase } from './fs-utils.mjs';

const defaultRoot = fileURLToPath(new URL('../', import.meta.url));
const allowedDocsDirs = new Set(['architecture', 'plan', 'conventions', 'tasks', 'results', 'release', 'deploy', 'local']);
const allowedModuleDirs = new Set(['canvas', 'server-bridge', 'schema', 'runtime-mcp', 'engineering']);
const allowedRoleRootFiles = {
  plan: new Set(),
  conventions: new Set(),
  tasks: new Set(),
  results: new Set(),
};
const MAX_ARCHITECTURE_LINES = 200;
const MAX_AGENTS_LINES = 120;
const MAX_AGENTS_CHARS = 6000;
const REPO_PATH_PREFIX_RE = /^(?:packages|scripts|examples|docs)\/[A-Za-z0-9._\-\/\u4e00-\u9fff]+$/;
const IGNORED_REPO_PATH_PREFIXES = ['docs/local/', 'docs/tasks/', 'docs/results/'];
const forbiddenHome = '/' + 'Users' + '/';
const forbiddenPrivTmp = '/' + 'private' + '/tmp/';

function walkFiles(dir, prefix = '') {
  return walkFilesBase(dir, { prefix, skipNames: IGNORED_SYSTEM_FILES });
}

function stripFencedCode(text) {
  return text.replace(/```[\s\S]*?```/g, '');
}

function stripMarkdownCode(text) {
  return stripFencedCode(text).replace(/`[^`\n]+`/g, '');
}

function extractBacktickRepoPaths(raw) {
  const withoutFences = stripFencedCode(raw);
  const refs = [];
  for (const m of withoutFences.matchAll(/`([^`\n]+)`/g)) {
    const candidate = m[1].trim().split('#')[0];
    if (!candidate || candidate.includes('..') || candidate.startsWith('/')) continue;
    if (!REPO_PATH_PREFIX_RE.test(candidate)) continue;
    if (IGNORED_REPO_PATH_PREFIXES.some(prefix => candidate === prefix.slice(0, -1) || candidate.startsWith(prefix))) continue;
    if (candidate.split('/').includes('dist')) continue;
    refs.push(candidate);
  }
  return [...new Set(refs)];
}

function parseDesignFrontMatterKeys(designText) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(designText);
  if (!match) return { body: designText, tokens: {} };
  const fmLines = match[1].split(/\r?\n/);
  const tokens = { colors: [], rounded: [], spacing: [], motion: [] };
  let section = null;
  for (const line of fmLines) {
    const top = /^([a-z]+):\s*$/.exec(line);
    if (top) {
      section = Object.hasOwn(tokens, top[1]) ? top[1] : null;
      continue;
    }
    const keyMatch = /^  ([a-z][a-z0-9-]*):/.exec(line);
    if (section && keyMatch) tokens[section].push(keyMatch[1]);
  }
  return { body: designText.slice(match[0].length), tokens };
}

/**
 * Enforce repository documentation governance, pointer sync, DESIGN.md budgets/refs,
 * CSS token parity, active markdown relative links, and MIYOO_* env-var registration.
 */
export function docGovernanceViolations(rootDir = defaultRoot, { strictLegacy = false } = {}) {
  const errors = [];

  const root = path.join(rootDir, 'AGENTS.md');
  if (!lstatSync(root, { throwIfNoEntry: false })?.isFile()) {
    errors.push('指针目标 AGENTS.md 缺失或不是普通文件');
  } else {
    const agentsText = readFileSync(root, 'utf8');
    if (!agentsText.trim()) {
      errors.push('AGENTS.md 为空');
    } else {
      const agentsLines = countLines(agentsText);
      const agentsChars = [...agentsText].length;
      if (agentsLines > MAX_AGENTS_LINES) {
        errors.push(`AGENTS.md 超过 ${MAX_AGENTS_LINES} 行上限（${agentsLines} 行），请将低频细则下沉至 docs/conventions/engineering/`);
      }
      if (agentsChars > MAX_AGENTS_CHARS) {
        errors.push(`AGENTS.md 超过 ${MAX_AGENTS_CHARS} 字符上限（${agentsChars} 字符），请将低频细则下沉至 docs/conventions/engineering/`);
      }
    }
  }

  const claudePath = path.join(rootDir, 'CLAUDE.md');
  const geminiPath = path.join(rootDir, 'GEMINI.md');
  const pointers = [claudePath, geminiPath].filter(file => existsSync(file));
  for (const file of pointers) {
    if (!/^@AGENTS\.md(?:\s|$)/.test(readFileSync(file, 'utf8'))) {
      errors.push(path.basename(file) + ' 必须以 @AGENTS.md 开头');
    }
  }
  if (pointers.length === 2 && sha256File(claudePath) !== sha256File(geminiPath)) {
    errors.push('CLAUDE.md 与 GEMINI.md 内容不一致');
  }

  const docsDir = path.join(rootDir, 'docs');
  for (const entry of existsSync(docsDir) ? readdirSync(docsDir, { withFileTypes: true }) : []) {
    if (IGNORED_SYSTEM_FILES.has(entry.name)) continue;
    if (entry.isFile() && entry.name !== 'README.md') {
      errors.push(`docs/ 根目录只允许 README.md，发现多余文件：docs/${entry.name}`);
    } else if (entry.isDirectory() && !allowedDocsDirs.has(entry.name)) {
      errors.push(`docs/ 一级目录不在白名单中：docs/${entry.name}`);
    }
  }

  for (const role of ['plan', 'conventions', 'tasks', 'results']) {
    const roleDir = path.join(docsDir, role);
    if (!existsSync(roleDir)) continue;
    for (const entry of readdirSync(roleDir, { withFileTypes: true })) {
      if (IGNORED_SYSTEM_FILES.has(entry.name)) continue;
      if (entry.isDirectory() && !allowedModuleDirs.has(entry.name)) {
        errors.push(`docs/${role}/ 二级模块目录不在白名单中：docs/${role}/${entry.name}`);
      } else if (entry.isFile()) {
        const rel = `docs/${role}/${entry.name}`;
        const allowed = allowedRoleRootFiles[role]?.has(entry.name);
        if (!allowed || (strictLegacy && (role === 'tasks' || role === 'results'))) {
          errors.push(`docs/${role}/ 根目录文件违反二维归属：${rel}`);
        }
      }
    }
  }

  for (const rel of walkFiles(path.join(docsDir, 'results'))) {
    if (!rel.endsWith('.md')) errors.push(`docs/results/ 禁止提交非 .md 文件：docs/results/${rel}`);
  }

  const implStages = new Map();
  const reviewStages = new Map();
  for (const rel of walkFiles(path.join(docsDir, 'tasks'))) {
    if (!rel.endsWith('.md')) continue;
    const base = path.basename(rel);
    const match = /^任务书-([PS]\d+(?:[a-z]\d*[a-z]?|\d*[a-z]?))/.exec(base);
    if (!match) continue;
    const isReview = /(?:独立评审|独立复审|规格评审)(?!问题修复)/.test(base);
    const bucket = isReview ? reviewStages : implStages;
    bucket.set(match[1], [...(bucket.get(match[1]) || []), `docs/tasks/${rel}`]);
  }
  for (const [label, bucket] of [['实现任务书', implStages], ['评审任务书', reviewStages]]) {
    for (const [id, paths] of bucket) {
      if (paths.length > 1) errors.push(`docs/tasks/ 阶段编号 ${id}（${label}）重复：${paths.join(' vs ')}`);
    }
  }

  const canvasDocsDir = path.join(docsDir, 'conventions/canvas');
  const designPath = path.join(canvasDocsDir, 'DESIGN.md');
  if (existsSync(designPath)) {
    const designText = readFileSync(designPath, 'utf8');
    const charCount = [...designText].length;
    if (charCount > 24000) errors.push(`DESIGN.md 超过 24000 字符上限：${charCount}`);
    const { body, tokens } = parseDesignFrontMatterKeys(designText);
    const bodyLines = body.split(/\r?\n/).length;
    if (bodyLines > 320) errors.push(`DESIGN.md 正文超过 320 行上限：${bodyLines}`);

    const cleanBody = stripMarkdownCode(body);
    for (const m of cleanBody.matchAll(/(?:^|[\s(（【"'：:])@([^\s)`'",;；，。、）\]】]+\.md)/g)) {
      const ref = m[1];
      if (ref.startsWith('/') || ref.split('/').includes('..')) {
        errors.push(`DESIGN.md @ 引用路径越界或为绝对路径：@${ref}`);
        continue;
      }
      if (!existsSync(path.join(canvasDocsDir, ref))) {
        errors.push(`DESIGN.md @ 引用目标不存在：@${ref}`);
      }
    }

    const tokensCssPath = path.join(rootDir, 'packages/canvas/src/tokens.css');
    if (existsSync(tokensCssPath)) {
      const css = readFileSync(tokensCssPath, 'utf8');
      for (const k of tokens.colors ?? []) {
        if (!css.includes(`--colors-${k}:`)) errors.push(`tokens.css 缺少 DESIGN.md 颜色变量：--colors-${k}`);
      }
      for (const k of tokens.rounded ?? []) {
        if (!css.includes(`--rounded-${k}:`)) errors.push(`tokens.css 缺少 DESIGN.md 圆角变量：--rounded-${k}`);
      }
      for (const k of tokens.spacing ?? []) {
        if (!css.includes(`--spacing-${k}:`) && !css.includes(`--${k}:`)) {
          errors.push(`tokens.css 缺少 DESIGN.md 间距变量：--spacing-${k} / --${k}`);
        }
      }
      for (const k of tokens.motion ?? []) {
        if (!css.includes(`--motion-${k}:`)) errors.push(`tokens.css 缺少 DESIGN.md 动效变量：--motion-${k}`);
      }
    }
  }

  const specDir = path.join(canvasDocsDir, '规格');
  if (existsSync(specDir)) {
    for (const rel of walkFiles(specDir)) {
      if (!rel.endsWith('.md')) continue;
      const chars = [...readFileSync(path.join(specDir, rel), 'utf8')].length;
      if (chars > 8000) errors.push(`规格文件超过 8000 字符上限（${chars}）：docs/conventions/canvas/规格/${rel}`);
    }
  }

  const archDir = path.join(docsDir, 'architecture');
  if (existsSync(archDir)) {
    for (const rel of walkFiles(archDir)) {
      if (!rel.endsWith('.md')) {
        errors.push(`docs/architecture/ 只允许存放 .md 文档：docs/architecture/${rel}`);
        continue;
      }
      const lines = countLines(readFileSync(path.join(archDir, rel), 'utf8'));
      if (lines > MAX_ARCHITECTURE_LINES) {
        errors.push(`架构文档超过 ${MAX_ARCHITECTURE_LINES} 行上限（${lines}）：docs/architecture/${rel}`);
      }
    }
    const archMapPath = path.join(archDir, '架构与功能地图.md');
    if (existsSync(archMapPath)) {
      const featuresDir = path.join(archDir, 'features');
      const archCorpus = [
        readFileSync(archMapPath, 'utf8'),
        ...(existsSync(featuresDir)
          ? walkFiles(featuresDir).filter(f => f.endsWith('.md')).map(f => readFileSync(path.join(featuresDir, f), 'utf8'))
          : []),
      ].join('\n');
      for (const relParent of ['packages/canvas/src', 'packages/server/src/domains']) {
        const absParent = path.join(rootDir, relParent);
        if (!existsSync(absParent)) continue;
        for (const entry of readdirSync(absParent, { withFileTypes: true })) {
          if (!entry.isDirectory() || IGNORED_SYSTEM_FILES.has(entry.name)) continue;
          const fullRel = `${relParent}/${entry.name}`;
          if (!archCorpus.includes(fullRel)) {
            errors.push(`架构地图未覆盖一级目录：${fullRel}（请在 docs/architecture/架构与功能地图.md 或 features/*.md 中登记）`);
          }
        }
      }
    }
  }

  const activeDocs = [
    'README.md', 'packages/schema/README.md',
    'AGENTS.md',
    'CLAUDE.md',
    'GEMINI.md',
    'docs/README.md',
    'packages/mcp/guide.md',
    ...walkFiles(archDir).filter(f => f.endsWith('.md')).map(f => `docs/architecture/${f}`),
    ...walkFiles(path.join(docsDir, 'conventions')).filter(f => f.endsWith('.md')).map(f => `docs/conventions/${f}`),
    ...walkFiles(path.join(docsDir, 'plan')).filter(f => f.endsWith('.md')).map(f => `docs/plan/${f}`),
  ].filter(rel => rel === 'AGENTS.md' ? lstatSync(root, { throwIfNoEntry: false })?.isFile() : existsSync(path.join(rootDir, rel)));

  for (const rel of activeDocs) {
    const raw = readFileSync(path.join(rootDir, rel), 'utf8');
    const clean = stripMarkdownCode(raw);
    if (clean.includes(forbiddenHome)) errors.push(`现行文档出现本机用户目录前缀：${rel}`);
    if (clean.includes(forbiddenPrivTmp)) errors.push(`现行文档出现本机临时路径：${rel}`);
    const linkScan = stripMarkdownCode(stripFencedCode(raw).replace(/\[`([^`\n]+)`\]\(/g, '[$1]('));
    for (const m of linkScan.matchAll(/\[[^\]]+\]\(([^)]+)\)/g)) {
      const target = m[1].trim();
      if (/^(?:https?:|mailto:|#|<)/.test(target) || target.includes('<')) continue;
      const filePart = decodeURIComponent(target.split('#')[0]);
      if (!filePart) continue;
      const resolved = path.resolve(path.dirname(path.join(rootDir, rel)), filePart);
      if (path.relative(path.resolve(rootDir), resolved).split(path.sep)[0] === '..') {
        errors.push('文档链接越界：' + rel + ' -> ' + target);
      } else if (!existsSync(resolved)) errors.push(`文档链接断链：${rel} -> (${target})`);
    }
    for (const repoRel of extractBacktickRepoPaths(raw)) {
      const resolved = path.resolve(rootDir, repoRel);
      if (path.relative(path.resolve(rootDir), resolved).split(path.sep)[0] === '..') {
        errors.push(`文档引用路径越界：${rel} -> \`${repoRel}\``);
      } else if (!existsSync(resolved)) {
        errors.push(`文档引用路径不存在：${rel} -> \`${repoRel}\``);
      }
    }
  }

  if (strictLegacy) {
    for (const folder of ['tasks', 'results']) {
      for (const rel of walkFiles(path.join(docsDir, folder))) {
        if (!rel.endsWith('.md')) continue;
        const fullRel = `docs/${folder}/${rel}`;
        const text = readFileSync(path.join(rootDir, fullRel), 'utf8');
        if (text.includes(forbiddenHome)) errors.push(`历史文档出现本机用户目录前缀：${fullRel}`);
        if (text.includes(forbiddenPrivTmp)) errors.push(`历史文档出现本机临时路径：${fullRel}`);
      }
    }
  }

  {
    // 已登记的 MIYOO_* 环境变量（含 #28 新增：AGENT_ID/ORCA_SESSION_ID 用于 MCP 修改单调用者身份，PROFILE 指定配置目录，E2E_SHOT_DIR 指定 E2E 截图输出目录；#157 新增公网评审台参数）
    const registered = new Set(['HOME', 'PROJECT', 'SERVER', 'PORT', 'IDLE_MS', 'CANVAS_DIST',
      'CHROME', 'CHROME_PATH', 'SNAPSHOT_CONCURRENCY', 'SNAPSHOT_TTL_MS', 'DECOUPLE_WORDLIST', 'FILL_CONTROL_OVERRIDE',
      'AGENT_ID', 'ORCA_SESSION_ID', 'PROFILE', 'E2E_SHOT_DIR', 'FIGMA_TOKEN',
      'BASE_DOMAIN', 'PUBLIC_PROTOCOL', 'PUBLIC_PORT', 'BIND_HOST', 'SERVER_MODE', 'CLOUD_CONFIG',
      'SESSION_SECRET', 'SYNC_TOKEN', 'PUBLIC_ADMIN_TOKEN',
      'VOICE_API_BASE_URL', 'VOICE_API_KEY', 'VOICE_MODEL', 'VOICE_SYSTEM_PROMPT', 'VOICE_ALLOW_NO_KEY', 'VOICE_PREFER_STT',
      'STT_API_BASE_URL', 'STT_API_KEY', 'STT_MODEL', 'STT_ALLOW_NO_KEY', 'STT_MODEL_PATH'].map(name => 'MIYOO_' + name));
    for (const dir of ['packages', 'scripts']) {
      const baseDir = path.join(rootDir, dir);
      if (!existsSync(baseDir)) continue;
      for (const rel of walkFiles(baseDir)) {
        if (rel.includes('dist/') || rel.includes('node_modules/') || rel.endsWith('.test.mjs')) continue;
        if (!/\.(?:mjs|js|jsx|ts|tsx|json)$/.test(rel)) continue;
        const content = readFileSync(path.join(baseDir, rel), 'utf8');
        for (const m of content.matchAll(/(?<![A-Za-z0-9_])(MIYOO_[A-Z0-9_]+)\b/g)) {
          if (!registered.has(m[1])) {
            errors.push(`代码使用的环境变量未登记：${dir}/${rel} -> ${m[1]}`);
          }
        }
      }
    }
  }

  return errors.sort();
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const strictLegacy = process.argv.includes('--strict-legacy');
  const rootArg = process.argv.slice(2).find(a => !a.startsWith('--'));
  const errors = docGovernanceViolations(rootArg || defaultRoot, { strictLegacy });
  if (errors.length) {
    console.error(errors.join('\n'));
    process.exitCode = 1;
  } else {
    console.log('实测 文档治理、指针同步、Token 与链接检查通过');
  }
}
