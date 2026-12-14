import { createHash } from 'node:crypto';
import {
  closeSync, constants, fstatSync, lstatSync, opendirSync, openSync, readlinkSync, readSync, realpathSync,
} from 'node:fs';
import { dirname, join } from 'node:path';

export const digest = data => createHash('sha256').update(JSON.stringify(data)).digest('hex');
export class Refusal extends Error {}
export function requireFact(value, reason) {
  if (!value) throw new Refusal(reason);
}

const records = raw => raw.split('\0').filter(Boolean);
const sorted = rows => rows.sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
const valid = value => /^[0-9a-f]{40}$/.test(value);

export function isAncestor(git, ancestor, descendant) {
  if (!valid(ancestor) || !valid(descendant)) return false;
  if (ancestor === descendant) return true;
  try {
    git('merge-base', '--is-ancestor', ancestor, descendant);
    return true;
  } catch {
    return false;
  }
}

// v2 以物理目录为边界；忽略规则只影响 Git 展示，不影响采集。
const version = 'wt2:';
const supported = state => typeof state === 'string' && state.startsWith(version) &&
  /^[a-f0-9]{64}\.[a-f0-9]{64}$/.test(state.slice(version.length));
const incomplete = '待核实：无法完整、安全地采集工作树，未签发文件证据；下一步：核查工作区权限、符号链接和嵌套仓库后重新采集';
const bounded = '待核实：工作树超出安全采集上限；下一步：清理多余大文件或深层目录后重新采集';
const stable = '待核实：文件或目录在采集时变化；下一步：确认工作区停手后再重新采集';
// Darwin 的 O_NOFOLLOW_ANY 覆盖所有路径分量，不能与 O_NOFOLLOW 同时使用。
const noFollow = process.platform === 'darwin' ? 0x20000000 : constants.O_NOFOLLOW;
const statOptions = { bigint: true };
const identityOf = stat => stat.dev + ':' + stat.ino;
const stamp = stat => [identityOf(stat), stat.ctimeNs, stat.size, stat.mode, stat.nlink].join(':');

function inventory(root) {
  const device = lstatSync(root, statOptions).dev;
  const visited = new Set(), links = new Map(), entries = [];
  let size = 0n, names = 0;
  function visit(dir, depth, location, expected) {
    requireFact(depth <= 128, bounded);
    const full = join(root, dir);
    const fd = openSync(location, constants.O_RDONLY | constants.O_DIRECTORY | noFollow);
    try {
      const stat = fstatSync(fd, statOptions);
      requireFact(stat.dev === device && !visited.has(identityOf(stat)) && stamp(stat) === expected, incomplete);
      visited.add(identityOf(stat));
      const base = process.platform === 'linux' ? '/proc/self/fd/' + fd : full;
      const stream = opendirSync(base);
      let head = false, objects = false, refs = false;
      try {
        requireFact(stamp(lstatSync(full, statOptions)) === stamp(stat), stable);
        for (let entry; (entry = stream.readSync());) {
          const name = entry.name;
          if (!depth && name === '.git') continue;
          requireFact(!name.includes('\uFFFD'), incomplete);
          requireFact(name.toLowerCase() !== '.git', '待核实：工作树内存在嵌套 Git 管理入口；下一步：移除或迁移嵌套 .git 后重新采集');
          if (name === 'HEAD') head = true;
          if (name === 'objects') objects = true;
          if (['refs', 'packed-refs', 'reftable'].includes(name)) refs = true;
          const path = join(dir, name);
          names += Buffer.byteLength(path);
          requireFact(entries.length < 200000 && names <= 24 * 1024 ** 2, bounded);
          const file = join(base, name);
          const child = lstatSync(file, statOptions);
          requireFact(child.dev === device, incomplete);
          const item = { path, stamp: stamp(child) };
          entries.push(item);
          if (child.isDirectory()) {
            item.directory = true;
            visit(path, depth + 1, file, item.stamp);
          } else if (child.isSymbolicLink()) {
            item.link = readlinkSync(file, { encoding: 'buffer' });
            names += item.link.length;
            requireFact(names <= 24 * 1024 ** 2, bounded);
          } else {
            requireFact(child.isFile(), '待核实：工作树含不支持的特殊文件；下一步：移除 FIFO 或设备等特殊文件后重新采集');
            size += child.size;
            requireFact(size <= 8n * 1024n ** 3n, bounded);
            if (child.nlink > 1n) {
              const key = identityOf(child);
              links.set(key, (links.get(key) ?? child.nlink) - 1n);
            }
          }
        }
      } finally { stream.closeSync(); }
      requireFact(!(head && objects && refs), '待核实：工作树含疑似嵌套裸仓库；下一步：清理工作树内裸仓库目录后重新采集');
      requireFact(stamp(lstatSync(full, statOptions)) === stamp(stat), stable);
    } finally { closeSync(fd); }
  }
  visit('', 0, root, stamp(lstatSync(root, statOptions)));
  requireFact([...links.values()].every(left => left === 0n), '待核实：存在无法确认边界的硬链接；下一步：将跨边界硬链接替换为普通文件后重新采集');
  return entries.sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
}

