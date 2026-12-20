import net from 'node:net';
import { readFile } from 'node:fs/promises';

export function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const { port } = srv.address();
      srv.close(err => (err ? reject(err) : resolve(port)));
    });
  });
}

export async function readJson(filePath) {
  return JSON.parse(await readFile(filePath, 'utf8'));
}
