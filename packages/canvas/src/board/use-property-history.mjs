// @ts-check
import { useRef, useState, useSyncExternalStore } from 'react';
import { historyOrder, writeMessage } from '../canvas/canvas-data';
import { createPropertyHistoryCommand } from '../history/canvas-commands.mjs';
import {
  commitPropertyHistory,
  executeAddElement,
  executeAddLink,
  executeAddScene,
  executeBatchDelete,
  executeBatchPropertyCommit,
  executeDeleteElements,
  executeDeleteLinks,
  executeDeleteMixed,
  executeDeleteTopLevel,
  executePropertyCommit,
  executePropertyRestore,
  executeUpdateElement,
  planPropertyRestore,
  restoredSceneIds,
} from '../canvas/property-history.mjs';
import {
  executeAddGroup,
  executeDeleteCategory,
  executeDeleteGroup,
  executeDissolveGroup,
  executeMoveSceneToCategory,
  executeRenameCategory,
  executeReorderGroups,
  executeReparentScenes,
  executeUpdateGroup,
} from '../canvas/section-history.mjs';

export function usePropertyHistory(/** @type {any} */ data, /** @type {any} */ patchDocument, /** @type {any} */ { onRestore, historyEngine = null, sceneScopeId = null } = {}) {
  const engineState = useSyncExternalStore(
    (/** @type {any} */ listener) => (historyEngine ? historyEngine.subscribe(listener) : () => {}),
    () => (historyEngine ? historyEngine.getState() : null),
    () => (historyEngine ? historyEngine.getState() : null),
  );
  const [history, setHistory] = useState(/** @type {{ past: any[], future: any[] }} */ ({ past: [], future: [] }));
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const busy = useRef(false);
  const dataRef = useRef(data);
  dataRef.current = data;
  const sceneScopeRef = useRef(sceneScopeId);
  sceneScopeRef.current = sceneScopeId;
  const onRestoreRef = useRef(onRestore);
  onRestoreRef.current = onRestore;

  async function runCommit(/** @type {any} */ executor, layoutWarningPrefix = '相邻画板避让未保存。', /** @type {any} */ { coalesceKey = null } = {}) {
    if (historyEngine) {
      setNotice('');
      const outcome = await historyEngine.runAndPush(async (/** @type {any} */ snapshot) => {
        const liveData = snapshot?.data ?? dataRef.current;
        const res = await executor(liveData);
        if (res?.layoutWarning) {
          setNotice(layoutWarningPrefix + writeMessage(res.layoutWarning));
        }
        if (res?.ok && res.entry) {
          return {
            ok: true,
            result: res.result ?? { ok: true },
            command: /** @type {any} */ (createPropertyHistoryCommand)({
              entry: res.entry,
              sceneScopeId: sceneScopeRef.current,
              patchDocument,
              coalesceKey,
              onRestore: (/** @type {any} */ ids, /** @type {any} */ entry, /** @type {any} */ redo) => onRestoreRef.current?.(ids, entry, redo),
            }),
          };
        }
        return { ok: Boolean(res?.ok), result: res?.result ?? { ok: Boolean(res?.ok) } };
      }, { coalesceKey });
      return outcome?.result ?? { ok: Boolean(outcome?.ok) };
    }
    if (busy.current) return { ok: false, diagnostics: [{ level: 'error', message: '正在保存另一项修改。' }] };
    busy.current = true;
    setPending(true);
    setNotice('');
    try {
      const outcome = await executor(dataRef.current);
      if (outcome.ok && outcome.entry) {
        setHistory((/** @type {any} */ old) => /** @type {any} */ (commitPropertyHistory)(old, outcome.entry));
      }
      if (outcome.layoutWarning) {
        setNotice(layoutWarningPrefix + writeMessage(outcome.layoutWarning));
      }
      return outcome.result ?? { ok: Boolean(outcome.ok) };
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  const getLayoutEtag = () => patchDocument?.getLatestEtag?.('layout') ?? dataRef.current?.etags?.layout ?? null;

  function save(/** @type {any} */ target, /** @type {any} */ changes, /** @type {any} */ base, /** @type {any} */ options = {}) {
    return runCommit((/** @type {any} */ liveData) => executePropertyCommit({
      data: liveData, patchDocument, target, changes, defaultsPatch: null, base, order: historyOrder(), getLayoutEtag, ...options,
    }));
  }

  function saveDefaults(/** @type {any} */ defaultsPatch, /** @type {any} */ sceneClear, /** @type {any} */ base, /** @type {any} */ { defaultsGroup = null } = {}) {
    return runCommit((/** @type {any} */ liveData) => executePropertyCommit({
      data: liveData,
      patchDocument,
      target: sceneClear ? { scene: sceneClear.scene } : null,
      changes: sceneClear?.changes ?? null,
      defaultsPatch,
      defaultsGroup,
      base,
      order: historyOrder(),
      getLayoutEtag,
    }));
  }

  function saveBatch(/** @type {any} */ updates) {
    return runCommit((/** @type {any} */ liveData) => executeBatchPropertyCommit({
      data: liveData, patchDocument, updates, order: historyOrder(), getLayoutEtag,
    }));
  }

  function removeBatch(/** @type {any} */ ids) {
    return runCommit(
      (/** @type {any} */ liveData) => executeBatchDelete({ data: liveData, patchDocument, ids, order: historyOrder(), getLayoutEtag }),
      '画板已删除，但清理布局失败。',
    );
  }

  function addElement(/** @type {any} */ element, /** @type {any} */ rect) {
    return runCommit(
      (/** @type {any} */ liveData) => /** @type {any} */ (executeAddElement)({ data: liveData, patchDocument, element, rect, order: historyOrder(), getLayoutEtag }),
      '自由元素已创建，但保存布局失败。',
    );
  }

  function updateElement(/** @type {any} */ id, /** @type {any} */ changes, /** @type {any} */ layoutPatch = null) {
    return runCommit(
      (/** @type {any} */ liveData) => /** @type {any} */ (executeUpdateElement)({ data: liveData, patchDocument, id, changes, layoutPatch, order: historyOrder(), getLayoutEtag }),
      '元素内容已更新，但同步布局尺寸失败。',
    );
  }

  function deleteElements(/** @type {any} */ ids) {
    return runCommit(
      (/** @type {any} */ liveData) => /** @type {any} */ (executeDeleteElements)({ data: liveData, patchDocument, ids, order: historyOrder(), getLayoutEtag }),
      '元素已删除，但清理布局失败。',
    );
  }

  function deleteMixed(/** @type {any} */ sceneIds, /** @type {any} */ elementIds) {
    return runCommit(
      (/** @type {any} */ liveData) => /** @type {any} */ (executeDeleteMixed)({ data: liveData, patchDocument, sceneIds, elementIds, order: historyOrder(), getLayoutEtag }),
      '选中内容已删除，但清理布局失败。',
    );
  }

  function deleteTopLevel(/** @type {any} */ groupIds, /** @type {any} */ sceneIds, /** @type {any} */ elementIds) {
    return runCommit(
      (/** @type {any} */ liveData) => /** @type {any} */ (executeDeleteTopLevel)({ data: liveData, patchDocument, groupIds, sceneIds, elementIds, order: historyOrder(), getLayoutEtag }),
      '选中内容已删除，但清理布局失败。',
    );
  }

  function updateLink(/** @type {any} */ id, /** @type {any} */ changes) {
    return /** @type {any} */ (save)({ link: id }, changes);
  }

  function deleteLinks(/** @type {any} */ ids) {
    return runCommit(
      (/** @type {any} */ liveData) => executeDeleteLinks({ data: liveData, patchDocument, ids, order: historyOrder() }),
      '连线删除失败。',
    );
  }

  function addLink(/** @type {any} */ link) {
    return runCommit(
      (/** @type {any} */ liveData) => executeAddLink({ data: liveData, patchDocument, link, order: historyOrder() }),
      '连线创建失败。',
    );
  }

  function addScene(/** @type {any} */ scene, /** @type {any} */ { link = null, layoutNodes = null } = {}) {
    return runCommit(
      (/** @type {any} */ liveData) => executeAddScene({
        data: liveData,
        patchDocument,
        scene,
        link,
        layoutNodes,
        getLayoutEtag,
        order: historyOrder(),
      }),
      '画板已创建，但保存位置失败。',
    );
  }

  function addGroup(/** @type {any} */ group, /** @type {any} */ frame, /** @type {any} */ sceneIds = [], /** @type {any} */ options = {}) {
    return runCommit(
      (/** @type {any} */ liveData) => executeAddGroup({
        data: liveData, patchDocument, group, frame, sceneIds,
        index: options?.index,
        getLayoutEtag, order: historyOrder(),
      }),
      '分组已创建，但保存布局失败。',
    );
  }

  function updateGroup(/** @type {any} */ id, /** @type {any} */ changes) {
    return runCommit((/** @type {any} */ liveData) => executeUpdateGroup({ data: liveData, patchDocument, id, changes, order: historyOrder() }));
  }

  function deleteGroup(/** @type {any} */ id) {
    return runCommit(
      (/** @type {any} */ liveData) => executeDeleteGroup({
        data: liveData, patchDocument, id,
        getLayoutEtag, order: historyOrder(),
      }),
      '分组已删除，但清理布局失败。',
    );
  }

  function dissolveGroup(/** @type {any} */ id) {
    return runCommit(
      (/** @type {any} */ liveData) => executeDissolveGroup({
        data: liveData, patchDocument, id,
        getLayoutEtag, order: historyOrder(),
      }),
      '分组已解散，但同步画板坐标失败。',
    );
  }

  function reparentScenes(/** @type {any} */ moves) {
    return runCommit(
      (/** @type {any} */ liveData) => executeReparentScenes({
        data: liveData, patchDocument, moves,
        getLayoutEtag, order: historyOrder(),
      }),
      '画板分组已更新，但同步坐标失败。',
    );
  }

  function reorderGroups(/** @type {any} */ ids) {
    return runCommit((/** @type {any} */ liveData) => executeReorderGroups({
      data: liveData, patchDocument, ids, order: historyOrder(),
    }));
  }

  function renameCategory(/** @type {any} */ items) {
    return runCommit((/** @type {any} */ liveData) => executeRenameCategory({
      data: liveData, patchDocument, items, order: historyOrder(),
    }));
  }

  function deleteCategory(/** @type {any} */ ids, /** @type {any} */ activeSceneId = null) {
    return runCommit(
      (/** @type {any} */ liveData) => executeDeleteCategory({
        data: liveData, patchDocument, ids, activeSceneId,
        getLayoutEtag, order: historyOrder(),
      }),
      '分组已删除，但清理布局失败。',
    );
  }

  function moveSceneToCategory(/** @type {any} */ id, /** @type {any} */ category, /** @type {any} */ ids) {
    return runCommit((/** @type {any} */ liveData) => executeMoveSceneToCategory({
      data: liveData, patchDocument, id, category, ids, order: historyOrder(),
    }));
  }

  function restore(redo = false) {
    if (historyEngine) {
      void historyEngine.restore(Boolean(redo));
      return true;
    }
    const { past, future } = history;
    const entry = (redo ? future : past).at(-1);
    if (!entry || busy.current) return false;
    const check = planPropertyRestore(entry, data, redo);
    if (!check.ok) {
      setNotice('文件已变化，无法安全地' + (redo ? '重做' : '撤销') + '这项修改。');
      return true;
    }
    busy.current = true;
    setPending(true);
    setNotice('');
    void executePropertyRestore({ entry, data, patchDocument, redo, getLayoutEtag }).then((/** @type {any} */ outcome) => {
      if (outcome.ok) {
        setHistory((/** @type {any} */ old) => commitPropertyHistory(old, entry, redo, historyOrder()));
        onRestore?.(restoredSceneIds(entry, redo), entry, redo);
      } else if (outcome.reason === 'stale') {
        setNotice('文件已变化，无法安全地' + (redo ? '重做' : '撤销') + '这项修改。');
      } else {
        setNotice(writeMessage(outcome.result));
      }
    }).finally(() => {
      busy.current = false;
      setPending(false);
    });
    return true;
  }

  return {
    save, saveDefaults, saveBatch, removeBatch, addElement, updateElement, deleteElements, deleteMixed, deleteTopLevel, updateLink, deleteLinks, addLink, addScene,
    addGroup, updateGroup, deleteGroup, dissolveGroup, reparentScenes, reorderGroups, renameCategory, deleteCategory, moveSceneToCategory,
    restore, report: (/** @type {any} */ result) => setNotice(writeMessage(result)),
    canUndo: engineState ? engineState.canUndo : history.past.length > 0,
    canRedo: engineState ? engineState.canRedo : history.future.length > 0,
    pending: engineState ? (pending || engineState.pending) : pending,
    notice,
    undoOrder: history.past.at(-1)?.order, redoOrder: history.future.at(-1)?.undone,
  };
}
