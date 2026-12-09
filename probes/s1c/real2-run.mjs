import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const [page, variant, ...scenes] = process.argv.slice(2);
const variants = {
  cost: { modes: ['pan-vec', 'pan-thumb', 'zoom', 'pan-live', 'zoom-live'] },
  stills: { modes: ['pan-vec', 'pan-thumb', 'zoom'] },
  base: { budget: true },
  b: { budget: true },
  c1: { budget: true, degrade: 'c1' },
  c2: { budget: true, degrade: 'c2' },
  bc2: { budget: true, degrade: 'c2' },
  uncapped: {},
};
if (!page || !Object.hasOwn(variants, variant) || !scenes.length ||
  scenes.some(scene => !/^[\w-]+$/.test(scene))) {
  throw new Error('用法：node probes/s1c/real2-run.mjs <Orca 页签> <配置> <场景文件名>…');
}
const option = variants[variant];
const modes = option.modes ?? ['pan-live', 'zoom-live', 'idle-live'];
const exec = promisify(execFile);
async function orca(...args) {
  const { stdout } = await exec(process.env.ORCA_CLI_COMMAND || 'orca', [...args, '--page', page, '--json'],
    { maxBuffer: 4 * 1024 ** 2, timeout: 30000 });
  const payload = JSON.parse(stdout);
  if (!payload.ok) throw new Error(payload.error?.code ?? '浏览器命令失败');
  return payload.result;
}
async function evaluate(expression) {
  return (await orca('eval', '--expression', expression)).result;
}
async function waitFor(expression, pending, timeout) {
  const deadline = Date.now() + timeout;
  do {
    const value = await evaluate(expression);
    if (!pending(value)) return value;
    await delay(1100);
  } while (Date.now() < deadline);
  throw new Error('等待采样超时');
}
async function load() {
  const { stdout } = await exec('ps', ['-axo', 'pid=,pcpu=,comm=']);
  return stdout.split('\n').map(line => line.trim().match(/^(\d+)\s+([\d.]+)\s+(.+)$/))
    .filter(Boolean).map(([, pid, cpu, command]) => ({ pid: Number(pid), cpu: Number(cpu), command }))
    .sort((a, b) => b.cpu - a.cpu);
}
async function quiet() {
  for (let attempt = 0; attempt < 24; attempt++) {
    const rows = await load();
    const high = rows.filter(row => row.cpu > 30 && !/Orca/.test(row.command));
    if (high.length === 0) return rows.slice(0, 8);
    console.log(JSON.stringify({ waitingForCpu: high }));
    await delay(5000);
  }
  throw new Error('外部负载持续高于门槛');
}
for (const scene of scenes) {
  const query = new URLSearchParams({ scene: '/scenes/' + scene + '.json', repeat: '' });
  if (option.budget) query.set('miyoo-budget', '');
  if (option.degrade) query.set('miyoo-degrade', option.degrade);
  const url = 'http://miyoo-canvas.localhost:47750/A2?' + query;
  await orca('tab', 'show');
  await orca('goto', '--url', url);
  await orca('viewport', '--width', '1638', '--height', '1043', '--scale', '2');
  await waitFor('String(Boolean(window.miyooS1c?.ready))', value => value !== 'true', 120_000);
  const before = await quiet();
  const runId = [variant, scene, Date.now()].join('-');
  await evaluate(`(() => {
    const stage = document.querySelector('#stage');
    if (document.hidden || stage.clientWidth !== 1638 || stage.clientHeight !== 1015 || devicePixelRatio !== 2)
      throw new Error('画布或前台状态不符');
    window.miyooRunResult = '运行';
    void miyooS1c.run({runId: ${JSON.stringify(runId)}, modes: ${JSON.stringify(modes)}, repeats: 3})
      .then(value => window.miyooRunResult = value, error => window.miyooRunResult = String(error));
    return '运行';
  })()`);
  console.log(JSON.stringify({ runId, before }));
  const result = await waitFor('window.miyooRunResult', value => value === '运行', 240_000);
  console.log(JSON.stringify({ runId, result, after: (await load()).slice(0, 8) }));
  if (Number(result) !== modes.length * 3) throw new Error('采样批次数不符：' + result);
}
