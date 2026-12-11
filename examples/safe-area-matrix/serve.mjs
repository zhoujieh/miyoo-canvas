import http from 'node:http';
import { once } from 'node:events';
import { cdnCss, cdnCssPath, createPages } from './pages.mjs';

const listen = async handler => {
  const server = http.createServer(handler);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return server;
};

// 启动矩阵页面的静态服务（两个同内容的站点，分别登记为「浏览器」与「App 容器」服务）和一个模拟 CDN（只托管带 env() 的样式）。
export async function startMatrixUpstreams() {
  const cdn = await listen((request, response) => {
    if (new URL(request.url, 'http://x').pathname !== cdnCssPath) return response.writeHead(404).end();
    response.writeHead(200, { 'Content-Type': 'text/css; charset=utf-8', 'Access-Control-Allow-Origin': '*' }).end(cdnCss);
  });
  const cdnOrigin = 'http://127.0.0.1:' + cdn.address().port;
  const pages = createPages({ cdnOrigin });
  const handler = (request, response) => {
    const { pathname } = new URL(request.url, 'http://x');
    if (pathname === '/favicon.ico') return response.writeHead(204).end();
    if (!Object.hasOwn(pages, pathname)) return response.writeHead(404).end('not found');
    response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(pages[pathname]);
  };
  const web = await listen(handler);
  const app = await listen(handler);
  return {
    webOrigin: 'http://127.0.0.1:' + web.address().port,
    appOrigin: 'http://127.0.0.1:' + app.address().port,
    cdnOrigin,
    async close() {
      for (const server of [web, app, cdn]) { server.closeAllConnections?.(); server.close(); }
    },
  };
}
