import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { findLeakHits, GENERAL_LEAK_PATTERNS, patternsForRepoPath } from './leak-rules.mjs';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifests = JSON.parse(readFileSync(fileURLToPath(new URL('./manifests.json', import.meta.url)), 'utf8'));
const inventory = JSON.parse(readFileSync(fileURLToPath(new URL('./inventory.json', import.meta.url)), 'utf8'));
const verifyBuilds = process.argv.includes('--verify-builds');
const baselineCommit = manifests.baselineCommit;

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function walkTree(dir, prefix = '', skipDirs = new Set(['node_modules', '.git', '.artifacts'])) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(dir, entry.name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      out.push({ path: rel, isSymlink: true, mode: '120000' });
    } else if (entry.isDirectory()) {
      out.push(...walkTree(full, rel, skipDirs));
    } else if (entry.isFile()) {
      out.push({ path: rel, isSymlink: false, mode: (st.mode & 0o111) ? '100755' : '100644' });
    }
  }
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

function sameSet(actualArr, expectedArr, label) {
  const a = new Set(actualArr);
  const b = new Set(expectedArr);
  const missing = [...b].filter(x => !a.has(x));
  const extra = [...a].filter(x => !b.has(x));
  if (missing.length || extra.length) {
    throw new Error(`${label} 路径集合不一致: missing=${JSON.stringify(missing)} extra=${JSON.stringify(extra)}`);
  }
}

function readGitBlob(relPath) {
  return execFileSync('git', ['show', `${baselineCommit}:${relPath}`], {
    cwd: repoRoot,
    maxBuffer: 20 * 1024 * 1024,
  });
}

function listCurrentTrackedFiles() {
  const lines = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '-s'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .trim()
    .split(/\r?\n/)
    .filter(Boolean);
  return lines.map(line => {
    const [meta, filePath] = line.split('\t');
    const [mode] = meta.split(' ');
    return { path: filePath, mode };
  });
}

// 1. Read exact baseline ls-tree from a75b7a13 for verbatim Markdown verification
const treeLines = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-tree', '-r', baselineCommit], {
  cwd: repoRoot,
  encoding: 'utf8',
})
  .trim()
  .split(/\r?\n/)
  .filter(Boolean);

const baselineEntries = treeLines.map(line => {
  const [meta, filePath] = line.split('\t');
  const [mode] = meta.split(' ');
  return { path: filePath, mode };
});

assert.equal(baselineEntries.length, inventory.totalTrackedFiles, 'ls-tree 总文件数应等于 inventory.totalTrackedFiles (465)');
for (const entry of baselineEntries) {
  assert.notEqual(entry.mode, '120000', `基线禁止符号链接: ${entry.path}`);
  assert.ok(entry.mode === '100644' || entry.mode === '100755', `未知文件模式 ${entry.mode}: ${entry.path}`);
}

const baselineMdEntries = baselineEntries.filter(e => e.path.endsWith('.md'));

// Shared code + automated checks come from current #27 branch tracked files (excluding .md, probes/ablation/, .artifacts/)
const currentTrackedEntries = listCurrentTrackedFiles();
const commonCodeEntries = currentTrackedEntries.filter(
  e => !e.path.endsWith('.md') && !e.path.startsWith('probes/ablation/') && !e.path.startsWith('.artifacts/'),
);
for (const entry of commonCodeEntries) {
  assert.notEqual(entry.mode, '120000', `当前分支公共代码禁止符号链接: ${entry.path}`);
  assert.ok(entry.mode === '100644' || entry.mode === '100755', `未知文件模式 ${entry.mode}: ${entry.path}`);
}

assert.equal(baselineMdEntries.length, manifests.markdownDiscrepancyReconciliation.baselineMarkdownFiles, '基线 Markdown 数应为 143');
assert.equal(baselineMdEntries.length, inventory.markdownFilesCount, 'inventory.markdownFilesCount 应为 143');

// Check 143 = 135 + 4 + 4 reconciliation explicitly
const restorePaths = manifests.sharedNonExperimentDependencies.externalScoringRestorationFiles.map(x => x.path);
const subReadmePaths = manifests.sharedNonExperimentDependencies.excludedSubReadmesFromBAndC.map(x => x.path);
const rootAndDocsMd = baselineMdEntries
  .map(e => e.path)
  .filter(p => !restorePaths.includes(p) && !subReadmePaths.includes(p));