// 只读工作树内的普通文件，按 Git blob 的字节格式分块计算。链接只取链接本身。
function workingFile(root, entry, buffer) {
  const file = join(root, entry.path);
  if (entry.directory || entry.link) {
    requireFact(stamp(lstatSync(file, statOptions)) === entry.stamp, stable);
    if (entry.directory) return [entry.path, 'directory'];
    const bytes = entry.link;
    return [entry.path, '120000', createHash('sha1').update('blob ' + bytes.length + '\0').update(bytes).digest('hex')];
  }
  const fd = openSync(file, constants.O_RDONLY | constants.O_NONBLOCK | noFollow);
  try {
    const stat = fstatSync(fd, statOptions);
    requireFact(stat.isFile() && stamp(stat) === entry.stamp, stable);
    const h = createHash('sha1').update('blob ' + stat.size + '\0');
    let remaining = Number(stat.size);
    while (remaining) {
      const n = readSync(fd, buffer, 0, Math.min(remaining, buffer.length), null);
      requireFact(n > 0, stable);
      h.update(buffer.subarray(0, n));
      remaining -= n;
    }
    requireFact(stamp(fstatSync(fd, statOptions)) === entry.stamp, stable);
    return [entry.path, stat.mode & 0o111n ? '100755' : '100644', h.digest('hex')];
  } finally { closeSync(fd); }
}

function treeRows(raw, index) {
  return records(raw).map(line => {
    const sep = line.indexOf('\t');
    const [mode, type, id] = line.slice(0, sep).split(' ');
    requireFact(sep > 0 && ['100644', '100755', '120000'].includes(mode) &&
      (index ? id === '0' && valid(type) : type === 'blob' && valid(id)),
    '待核实：未合并索引、子模块或不支持的 Git 对象；下一步：解决未合并索引或子模块状态后重试');
    return [line.slice(sep + 1), mode, index ? type : id];
  });
}

function contentId(head, index, tracked, extras) {
  return version + digest([version, head, index, tracked, extras]);
}

// 额外目录和文件只保留内部摘要。跨版本时 Git 只能重建受跟踪部分。
export function fileSnapshot(git, issue) {
  try {
    const path = issue.workspace.path;
    requireFact(noFollow && constants.O_DIRECTORY && lstatSync(path).isDirectory(), incomplete);
    const root = realpathSync.native(path);
    const admin = lstatSync(join(root, '.git'));
    requireFact(admin.isDirectory() || admin.isFile(), incomplete);
    const read = (...args) => git('--no-optional-locks', '-C', root, ...args);
    requireFact(realpathSync.native(read('rev-parse', '--show-toplevel')) === root, incomplete);
    const buffer = Buffer.allocUnsafe(128 * 1024);
    function sample() {
      requireFact(read('rev-parse', 'HEAD') === issue.head &&
        read('symbolic-ref', 'HEAD') === 'refs/heads/' + issue.branch, '待核实：采集时检出版本变化；下一步：确认分支停手并固定在目标提交后重新采集');
      const index = sorted(treeRows(read('ls-files', '--stage', '-z'), true));
      const tracked = new Set(index.map(([name]) => name));
      // Git 树可还原受跟踪文件的父目录，除此之外的目录（含空目录）必须纳入额外摘要。
      const parents = new Set();
      for (const name of tracked) {
        for (let parent = dirname(name); parent !== '.' && !parents.has(parent); parent = dirname(parent)) {
          parents.add(parent);
        }
      }
      const files = [], meta = createHash('sha256'), extra = createHash('sha256');
      for (const entry of inventory(root)) {
        const row = workingFile(root, entry, buffer);
        if (tracked.has(entry.path)) files.push(row);
        else if (!entry.directory || !parents.has(entry.path)) extra.update(JSON.stringify([row, entry.stamp]));
        meta.update(JSON.stringify([entry.path, entry.stamp]));
      }
      const extras = extra.digest('hex');
      const content = contentId(issue.head, index, files, extras);
      const metadata = digest([version, meta.digest('hex'), read('reflog', 'show', '--format=%H', 'HEAD')]);
      return { state: content + '.' + metadata, extras };
    }
    const result = sample();
    requireFact(result.state === sample().state, stable);
    return result;
  } catch (error) {
    if (error instanceof Refusal) throw error;
    throw new Refusal(incomplete);
  }
}

