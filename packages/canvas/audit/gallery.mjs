import { build } from 'esbuild';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { withBrowser } from '../e2e/cdp.mjs';

const canvasRoot = fileURLToPath(new URL('..', import.meta.url));
const entryFile = fileURLToPath(new URL('./gallery-entry.jsx', import.meta.url));

export async function startGalleryServer({ fillControlOverride } = {}) {
  const temp = await mkdtemp(path.join(tmpdir(), 'miyoo-gallery-'));
  const outfile = path.join(temp, 'gallery.js');
  await build({
    absWorkingDir: canvasRoot,
    entryPoints: [entryFile],
    bundle: true,
    minify: false,
    outfile,
    loader: { '.svg': 'file', '.woff2': 'file', '.woff': 'file', '.ttf': 'file' },
  });

  const js = await readFile(outfile, 'utf8');
  let css = await readFile(path.join(temp, 'gallery.css'), 'utf8');
  if (fillControlOverride) {
    css += `\n:root, :root[data-theme="dark"] { --fill-control: ${fillControlOverride}; --colors-surface-sunken: ${fillControlOverride}; }\n`;
  }
  const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8">
  <title>UI Gallery</title>
  <link rel="stylesheet" href="/gallery.css">
</head>
<body>
  <div id="root"></div>
  <script type="module" src="/gallery.js"></script>
</body>
</html>`;

  const server = http.createServer((req, res) => {
    const pathname = new URL(req.url, 'http://127.0.0.1').pathname;
    if (pathname === '/__gallery' || pathname === '/') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    if (pathname === '/gallery.js') {
      res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
      res.end(js);
      return;
    }
    if (pathname === '/gallery.css') {
      res.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8' });
      res.end(css);
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  return {
    origin,
    url: `${origin}/__gallery`,
    async close() {
      await new Promise(resolve => server.close(resolve));
      await rm(temp, { recursive: true, force: true });
    },
  };
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const serveOnly = process.argv.includes('--serve');
  const gallery = await startGalleryServer();
  if (serveOnly) {
    console.log(`画廊已启动：${gallery.url}`);
    process.on('SIGINT', async () => { await gallery.close(); process.exit(0); });
  } else {
    const outIdx = process.argv.indexOf('--out');
    const outputDir = outIdx !== -1 && process.argv[outIdx + 1]
      ? path.resolve(process.argv[outIdx + 1])
      : fileURLToPath(new URL('../../../.artifacts/shots/gallery/', import.meta.url));
    await mkdir(outputDir, { recursive: true });
    const profile = await mkdtemp(path.join(tmpdir(), 'miyoo-gallery-cdp-'));
    try {
      await withBrowser(profile, async browser => {
        await browser.call('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 2, mobile: false });
        for (const theme of ['light', 'dark']) {
          await browser.call('Page.navigate', { url: `${gallery.url}?theme=${theme}` });
          await browser.wait('.gallery-panel .gallery-cell');
          await browser.shot(path.join(outputDir, `gallery-${theme}.png`));
        }
      });
      console.log(`实测 画廊浅深截图已保存到 ${outputDir}`);
    } finally {
      await rm(profile, { recursive: true, force: true });
      await gallery.close();
    }
  }
}
