// @ts-check
export const agentPalette = ['#C83722', '#D96B5C', '#B2A51C', '#4B8B32', '#147E72', '#435AA8'];

export function agentDisplayColor(/** @type {any} */ { agentId, name, color, displayColor }) {
  if (displayColor) return displayColor;
  const requested = typeof color === 'string' ? color.toUpperCase() : '';
  if (agentPalette.includes(requested)) return requested;
  let hash = 2166136261;
  for (const letter of agentId ?? name ?? requested) hash = Math.imul(hash ^ letter.codePointAt(0), 16777619);
  return agentPalette[(hash >>> 0) % agentPalette.length];
}

export function assignAgentColors(/** @type {any} */ agents, /** @type {any} */ previous) {
  const prior = new Map(previous.map((/** @type {any} */ agent) => [agent.agentId, agent]));
  const retained = new Map();
  const taken = new Set();
  for (const agent of agents) {
    const old = prior.get(agent.agentId);
    const requested = agent.color?.toUpperCase();
    const changedColor = requested !== old?.color?.toUpperCase() && agentPalette.includes(requested);
    if (!old?.displayColor || changedColor || taken.has(old.displayColor)) continue;
    retained.set(agent.agentId, old.displayColor);
    taken.add(old.displayColor);
  }
  // Presence 的快照按服务端加入顺序排列，心跳只更新值。
  return agents.map((/** @type {any} */ agent) => {
    const preferred = agentDisplayColor(agent);
    const displayColor = retained.get(agent.agentId) ??
      (taken.has(preferred) ? agentPalette.find(color => !taken.has(color)) ?? preferred : preferred);
    taken.add(displayColor);
    return { ...agent, displayColor };
  });
}