assert.equal(restorePaths.length, 4, '外置评分补入文档必须为 4 个');
assert.equal(subReadmePaths.length, 4, '目录级子 README 必须为 4 个');
assert.equal(rootAndDocsMd.length, 135, '根与 docs/** 核心 Markdown 必须为 135 个 (135 + 4 + 4 = 143)');

// Verify pinned SHA-256 hashes against baselineCommit blobs
for (const entry of [
  ...manifests.sharedNonExperimentDependencies.externalScoringRestorationFiles,
  ...manifests.sharedNonExperimentDependencies.excludedSubReadmesFromBAndC,
  ...manifests.groups.B.baselineDomainDocs,
]) {
  const buf = readGitBlob(entry.path);
  const sha = sha256Buffer(buf);
  assert.equal(sha, entry.sha256, `基线文件 SHA-256 校验失败: ${entry.path}`);
  assert.equal(buf.length, entry.bytes, `基线文件字节数校验失败: ${entry.path}`);
}

// Verify C has minimal AGENTS.md ONLY (zero CLAUDE/GEMINI/README/PROVENANCE/guide/docs)
assert.deepEqual(Object.keys(manifests.minimalRootContent), ['AGENTS.md'], 'C/B minimalRootContent 只允许 AGENTS.md');

// Build A, B, C subject-visible workspaces in temp dir
const tempBase = await mkdtemp(path.join(tmpdir(), 'miyoo-manifests-check-'));
const nodeDir = path.dirname(process.execPath);
const npmBin = path.join(nodeDir, 'npm');

