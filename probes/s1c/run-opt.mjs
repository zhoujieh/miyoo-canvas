import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const [page, runId, ...variants] = process.argv.slice(2);
if (!page || !runId || !variants.length) {
  throw new Error('用法：node probes/s1c/run-opt.mjs <Orca 页面 ID> <批次> <组合>…');
}
const exec = promisify(execFile);
const modes = ['pan-vec', 'pan-thumb', 'zoom', 'pan-live', 'zoom-live'];
const matrix = {
  A: ['A'], B: ['B'], D: ['D'], full: ['A2'],
  base: ['A2', '&opt=base', ['pan-vec']], lod: ['A2', '&opt=lod', ['pan-vec']],
  memo: ['A2', '&opt=memo', ['pan-vec']], edges: ['A2', '&opt=edges', ['pan-vec']],
  interaction: ['A2', '&opt=interaction', ['pan-vec']], contain: ['A2', '&opt=contain', ['pan-vec']],
  image: ['A2', '&opt=image', ['pan-vec', 'pan-thumb']],
  canvas: ['A2', '&opt=canvas', ['pan-thumb']],
  content: ['A2', '&opt=content', ['pan-vec', 'zoom']],
  will: ['A2', '&opt=will', ['pan-vec', 'zoom']],
  heavy: ['A2', '&heavy', ['pan-live', 'zoom-live'], 1],
  dense: ['A2', '&dense', ['pan-thumb']], astryx: ['A2X', '&dense', ['pan-thumb']],
};

async function orca(...args) {
  const result = await exec(process.env.ORCA_CLI_COMMAND || 'orca', [...args, '--page', page, '--json'],
    { maxBuffer: 2 * 1024 ** 2, timeout: 30000 });
  const payload = JSON.parse(result.stdout);
  if (!payload.ok) throw new Error(JSON.stringify(payload.error));
  return payload.result;
}
async function evaluate(expression) {
  return (await orca('eval', '--expression', expression)).result;
}

for (const variant of variants) {
  if (!Object.hasOwn(matrix, variant)) throw new Error('未知组合：' + variant);
  const [engine, query = '', selectedModes = modes, repeats = 3] = matrix[variant];
  const sizes = query ? [300] : [300, 1000];
  const url = 'http://canvas.localhost:47730/' + engine + '?repeat' + query;
  await orca('tab', 'show');
  await orca('goto', '--url', url);
  await orca('viewport', '--width', '1638', '--height', '1043', '--scale', '2');
  await orca('wait', '--text', '就绪');
  const config = JSON.stringify({ runId, sizes, modes: selectedModes, repeats });
  await evaluate(`(() => {
    if (document.hidden || stage.clientWidth !== 1638 || stage.clientHeight !== 1015 || devicePixelRatio !== 2)
      throw new Error('画布或前台状态不符');
    window.miyooRunResult = '运行';
    void miyooS1c.run(${config}).then(n => window.miyooRunResult = n,
      error => window.miyooRunResult = String(error.stack ?? error));
    return '运行';
  })()`);
  console.log('开始 ' + variant);
  const deadline = Date.now() + 15 * 60 * 1000;
  let result;
  do {
    await delay(5000);
    result = await evaluate('window.miyooRunResult');
  } while (result === '运行' && Date.now() < deadline);
  const expected = sizes.length * selectedModes.length * repeats;
  if (Number(result) !== expected) throw new Error(variant + ' 返回 ' + result + '，期望 ' + expected);
  console.log('完成 ' + variant + ' · ' + result + ' 项');
}
