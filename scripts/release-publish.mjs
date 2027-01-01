import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildReleaseBranch, DEFAULT_RELEASE_BRANCH } from './release-branch.mjs';
import { bumpReleaseVersion, isValidSemver } from './release-bump.mjs';

const defaultRoot = path.resolve(fileURLToPath(new URL('../', import.meta.url)));

export const ALLOWED_STAGES = new Set(['prepare', 'publish', 'all']);
export const ALLOWED_PREPARE_DIRTY_FILES = new Set([
  'CHANGELOG.md',
  'docs/release/未发布变更.md',
]);

export const USAGE = '用法：npm run release:publish -- <x.y.z> [--stage prepare|publish|all] [--from <branch>] [--no-push] [--no-main-push] [--dry-run] [--json] [--root <dir>] [--help]';

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePosix(filePath) {
  return filePath.replace(/\\/g, '/').replace(/^\.\//, '');
}

function safeRealpath(targetPath) {
  try {
    return realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

export const MAX_CHANGELOG_ITEMS = 8;
export const MAX_CHANGELOG_ITEM_CHARS = 35;

export function hasChangelogVersion(changelogText, version) {
  if (typeof changelogText !== 'string' || !isValidSemver(version)) return false;
  const headingPattern = new RegExp(`^##\\s+(?:\\[?v?${escapeRegExp(version)}\\]?)(?:\\s|$)`, 'm');
  return headingPattern.test(changelogText);
}

/**
 * Extract the markdown body for a specific release version heading in CHANGELOG.md.
 */
export function extractChangelogSection(changelogText, version) {
  if (typeof changelogText !== 'string' || !isValidSemver(version)) return null;
  const headingPattern = new RegExp(`^##\\s+(?:\\[?v?${escapeRegExp(version)}\\]?)(?:[ \\t][^\\r\\n]*)?\\r?\\n`, 'm');
  const match = headingPattern.exec(changelogText);
  if (!match) return null;
  const rest = changelogText.slice(match.index + match[0].length);
  const nextHeading = /^##\s+/m.exec(rest);
  return nextHeading ? rest.slice(0, nextHeading.index) : rest;
}

/**
 * Validate release changelog conciseness before bumping/publishing:
 * - Must contain `### 新增功能` or `### 优化与修复`
 * - Total bullet items <= 8 (and >= 1)
 * - Each item body (stripping bullet, `**短标题**：`, trailing `（#n）`/`(#n)`, and trailing punctuation) <= 35 chars
 */
export function validateChangelogSection(changelogText, version) {
  const section = extractChangelogSection(changelogText, version);
  if (section === null) {
    return [`CHANGELOG.md 缺少目标版本标题（v${version}）`];
  }
  const errors = [];
  if (!/^###\s+(?:新增功能|优化与修复)\s*$/m.test(section)) {
    errors.push(`CHANGELOG.md v${version} 必须包含 "### 新增功能" 或 "### 优化与修复" 分组`);
  }
  const bullets = section.split(/\r?\n/).filter(line => /^\s*-\s+\S/.test(line));
  if (bullets.length === 0) {
    errors.push(`CHANGELOG.md v${version} 缺少变更条目（至少 1 条）`);
  } else if (bullets.length > MAX_CHANGELOG_ITEMS) {
    errors.push(`CHANGELOG.md v${version} 总条目数超出上限：${bullets.length} 条（上限 ${MAX_CHANGELOG_ITEMS} 条），请合并零碎微调`);
  }
  for (const rawBullet of bullets) {
    const withoutBullet = rawBullet.replace(/^\s*-\s+/, '');
    const withoutRefs = withoutBullet
      .replace(/[（(]\s*#\d+(?:[、,，\s]+#\d+)*\s*[）)]/g, '')
      .replace(/[。；，、：:\s]+$/g, '');
    const bodyOnly = withoutRefs
      .replace(/^\*\*[^*]+\*\*[：:]\s*/, '')
      .replace(/\*\*/g, '')
      .trim();
    const bodyLen = [...bodyOnly].length;
    if (bodyLen > MAX_CHANGELOG_ITEM_CHARS) {
      errors.push(`CHANGELOG.md v${version} 单条正文超过 ${MAX_CHANGELOG_ITEM_CHARS} 字上限（${bodyLen} 字）：${bodyOnly}`);
    }
  }
  return errors;
}

export function parsePorcelainStatusZ(output) {
  if (!output) return [];
  const tokens = output.split('\0');
  const files = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (!entry) continue;
    const status = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (filePath) {
      files.push(normalizePosix(filePath));
    }
    if (status.includes('R') || status.includes('C')) {
      i += 1;
    }
  }
  return Array.from(new Set(files));
}

export function getUnexpectedDirtyFiles(files, allowed = ALLOWED_PREPARE_DIRTY_FILES) {
  return files.filter(file => !allowed.has(normalizePosix(file)));
}

export function parseWorktreeList(porcelainOutput) {
  if (!porcelainOutput) return [];
  const worktrees = [];
  let current = null;
  for (const rawLine of porcelainOutput.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      if (current) worktrees.push(current);
      current = null;
      continue;
    }
    if (line.startsWith('worktree ')) {
      if (current) worktrees.push(current);
      current = { path: line.slice('worktree '.length), head: null, branch: null };
    } else if (current && line.startsWith('HEAD ')) {
      current.head = line.slice('HEAD '.length);
    } else if (current && line.startsWith('branch ')) {
      current.branch = line.slice('branch '.length);
    }
  }
  if (current) worktrees.push(current);
  return worktrees;
}

export function findBranchWorktree(worktrees, branchName, currentRoot) {
  const targetRef = branchName.startsWith('refs/') ? branchName : `refs/heads/${branchName}`;
  const currentReal = safeRealpath(currentRoot);
  return worktrees.find(wt => wt.branch === targetRef && safeRealpath(wt.path) !== currentReal) ?? null;
}

function defaultRunGit(rootDir, args) {
  return execFileSync('git', args, {
    cwd: rootDir,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trimEnd();
}

function defaultRunCommand(rootDir, cmd, args, { quiet = false } = {}) {
  execFileSync(cmd, args, {
    cwd: rootDir,
    stdio: quiet ? 'ignore' : 'inherit',
  });
}

function readPackageVersion(rootDir) {
  const pkgPath = path.join(rootDir, 'package.json');
  if (!existsSync(pkgPath)) {
    throw new Error('缺少根目录 package.json');
  }
  const pkg = JSON.parse(readFileSync(pkgPath, 'utf8'));
  return pkg.version;
}

function resolveLocalBranchCommit(rootDir, branchName, runGit) {
  try {
    return runGit(rootDir, ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}^{commit}`]).trim() || null;
  } catch {
    return null;
  }
}

function checkLocalTagState(rootDir, version, runGit, targetCommit = null) {
  const tagName = `v${version}`;
  let tagCommit = null;
  try {
    tagCommit = runGit(rootDir, ['rev-parse', '--verify', '--quiet', `refs/tags/${tagName}^{commit}`]).trim() || null;
  } catch {
    tagCommit = null;
  }
  if (!tagCommit) {
    return { tagName, exists: false, matchesTarget: false, tagCommit: null, targetCommit };
  }
  const matchesTarget = targetCommit ? tagCommit === targetCommit : false;
  return { tagName, exists: true, matchesTarget, tagCommit, targetCommit };
}

function getPrepareGateCommands(rootDir = defaultRoot) {
  const cmds = [
    ['npm', ['run', 'build']],
    ['npm', ['test']],
    ['npm', ['run', 'lint:full']],
    ['npm', ['run', 'check:coverage']],
    ['npm', ['run', 'check:conventions:dist']],
  ];
  if (existsSync(path.join(rootDir, 'apps', 'site', 'vite.config.ts'))) {
    cmds.push(['npm', ['--prefix', 'apps/site', 'run', 'typecheck']]);
    cmds.push(['npm', ['--prefix', 'apps/site', 'run', 'build']]);
  }
  return cmds;
}

export function validateSiteSyncForRelease(rootDir, version) {
  const errors = [];
  const siteDataPath = path.join(rootDir, 'apps', 'site', 'src', 'data', 'siteData.ts');
  if (existsSync(siteDataPath)) {
    const siteData = readFileSync(siteDataPath, 'utf8');
    const isDynamic = /export const CURRENT_VERSION\s*=\s*`v\$\{rootPkg\.version\}`/.test(siteData);
    const literalMatch = siteData.match(/export const CURRENT_VERSION\s*=\s*['"]v?([^'"]+)['"]/);
    if (!isDynamic && (!literalMatch || literalMatch[1] !== version)) {
      errors.push(`apps/site/src/data/siteData.ts CURRENT_VERSION 未与目标版本 v${version} 对齐`);
    }
  }
  const siteChangelogPath = path.join(rootDir, 'apps', 'site', 'src', 'data', 'changelogData.ts');
  if (existsSync(siteChangelogPath)) {
    const siteChangelog = readFileSync(siteChangelogPath, 'utf8');
    const parsesRootChangelog = /from\s+['"]\.\.\/\.\.\/\.\.\/\.\.\/CHANGELOG\.md\?raw['"]/.test(siteChangelog);
    const hasExplicitVersion = siteChangelog.includes(`'v${version}'`) || siteChangelog.includes(`"v${version}"`);
    if (!parsesRootChangelog && !hasExplicitVersion) {
      errors.push(`apps/site/src/data/changelogData.ts 未直接解析根仓 CHANGELOG.md 且缺少 v${version}`);
    }
  }
  return errors;
}

export function runPrepareStage({
  version,
  rootDir = defaultRoot,
  push = true,
  dryRun = false,
  quiet = false,
  runGit = defaultRunGit,
  runCommand = defaultRunCommand,
  bumpVersion = bumpReleaseVersion,
}) {
  if (!isValidSemver(version)) {
    throw new Error(`非法版本号 "${version}"：须符合 semver 格式（例如 0.10.2，不要带 v 前缀）`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const statusFiles = parsePorcelainStatusZ(runGit(resolvedRoot, ['status', '--porcelain=v1', '-z', '-uall']));
  const unexpectedDirty = getUnexpectedDirtyFiles(statusFiles);
  if (unexpectedDirty.length > 0) {
    throw new Error(`工作区存在未预期的改动，无法执行 prepare：${unexpectedDirty.join(', ')}`);
  }

  const changelogPath = path.join(resolvedRoot, 'CHANGELOG.md');
  if (!existsSync(changelogPath)) {
    throw new Error('缺少根目录 CHANGELOG.md');
  }
  const changelogText = readFileSync(changelogPath, 'utf8');
  if (!hasChangelogVersion(changelogText, version)) {
    throw new Error(`CHANGELOG.md 缺少目标版本标题（期望匹配 ^##\\s+(?:\\[?v?${version}\\]?)(?:\\s|$)）`);
  }
  const changelogErrors = validateChangelogSection(changelogText, version);
  if (changelogErrors.length > 0) {
    throw new Error(`CHANGELOG.md 精简门禁未通过：\n${changelogErrors.join('\n')}`);
  }
  const siteSyncErrors = validateSiteSyncForRelease(resolvedRoot, version);
  if (siteSyncErrors.length > 0) {
    throw new Error(`官网版本/更新日志同步门禁未通过：\n${siteSyncErrors.join('\n')}`);
  }

  const currentBranch = runGit(resolvedRoot, ['branch', '--show-current']).trim();
  if (!currentBranch) {
    throw new Error('当前处于游离 HEAD 状态，请先切换到版本分支或 main');
  }

  const gateCommands = getPrepareGateCommands(resolvedRoot);
  const plan = [
    `bumpReleaseVersion(${version})`,
    ...gateCommands.map(([cmd, args]) => `${cmd} ${args.join(' ')}`),
    `commit "release: prepare v${version}" (if changed)`,
    ...(push ? [`git push -u origin ${currentBranch}`] : []),
  ];

  if (dryRun) {
    return {
      ok: true,
      stage: 'prepare',
      version,
      branch: currentBranch,
      dryRun: true,
      push,
      allowedDirtyFiles: statusFiles,
      plan,
    };
  }

  const bumpResult = bumpVersion(version, resolvedRoot);
  for (const [cmd, args] of gateCommands) {
    runCommand(resolvedRoot, cmd, args, { quiet });
  }

  const postStatusFiles = parsePorcelainStatusZ(runGit(resolvedRoot, ['status', '--porcelain=v1', '-z', '-uall']));
  const filesToStage = Array.from(new Set([
    ...bumpResult.updatedFiles.map(normalizePosix),
    ...postStatusFiles.filter(file => ALLOWED_PREPARE_DIRTY_FILES.has(file)),
  ])).filter(file => existsSync(path.join(resolvedRoot, file)));

  if (filesToStage.length > 0) {
    runGit(resolvedRoot, ['add', '--', ...filesToStage]);
  }

  const stagedRaw = runGit(resolvedRoot, ['diff', '--cached', '--name-only']).trim();
  const stagedFiles = stagedRaw ? stagedRaw.split(/\r?\n/).filter(Boolean) : [];
  let committed = false;
  let commitSha;
  if (stagedFiles.length > 0) {
    runGit(resolvedRoot, ['commit', '-m', `release: prepare v${version}`]);
    committed = true;
    commitSha = runGit(resolvedRoot, ['rev-parse', 'HEAD']).trim();
  } else {
    commitSha = runGit(resolvedRoot, ['rev-parse', 'HEAD']).trim();
  }

  if (push) {
    runGit(resolvedRoot, ['push', '-u', 'origin', currentBranch]);
  }

  return {
    ok: true,
    stage: 'prepare',
    version,
    branch: currentBranch,
    dryRun: false,
    push,
    committed,
    commitSha,
    updatedFiles: bumpResult.updatedFiles,
    stagedFiles,
  };
}

export function runPublishStage({
  version,
  rootDir = defaultRoot,
  from = null,
  push = true,
  pushMain = true,
  dryRun = false,
  quiet = false,
  skipVersionCheck = false,
  releaseBranch = DEFAULT_RELEASE_BRANCH,
  runGit = defaultRunGit,
  runCommand = defaultRunCommand,
  buildBranch = buildReleaseBranch,
}) {
  if (!isValidSemver(version)) {
    throw new Error(`非法版本号 "${version}"：须符合 semver 格式（例如 0.10.2，不要带 v 前缀）`);
  }
  const resolvedRoot = path.resolve(rootDir);
  const statusFiles = parsePorcelainStatusZ(runGit(resolvedRoot, ['status', '--porcelain=v1', '-z', '-uall']));
  if (statusFiles.length > 0) {
    throw new Error(`工作区不干净，无法执行 publish：${statusFiles.join(', ')}`);
  }

  const currentBranch = runGit(resolvedRoot, ['branch', '--show-current']).trim();
  if (currentBranch !== 'main') {
    throw new Error(`publish 阶段必须在 main 分支运行，当前分支为：${currentBranch || '(detached HEAD)'}`);
  }

  if (from) {
    if (from === 'main') {
      throw new Error('--from 不能指定为 main 本身');
    }
    try {
      runGit(resolvedRoot, ['rev-parse', '--verify', '--quiet', from]);
    } catch {
      throw new Error(`--from 分支或提交不存在：${from}`);
    }
  }

  const releaseHeadCommit = resolveLocalBranchCommit(resolvedRoot, releaseBranch, runGit);
  const tagState = checkLocalTagState(resolvedRoot, version, runGit, releaseHeadCommit);
  if (tagState.exists && releaseHeadCommit && !tagState.matchesTarget) {
    throw new Error(`本地 Tag ${tagState.tagName} 已存在且指向其他提交 (${tagState.tagCommit.slice(0, 7)})`);
  }

  if (!skipVersionCheck && !from) {
    const pkgVersion = readPackageVersion(resolvedRoot);
    if (pkgVersion !== version) {
      throw new Error(`根目录 package.json 版本号为 ${pkgVersion}，与目标版本 ${version} 不一致`);
    }
  }

  const plannedPushRefs = pushMain ? ['main', tagState.tagName, releaseBranch] : [tagState.tagName, releaseBranch];
  const plan = [
    ...(from ? [`git merge --no-ff ${from} -m "Merge ${from}: release v${version}"`] : []),
    `verify package.json version === ${version}`,
    'npm run build',
    `buildReleaseBranch(${releaseBranch})`,
    `git tag ${tagState.tagName} <${releaseBranch}-commit> (idempotent if ${releaseBranch} commit matches)`,
    ...(push ? [`git push origin ${plannedPushRefs.join(' ')}`] : []),
  ];

  if (dryRun) {
    return {
      ok: true,
      stage: 'publish',
      version,
      branch: currentBranch,
      from,
      dryRun: true,
      push,
      pushMain,
      tagName: tagState.tagName,
      tagReused: tagState.exists && tagState.matchesTarget,
      plan,
    };
  }

  let merged = false;
  if (from) {
    try {
      runGit(resolvedRoot, ['merge', '--no-ff', from, '-m', `Merge ${from}: release v${version}`]);
      merged = true;
    } catch (error) {
      try {
        runGit(resolvedRoot, ['merge', '--abort']);
      } catch {
        // Ignore abort failure when merge did not enter conflict state.
      }
      throw new Error(`合并分支 ${from} 到 main 失败，已中止合并：${error.message}`);
    }
  }

  const pkgVersion = readPackageVersion(resolvedRoot);
  if (pkgVersion !== version) {
    throw new Error(`根目录 package.json 版本号为 ${pkgVersion}，与目标版本 ${version} 不一致`);
  }

  runCommand(resolvedRoot, 'npm', ['run', 'build'], { quiet });
  const branchResult = buildBranch({ rootDir: resolvedRoot, branch: releaseBranch, checkDist: true });

  const postTagState = checkLocalTagState(resolvedRoot, version, runGit, branchResult.commitSha);
  let tagReused = false;
  if (postTagState.exists) {
    if (!postTagState.matchesTarget) {
      throw new Error(`本地 Tag ${postTagState.tagName} 已存在且指向其他提交 (${postTagState.tagCommit.slice(0, 7)})`);
    }
    tagReused = true;
  } else {
    runGit(resolvedRoot, ['tag', postTagState.tagName, branchResult.commitSha]);
  }

  if (push) {
    const pushRefs = pushMain
      ? ['main', postTagState.tagName, releaseBranch]
      : [postTagState.tagName, releaseBranch];
    runGit(resolvedRoot, ['push', 'origin', ...pushRefs]);
  }

  const commitSha = runGit(resolvedRoot, ['rev-parse', 'HEAD']).trim();
  return {
    ok: true,
    stage: 'publish',
    version,
    branch: currentBranch,
    from,
    merged,
    dryRun: false,
    push,
    pushMain,
    commitSha,
    tagName: postTagState.tagName,
    tagReused,
    releaseBranch: branchResult.branch,
    releaseCommitSha: branchResult.commitSha,
  };
}

export function runReleasePublish({
  version,
  stage = 'all',
  from = null,
  push = true,
  pushMain = true,
  dryRun = false,
  quiet = false,
  rootDir = defaultRoot,
  releaseBranch = DEFAULT_RELEASE_BRANCH,
  runGit = defaultRunGit,
  runCommand = defaultRunCommand,
  bumpVersion = bumpReleaseVersion,
  buildBranch = buildReleaseBranch,
}) {
  if (!isValidSemver(version)) {
    throw new Error(`非法版本号 "${version}"：须符合 semver 格式（例如 0.10.2，不要带 v 前缀）`);
  }
  if (!ALLOWED_STAGES.has(stage)) {
    throw new Error(`不支持的阶段 "${stage}"，可选：prepare | publish | all`);
  }

  const resolvedRoot = path.resolve(rootDir);
  if (stage === 'prepare') {
    return runPrepareStage({ version, rootDir: resolvedRoot, push, dryRun, quiet, runGit, runCommand, bumpVersion });
  }
  if (stage === 'publish') {
    return runPublishStage({
      version,
      rootDir: resolvedRoot,
      from,
      push,
      pushMain,
      dryRun,
      quiet,
      releaseBranch,
      runGit,
      runCommand,
      buildBranch,
    });
  }

  // stage === 'all'
  const currentBranch = runGit(resolvedRoot, ['branch', '--show-current']).trim();
  if (!currentBranch) {
    throw new Error('当前处于游离 HEAD 状态，请先切换到版本分支或 main');
  }

  if (currentBranch === 'main') {
    const prepareResult = runPrepareStage({
      version,
      rootDir: resolvedRoot,
      push,
      dryRun,
      quiet,
      runGit,
      runCommand,
      bumpVersion,
    });
    const publishResult = runPublishStage({
      version,
      rootDir: resolvedRoot,
      from: null,
      push,
      pushMain,
      dryRun,
      quiet,
      skipVersionCheck: dryRun,
      releaseBranch,
      runGit,
      runCommand,
      buildBranch,
    });
    return {
      ok: true,
      stage: 'all',
      version,
      branch: currentBranch,
      dryRun,
      push,
      prepare: prepareResult,
      publish: publishResult,
    };
  }

  const worktrees = parseWorktreeList(runGit(resolvedRoot, ['worktree', 'list', '--porcelain']));
  const occupied = findBranchWorktree(worktrees, 'main', resolvedRoot);
  if (occupied) {
    throw new Error([
      `main 分支已在其他 worktree 检出（${occupied.path}），无法在当前分支一步完成 all 发版。`,
      `请改为两步执行：`,
      `1) 在当前版本工作区：npm run release:publish -- ${version} --stage prepare`,
      `2) 在主仓 main 分支：npm run release:publish -- ${version} --stage publish --from ${currentBranch}`,
    ].join('\n'));
  }

  const prepareResult = runPrepareStage({
    version,
    rootDir: resolvedRoot,
    push,
    dryRun,
    quiet,
    runGit,
    runCommand,
    bumpVersion,
  });

  if (dryRun) {
    return {
      ok: true,
      stage: 'all',
      version,
      branch: currentBranch,
      dryRun: true,
      push,
      prepare: prepareResult,
      plan: [
        ...prepareResult.plan,
        'git checkout main',
        `publish --from ${currentBranch}`,
      ],
    };
  }

  runGit(resolvedRoot, ['checkout', 'main']);
  const publishResult = runPublishStage({
    version,
    rootDir: resolvedRoot,
    from: currentBranch,
    push,
    pushMain,
    dryRun: false,
    quiet,
    releaseBranch,
    runGit,
    runCommand,
    buildBranch,
  });

  return {
    ok: true,
    stage: 'all',
    version,
    branch: 'main',
    from: currentBranch,
    dryRun: false,
    push,
    prepare: prepareResult,
    publish: publishResult,
  };
}

export function parseCliArgs(argv) {
  const parsed = {
    help: false,
    version: null,
    stage: 'all',
    from: null,
    push: true,
    pushMain: true,
    dryRun: false,
    json: false,
    rootDir: defaultRoot,
  };
  const positional = [];

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      return { ...parsed, help: true };
    }
    if (arg === '--no-push') {
      parsed.push = false;
    } else if (arg === '--no-main-push') {
      parsed.pushMain = false;
    } else if (arg === '--dry-run') {
      parsed.dryRun = true;
    } else if (arg === '--json') {
      parsed.json = true;
    } else if (arg === '--stage') {
      const next = argv[++i];
      if (!next) throw new Error('--stage 缺少参数');
      parsed.stage = next;
    } else if (arg.startsWith('--stage=')) {
      const val = arg.slice('--stage='.length);
      if (!val) throw new Error('--stage 缺少参数');
      parsed.stage = val;
    } else if (arg === '--from') {
      const next = argv[++i];
      if (!next) throw new Error('--from 缺少分支名');
      parsed.from = next;
    } else if (arg.startsWith('--from=')) {
      const val = arg.slice('--from='.length);
      if (!val) throw new Error('--from 缺少分支名');
      parsed.from = val;
    } else if (arg === '--root') {
      const next = argv[++i];
      if (!next) throw new Error('--root 缺少目录参数');
      parsed.rootDir = path.resolve(next);
    } else if (arg.startsWith('--root=')) {
      const val = arg.slice('--root='.length);
      if (!val) throw new Error('--root 缺少目录参数');
      parsed.rootDir = path.resolve(val);
    } else if (arg.startsWith('-')) {
      throw new Error(`不支持的参数：${arg}`);
    } else {
      positional.push(arg);
    }
  }

  if (positional.length !== 1) {
    throw new Error(USAGE);
  }
  parsed.version = positional[0];
  if (!isValidSemver(parsed.version)) {
    throw new Error(`非法版本号 "${parsed.version}"：须符合 semver 格式（例如 0.10.2，不要带 v 前缀）`);
  }
  if (!ALLOWED_STAGES.has(parsed.stage)) {
    throw new Error(`不支持的阶段 "${parsed.stage}"，可选：prepare | publish | all`);
  }
  return parsed;
}

export function formatSummary(result) {
  const mode = result.dryRun ? ' [DRY-RUN]' : '';
  const lines = [`release:publish v${result.version} (${result.stage})${mode} — OK`];
  if (result.stage === 'prepare') {
    lines.push(`- branch: ${result.branch}, push: ${result.push}`);
    if (result.dryRun) {
      lines.push(`- steps: ${result.plan.length} (${result.plan.slice(0, 3).join(' -> ')}${result.plan.length > 3 ? ' -> ...' : ''})`);
    } else {
      lines.push(`- commit: ${result.commitSha.slice(0, 7)} (${result.committed ? 'created' : 'reused'})`);
    }
  } else if (result.stage === 'publish') {
    lines.push(`- branch: ${result.branch}${result.from ? `, from: ${result.from}` : ''}, push: ${result.push}`);
    if (result.dryRun) {
      lines.push(`- tag: ${result.tagName}${result.tagReused ? ' (reused)' : ''}, steps: ${result.plan.length}`);
    } else {
      lines.push(`- commit: ${result.commitSha.slice(0, 7)}, tag: ${result.tagName}${result.tagReused ? ' (reused)' : ''}, release: ${result.releaseCommitSha.slice(0, 7)}`);
    }
  } else {
    lines.push(`- branch: ${result.branch}${result.from ? `, from: ${result.from}` : ''}, push: ${result.push}`);
    if (result.dryRun) {
      const steps = result.plan ?? [...result.prepare.plan, ...result.publish.plan];
      lines.push(`- steps: ${steps.length} (prepare -> publish)`);
    } else {
      lines.push(`- prepare: ${result.prepare.commitSha.slice(0, 7)} (${result.prepare.committed ? 'created' : 'reused'})`);
      lines.push(`- publish: ${result.publish.commitSha.slice(0, 7)}, tag: ${result.publish.tagName}${result.publish.tagReused ? ' (reused)' : ''}, release: ${result.publish.releaseCommitSha.slice(0, 7)}`);
    }
  }
  return lines.join('\n');
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    const opts = parseCliArgs(process.argv.slice(2));
    if (opts.help) {
      console.log(USAGE);
    } else {
      const result = runReleasePublish({
        version: opts.version,
        stage: opts.stage,
        from: opts.from,
        push: opts.push,
        pushMain: opts.pushMain,
        dryRun: opts.dryRun,
        quiet: opts.json,
        rootDir: opts.rootDir,
      });
      if (opts.json) {
        console.log(JSON.stringify(result, null, 2));
      } else {
        console.log(formatSummary(result));
      }
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
