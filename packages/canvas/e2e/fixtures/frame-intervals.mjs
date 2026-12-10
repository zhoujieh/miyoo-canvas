const minimumSamples = 30;

export function frameSummary(intervals) {
  const sorted = [...intervals].sort((a, b) => a - b);
  const enough = sorted.length >= minimumSamples;
  const p95Ms = enough ? sorted[Math.ceil(sorted.length * .95) - 1] : null;
  const maxMs = sorted.at(-1) ?? null;
  return { frames: sorted.length, p95Ms, maxMs, enough, overBudget: enough && (p95Ms > 34 || maxMs > 50) };
}
