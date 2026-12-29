// @ts-check
import React, { useEffect, useRef, useSyncExternalStore } from 'react';
import { Button as _Button, Selector as _Selector, Switch, Text as _Text, VStack } from '../ui/controls';
import { Field as _Field } from '../ui';
import { Glyph as _Glyph } from '../ui/icons';
import { isVisitorLoginBoard } from '../workspace/service-login-model.mjs';
import {
  categoryForDevice,
  defaultDeviceForCategory,
  deviceSelectorCategory,
  resolveBoardDefaults,
  resolveBoardSceneGroup,
} from './devices.mjs';
import { DeviceSelector } from './device-selector';
import { InspectorSection as _InspectorSection } from '../inspector/canvas-inspector-controls';
import { usePanelState } from '../ui/use-panel-state';
import { preferencesStore } from '../workspace/preferences.mjs';
import { boardStatusLabels } from './board-status.mjs';
import { BoardScenarioFields } from './board-scenario-section';
import { usePropertyHistory } from './use-property-history.mjs';
import { HistoryActions, PropertyForm, deviceValue } from './board-property-form';
import {
  SAFE_AREA_MODE_OPTIONS,
  normalizeSafeAreaMode,
  resolveDeclaredSafeAreaMode,
} from './safe-area-mode.mjs';

const Button = /** @type {any} */ (_Button);
const Selector = /** @type {any} */ (_Selector);
const Text = /** @type {any} */ (_Text);
const Field = /** @type {any} */ (_Field);
const Glyph = /** @type {any} */ (_Glyph);
const InspectorSection = /** @type {any} */ (_InspectorSection);

/** @public */
export { DeviceSelector, HistoryActions, SAFE_AREA_MODE_OPTIONS, deviceValue, usePropertyHistory };

const scenesFields = {
  title: { label: '标题', icon: 'Type' },
  device: { label: '设备', icon: 'Monitor' },
  radius: { label: '圆角' },
  status: { label: '状态', icon: 'Activity', options: boardStatusLabels },
  theme: { label: '主题', icon: 'Palette', options: { light: '浅色', dark: '深色' } },
};
const boardGroups = ['基本', '设备', '画布全局'];
const defaultPreferencesSnapshot = { fontSize: 'standard', hideDeviceNotch: true };
const subscribePreferences = (/** @type {any} */ listener) => (preferencesStore ? preferencesStore.subscribe(listener) : () => {});
const getPreferencesSnapshot = () => (preferencesStore ? preferencesStore.getSnapshot() : defaultPreferencesSnapshot);
const getServerPreferencesSnapshot = () => defaultPreferencesSnapshot;

function BoardLoginAction(/** @type {any} */ { item, canLoginService, onLoginService }) {
  const serviceId = item.source?.service;
  if (!isVisitorLoginBoard(item, serviceId) || !canLoginService?.(serviceId) || typeof onLoginService !== 'function') return null;
  return (
    <Button size="sm" variant="secondary" label="登录服务" width="100%" className="ui-panel-grid-span-2" data-testid="board-login-service"
      icon={<Glyph name="LockKeyhole" size={14} />} onClick={() => onLoginService(serviceId)} />
  );
}

