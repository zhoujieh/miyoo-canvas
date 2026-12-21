import React, { useEffect, useId, useRef, useState, useSyncExternalStore } from 'react';
import { Glyph } from '../ui/icons';
import { IconButton, Selector, Switch, Text, VStack, redoKeys, undoKeys } from '../ui/controls';
import { historyOrder, writeMessage } from '../canvas/canvas-data';
import {
  collectHistoryProtectedAssetSrcs,
  collectImageAssetSrcs,
  findEvictedAssetSrcs,
} from '../canvas/free-elements-model.mjs';
import { projectUrl } from '../canvas/project-path.mjs';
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
  executeMoveSceneToCategory,
  executeDissolveGroup,
  executeRenameCategory,
  executeReorderGroups,
  executeReparentScenes,
  executeUpdateGroup,
} from '../canvas/section-history.mjs';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import {
  categoryForDevice,
  defaultDeviceForCategory,
  deviceGeometry,
  deviceSelectorCategory,
  resolveBoardDefaults,
  resolveBoardSceneGroup,
} from './devices.mjs';
import { DeviceSelector } from './device-selector';
import { Field } from '../ui';
import { InspectorSection, stepNumericValue } from '../inspector/canvas-inspector-controls';
import { usePanelState } from '../ui/use-panel-state';
import { preferencesStore } from '../workspace/preferences.mjs';
import { boardStatusLabels } from './board-status.mjs';
import { BoardScenarioFields } from './board-scenario-section';

const scenesFields = {
  title: { label: '标题', icon: 'Type' },
  device: { label: '设备', icon: 'Monitor' },
  radius: { label: '圆角' },
  status: { label: '状态', icon: 'Activity', options: boardStatusLabels },
  theme: { label: '主题', icon: 'Palette', options: { light: '浅色', dark: '深色' } },
};
const customProperty = ':custom-property';
const boardGroups = ['基本', '设备', '画布全局'];
const defaultPreferencesSnapshot = { fontSize: 'standard', hideDeviceNotch: true };
const subscribePreferences = listener => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);
const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;

const asText = value => (value && typeof value === 'object' ? value.w + ' × ' + value.h : String(value ?? ''));
const fieldText = (item, key) => (key === 'radius'
  ? asText(item?.radius ?? (typeof item?.device === 'object' ? item.device?.radius : undefined))
  : asText(item?.[key]));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

