export const agentPalette = ['#858C3A', '#66852E', '#4F8A34', '#377837', '#3E4B94', '#6365AD'];

export function agentDisplayColor({ agentId, name, color }) {
  const requested = typeof color === 'string' ? color.toUpperCase() : '';
  if (agentPalette.includes(requested)) return requested;
  let hash = 2166136261;
  for (const letter of agentId ?? name ?? requested) hash = Math.imul(hash ^ letter.codePointAt(0), 16777619);
  return agentPalette[(hash >>> 0) % agentPalette.length];
}
