import { execFile } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const [page, engine, ...scenes] = process.argv.slice(2);
if (!page || !['A2', 'D'].includes(engine) || !scenes.length || scenes.some(s => !/^[\w-]+$/.test(s))) {
  throw new Error('用法（持测量锁）：node probes/s1c/real-run.mjs <Orca 页面 ID> <A2|D> <场景文件名，不含扩展名>…');
}
const exec = promisify(execFile);
async function orca(...args) {
  const { stdout } = await exec(process.env.ORCA_CLI_COMMAND || 'orca', [...args, '--page', page, '--json'],
    { maxBuffer: 2 * 1024 ** 2, timeout: 30000 });
  const payload = JSON.parse(stdout);
  if (!payload.ok) throw new Error(JSON.stringify(payload.error));
  return payload.result;
}
const evaluate = async expression => (await orca('eval', '--expression', expression)).result;

for (const name of scenes) {
  const url = `http://miyoo-canvas.localhost:47750/${engine}?scene=/scenes/${name}.json&repeat&miyoo-real`;
  await orca('tab', 'show');
  await orca('goto', '--url', url);
  await orca('viewport', '--width', '1638', '--height', '1043', '--scale', '2');
  try {
    const loadDeadline = Date.now() + 240_000;
    while ((await evaluate('Boolean(window.miyooS1c?.ready)')) !== 'true') {
      if (Date.now() >= loadDeadline) throw new Error('等待画布就绪超时');
      await delay(3000);
    }
  } catch (error) {
    await orca('goto', '--url', 'about:blank').catch(() => {});
    throw error;
  }
  const runId = name + '-' + Date.now();
  await evaluate(`(() => {
    const stage = document.querySelector('#stage');
    if (document.hidden || stage.clientWidth !== 1638 || stage.clientHeight !== 1015 || devicePixelRatio !== 2)
      throw new Error('画布或前台状态不符');
    window.miyooRunResult = '运行';
    void miyooS1c.run({runId: ${JSON.stringify(runId)}, repeats: 3}).then(
      value => window.miyooRunResult = value,
      error => window.miyooRunResult = String(error));
    return '运行';
  })()`);
  console.log(engine, name, '开始', runId);
  let result;
  const deadline = Date.now() + 180_000;
  do {
    await delay(3000);
    result = await evaluate('window.miyooRunResult');
  } while (result === '运行' && Date.now() < deadline);
  if (Number(result) !== 15) {
    await orca('goto', '--url', 'about:blank');
    throw new Error('采样批次返回 ' + result + '，期望 15 项');
  }
  console.log(engine, name, '完成', result);
}
