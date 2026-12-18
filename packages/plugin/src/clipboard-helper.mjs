import { spawn } from 'node:child_process';

function pipeToCommand(cmd, args, text, spawnImpl = spawn, baseEnv = process.env) {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    const env = {
      ...baseEnv,
      LANG: 'en_US.UTF-8',
      LC_CTYPE: 'UTF-8',
    };

    let child;
    try {
      child = spawnImpl(cmd, args, { stdio: ['pipe', 'ignore', 'pipe'], env });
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
      child.stdin?.end(Buffer.from(text, 'utf8'));
    } catch (error) {
      finish({ ok: false, error: error?.message ?? String(error) });
    }
  });
}

function getClipboardCommands(platform) {
  if (platform === 'darwin') return [['pbcopy', []]];
  if (platform === 'win32') {
    return [
      [
        'powershell.exe',
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          '[Console]::InputEncoding = [System.Text.Encoding]::UTF8; $input | Set-Clipboard',
        ],
      ],
      ['clip', []],
    ];
  }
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
  const baseEnv = deps.env ?? process.env;
  const commands = getClipboardCommands(platform);

  let lastError = '当前系统不支持剪贴板写入。';
  for (const [cmd, args] of commands) {
    const res = await pipeToCommand(cmd, args, text, spawnImpl, baseEnv);
    if (res.ok) return { ok: true };
    if (res.error) lastError = res.error;
  }

  return { ok: false, error: `写入剪贴板失败：${lastError}` };
}
