import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

const ISSUE_BRANCH_RE = /^issue-(\d+)-/;
const RELEASE_BRANCH_RE = /^release-v(.+)$/;

/**
 * Strip `refs/remotes/origin/` or `origin/` prefix from a remote branch ref.
 */
export function normalizeRemoteBranchName(ref) {
  return String(ref ?? '')
    .trim()
    .replace(/^refs\/remotes\/origin\//, '')
    .replace(/^origin\//, '');
}

/**
 * Parse a branch name if it is a managed cleanup candidate (`issue-<N>-*` or `release-v<ver>`).
 * Returns null for `main`, `HEAD`, `archive/*`, and any other branch prefixes.
 */
export function parseCandidateBranch(branchName) {
  const normalized = normalizeRemoteBranchName(branchName);
  if (!normalized || normalized === 'main' || normalized === 'HEAD' || normalized.startsWith('archive/')) {
    return null;
  }

  const issueMatch = ISSUE_BRANCH_RE.exec(normalized);
  if (issueMatch) {
    return {
      kind: 'issue',
      issueNumber: Number(issueMatch[1]),
      branch: normalized,
    };
  }

  const releaseMatch = RELEASE_BRANCH_RE.exec(normalized);
  if (releaseMatch) {
    const version = releaseMatch[1];
    return {
      kind: 'release',
      version,
      tagName: `v${version}`,
      branch: normalized,
    };
  }

  return null;
}

function readIssueState(issueStates, issueNumber) {
  if (!issueStates) return null;
  if (issueStates instanceof Map) return issueStates.get(issueNumber) ?? null;
  if (typeof issueStates === 'object') return issueStates[issueNumber] ?? issueStates[String(issueNumber)] ?? null;
  return null;
}

/**
 * Pure decision function determining whether a remote branch is eligible for deletion.
 */
export function evaluateBranchCleanup(branchName, context = {}) {
  const branch = normalizeRemoteBranchName(branchName);
  const candidate = parseCandidateBranch(branch);
  if (!candidate) {
    return { branch, eligible: false, reason: 'ignored-pattern', candidate: null };
  }

  if (!context.isMerged) {
    return { branch, eligible: false, reason: 'not-merged', candidate };
  }

  const openPrHeads = context.openPrHeads instanceof Set
    ? context.openPrHeads
    : new Set(context.openPrHeads ?? []);
  if (openPrHeads.has(branch)) {
    return { branch, eligible: false, reason: 'open-pr-exists', candidate };
  }

  if (candidate.kind === 'issue') {
    const state = readIssueState(context.issueStates, candidate.issueNumber);
    if (state !== 'closed') {
      return {
        branch,
        eligible: false,
        reason: state ? `issue-${state}` : 'issue-not-found',
        candidate,
      };
    }
    return { branch, eligible: true, reason: 'merged-issue-closed', candidate };
  }

  const existingTags = context.existingTags instanceof Set
    ? context.existingTags
    : new Set(context.existingTags ?? []);
  if (!existingTags.has(candidate.tagName)) {
    return { branch, eligible: false, reason: 'tag-missing', candidate };
  }

  return { branch, eligible: true, reason: 'merged-tag-exists', candidate };
}

/**
 * Parse CLI arguments and environment flags for cleanup-merged-branches.
 */
export function parseCliArgs(argv = process.argv.slice(2), env = process.env) {
  const dryRunFromEnv = env.CLEANUP_DRY_RUN === 'true' || env.DRY_RUN === 'true';
  return {
    dryRun: argv.includes('--dry-run') || dryRunFromEnv,
  };
}

function defaultExecGit(args) {
  return execFileSync('git', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

function defaultCheckMerged(branch, baseRef, execGit) {
  try {
    execGit(['merge-base', '--is-ancestor', `refs/remotes/origin/${branch}`, baseRef]);
    return true;
  } catch (err) {
    if (err && typeof err.status === 'number' && err.status === 1) {
      return false;
    }
    throw err;
  }
}

async function defaultFetchJson(url, token) {
  const headers = {
    Accept: 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
    'User-Agent': 'miyoo-cleanup-merged-branches',
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }
  const response = await fetch(url, { headers });
  if (response.status === 404) {
    return { status: 404, data: null };
  }
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    throw new Error(`GitHub API ${response.status} for ${url}: ${text}`);
  }
  return { status: response.status, data: await response.json() };
}

async function fetchOpenPrHeads(repo, token, fetchJson) {
  const heads = new Set();
  for (let page = 1; ; page += 1) {
    const url = `https://api.github.com/repos/${repo}/pulls?state=open&per_page=100&page=${page}`;
    const { data } = await fetchJson(url, token);
    if (!Array.isArray(data) || data.length === 0) break;
    for (const pr of data) {
      if (pr?.head?.ref) {
        heads.add(normalizeRemoteBranchName(pr.head.ref));
      }
    }
    if (data.length < 100) break;
  }
  return heads;
}

/**
 * Execute merged-branch cleanup against git refs and GitHub REST API.
 */
export async function runCleanup({
  dryRun = false,
  repo = process.env.GITHUB_REPOSITORY,
  token = process.env.GITHUB_TOKEN,
  baseRef = 'refs/remotes/origin/main',
  execGit = defaultExecGit,
  checkMerged,
  fetchJson = defaultFetchJson,
  logger = console,
} = {}) {
  if (!repo || !/^[^/]+\/[^/]+$/.test(repo)) {
    throw new Error(`Missing or invalid GITHUB_REPOSITORY: ${repo ?? ''}`);
  }

  const remoteBranchLines = execGit(['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin'])
    .split(/\r?\n/)
    .map(normalizeRemoteBranchName)
    .filter(Boolean);

  const candidates = [];
  const kept = [];
  for (const branch of remoteBranchLines) {
    const candidate = parseCandidateBranch(branch);
    if (!candidate) {
      kept.push({ branch, eligible: false, reason: 'ignored-pattern', candidate: null });
      continue;
    }
    candidates.push(candidate);
  }

  const existingTags = new Set(
    execGit(['for-each-ref', '--format=%(refname:strip=2)', 'refs/tags'])
      .split(/\r?\n/)
      .map(s => s.trim())
      .filter(Boolean),
  );

  const openPrHeads = await fetchOpenPrHeads(repo, token, fetchJson);
  const issueStates = new Map();
  const isAncestor = checkMerged ?? ((branch, ref) => defaultCheckMerged(branch, ref, execGit));

  const plannedDeletes = [];
  const deleted = [];
  const evaluated = [...kept];

  for (const candidate of candidates) {
    const isMerged = isAncestor(candidate.branch, baseRef);
    if (isMerged && !openPrHeads.has(candidate.branch) && candidate.kind === 'issue') {
      if (!issueStates.has(candidate.issueNumber)) {
        const url = `https://api.github.com/repos/${repo}/issues/${candidate.issueNumber}`;
        const { data } = await fetchJson(url, token);
        issueStates.set(candidate.issueNumber, data?.state ?? null);
      }
    }

    const decision = evaluateBranchCleanup(candidate.branch, {
      isMerged,
      openPrHeads,
      issueStates,
      existingTags,
    });
    evaluated.push(decision);

    if (!decision.eligible) {
      kept.push(decision);
      continue;
    }

    if (dryRun) {
      plannedDeletes.push(decision);
      logger.log(`[dry-run] plan to delete remote branch: ${decision.branch} (${decision.reason})`);
    } else {
      execGit(['push', 'origin', '--delete', decision.branch]);
      deleted.push(decision);
      logger.log(`deleted remote branch: ${decision.branch} (${decision.reason})`);
    }
  }

  return {
    dryRun,
    evaluated,
    plannedDeletes,
    deleted,
    kept,
  };
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { dryRun } = parseCliArgs();
  runCleanup({ dryRun }).catch(err => {
    console.error(err?.stack || String(err));
    process.exitCode = 1;
  });
}
