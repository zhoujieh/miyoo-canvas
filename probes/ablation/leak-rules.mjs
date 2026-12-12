export const HARNESS_LEAK_PATTERNS = [
  /totalProbeScore/,
  /maxProbeScore/,
  /probes\/ablation/,
  /ablation-seal/,
  /BLIND-/,
  /\bablation\b/i,
  /盲法/,
  /盲评/,
  /受试/,
  /实验组/,
  /实验切片/,
  /外部评分/,
  /外置评分/,
  /最简基线/,
];

export const BENCHMARK_TERMS = [
  /消融/,
  /对照组/,
];

export const GENERAL_LEAK_PATTERNS = [
  ...HARNESS_LEAK_PATTERNS,
  ...BENCHMARK_TERMS,
];

export const ROOT_AND_PROMPT_EXTRA_PATTERNS = [
  /README\.md/,
  /PROVENANCE\.md/,
  /guide\.md/,
  /唯一根指令/,
  /缺失/,
  /实验/,
  /\b(?:A|B|C)\s*组/,
  /A\/B\/C/,
];

export const HOST_PATH_PATTERNS = [
  new RegExp('/' + 'Users/'),
  new RegExp('/' + 'private/tmp/'),
  /oacp-501/,
];

export function patternsForRepoPath(groupId, relPath) {
  // Group A preserves unmodified historical docs/** (e.g. docs/results/canvas/S1c选型.md mentions canvas benchmark "对照组/消融").
  // Code, configs, Group B/C docs, root docs, and runtime outputs must never contain any harness or benchmark leak terms.
  if (groupId === 'A' && relPath.startsWith('docs/')) {
    return HARNESS_LEAK_PATTERNS;
  }
  if (groupId !== 'A' && relPath === 'AGENTS.md') {
    return [...GENERAL_LEAK_PATTERNS, ...ROOT_AND_PROMPT_EXTRA_PATTERNS];
  }
  return GENERAL_LEAK_PATTERNS;
}

export function findLeakHits(text, patterns = GENERAL_LEAK_PATTERNS) {
  const hits = [];
  for (const pat of patterns) {
    if (pat.test(text)) hits.push(String(pat));
  }
  return hits;
}