export function fileState(git, issue) {
  return fileSnapshot(git, issue).state;
}

export function commitState(git, sha, extras = createHash('sha256').digest('hex')) {
  requireFact(valid(sha), '待核实：历史提交缺失；下一步：fetch 完整分支历史后重试');
  const tree = sorted(treeRows(git('ls-tree', '-r', '-z', '--full-tree', sha), false));
  return contentId(sha, tree, tree, extras);
}

export function scope(issue) {
  return { issue: issue.id, workspace: digest([issue.workspace.id, issue.branch]) };
}

export function identity(r) {
  requireFact(r.sender && r.endpoint && r.run && r.task && Number.isFinite(r.started),
    '待核实：缺派工、任务、会话或端点身份；下一步：用 worker-show 核对派工身份与终端记录');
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
    valid(data.sha) && valid(data.base) && /^[a-f0-9]{20}$/.test(data.round) && supported(data.state) &&
    (!r.link || r.link === ['miyoo-review', '#' + issue.id, data.base, data.sha, before.id,
      data.round, data.auxiliary ? 'auxiliary' : 'independent'].join(' ')), reason);
  const binding = { ...scope(issue), phase: 'after', before: before.id, start: digest(data),
    dispatch: r.dispatch, receipt: identity(r), base: data.base, sha: data.sha };
  const baselineError = '待核实：' + r.dispatch + ' 记录基线 ' + data.base + ' 不是当前主线 ' + base +
    ' 的祖先（可能发生主线改写或基线不匹配）。请核对主线、送审快照和原单；若主线已改写，须同步分支后重新 deliver、review 并重派评审。';
  const next = issue.history[pos - 1];
  if (!next) {
    requireFact(issue.head === data.sha, reason);
    requireFact(isAncestor(git, data.base, base), baselineError);
    const observed = current().state;
    requireFact(observed.split('.')[0] === data.state.split('.')[0],
      '已证实文件状态变化：' + r.dispatch + ' 前后文件、目录或暂存区状态不一致，需核对归属，禁止按只读放行；下一步：核对工作区变更归属，若属实须退回开发 rework 并重提评审');
    requireFact(observed === data.state, '待核实：文件元数据或检出历史变化，不能确认只读；下一步：核对是否执行过 checkout/reset，必要时重派只读评审并重新采集');
    if (live) {
      requireFact(!end.length && !capture, reason);
      return { proof: digest(data) };
    }
    if (capture) {
      requireFact(!end.length && Number.isFinite(r.completed), reason);
      return { seal: { ...binding, state: observed } };
    }
  } else {
    requireFact(isAncestor(git, data.sha, issue.head),
      '待核实：' + r.dispatch + ' 记录提交 ' + data.sha + ' 不是当前分支提交 ' + issue.head +
      ' 的祖先（分支历史可能已改写）。请核对原单提交历史；若分支已改写，须重新 deliver、review 并重派评审。');
    requireFact(isAncestor(git, data.base, base), baselineError);
    const observed = current();
    // 同版不得退回只查 Git 树。跨版也必须能重现旧版索引、工作文件和额外文件摘要。
    if (data.sha === issue.head) requireFact(data.state === observed.state, reason);
    else requireFact(data.state.split('.')[0] === commitState(git, data.sha, observed.extras), reason);
  }
  const seal = end[0];
  requireFact(end.length === 1 && immutable(seal) && same(seal.data, binding) &&
    seal.id > before.id && r.completed <= seal.created && (!next || seal.created < nextStart) &&
    rows.filter(e => e.data?.phase === 'after' && e.data.before === before.id).length === 1, reason);
  requireFact(seal.data.state === data.state, '待核实：' + r.dispatch + ' 归档前后摘要不符，禁止按只读放行；下一步：核对原单 files-before/files-after 证据并重派只读评审');
  return { proof: digest([before.id, data, seal.id, seal.data]) };
}