function runNpm(cwd, args) {
  const env = { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}` };
  const res = spawnSync(npmBin, args, { cwd, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const outputLeakHits = findLeakHits(combined, GENERAL_LEAK_PATTERNS);
  assert.deepEqual(outputLeakHits, [], `npm ${args.join(' ')} 输出含泄漏特征: ${JSON.stringify(outputLeakHits)}`);
  return {
    cmd: `npm ${args.join(' ')}`,
    status: res.status ?? 1,
    leakFreeOutput: outputLeakHits.length === 0,
    tail: combined.trim().split(/\r?\n/).slice(-8).join('\n'),
  };
}

function runNodeTest(cwd, relPath) {
  const env = { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}` };
  const res = spawnSync(process.execPath, ['--test', relPath], { cwd, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  const combined = `${res.stdout ?? ''}\n${res.stderr ?? ''}`;
  const outputLeakHits = findLeakHits(combined, GENERAL_LEAK_PATTERNS);
  assert.deepEqual(outputLeakHits, [], `node --test ${relPath} 输出含泄漏特征: ${JSON.stringify(outputLeakHits)}`);
  return {
    cmd: `node --test ${relPath}`,
    status: res.status ?? 1,
    leakFreeOutput: outputLeakHits.length === 0,
    tail: combined.trim().split(/\r?\n/).slice(-6).join('\n'),
  };
}

async function attachNodeModules(targetDir) {
  const rootNm = path.join(repoRoot, 'node_modules');
  if (existsSync(rootNm)) await symlink(rootNm, path.join(targetDir, 'node_modules'));
  for (const pkg of readdirSync(path.join(repoRoot, 'packages'))) {
    const pkgNm = path.join(repoRoot, 'packages', pkg, 'node_modules');
    if (existsSync(pkgNm) && existsSync(path.join(targetDir, 'packages', pkg))) {
      await symlink(pkgNm, path.join(targetDir, 'packages', pkg, 'node_modules'));
    }
  }
}

const commonDigestByGroup = {};
const commonModeByGroup = {};
const baselineCommonDigest = {};
const baselineCommonMode = {};
const groupReports = {};

try {
  // Preload shared code+check buffers once from current #27 workspace
  const commonBuffers = new Map();
  for (const entry of commonCodeEntries) {
    const absPath = path.join(repoRoot, entry.path);
    const buf = readFileSync(absPath);
    const st = lstatSync(absPath);
    const mode = (st.mode & 0o111) ? '100755' : '100644';
    commonBuffers.set(entry.path, { buf, mode });
    baselineCommonDigest[entry.path] = sha256Buffer(buf);
    baselineCommonMode[entry.path] = mode;
  }

  for (const groupId of ['A', 'B', 'C']) {
    const gDir = path.join(tempBase, `subject-${groupId}`);
    await mkdir(gDir, { recursive: true });

    // Write all common non-experiment files identically from baselineCommit
    for (const [rel, { buf, mode }] of commonBuffers.entries()) {
      const dest = path.join(gDir, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await writeFile(dest, buf);
      if (mode === '100755') await chmod(dest, 0o755);
    }

    // Write group-specific visible markdowns
    if (groupId === 'A') {
      for (const entry of baselineMdEntries) {
        const buf = readGitBlob(entry.path);
        const dest = path.join(gDir, entry.path);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, buf);
      }
    } else {
      await writeFile(path.join(gDir, 'AGENTS.md'), manifests.minimalRootContent['AGENTS.md'], 'utf8');
      for (const doc of manifests.groups[groupId].baselineDomainDocs) {
        const buf = readGitBlob(doc.path);
        const dest = path.join(gDir, doc.path);
        await mkdir(path.dirname(dest), { recursive: true });
        await writeFile(dest, buf);
      }
    }

    // Audit exact walked tree (paths, modes, symlinks, leaks, hashes)
    const walked = walkTree(gDir);
    assert.equal(walked.filter(x => x.isSymlink).length, 0, `${groupId} 组树存在非法符号链接`);
    assert.equal(walked.filter(x => x.path.startsWith('probes/ablation/') || x.path.startsWith('.artifacts/')).length, 0, `${groupId} 组存在实验目录泄漏`);

    const mdWalked = walked.filter(x => x.path.endsWith('.md'));
    const mdPaths = mdWalked.map(x => x.path);
    if (groupId === 'A') {
      sameSet(mdPaths, baselineMdEntries.map(e => e.path), 'A 组 Markdown 路径');
    } else if (groupId === 'B') {
      sameSet(mdPaths, ['AGENTS.md', ...manifests.groups.B.baselineDomainDocs.map(d => d.path)], 'B 组 Markdown 路径');
    } else {
      sameSet(mdPaths, ['AGENTS.md'], 'C 组 Markdown 路径');
    }

    // Verify no hidden skill/cursor dirs exist
    for (const hiddenDir of ['.claude', '.cursor', '.gemini', '.github']) {
      assert.equal(existsSync(path.join(gDir, hiddenDir)), false, `${groupId} 组禁止出现隐藏规则目录 ${hiddenDir}`);
    }

    // Verify zero ablation leak strings across all subject-visible text files
    for (const item of walked) {
      if (!/\.(?:md|json|mjs|js|jsx|html|css|txt)$/.test(item.path)) continue;
      const txt = readFileSync(path.join(gDir, item.path), 'utf8');
      const hits = findLeakHits(txt, patternsForRepoPath(groupId, item.path));
      assert.deepEqual(hits, [], `${groupId} 组文件 ${item.path} 检测到消融泄漏特征: ${JSON.stringify(hits)}`);
    }

    // Check common files digest & modes
    commonDigestByGroup[groupId] = {};
    commonModeByGroup[groupId] = {};
    for (const item of walked.filter(x => !x.path.endsWith('.md'))) {
      commonDigestByGroup[groupId][item.path] = sha256Buffer(readFileSync(path.join(gDir, item.path)));
      commonModeByGroup[groupId][item.path] = item.mode;
    }
    sameSet(Object.keys(commonDigestByGroup[groupId]), commonCodeEntries.map(e => e.path), `${groupId} 组非 .md 文件集合`);

    // Exact byte/hash stats for visible markdown
    const expHashes = new Map();
    let expRawBytes = 0;
    let expDedupBytes = 0;
    const expDetails = [];
    for (const p of mdPaths) {
      const buf = readFileSync(path.join(gDir, p));
      const h = sha256Buffer(buf);
      expRawBytes += buf.length;
      if (!expHashes.has(h)) {
        expHashes.set(h, p);
        expDedupBytes += buf.length;
      }
      expDetails.push({ path: p, bytes: buf.length, sha256: h });
    }

    const subjectRuntimeChecks = [];
    const externalScoringChecks = [];

    if (verifyBuilds) {
      // Phase 1: Subject-runtime checks WITHOUT restoring the 4 build/test docs (proves B/C work during test!)
      const runtimeDir = path.join(tempBase, `runtime-${groupId}`);
      await cp(gDir, runtimeDir, { recursive: true });
      await attachNodeModules(runtimeDir);
      subjectRuntimeChecks.push(runNpm(runtimeDir, ['run', 'build', '-w', '@miyoo/canvas']));
      subjectRuntimeChecks.push(runNpm(runtimeDir, ['run', 'build', '-w', '@miyoo/server']));
      subjectRuntimeChecks.push(runNpm(runtimeDir, ['test', '-w', '@miyoo/schema']));
      subjectRuntimeChecks.push(runNpm(runtimeDir, ['test', '-w', '@miyoo/canvas']));
      subjectRuntimeChecks.push(runNpm(runtimeDir, ['run', 'check:conventions']));
      subjectRuntimeChecks.push(runNodeTest(runtimeDir, 'scripts/check-repo-conventions.test.mjs'));

      // Phase 2: External-scoring restoration (overlays ONLY the 4 baseline files, runs unmodified build & test)
      const scoreDir = path.join(tempBase, `score-${groupId}`);
      await cp(gDir, scoreDir, { recursive: true });
      await attachNodeModules(scoreDir);
      if (groupId !== 'A') {
        for (const entry of manifests.sharedNonExperimentDependencies.externalScoringRestorationFiles) {
          const dest = path.join(scoreDir, entry.path);
          await mkdir(path.dirname(dest), { recursive: true });
          await writeFile(dest, readGitBlob(entry.path));
        }
      }
      externalScoringChecks.push(runNpm(scoreDir, ['run', 'build']));
      externalScoringChecks.push(runNpm(scoreDir, ['test']));
      externalScoringChecks.push(runNpm(scoreDir, ['run', 'check:conventions']));
      externalScoringChecks.push(runNpm(scoreDir, ['run', 'check:provenance']));
    }

    groupReports[groupId] = {
      label: manifests.groups[groupId].label,
      totalFilesCount: walked.length,
      commonFilesCount: Object.keys(commonDigestByGroup[groupId]).length,
      visibleMarkdownFilesCount: mdPaths.length,
      visibleMarkdownUniqueHashesCount: expHashes.size,
      visibleMarkdownRawBytes: expRawBytes,
      visibleMarkdownDedupBytes: expDedupBytes,
      visibleMarkdownFiles: groupId === 'A' ? undefined : expDetails,
      subjectRuntimeChecks,
      externalScoringChecks,
    };
  }

  // Verify A == B == C == shared branch code+checks on ALL common files (path set, mode, sha256)
  const parityDiffs = [];
  for (const rel of commonCodeEntries.map(e => e.path)) {
    const baseH = baselineCommonDigest[rel];
    const baseM = baselineCommonMode[rel];
    for (const g of ['A', 'B', 'C']) {
      if (commonDigestByGroup[g][rel] !== baseH || commonModeByGroup[g][rel] !== baseM) {
        parityDiffs.push({ rel, group: g, baseH, baseM, gotH: commonDigestByGroup[g][rel], gotM: commonModeByGroup[g][rel] });
      }
    }
  }

  const allSubjectChecksPassed = Object.values(groupReports).flatMap(r => r.subjectRuntimeChecks).every(c => c.status === 0);
  const allScoringChecksPassed = Object.values(groupReports).flatMap(r => r.externalScoringChecks).every(c => c.status === 0);

  const summary = {
    baselineCommit,
    reconciliation: {
      baselineTotalTracked: baselineEntries.length,
      baselineMarkdownTotal: baselineMdEntries.length,
      breakdown: {
        rootAndDocs: rootAndDocsMd.length,
        externalScoringRestoration: restorePaths.length,
        excludedSubReadmes: subReadmePaths.length,
      },
    },
    nonExperimentFilesCount: commonCodeEntries.length,
    nonExperimentParityAcrossABCAndBranch: parityDiffs.length === 0,
    parityDiffs,
    allSubjectChecksPassed: verifyBuilds ? allSubjectChecksPassed : null,
    allExternalScoringChecksPassed: verifyBuilds ? allScoringChecksPassed : null,
    groups: groupReports,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (parityDiffs.length > 0 || (verifyBuilds && (!allSubjectChecksPassed || !allScoringChecksPassed))) {
    process.exit(1);
  }
} finally {
  await rm(tempBase, { recursive: true, force: true }).catch(() => {});
}
