// @ts-check
import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { ignoreExpectedError } from '@miyoo/schema/errors';
import { patch, read, StoreError, write } from './schema-backup.mjs';

export const PROJECT_DOC_LOCK_ORDER = Object.freeze([
  'annotations',
  'canvas',
  'changes',
  'layout',
  'profile',
]);

const DOC_RANK = new Map(PROJECT_DOC_LOCK_ORDER.map((name, idx) => [name, idx]));
/** @type {Map<string, Map<string, Promise<void>>>} */
const projectDocQueues = new Map();
/** @type {AsyncLocalStorage<Map<string, Set<string>>>} */
const heldLocksAls = new AsyncLocalStorage();

/** @param {string} docName */
function normalizeLockDocName(docName) {
  const trimmed = String(docName ?? '').trim();
  return trimmed === 'agent-sessions' ? 'agentSessions' : trimmed;
}

/** @param {string} a @param {string} b */
function compareDocLockOrder(a, b) {
  const ra = DOC_RANK.get(a);
  const rb = DOC_RANK.get(b);
  if (ra !== undefined && rb !== undefined) return ra - rb;
  if (ra !== undefined) return -1;
  if (rb !== undefined) return 1;
  return a < b ? -1 : (a > b ? 1 : 0);
}

/** @param {unknown} projectKey */
export function normalizeProjectLockKey(projectKey) {
  if (typeof projectKey !== 'string' || !projectKey.trim()) return '__default__';
  const raw = projectKey.trim();
  if (!raw.includes('/') && !raw.includes('\\')) return raw;
  let resolved = raw;
  try {
    resolved = realpathSync(raw);
  } catch {
    resolved = path.resolve(raw);
  }
  return path.basename(resolved) === 'canvas' ? path.dirname(resolved) : resolved;
}

/**
 * @param {Map<string, Promise<void>>} docMap
 * @param {string} docName
 */
async function acquireSingleDocQueue(docMap, docName) {
  const prev = docMap.get(docName) ?? Promise.resolve();
  /** @type {() => void} */
  let release = () => {};
  const gate = new Promise(resolve => {
    release = /** @type {() => void} */ (resolve);
  });
  const tail = prev.then(() => gate);
  docMap.set(docName, tail);
  await prev;
  return () => {
    release();
    if (docMap.get(docName) === tail) {
      docMap.delete(docName);
    }
  };
}

/**
 * 项目级字典序多文档锁：
 * - 对 docNames 去重并按固定字典序 `annotations -> canvas -> changes -> layout -> profile` 依次加锁
 * - 单文档写与无关文档写互不阻塞，同异步调用链重入安全且强校验禁止逆序加锁
 * @template T
 * @param {string | null | undefined} projectKey
 * @param {Iterable<string>} docNames
 * @param {() => Promise<T> | T} fn
 * @returns {Promise<T>}
 */
export async function acquireProjectDocsLock(projectKey, docNames, fn) {
  if (typeof fn !== 'function') {
    throw new TypeError('acquireProjectDocsLock 缺少执行函数 fn');
  }
  const uniqueDocs = [...new Set(
    Array.from(docNames ?? [])
      .map(normalizeLockDocName)
      .filter(Boolean),
  )].sort(compareDocLockOrder);

  if (uniqueDocs.length === 0) {
    return await fn();
  }

  const normKey = normalizeProjectLockKey(projectKey);
  const currentStore = heldLocksAls.getStore();
  const alreadyHeld = currentStore?.get(normKey) ?? null;
  const toAcquire = alreadyHeld
    ? uniqueDocs.filter(doc => !alreadyHeld.has(doc))
    : uniqueDocs;

  if (toAcquire.length === 0) {
    return await fn();
  }

  if (alreadyHeld && alreadyHeld.size > 0) {
    const firstNew = toAcquire[0];
    for (const held of alreadyHeld) {
      if (compareDocLockOrder(held, firstNew) > 0) {
        throw new Error(
          `违反项目文档锁字典序：已持有 [${[...alreadyHeld].join(', ')}]，禁止逆序加锁 [${toAcquire.join(', ')}]`,
        );
      }
    }
  }

  let docMap = projectDocQueues.get(normKey);
  if (!docMap) {
    docMap = new Map();
    projectDocQueues.set(normKey, docMap);
  }

  /** @type {Array<() => void>} */
  const releasers = [];
  try {
    for (const docName of toAcquire) {
      const release = await acquireSingleDocQueue(docMap, docName);
      releasers.push(release);
    }
    const nextStore = new Map(currentStore ?? []);
    const mergedHeld = new Set(alreadyHeld ?? []);
    for (const d of toAcquire) mergedHeld.add(d);
    nextStore.set(normKey, mergedHeld);
    return await heldLocksAls.run(nextStore, fn);
  } finally {
    for (let i = releasers.length - 1; i >= 0; i -= 1) {
      releasers[i]();
    }
    if (docMap.size === 0 && projectDocQueues.get(normKey) === docMap) {
      projectDocQueues.delete(normKey);
    }
  }
}

