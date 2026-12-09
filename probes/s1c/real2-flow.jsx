import { startFlow } from './flow-opt.jsx';
import { createLiveExperiment } from './real2-live.js';

const query = new URLSearchParams(location.search);
const mode = query.get('miyoo-degrade') ?? 'off';
if (!['off', 'c1', 'c2'].includes(mode)) throw new Error('未知降级信号');
startFlow('A2', {
  external: true,
  liveExperiment: () => createLiveExperiment(mode, query.has('miyoo-budget')),
});