export function BoardProperties(/** @type {any} */ { data, id, boards, history, focusTitleRequest = null, canManageScenarios = false, canLoginService = null, onLoginService = null }) {
  const [expanded, setExpanded] = /** @type {[string[], (next: any) => void]} */ (usePanelState('miyoo-board-property-groups', boardGroups));
  const preferences = useSyncExternalStore(subscribePreferences, getPreferencesSnapshot, getServerPreferencesSnapshot);
  const rootRef = useRef(/** @type {any} */ (null));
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
  const item = data.canvas.scenes?.find((/** @type {any} */ scene) => scene.id === id);
  const sceneGroup = item ? resolveBoardSceneGroup(item, data.canvas) : null;
  if (!item) return null;
  const etag = data.etags.canvas;
  const board = boards.get(id);
  const effectiveDefaults = resolveBoardDefaults(item, data.canvas);
  const followingDefault = !item.device && !item.context?.orientation;
  const section = (/** @type {any} */ title, /** @type {any} */ content) => <InspectorSection title={title} expanded={expanded.includes(title)}
    onToggle={() => setExpanded(expanded.includes(title) ? expanded.filter((/** @type {any} */ group) => group !== title) : [...expanded, title])}>
    {content}
  </InspectorSection>;
  async function saveDevice(/** @type {any} */ device, /** @type {any} */ base) {
    const result = await history.save({ scene: id }, { device }, base);
    if (!result.ok) history.report(result);
  }
  async function saveOrientation(/** @type {any} */ orientation) {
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
  async function followDefault(/** @type {any} */ clearDeviceDraft) {
    clearDeviceDraft?.();
    if (followingDefault) return;
    /** @type {Record<string, any>} */
    const changes = { device: null };
    if (item.context?.orientation !== undefined) changes.context = { orientation: null };
    const result = await history.save({ scene: id }, changes, { item, etag });
    if (!result.ok) history.report(result);
  }
  const rawSourceKind = item.source?.kind;
  const showSafeAreaMode = !board.device.isPc && rawSourceKind !== 'native-app' && rawSourceKind !== 'miniapp';
  const serviceSafeAreaMode = item.source?.service
    ? normalizeSafeAreaMode(
        data.runtime?.services?.find((/** @type {any} */ service) => service.id === item.source.service)?.safeAreaMode
        ?? data.canvas?.services?.find((/** @type {any} */ service) => service.id === item.source.service)?.safeAreaMode,
      )
    : undefined;
  const safeAreaModeValue = resolveDeclaredSafeAreaMode({
    boardMode: item.context?.safeAreaMode,
    serviceMode: serviceSafeAreaMode,
  });
  async function saveSafeAreaMode(/** @type {any} */ nextMode) {
    if (history.pending) return;
    const normalized = normalizeSafeAreaMode(nextMode);
    if (!normalized) return;
    const targetValue = normalized === (serviceSafeAreaMode ?? 'auto') ? null : normalized;
    const currentSaved = normalizeSafeAreaMode(item.context?.safeAreaMode) ?? null;
    if (targetValue === currentSaved) return;
    const result = await history.save({ scene: id }, { context: { safeAreaMode: targetValue } }, { item, etag });
    if (!result.ok) history.report(result);
  }
  async function saveRadius(/** @type {any} */ nextRadius) {
    if (history.pending) return;
    const savedRadius = item.radius ?? (typeof item.device === 'object' ? item.device?.radius : undefined);
    const current = Number.isFinite(savedRadius) ? savedRadius : null;
    if (nextRadius === current) return;
    /** @type {Record<string, any>} */
    const changes = { radius: nextRadius };
    if (nextRadius === null && typeof item.device === 'object' && Object.hasOwn(item.device, 'radius')) {
      changes.device = { ...item.device, radius: null };
    }
    const result = await history.save({ scene: id }, changes, { item, etag });
    if (!result.ok) history.report(result);
  }
  async function setAsDefault(/** @type {any} */ rawDraftDevice, /** @type {any} */ clearDeviceDraft) {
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
  function selectDevice(/** @type {any} */ next) {
    void saveDevice(next, { item, etag });
  }
  async function selectCategory(/** @type {any} */ nextCategory, /** @type {any} */ clearDeviceDraft) {
    const currentDevice = item.device ?? effectiveDefaults?.device ?? 'phone';
    const currentCategory = deviceSelectorCategory(currentDevice, data.devices);
    clearDeviceDraft?.();
    if (nextCategory === currentCategory) return;
    if (nextCategory === 'custom') {
      /** @type {Record<string, any>} */
      const changes = { device: { w: Math.round(board.w), h: Math.round(board.h) } };
      if (item.context?.orientation) changes.context = { orientation: null };
      const result = await history.save({ scene: id }, changes, { item, etag });
      if (!result.ok) history.report(result);
      return;
    }
    const prevBaseCategory = categoryForDevice(currentDevice, data.devices);
    /** @type {Record<string, any>} */
    const changes = { device: defaultDeviceForCategory(nextCategory) };
    if (prevBaseCategory === 'pc' && nextCategory !== 'pc' && item.context?.orientation) {
      changes.context = { orientation: null };
    }
    const result = await history.save({ scene: id }, changes, { item, etag });
    if (!result.ok) history.report(result);
  }
  function boardGlobal(/** @type {any} */ { raw, clearDeviceDraft, isMatchingEffectiveDefault }) {
    const isDefaultSpec = isMatchingEffectiveDefault({ board, data, followingDefault, hasDraftSize: raw !== undefined });
    const canSetAsDefault = !history.pending && !isDefaultSpec;
    return (
      <VStack gap={1} className="ui-board-global-switches ui-panel-grid-span-2">
        {sceneGroup && (
          <Switch size="sm" label="设为当前场景默认" labelPosition="start" labelSpacing="spread" width="100%"
            data-testid="board-global-scene-scope" value={isDefaultSpec} isDisabled={history.pending || !canSetAsDefault}
            onChange={(/** @type {any} */ next) => {
              if (next && canSetAsDefault) void setAsDefault(raw, clearDeviceDraft);
            }} />
        )}
        <Switch size="sm" label="隐藏设备刘海" labelPosition="start" labelSpacing="spread" width="100%"
          data-testid="board-global-hide-device-notch" value={Boolean(preferences.hideDeviceNotch)}
          onChange={(/** @type {any} */ value) => preferencesStore?.setHideDeviceNotch(value)} />
      </VStack>
    );
  }
  return <div ref={rootRef}><VStack gap={0} className="inspector-fields ui-board-properties">
    <PropertyForm key={id} target={{ scene: id }} item={item} fields={scenesFields} etag={etag} history={history}>
      {(/** @type {any} */ { field, device, rawDevice, clearDeviceDraft, isMatchingEffectiveDefault }) => <>
        {section('基本', <>{field('title', { span: 2 })}<div className="ui-board-dimensions ui-panel-grid-row">{field('status', { showLabel: true })}{field('theme', { showLabel: true })}</div>{canManageScenarios && <BoardScenarioFields data={data} id={id} history={history} />}<BoardLoginAction item={item} canLoginService={canLoginService} onLoginService={onLoginService} /></>)}
        {section('设备', <>
          {device({
            board, data, followingDefault,
            onSelect: selectDevice, onCategory: selectCategory, onOrientation: saveOrientation,
            onRadiusSelect: saveRadius, onFollowDefault: followDefault,
          })}
          {showSafeAreaMode && (
            <VStack gap={0.5} className="ui-panel-grid-span-2">
              <Text type="caption" color="tertiary" maxLines={1}>安全区</Text>
              <Field icon={<Glyph name="Scan" />} className="ui-board-select">
                <Selector
                  label="安全区"
                  aria-label="安全区"
                  isLabelHidden
                  size="sm"
                  variant="ghost"
                  width="100%"
                  value={safeAreaModeValue}
                  options={SAFE_AREA_MODE_OPTIONS}
                  isDisabled={history.pending}
                  onChange={(/** @type {any} */ next) => { void saveSafeAreaMode(next); }}
                />
              </Field>
            </VStack>
          )}
        </>)}
        {section('画布全局', boardGlobal({
          raw: rawDevice,
          clearDeviceDraft,
          isMatchingEffectiveDefault,
        }))}
      </>}
    </PropertyForm>
  </VStack></div>;
}
