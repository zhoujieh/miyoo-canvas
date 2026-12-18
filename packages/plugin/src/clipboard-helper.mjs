import { spawn } from 'node:child_process';

function pipeToCommand(cmd, args, text, spawnImpl = spawn) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    } catch (error) {
      finish({ ok: false, error: error?.message ?? String(error) });
      return;
    }

    let stderr = '';
    child.stderr?.on('data', (chunk) => {
      if (stderr.length < 1000) stderr += String(chunk);
    });
    child.on('error', (error) => {
      finish({ ok: false, error: error?.message ?? String(error) });
    });
    child.on('close', (code) => {
      if (code === 0) {
        finish({ ok: true });
      } else {
        finish({ ok: false, error: stderr.trim() || `${cmd} exited with code ${code}` });
      }
    });

    try {
      child.stdin?.end(text);
    } catch (error) {
      finish({ ok: false, error: error?.message ?? String(error) });
    }
  });
}

function getClipboardCommands(platform) {
  if (platform === 'darwin') return [['pbcopy', []]];
  if (platform === 'win32') return [['clip', []]];
  return [
    ['wl-copy', []],
    ['xclip', ['-selection', 'clipboard']],
    ['xsel', ['--clipboard', '--input']],
  ];
}

export async function writeClipboardText(text, deps = {}) {
  if (typeof text !== 'string' || text.length === 0) {
    return { ok: false, error: '复制内容为空。' };
  }

  const platform = deps.platform ?? process.platform;
  const spawnImpl = deps.spawn ?? spawn;
  const commands = getClipboardCommands(platform);

  let lastError = '当前系统不支持剪贴板写入。';
  for (const [cmd, args] of commands) {
    const res = await pipeToCommand(cmd, args, text, spawnImpl);
    if (res.ok) return { ok: true };
    if (res.error) lastError = res.error;
  }

  return { ok: false, error: `写入剪贴板失败：${lastError}` };
}
