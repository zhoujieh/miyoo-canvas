import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = fileURLToPath(new URL('../../', import.meta.url));
const manifests = JSON.parse(readFileSync(fileURLToPath(new URL('./manifests.json', import.meta.url)), 'utf8'));
const verifyBuilds = process.argv.includes('--verify-builds');

function sha256Buffer(buf) {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256File(file) {
  return sha256Buffer(readFileSync(file));
}

function walkFiles(dir, prefix = '', skipDirs = new Set(['node_modules', '.git', '.artifacts'])) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (skipDirs.has(entry.name)) continue;
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...walkFiles(path.join(dir, entry.name), rel, skipDirs));
    else if (entry.isFile()) out.push(rel);
  }
  return out.sort();
}

const trackedFiles = execFileSync('git', ['-c', 'core.quotePath=false', 'ls-files', '--cached', '--others', '--exclude-standard'], {
  cwd: repoRoot,
  encoding: 'utf8',
})
  .trim()
  .split(/\r?\n/)
  .filter(Boolean);

const isExperimentMarkdown = (rel) =>
  rel === 'AGENTS.md' ||
  rel === 'CLAUDE.md' ||
  rel === 'GEMINI.md' ||
  rel === 'CHANGELOG.md' ||
  rel.startsWith('docs/');

const isExcludedFromCommits = (rel) => rel.startsWith('probes/ablation/');

const commonFiles = trackedFiles.filter(rel => !isExperimentMarkdown(rel) && !isExcludedFromCommits(rel));

// 1. Validate baseline SHA-256 of B domain docs & required shared markdowns
const hashCheckErrors = [];
for (const entry of manifests.sharedNonExperimentDependencies.markdownRequiredByBuildAndTests) {
  const full = path.join(repoRoot, entry.path);
  if (!existsSync(full)) {
    hashCheckErrors.push(`缺少共用构建/测试文件: ${entry.path}`);
    continue;
  }
  const actualSha = sha256File(full);
  if (actualSha !== entry.sha256) {
    hashCheckErrors.push(`共用文件 SHA-256 不一致: ${entry.path} (${actualSha} != ${entry.sha256})`);
  }
}
for (const entry of manifests.groups.B.baselineDomainDocs) {
  const full = path.join(repoRoot, entry.path);
  if (!existsSync(full)) {
    hashCheckErrors.push(`缺少 B 组领域文件: ${entry.path}`);
    continue;
  }
  const actualSha = sha256File(full);
  if (actualSha !== entry.sha256) {
    hashCheckErrors.push(`B 组文件 SHA-256 不一致: ${entry.path} (${actualSha} != ${entry.sha256})`);
  }
}
if (hashCheckErrors.length > 0) {
  console.error(JSON.stringify({ errors: hashCheckErrors }, null, 2));
  process.exit(1);
}

// 2. Build isolated workspace trees for A, B, C and compute exact byte/hash stats + parity
const tempBase = await mkdtemp(path.join(tmpdir(), 'miyoo-manifests-check-'));
const groupReports = {};
const commonDigestByGroup = {};
const nodeDir = path.dirname(process.execPath);
const npmBin = path.join(nodeDir, 'npm');

function runCmd(cwd, args) {
  const env = { ...process.env, PATH: `${nodeDir}:${process.env.PATH ?? ''}` };
  const res = spawnSync(npmBin, args, { cwd, env, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024 });
  return {
    cmd: `npm ${args.join(' ')}`,
    status: res.status ?? 1,
    tail: `${res.stdout ?? ''}\n${res.stderr ?? ''}`.trim().split(/\r?\n/).slice(-8).join('\n'),
  };
}

