import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, readlinkSync } from 'node:fs';
import { join } from 'node:path';

export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export class Refusal extends Error {}
export function requireFact(value, reason) {
  if (!value) throw new Refusal(reason);
}

const records = raw => raw.split('\0').filter(Boolean);
const sorted = rows => rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const valid = value => /^[0-9a-f]{40}$/.test(value);

// 使用对象字节而非 diff 显示文本。只公开总摘要，不保存路径、文件内容或单文件散列。
function workingFile(root, path, stamps) {
  const parts = path.split('/');
  requireFact(!parts.some(p => !p || p === '..' || p === '.' || p === '.git') && !path.includes('\uFFFD'),
    '待核实：快照路径不可安全解析');
  let file = root;
  for (const [i, part] of parts.entries()) {
    file = join(file, part);
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) return [path, 'missing'];
    if (i !== parts.length - 1) {
      requireFact(stat.isDirectory(), '待核实：快照路径经过非目录');
      continue;
    }
    stamps.push([path, stat.ino, stat.ctimeMs]);
    if (stat.isDirectory()) return [path, 'directory'];
    requireFact(stat.isFile() || stat.isSymbolicLink(), '待核实：不支持的文件类型');
    const bytes = stat.isSymbolicLink() ? readlinkSync(file, { encoding: 'buffer' }) : readFileSync(file);
    const blob = createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex');
    return [path, stat.isSymbolicLink() ? '120000' : stat.mode & 0o111 ? '100755' : '100644', blob];
  }
}

function treeRows(raw, index) {
  return records(raw).map(line => {
    const sep = line.indexOf('\t');
    const [mode, type, id] = line.slice(0, sep).split(' ');
    requireFact(sep > 0 && ['100644', '100755', '120000'].includes(mode) &&
      (index ? id === '0' && valid(type) : type === 'blob' && valid(id)),
    '待核实：未合并索引、子模块或不支持的 Git 对象');
    return [line.slice(sep + 1), mode, index ? type : id];
  });
}

// 每次门禁独立重算。两次采集不一致时不签发快照；不调用写索引的 Git 操作。
export function fileState(git, issue) {
  const root = issue.workspace.path;
  const read = (...args) => git('--no-optional-locks', '-C', root, ...args);
  function sample() {
    requireFact(read('rev-parse', 'HEAD') === issue.head &&
      read('symbolic-ref', 'HEAD') === 'refs/heads/' + issue.branch, '待核实：采集时检出版本变化');
    const index = sorted(treeRows(read('ls-files', '--stage', '-z'), true));
    const others = records(read('ls-files', '--others', '--exclude-standard', '-z')).sort();
    const stamps = [];
    const files = [...index.map(([path]) => path), ...others].map(path => workingFile(root, path, stamps));
    const content = digest([issue.head, index, sorted(files), others]);
    const metadata = digest([stamps, read('reflog', 'show', '--format=%H', 'HEAD')]);
    return content + '.' + metadata;
  }
  const value = sample();
  requireFact(value === sample(), '待核实：文件或索引正在变化，停止后重新采集');
  return value;
}

export function commitState(git, sha) {
  requireFact(valid(sha), '待核实：历史提交缺失');
  const tree = sorted(treeRows(git('ls-tree', '-r', '-z', '--full-tree', sha), false));
  return digest([sha, tree, tree, []]);
}

export function scope(issue) {
  return { issue: issue.id, workspace: digest([issue.workspace.id, issue.branch]) };
}

export function identity(r) {
  requireFact(r.sender && r.endpoint && r.run && r.task && Number.isFinite(r.started),
    '待核实：缺派工、任务、会话或端点身份');
  return digest([r.run, r.task, r.dispatch, r.sender, r.endpoint, r.agent, r.started, r.completed, r.message, r.succeeded, r.stopped, r.releaseProof]);
}

const immutable = e => Number.isSafeInteger(e?.id) && e.id > 0 && Number.isFinite(e.created) && e.created === e.time;
const same = (value, fields) => Object.entries(fields).every(([key, item]) => value?.[key] === item);

// 前置记录来自原单仓主的送审计划或独立采集记录，后置记录必须晚于实际完成且早于下一次派工。
export function verifyFiles({ issue, receipt: r, base, records: rows, role, live, capture, current, git, nextStart, priorEnd }) {
  const pos = issue.history.findIndex(w => w.dispatchId === r.dispatch);
  const previous = issue.history[pos + 1]?.dispatchId ?? null;
  const candidates = rows.filter(e => e.data?.phase === 'before' && e.data.after === previous &&
    e.created < r.started && e.data.issue === issue.id);
  const end = rows.filter(e => e.data?.phase === 'after' && e.data.dispatch === r.dispatch);
  const before = candidates.at(-1);
  const data = before?.data;
  const reason = '待核实：' + r.dispatch + ' 缺少匹配的同期文件记录或记录冲突。核对送审快照、派工和原单；' +
    '若尚未续派且前置记录有效，用 files-after 采集，不能事后补造。';
  requireFact(pos >= 0 && immutable(before) && priorEnd <= before.created && same(data, { ...scope(issue), agent: r.agent, role }) &&
    valid(data.sha) && valid(data.base) && /^[a-f0-9]{20}$/.test(data.round) && /^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(data.state) &&
    (!r.link || r.link === ['miyoo-review', '#' + issue.id, data.base, data.sha, before.id,
      data.round, data.auxiliary ? 'auxiliary' : 'independent'].join(' ')), reason);
  const binding = { ...scope(issue), phase: 'after', before: before.id, start: digest(data),
    dispatch: r.dispatch, receipt: identity(r), base: data.base, sha: data.sha };
  const next = issue.history[pos - 1];
  if (!next) {
    requireFact(base === data.base && issue.head === data.sha, reason);
    const observed = current();
    requireFact(observed.split('.')[0] === data.state.split('.')[0],
      '已证实文件状态变化：' + r.dispatch + ' 前后内容或暂存区不一致，需核对归属，禁止按只读放行');
    requireFact(observed === data.state, '待核实：文件元数据或检出历史变化，不能确认只读');
    if (live) {
      requireFact(!end.length && !capture, reason);
      return { proof: digest(data) };
    }
    if (capture) {
      requireFact(!end.length && Number.isFinite(r.completed), reason);
      return { seal: { ...binding, state: observed } };
    }
  } else {
    // 已推进到其它版本时只能重建干净 Git 树，缺少可重放的历史差异则停下。
    git('merge-base', '--is-ancestor', data.sha, issue.head);
    git('merge-base', '--is-ancestor', data.base, base);
    const content = data.state.split('.')[0];
    if (data.sha !== issue.head || current().split('.')[0] !== content) {
      requireFact(content === commitState(git, data.sha), reason);
    }
  }
  const seal = end[0];
  requireFact(end.length === 1 && immutable(seal) && same(seal.data, binding) &&
    seal.id > before.id && r.completed <= seal.created && (!next || seal.created < nextStart) &&
    rows.filter(e => e.data?.phase === 'after' && e.data.before === before.id).length === 1, reason);
  requireFact(seal.data.state === data.state, '待核实：' + r.dispatch + ' 归档前后摘要不符，禁止按只读放行');
  return { proof: digest([before.id, data, seal.id, seal.data]) };
}