/**
 * 内部中止信号：当纯函数 mutator 显式返回 `{ abort: true, decision }` 时，
 * 在文件锁内跳过落盘并向协调器交回未修改文档与不可变 decision
 * @template TDoc
 * @template TDecision
 */
class AbortMutationSignal extends Error {
  /**
   * @param {TDoc} doc
   * @param {string | null} etag
   * @param {TDecision} decision
   */
  constructor(doc, etag, decision) {
    super('MUTATION_ABORTED');
    this.name = 'AbortMutationSignal';
    this.doc = doc;
    this.etag = etag;
    this.decision = decision;
  }
}

/**
 * 判定异常是否为可重试的乐观锁 ETAG 冲突
 * @param {unknown} error
 * @returns {boolean}
 */
export function isEtagConflictError(error) {
  if (error instanceof StoreError && error.code === 'ETAG_CONFLICT') return true;
  if (error != null && typeof error === 'object') {
    return /** @type {{ code?: unknown }} */ (error).code === 'ETAG_CONFLICT';
  }
  return false;
}

/**
 * 校验纯函数 mutator 的返回契约：必须返回 `{ nextDoc, decision }` 或 `{ abort: true, decision }`
 * @param {unknown} step
 * @returns {{ nextDoc?: any, decision: any, abort?: boolean }}
 */
function assertPureMutationStep(step) {
  if (step == null || typeof step !== 'object' || Array.isArray(step)) {
    throw new TypeError('mutator 必须返回纯结构对象 { nextDoc, decision } 或 { abort: true, decision }');
  }
  const candidate = /** @type {{ nextDoc?: unknown, decision?: unknown, abort?: unknown }} */ (step);
  if (candidate.abort === true) {
    return /** @type {{ nextDoc?: any, decision: any, abort: true }} */ (candidate);
  }
  if (!Object.hasOwn(candidate, 'nextDoc') || candidate.nextDoc === undefined) {
    throw new TypeError('mutator 未中止时必须返回包含 nextDoc 的纯结构对象 { nextDoc, decision }');
  }
  return /** @type {{ nextDoc: any, decision: any, abort?: boolean }} */ (candidate);
}

/**
 * 跨存储写协调器：在项目文档锁与 `withInternalWrite` 窗口内执行重试循环，
 * 仅当落盘尝试真正成功返回后才把不可变 `{ persisted, doc, etag, stat, decision, attempts }` 交给调用方触发后续副作用
 *
 * @template TDoc
 * @template TDecision
 * @param {object} options
 * @param {string | null} [options.projectKey]
 * @param {((docs: string[], fn: () => Promise<any>) => Promise<any>) | null} [options.withInternalWrite]
 * @param {string[]} [options.docs]
 * @param {(attempt: number) => Promise<{ persisted?: boolean, doc: TDoc, etag: string | null, stat?: any, decision: TDecision }>} options.runAttempt
 * @param {number} [options.maxAttempts]
 * @param {(error: unknown) => boolean} [options.isRetryableError]
 * @returns {Promise<{ persisted: boolean, doc: TDoc, etag: string | null, stat: any, decision: TDecision, attempts: number }>}
 */
export async function runPureDocumentMutation({
  projectKey = null,
  withInternalWrite = null,
  docs = [],
  runAttempt,
  maxAttempts = 12,
  isRetryableError = isEtagConflictError,
}) {
  if (typeof runAttempt !== 'function') {
    throw new TypeError('runPureDocumentMutation 缺少 runAttempt 函数');
  }
  const targetDocs = Array.isArray(docs) ? docs : [];
  const attemptsLimit = Math.max(1, Number.isFinite(Number(maxAttempts)) ? Math.floor(Number(maxAttempts)) : 12);
  const executeLoop = async () => {
    for (let attempt = 0; attempt < attemptsLimit; attempt += 1) {
      try {
        const outcome = await runAttempt(attempt);
        return {
          persisted: outcome.persisted !== false,
          doc: outcome.doc,
          etag: outcome.etag ?? null,
          stat: outcome.stat ?? null,
          decision: outcome.decision,
          attempts: attempt + 1,
        };
      } catch (error) {
        if (isRetryableError(error) && attempt < attemptsLimit - 1) {
          continue;
        }
        throw error;
      }
    }
    throw new StoreError('LOCK_TIMEOUT', '并发更新文档重试耗尽');
  };

  const runWithInternal = () => (typeof withInternalWrite === 'function'
    ? withInternalWrite(targetDocs, executeLoop)
    : executeLoop());

  if (projectKey && targetDocs.length > 0) {
    return acquireProjectDocsLock(projectKey, targetDocs, runWithInternal);
  }
  return runWithInternal();
}