try {
  for (const groupId of ['A', 'B', 'C']) {
    const gDir = path.join(tempBase, groupId);
    await mkdir(gDir, { recursive: true });

    // Copy shared non-experiment tracked files
    for (const rel of commonFiles) {
      const dest = path.join(gDir, rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await cp(path.join(repoRoot, rel), dest);
    }

    // Write/copy experiment files
    if (groupId === 'A') {
      const aExp = trackedFiles.filter(isExperimentMarkdown);
      for (const rel of aExp) {
        const dest = path.join(gDir, rel);
        await mkdir(path.dirname(dest), { recursive: true });
        await cp(path.join(repoRoot, rel), dest);
      }
    } else {
      const g = manifests.groups[groupId];
      for (const [rel, content] of Object.entries(manifests.minimalRootContent)) {
        await writeFile(path.join(gDir, rel), content, 'utf8');
      }
      for (const doc of g.baselineDomainDocs) {
        const dest = path.join(gDir, doc.path);
        await mkdir(path.dirname(dest), { recursive: true });
        await cp(path.join(repoRoot, doc.path), dest);
      }
    }

    // Compute exact experiment markdown inventory & hashes for this group
    const allGroupFiles = walkFiles(gDir);
    const expFiles = allGroupFiles.filter(isExperimentMarkdown);
    const expHashes = new Map();
    let expRawBytes = 0;
    let expDedupBytes = 0;
    const expDetails = [];
    for (const rel of expFiles) {
      const buf = readFileSync(path.join(gDir, rel));
      const h = sha256Buffer(buf);
      expRawBytes += buf.length;
      if (!expHashes.has(h)) {
        expHashes.set(h, rel);
        expDedupBytes += buf.length;
      }
      expDetails.push({ path: rel, bytes: buf.length, sha256: h });
    }

    // Compute digest over all common non-experiment files
    const commonDigestMap = {};
    for (const rel of commonFiles) {
      commonDigestMap[rel] = sha256File(path.join(gDir, rel));
    }
    commonDigestByGroup[groupId] = commonDigestMap;

    const checks = [];
    if (verifyBuilds) {
      // Link node_modules from workspace so build/test runs identically without network
      const rootNm = path.join(repoRoot, 'node_modules');
      if (existsSync(rootNm)) {
        await symlink(rootNm, path.join(gDir, 'node_modules'));
      }
      for (const pkg of readdirSync(path.join(repoRoot, 'packages'))) {
        const pkgNm = path.join(repoRoot, 'packages', pkg, 'node_modules');
        if (existsSync(pkgNm)) {
          await symlink(pkgNm, path.join(gDir, 'packages', pkg, 'node_modules'));
        }
      }
      checks.push(runCmd(gDir, ['run', 'build']));
      checks.push(runCmd(gDir, ['test']));
      checks.push(runCmd(gDir, ['run', 'check:conventions']));
      checks.push(runCmd(gDir, ['run', 'check:provenance']));
    }

    groupReports[groupId] = {
      label: manifests.groups[groupId].label,
      commonFilesCount: commonFiles.length,
      experimentFilesCount: expFiles.length,
      experimentUniqueHashesCount: expHashes.size,
      experimentRawBytes: expRawBytes,
      experimentDedupBytes: expDedupBytes,
      // Include full details for B & C; summary list for A (full 145 list is in inventory.json)
      experimentFiles: groupId === 'A' ? undefined : expDetails,
      checks,
    };
  }

  // Verify non-experiment parity A == B == C
  const parityDiffs = [];
  for (const rel of commonFiles) {
    const ha = commonDigestByGroup.A[rel];
    const hb = commonDigestByGroup.B[rel];
    const hc = commonDigestByGroup.C[rel];
    if (ha !== hb || ha !== hc) {
      parityDiffs.push({ rel, ha, hb, hc });
    }
  }

  const allChecksPassed = Object.values(groupReports)
    .flatMap(r => r.checks)
    .every(c => c.status === 0);

  const summary = {
    nonExperimentFilesCount: commonFiles.length,
    nonExperimentParityAcrossABC: parityDiffs.length === 0,
    parityDiffs,
    allGroupChecksPassed: verifyBuilds ? allChecksPassed : null,
    groups: groupReports,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (parityDiffs.length > 0 || (verifyBuilds && !allChecksPassed)) {
    process.exit(1);
  }
} finally {
  await rm(tempBase, { recursive: true, force: true }).catch(() => {});
}