export function usePropertyHistory(data, patchDocument, { onRestore, canEditCanvas = true, isPublicReview = false } = {}) {
  const [history, setHistory] = useState({ past: [], future: [] });
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const busy = useRef(false);
  const historyRef = useRef(history);
  historyRef.current = history;
  const dataRef = useRef(data);
  dataRef.current = data;
  const elementsRef = useRef(data?.canvas?.elements ?? []);
  elementsRef.current = data?.canvas?.elements ?? [];
  const prevHistoryRef = useRef(history);
  const sweptRef = useRef(false);
  const canCleanupAssets = canEditCanvas && !isPublicReview;
  const canCleanupAssetsRef = useRef(canCleanupAssets);
  canCleanupAssetsRef.current = canCleanupAssets;

  const requestAssetCleanup = (targetSrcs, protectedSrcs, { keepalive = false } = {}) => {
    if (!canCleanupAssetsRef.current || typeof fetch !== 'function') return;
    fetch(projectUrl('/api/assets/cleanup'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ targetSrcs, protectedSrcs }),
      ...(keepalive ? { keepalive: true } : {}),
    }).catch(() => {});
  };

  useEffect(() => {
    const prev = prevHistoryRef.current;
    prevHistoryRef.current = history;
    if (prev === history) return;
    const evicted = findEvictedAssetSrcs(prev, history, elementsRef.current);
    if (evicted.length > 0) {
      requestAssetCleanup(evicted, [...collectHistoryProtectedAssetSrcs(history)]);
    }
  }, [history]);

  useEffect(() => {
    if (sweptRef.current || !data?.canvas || !canCleanupAssets) return;
    sweptRef.current = true;
    requestAssetCleanup(null, [...collectHistoryProtectedAssetSrcs(historyRef.current)]);
  }, [data?.canvas, canCleanupAssets]);

  useEffect(() => {
    if (typeof window === 'undefined') return;
    const onPageHide = () => {
      const protectedSrcs = collectHistoryProtectedAssetSrcs(historyRef.current);
      if (protectedSrcs.size === 0) return;
      const activeSrcs = collectImageAssetSrcs(elementsRef.current);
      const orphans = [...protectedSrcs].filter(src => !activeSrcs.has(src));
      if (orphans.length > 0) {
        requestAssetCleanup(orphans, [], { keepalive: true });
      }
    };
    window.addEventListener('pagehide', onPageHide);
    return () => window.removeEventListener('pagehide', onPageHide);
  }, []);

  async function runCommit(executor, layoutWarningPrefix = '相邻画板避让未保存。') {
    if (busy.current) return { ok: false, diagnostics: [{ level: 'error', message: '正在保存另一项修改。' }] };
    busy.current = true;
    setPending(true);
    setNotice('');
    try {
      const outcome = await executor();
      if (outcome.ok && outcome.entry) {
        setHistory(old => commitPropertyHistory(old, outcome.entry));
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

  const getLayoutEtag = () => dataRef.current?.etags?.layout ?? null;

  function save(target, changes, base, options = {}) {
    return runCommit(() => executePropertyCommit({
      data, patchDocument, target, changes, defaultsPatch: null, base, order: historyOrder(), getLayoutEtag, ...options,
    }));
  }

  function saveDefaults(defaultsPatch, sceneClear, base, { defaultsGroup = null } = {}) {
    return runCommit(() => executePropertyCommit({
      data,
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

  function saveBatch(updates) {
    return runCommit(() => executeBatchPropertyCommit({
      data, patchDocument, updates, order: historyOrder(), getLayoutEtag,
    }));
  }

  function removeBatch(ids) {
    return runCommit(
      () => executeBatchDelete({ data, patchDocument, ids, order: historyOrder(), getLayoutEtag }),
      '画板已删除，但清理布局失败。',
    );
  }

  function addElement(element, rect) {
    return runCommit(
      () => executeAddElement({ data, patchDocument, element, rect, order: historyOrder(), getLayoutEtag }),
      '自由元素已创建，但保存布局失败。',
    );
  }

  function updateElement(id, changes, layoutPatch = null) {
    return runCommit(
      () => executeUpdateElement({ data, patchDocument, id, changes, layoutPatch, order: historyOrder(), getLayoutEtag }),
      '元素内容已更新，但同步布局尺寸失败。',
    );
  }

  function deleteElements(ids) {
    return runCommit(
      () => executeDeleteElements({ data, patchDocument, ids, order: historyOrder(), getLayoutEtag }),
      '元素已删除，但清理布局失败。',
    );
  }

  function deleteMixed(sceneIds, elementIds) {
    return runCommit(
      () => executeDeleteMixed({ data, patchDocument, sceneIds, elementIds, order: historyOrder(), getLayoutEtag }),
      '选中内容已删除，但清理布局失败。',
    );
  }

  function updateLink(id, changes) {
    return save({ link: id }, changes);
  }

  function deleteLinks(ids) {
    return runCommit(
      () => executeDeleteLinks({ data, patchDocument, ids, order: historyOrder() }),
      '连线删除失败。',
    );
  }

  function addLink(link) {
    return runCommit(
      () => executeAddLink({ data: dataRef.current, patchDocument, link, order: historyOrder() }),
      '连线创建失败。',
    );
  }

  function addScene(scene, { link = null, layoutNodes = null } = {}) {
    return runCommit(
      () => executeAddScene({
        data: dataRef.current,
        patchDocument,
        scene,
        link,
        layoutNodes,
        getLayoutEtag: () => dataRef.current?.etags?.layout ?? null,
        order: historyOrder(),
      }),
      '画板已创建，但保存位置失败。',
    );
  }

  function addGroup(group, frame, sceneIds = [], options = {}) {
    return runCommit(
      () => executeAddGroup({
        data: dataRef.current, patchDocument, group, frame, sceneIds,
        index: options?.index,
        getLayoutEtag: () => dataRef.current?.etags?.layout ?? null, order: historyOrder(),
      }),
      '分组已创建，但保存布局失败。',
    );
  }

  function updateGroup(id, changes) {
    return runCommit(() => executeUpdateGroup({ data: dataRef.current, patchDocument, id, changes, order: historyOrder() }));
  }

  function deleteGroup(id) {
    return runCommit(
      () => executeDeleteGroup({
        data: dataRef.current, patchDocument, id,
        getLayoutEtag: () => dataRef.current?.etags?.layout ?? null, order: historyOrder(),
      }),
      '分组已删除，但清理布局失败。',
    );
  }

  function dissolveGroup(id) {
    return runCommit(
      () => executeDissolveGroup({
        data: dataRef.current, patchDocument, id,
        getLayoutEtag: () => dataRef.current?.etags?.layout ?? null, order: historyOrder(),
      }),
      '分组已解散，但同步画板坐标失败。',
    );
  }

  function reparentScenes(moves) {
    return runCommit(
      () => executeReparentScenes({
        data: dataRef.current, patchDocument, moves,
        getLayoutEtag: () => dataRef.current?.etags?.layout ?? null, order: historyOrder(),
      }),
      '画板分组已更新，但同步坐标失败。',
    );
  }

  function reorderGroups(ids) {
    return runCommit(() => executeReorderGroups({
      data: dataRef.current, patchDocument, ids, order: historyOrder(),
    }));
  }

  function renameCategory(items) {
    return runCommit(() => executeRenameCategory({
      data: dataRef.current, patchDocument, items, order: historyOrder(),
    }));
  }

  function deleteCategory(ids, activeSceneId = null) {
    return runCommit(
      () => executeDeleteCategory({
        data: dataRef.current, patchDocument, ids, activeSceneId,
        getLayoutEtag: () => dataRef.current?.etags?.layout ?? null, order: historyOrder(),
      }),
      '分组已删除，但清理布局失败。',
    );
  }

  function moveSceneToCategory(id, category, ids) {
    return runCommit(() => executeMoveSceneToCategory({
      data: dataRef.current, patchDocument, id, category, ids, order: historyOrder(),
    }));
  }

  function restore(redo = false) {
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
    void executePropertyRestore({ entry, data, patchDocument, redo, getLayoutEtag }).then(outcome => {
      if (outcome.ok) {
        setHistory(old => commitPropertyHistory(old, entry, redo, historyOrder()));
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
    save, saveDefaults, saveBatch, removeBatch, addElement, updateElement, deleteElements, deleteMixed, updateLink, deleteLinks, addLink, addScene,
    addGroup, updateGroup, deleteGroup, dissolveGroup, reparentScenes, reorderGroups, renameCategory, deleteCategory, moveSceneToCategory,
    restore, report: result => setNotice(writeMessage(result)),
    canUndo: history.past.length > 0, canRedo: history.future.length > 0, pending, notice,
    undoOrder: history.past.at(-1)?.order, redoOrder: history.future.at(-1)?.undone,
  };
}

export function deviceValue(text) {
  const size = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*[×x]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i.exec(text);
  if (!size) {
    if (text.includes('×')) throw new Error('请输入有效的宽 × 高。');
    return text;
  }
  const [w, h] = size.slice(1).map(Number);
  if (![w, h].every(value => Number.isFinite(value) && value > 0)) throw new Error('宽和高必须大于 0。');
  return { w, h };
}

function BoardField({ field, value, onChange, onSelect, onBlur, onKeyDown, pending }) {
  const id = useId();
  const [custom, setCustom] = useState(false);
  const options = field.options && Object.entries(field.options).map(([value, label]) => ({ value, label }));
  const input = <Field icon={field.icon && <Glyph name={field.icon} />} id={id} aria-label={field.label} placeholder={field.placeholder} value={value} readOnly={pending}
    onChange={event => onChange(event.target.value)} onBlur={onBlur} onKeyDown={onKeyDown} />;
  if (!options) return input;
  const known = Object.hasOwn(field.options, value);
  return <VStack gap={1}>
    <Field icon={<Glyph name={field.icon} />} className="ui-board-select">
      <Selector label={field.label} aria-label={field.label} isLabelHidden size="sm" variant="ghost" value={!value || known ? value : customProperty}
        width="100%" options={[{ value: '', label: '未设置' }, ...options, { value: customProperty, label: '自定义…' }]}
        isDisabled={pending} onChange={next => {
          setCustom(next === customProperty);
          if (next !== customProperty) onSelect(next);
        }} />
    </Field>
    {(custom || (value && !known)) && input}
  </VStack>;
}

function PropertyForm({ target, item, fields, etag, history, className, children }) {
  const [draft, setDraft] = useState(null);
  const dirty = Boolean(draft && Object.keys(draft.values).length);

  function change(key, value) {
    setDraft(old => {
      const base = old?.base ?? { item, etag };
      const values = { ...old?.values };
      if (value === fieldText(base.item, key)) delete values[key];
      else values[key] = value;
      return Object.keys(values).length ? { base, values } : null;
    });
  }

  function clearKey(key) {
    setDraft(old => {
      if (!old?.values || !Object.hasOwn(old.values, key)) return old;
      const values = { ...old.values };
      delete values[key];
      return Object.keys(values).length ? { ...old, values } : null;
    });
  }

  async function commitTextField(key, raw) {
    if (history.pending) return;
    const trimmed = String(raw ?? '').trim();
    const saved = asText(item[key]);
    if (!trimmed || trimmed === saved) {
      clearKey(key);
      return;
    }
    const base = { item, etag };
    try {
      await history.save(target, { [key]: trimmed }, base);
    } finally {
      clearKey(key);
    }
  }

  async function commitSelectField(key, next) {
    if (history.pending) return;
    clearKey(key);
    const normalized = String(next ?? '').trim() || null;
    const current = item[key] ?? null;
    if (normalized === current) return;
    await history.save(target, { [key]: normalized }, { item, etag });
  }

  async function commitDeviceSize(rawDevice, board) {
    if (history.pending) return;
    if (rawDevice === undefined) return;
    const parts = String(rawDevice).split('×').map(part => part.trim());
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      clearKey('device');
      return;
    }
    let parsed;
    try {
      parsed = deviceValue(`${parts[0]} × ${parts[1]}`);
    } catch {
      clearKey('device');
      return;
    }
    if (typeof parsed !== 'object' || !parsed) {
      clearKey('device');
      return;
    }
    if (typeof item.device === 'object' && item.device?.w === parsed.w && item.device?.h === parsed.h) {
      clearKey('device');
      return;
    }
    if (Math.round(board.w) === parsed.w && Math.round(board.h) === parsed.h && typeof item.device === 'object') {
      clearKey('device');
      return;
    }
    const base = { item, etag };
    try {
      await history.save(target, { device: parsed }, base);
    } finally {
      clearKey('device');
    }
  }

  async function submit(event) {
    event.preventDefault();
    if (!dirty || history.pending) return;
    const keys = Object.keys(draft.values);
    for (const key of keys) {
      if (key === 'device') continue;
      await commitTextField(key, draft.values[key]);
    }
  }

  const value = key => draft?.values[key] ?? asText(draft?.base.item[key] ?? item[key]);

  function field(key, { span, showLabel } = {}) {
    return <VStack gap={showLabel ? 0.5 : 1} className={span === 2 ? 'ui-panel-grid-span-2' : undefined}>
      {showLabel && <Text type="caption" color="tertiary" maxLines={1}>{fields[key].label}</Text>}
      <BoardField
        field={fields[key]}
        value={value(key)}
        onChange={next => change(key, next)}
        onSelect={next => { void commitSelectField(key, next); }}
        onBlur={() => {
          if (draft?.values && Object.hasOwn(draft.values, key)) {
            void commitTextField(key, draft.values[key]);
          }
        }}
        onKeyDown={event => {
          if (event.nativeEvent.isComposing || event.keyCode === 229) return;
          if (event.key === 'Enter') {
            event.preventDefault();
            if (draft?.values && Object.hasOwn(draft.values, key)) {
              void commitTextField(key, draft.values[key]);
            }
          } else if (event.key === 'Escape' && draft?.values && Object.hasOwn(draft.values, key)) {
            event.stopPropagation();
            clearKey(key);
          }
        }}
        pending={history.pending}
      />
    </VStack>;
  }

  function stepDimension(event, current, apply, { min = 1, max = 4096 } = {}) {
    if (history.pending || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const typed = Number(event.currentTarget.value);
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(typed) ? typed : Number(current);
    if (!Number.isFinite(base)) return;
    apply(stepNumericValue(base, event.key === 'ArrowUp' ? 1 : -1, { shift: event.shiftKey, min, max }));
  }

  function isMatchingEffectiveDefault({ board, data, followingDefault, hasDraftSize }) {
    if (hasDraftSize) return false;
    if (followingDefault) return true;
    const effectiveDefaults = resolveBoardDefaults(item, data.canvas);
    const defaultDevice = effectiveDefaults?.device ?? 'phone';
    const defaultGeometry = deviceGeometry({}, null, effectiveDefaults, data.devices);
    const boardDevice = item.device ?? defaultDevice;
    return same(boardDevice, defaultDevice) && board.device.orientation === defaultGeometry.orientation;
  }

  function device({ board, data, followingDefault, onSelect, onCategory, onOrientation, onRadiusSelect, onFollowDefault }) {
    const raw = draft?.values.device;
    const hasDraftSize = raw !== undefined;
    const [w, h] = raw?.split('×').map(part => part.trim()) ?? [board.w, board.h];
    const savedRadius = item.radius ?? (typeof item.device === 'object' ? item.device?.radius : undefined);
    const radiusValue = Number.isFinite(savedRadius) ? savedRadius : null;
    const defaultDevice = resolveBoardDefaults(item, data.canvas)?.device ?? 'phone';
    const handleSizeKeyDown = (event, currentVal, applyVal) => {
      if (event.nativeEvent.isComposing || event.keyCode === 229) return;
      if (event.key === 'Enter') {
        event.preventDefault();
        if (raw !== undefined) void commitDeviceSize(raw, board);
        return;
      }
      if (event.key === 'Escape' && raw !== undefined) {
        event.stopPropagation();
        clearKey('device');
        return;
      }
      stepDimension(event, currentVal, applyVal);
    };
    return (
      <DeviceSelector
        device={item.device ?? defaultDevice}
        customDevices={data.devices}
        orientation={board.device.orientation}
        isPc={board.device.isPc}
        orientationLocked={board.device.orientationLocked}
        width={w}
        height={h ?? board.h}
        radius={radiusValue}
        hasDraftSize={hasDraftSize}
        followingDefault={followingDefault}
        disabled={history.pending}
        readOnly={history.pending}
        onCategory={nextCategory => onCategory(nextCategory, () => clearKey('device'))}
        onSelect={onSelect}
        onOrientation={onOrientation}
        onRadiusSelect={onRadiusSelect}
        onFollowDefault={() => onFollowDefault(() => clearKey('device'))}
        onWidthChange={event => change('device', event.target.value + ' × ' + (h ?? board.h))}
        onHeightChange={event => change('device', w + ' × ' + event.target.value)}
        onWidthBlur={() => { if (raw !== undefined) void commitDeviceSize(raw, board); }}
        onHeightBlur={() => { if (raw !== undefined) void commitDeviceSize(raw, board); }}
        onWidthKeyDown={event => handleSizeKeyDown(event, w, next => change('device', next + ' × ' + (h ?? board.h)))}
        onHeightKeyDown={event => handleSizeKeyDown(event, h ?? board.h, next => change('device', w + ' × ' + next))}
      />
    );
  }

  function boardGlobal({ board, data, followingDefault, sceneGroup, onSetAsDefault, hideDeviceNotch, onToggleHideDeviceNotch }) {
    const raw = draft?.values.device;
    const isDefaultSpec = isMatchingEffectiveDefault({ board, data, followingDefault, hasDraftSize: raw !== undefined });
    const canSetAsDefault = !history.pending && !isDefaultSpec;
    return (
      <VStack gap={1} className="ui-board-global-switches ui-panel-grid-span-2">
        {sceneGroup && (
          <Switch size="sm" label="设为当前场景默认" labelPosition="start" labelSpacing="spread" width="100%"
            data-testid="board-global-scene-scope" value={isDefaultSpec} isDisabled={history.pending || !canSetAsDefault}
            onChange={next => {
              if (next && canSetAsDefault) void onSetAsDefault(raw, () => clearKey('device'));
            }} />
        )}
        <Switch size="sm" label="隐藏设备刘海" labelPosition="start" labelSpacing="spread" width="100%"
          data-testid="board-global-hide-device-notch" value={hideDeviceNotch} onChange={onToggleHideDeviceNotch} />
      </VStack>
    );
  }

  return <form className={className} data-board-dirty={dirty || undefined} onSubmit={submit} onKeyDown={event => {
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
  }}>
    <VStack gap={1}>
      {children({ field, device, boardGlobal })}
    </VStack>
  </form>;
}

export function HistoryActions({ history, subject = '属性修改' }) {
  return <>
    <ShortcutTooltip label={'撤销' + subject} shortcut={undoKeys}>
      <IconButton size="sm" variant="ghost" label={'撤销' + subject} aria-keyshortcuts="Meta+Z Control+Z" icon={<Glyph name="Undo2" />}
        isDisabled={history.pending || !history.canUndo} onClick={() => history.restore()} />
    </ShortcutTooltip>
    <ShortcutTooltip label={'重做' + subject} shortcut={redoKeys}>
      <IconButton size="sm" variant="ghost" label={'重做' + subject} aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z" icon={<Glyph name="Redo2" />}
        isDisabled={history.pending || !history.canRedo} onClick={() => history.restore(true)} />
    </ShortcutTooltip>
  </>;
}

export function BoardProperties({ data, id, boards, history, focusTitleRequest = null, canManageScenarios = false }) {
  const [expanded, setExpanded] = usePanelState('miyoo-board-property-groups', boardGroups);
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
  const rootRef = useRef(null);
  const lastFocusRef = useRef(0);
  const expandedRef = useRef(expanded);
  expandedRef.current = expanded;
  const setExpandedRef = useRef(setExpanded);
  setExpandedRef.current = setExpanded;
  useEffect(() => {
    if (!focusTitleRequest || focusTitleRequest.id !== id || focusTitleRequest.seq === lastFocusRef.current) return;
    lastFocusRef.current = focusTitleRequest.seq;
    if (!expandedRef.current.includes('基本')) setExpandedRef.current([...expandedRef.current, '基本']);
    let raf2 = 0;
    const raf1 = requestAnimationFrame(() => {
      raf2 = requestAnimationFrame(() => {
        const input = rootRef.current?.querySelector('input[aria-label="标题"]');
        if (input) {
          input.focus({ preventScroll: true });
          input.select();
        }
      });
    });
    return () => { cancelAnimationFrame(raf1); cancelAnimationFrame(raf2); };
  }, [focusTitleRequest, id]);
  const item = data.canvas.scenes?.find(scene => scene.id === id);
  const sceneGroup = item ? resolveBoardSceneGroup(item, data.canvas) : null;
  if (!item) return null;
  const etag = data.etags.canvas;
  const board = boards.get(id);
  const effectiveDefaults = resolveBoardDefaults(item, data.canvas);
  const followingDefault = !item.device && !item.context?.orientation;
  const section = (title, content) => <InspectorSection title={title} expanded={expanded.includes(title)}
    onToggle={() => setExpanded(expanded.includes(title) ? expanded.filter(group => group !== title) : [...expanded, title])}>
    {content}
  </InspectorSection>;
  async function saveDevice(device, base) {
    const result = await history.save({ scene: id }, { device }, base);
    if (!result.ok) history.report(result);
  }
  async function saveOrientation(orientation) {
    if (orientation === board.device.orientation) return;
    const base = { item, etag };
    const defaultOrientation = board.device.defaultOrientation ?? 'portrait';
    if (!item.device) {
      const currentDevice = effectiveDefaults?.device ?? 'phone';
      const changes = {
        device: currentDevice,
        context: { orientation: orientation === defaultOrientation ? null : orientation },
      };
      const result = await history.save({ scene: id }, changes, base);
      if (!result.ok) history.report(result);
      return;
    }
    const next = orientation === defaultOrientation ? null : orientation;
    const result = await history.save({ scene: id }, { context: { orientation: next } }, base);
    if (!result.ok) history.report(result);
  }
  async function followDefault(clearDeviceDraft) {
    clearDeviceDraft?.();
    if (followingDefault) return;
    const changes = { device: null };
    if (item.context?.orientation !== undefined) changes.context = { orientation: null };
    const result = await history.save({ scene: id }, changes, { item, etag });
    if (!result.ok) history.report(result);
  }
  async function saveRadius(nextRadius) {
    if (history.pending) return;
    const savedRadius = item.radius ?? (typeof item.device === 'object' ? item.device?.radius : undefined);
    const current = Number.isFinite(savedRadius) ? savedRadius : null;
    if (nextRadius === current) return;
    const changes = { radius: nextRadius };
    if (nextRadius === null && typeof item.device === 'object' && Object.hasOwn(item.device, 'radius')) {
      changes.device = { ...item.device, radius: null };
    }
    const result = await history.save({ scene: id }, changes, { item, etag });
    if (!result.ok) history.report(result);
  }
  async function setAsDefault(rawDraftDevice, clearDeviceDraft) {
    if (!sceneGroup?.id) return;
    let nextDevice = item.device ?? effectiveDefaults?.device ?? 'phone';
    let nextOrientation;
    if (rawDraftDevice !== undefined) {
      const trimmed = rawDraftDevice.trim();
      if (!trimmed) {
        clearDeviceDraft?.();
        return;
      }
      try {
        nextDevice = deviceValue(trimmed);
      } catch {
        clearDeviceDraft?.();
        return;
      }
      nextOrientation = null;
    } else {
      const defaultOrientation = board.device.defaultOrientation ?? 'portrait';
      nextOrientation = (board.device.isPc || board.device.orientationLocked)
        ? null
        : (board.device.orientation === defaultOrientation ? null : board.device.orientation);
    }
    const sceneClear = followingDefault ? null : {
      scene: id,
      changes: {
        device: null,
        ...(item.context?.orientation !== undefined ? { context: { orientation: null } } : {}),
      },
    };
    const result = await history.saveDefaults(
      { device: nextDevice, orientation: nextOrientation },
      sceneClear,
      { item, etag },
      { defaultsGroup: sceneGroup.id },
    );
    if (result.ok) clearDeviceDraft?.();
    else history.report(result);
  }
  function selectDevice(next) {
    void saveDevice(next, { item, etag });
  }
  async function selectCategory(nextCategory, clearDeviceDraft) {
    const currentDevice = item.device ?? effectiveDefaults?.device ?? 'phone';
    const currentCategory = deviceSelectorCategory(currentDevice, data.devices);
    clearDeviceDraft?.();
    if (nextCategory === currentCategory) return;
    if (nextCategory === 'custom') {
      const changes = { device: { w: Math.round(board.w), h: Math.round(board.h) } };
      if (item.context?.orientation) changes.context = { orientation: null };
      const result = await history.save({ scene: id }, changes, { item, etag });
      if (!result.ok) history.report(result);
      return;
    }
    const prevBaseCategory = categoryForDevice(currentDevice, data.devices);
    const changes = { device: defaultDeviceForCategory(nextCategory) };
    if (prevBaseCategory === 'pc' && nextCategory !== 'pc' && item.context?.orientation) {
      changes.context = { orientation: null };
    }
    const result = await history.save({ scene: id }, changes, { item, etag });
    if (!result.ok) history.report(result);
  }
  return <div ref={rootRef}><VStack gap={0} className="inspector-fields ui-board-properties">
    <PropertyForm key={id} target={{ scene: id }} item={item} fields={scenesFields} etag={etag} history={history}>
      {({ field, device, boardGlobal }) => <>
        {section('基本', <>{field('title', { span: 2 })}<div className="ui-board-dimensions ui-panel-grid-row">{field('status', { showLabel: true })}{field('theme', { showLabel: true })}</div>{canManageScenarios && <BoardScenarioFields data={data} id={id} history={history} />}</>)}
        {section('设备', device({
          board, data, followingDefault,
          onSelect: selectDevice, onCategory: selectCategory, onOrientation: saveOrientation,
          onRadiusSelect: saveRadius, onFollowDefault: followDefault,
        }))}
        {section('画布全局', boardGlobal({
          board,
          data,
          followingDefault,
          sceneGroup,
          onSetAsDefault: setAsDefault,
          hideDeviceNotch: Boolean(preferences.hideDeviceNotch),
          onToggleHideDeviceNotch: value => preferencesStore?.setHideDeviceNotch(value),
        }))}
      </>}
    </PropertyForm>
  </VStack></div>;
}

export { DeviceSelector };