/**
 * 面向项目 JSON 文档（如 changes.json / canvas.json / layout.json / annotations.json）的纯函数原子写协调器
 * 强制 `mutator(currentDoc, context)` 返回 `{ nextDoc, decision }` 或 `{ abort: true, decision }`，
 * 严禁依赖外层可变闭包变量在 `ETAG_CONFLICT` 重试间泄漏状态；落盘窗口自动包裹项目锁与 `withInternalWrite`
 *
 * @template TDoc
 * @template TDecision
 * @param {object} options
 * @param {string} options.filePath
 * @param {string | null} [options.projectKey]
 * @param {string[]} [options.docs]
 * @param {((docs: string[], fn: () => Promise<any>) => Promise<any>) | null} [options.withInternalWrite]
 * @param {(() => TDoc) | null} [options.createInitialDoc]
 * @param {((doc: TDoc) => void) | null} [options.validateDoc]
 * @param {(currentDoc: TDoc, context: { etag: string | null, exists: boolean, attempt: number }) => Promise<{ nextDoc?: TDoc, decision: TDecision, abort?: boolean }> | { nextDoc?: TDoc, decision: TDecision, abort?: boolean }} options.mutator
 * @param {number} [options.maxAttempts]
 * @returns {Promise<{ persisted: boolean, doc: TDoc, etag: string | null, stat: any, decision: TDecision, attempts: number }>}
 */
export async function mutateProjectDocument({
  filePath,
  projectKey = null,
  docs = [],
  withInternalWrite = null,
  createInitialDoc = null,
  validateDoc = null,
  mutator,
  maxAttempts = 12,
}) {
  if (typeof filePath !== 'string' || !filePath) {
    throw new TypeError('mutateProjectDocument 缺少有效 filePath');
  }
  if (typeof mutator !== 'function') {
    throw new TypeError('mutateProjectDocument 缺少 mutator 函数');
  }

  return runPureDocumentMutation({
    projectKey: projectKey ?? path.dirname(filePath),
    withInternalWrite,
    docs,
    maxAttempts,
    runAttempt: async (attempt) => {
      const existing = await ignoreExpectedError(read(filePath), 'ENOENT', null);
      if (!existing) {
        if (typeof createInitialDoc !== 'function') {
          throw new StoreError('FILE_MISSING', `文档文件不存在: ${filePath}`);
        }
        const baseDoc = createInitialDoc();
        const step = assertPureMutationStep(
          await mutator(baseDoc, { etag: null, exists: false, attempt }),
        );
        if (step.abort === true) {
          return {
            persisted: false,
            doc: baseDoc,
            etag: null,
            stat: null,
            decision: step.decision,
          };
        }
        validateDoc?.(step.nextDoc);
        const saved = await write(filePath, step.nextDoc, { expectedEtag: null });
        return {
          persisted: true,
          doc: saved.data,
          etag: saved.etag,
          stat: saved.stat ?? null,
          decision: step.decision,
        };
      }

      /** @type {TDecision} */
      let attemptDecision = /** @type {any} */ (undefined);
      try {
        const saved = await patch(
          filePath,
          async (current) => {
            const step = assertPureMutationStep(
              await mutator(current, { etag: existing.etag, exists: true, attempt }),
            );
            if (step.abort === true) {
              throw new AbortMutationSignal(current, existing.etag, step.decision);
            }
            validateDoc?.(step.nextDoc);
            attemptDecision = step.decision;
            return step.nextDoc;
          },
          { expectedEtag: existing.etag },
        );
        return {
          persisted: true,
          doc: saved.data,
          etag: saved.etag,
          stat: saved.stat ?? null,
          decision: attemptDecision,
        };
      } catch (error) {
        if (error instanceof AbortMutationSignal) {
          return {
            persisted: false,
            doc: error.doc,
            etag: error.etag,
            stat: null,
            decision: error.decision,
          };
        }
        throw error;
      }
    },
  });
}
