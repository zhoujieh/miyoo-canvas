// @ts-check
import { disposeQuietly } from '@miyoo/schema/errors';
// 布局乐观保存队列（纯逻辑，可脱离 React 测试）。
//
// - 请求按入队顺序串行发送，界面在入队时即乐观生效（onOptimistic），结算后释放（onSettled）。
// - 调用方 etag 与最新 etag 不一致时，仅当本次涉及的节点在最新（服务端）布局中仍等于「本机上一次保存的结果」
//   （首项为调用方给出的基线）才改用最新 etag；否则视为外部并发修改，返回 409 冲突，不覆盖。
// - 某项失败（含冲突、网络异常）时，同节点且尚未开始的排队项一并作废，避免其历史 before 指向从未落盘的位置。

// 基线三态：undefined = 未知（放行）；null = 节点应当不存在（自动排布画板首次拖动、撤销到「删除节点」）；对象 = 字段应相等。
// null 必须要求最新布局里该节点仍不存在（或不含 x/y），外部已建出该节点就按冲突处理。
const sameFields = (/** @type {any} */ expected, /** @type {any} */ actual) => {
  if (expected === undefined) return true;
  if (expected === null) return !actual || (actual.x === undefined && actual.y === undefined);
  return Object.entries(expected).every((/** @type {any} */ [key, value]) => actual?.[key] === value);
};

const mergeNode = (/** @type {any} */ base, /** @type {any} */ value) => {
  const merged = { ...base, ...value };
  for (const key of Object.keys(merged)) if (merged[key] === null) delete merged[key];
  return merged;
};

export const conflictResult = () => ({
  ok: false,
  status: 409,
  diagnostics: [{ level: 'error', message: '该对象已被其他修改改变，本次移动未保存' }],
});

export const voidedResult = () => ({
  ok: false,
  status: 499,
  diagnostics: [{ level: 'error', message: '前一次保存失败，同一对象的后续修改已一并取消' }],
});

export function createLayoutSaveQueue(/** @type {any} */ { send, getLatestEtag, getLayoutNodes, onOptimistic, onSettled }) {
  let tail = Promise.resolve();
  let sequence = 0;
  const expected = new Map();
  const pendingById = new Map();
  const queued = new Set();

  function voidFollowers(/** @type {any} */ ids) {
    for (const item of queued) if (item.ids.some((/** @type {any} */ id) => ids.includes(id))) item.voided = true;
  }

  function enqueue(/** @type {any} */ { nodes, etag, baseline = {} }) {
    const item = { token: ++sequence, ids: Object.keys(nodes ?? {}), voided: false };
    for (const id of item.ids) {
      if (!(pendingById.get(id) > 0)) expected.set(id, Object.hasOwn(baseline, id) ? baseline[id] : undefined);
      pendingById.set(id, (pendingById.get(id) ?? 0) + 1);
    }
    queued.add(item);
    onOptimistic(Object.entries(nodes ?? {}), item.token);

    const run = async () => {
      queued.delete(item);
      let succeeded = false;
      try {
        if (item.voided) return voidedResult();
        let useEtag = etag;
        const latest = getLatestEtag();
        if (latest !== undefined && etag !== latest) {
          const real = getLayoutNodes() ?? {};
          if (!item.ids.every((/** @type {any} */ id) => sameFields(expected.get(id), real[id]))) return conflictResult();
          useEtag = latest;
        }
        const result = await send({ nodes }, useEtag);
        if (result.ok) {
          succeeded = true;
          for (const id of item.ids) {
            expected.set(id, nodes[id] === null ? null : mergeNode(expected.get(id), nodes[id]));
          }
        }
        return result;
      } finally {
        if (!succeeded) voidFollowers(item.ids);
        for (const id of item.ids) pendingById.set(id, pendingById.get(id) - 1);
        onSettled(item.ids, item.token);
      }
    };
    const request = tail.then(run, run);
    tail = Promise.resolve(disposeQuietly(request));
    return request;
  }

  return { enqueue, idle: () => tail };
}
