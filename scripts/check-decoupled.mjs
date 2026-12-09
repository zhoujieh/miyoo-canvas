import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../', import.meta.url));
const wordlist = process.env.MIYOO_DECOUPLE_WORDLIST || path.join(repo, 'docs/local/decouple-words.txt');

function check() {
  let words;
  try {
    words = readFileSync(wordlist, 'utf8').split(/\r?\n/).map(word => word.trim()).filter(Boolean);
  } catch {
    throw new Error('无法读取解耦词表，请设置 MIYOO_DECOUPLE_WORDLIST 或创建 docs/local/decouple-words.txt');
  }
  if (!words.length) throw new Error('解耦词表为空');
  const homePrefix = '/' + 'Users' + '/';
  const found = new Set();
  const files = execFileSync('git', ['ls-files', '-z'], { cwd: repo }).toString().split('\0').filter(Boolean);

  function scan(file, line, value) {
    for (const word of new Set([...words.filter(word => value.includes(word)),
      ...(value.includes(homePrefix) ? [homePrefix] : [])])) {
      found.add(JSON.stringify([file, line, word]));
    }
  }

  for (const file of files) {
    if (file === 'PROVENANCE.md' || file.startsWith('docs/local/')) continue;
    scan(file, 0, file);
    let content;
    try {
      // 保留二进制文件中可搜索的文本，已跟踪但从工作区删除的文件读索引版本。
      content = readFileSync(path.join(repo, file), 'utf8');
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      content = execFileSync('git', ['show', ':' + file], { cwd: repo }).toString();
    }
    content.split('\n').forEach((line, index) => scan(file, index + 1, line));
  }

  for (const hit of found) {
    const [file, line, word] = JSON.parse(hit);
    console.error(file + ':' + line + ': ' + JSON.stringify(word) + (line ? '' : '（文件名）'));
  }
  if (found.size) process.exitCode = 1;
  else console.log('解耦检查通过');
}

try {
  check();
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
