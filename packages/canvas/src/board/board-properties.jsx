import React, { useEffect, useId, useRef, useState } from 'react';
import { Glyph } from '../ui/icons';
import { Button, DropdownMenu, HStack, IconButton, Selector, Text, TextInput, VStack, redoKeys, undoKeys } from '../ui/controls';
import { historyOrder, writeMessage } from '../canvas/canvas-data';
import { ShortcutTooltip } from '../workspace/shortcut-tooltip';
import { categoryForDevice, defaultDeviceForCategory, deviceCategoryLabels, devicePresets, listedPresetsForCategory } from './devices.mjs';
import { PreviewDialog } from '../workspace/preview-dialog';
import { Field, Segmented } from '../ui';
import { InspectorSection } from '../inspector/canvas-inspector-controls';
import { usePanelState } from '../ui/use-panel-state';
import { useAppStackState, useBridgeShell } from './board-bridge';
import { boardStatusLabels } from './board-status.mjs';

const scenesFields = {
  title: { label: '标题', icon: 'Type' },
  device: { label: '设备', icon: 'Monitor' },
  status: { label: '状态', icon: 'Activity', options: boardStatusLabels },
  theme: { label: '主题', icon: 'Palette', options: { light: '浅色', dark: '深色' } },
};
const linkFields = { label: { label: '连线标签', placeholder: '添加连线标签' } };
const customProperty = ':custom-property';
const boardGroups = ['基本', '设备', '安全区', '连线'];

const asText = value => value && typeof value === 'object' ? value.w + ' × ' + value.h : value ?? '';
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const targetOf = (canvas, target) => target.scene
  ? canvas.scenes?.find(item => item.id === target.scene)
  : canvas.links?.find(item => item.id === target.link);

export function usePropertyHistory(data, patchDocument) {
  const [history, setHistory] = useState({ past: [], future: [] });
  const [pending, setPending] = useState(false);
  const [notice, setNotice] = useState('');
  const busy = useRef(false);

  async function write(target, changes, expected) {
    busy.current = true;
    setPending(true);
    setNotice('');
    try {
      return await patchDocument('canvas', { ...target, changes }, expected);
    } catch {
      return { ok: false, diagnostics: [{ level: 'error', message: '无法保存画板属性，请检查画板服务连接。' }] };
    } finally {
      busy.current = false;
      setPending(false);
    }
  }

  async function save(target, changes, base) {
    if (busy.current) return { ok: false, diagnostics: [{ level: 'error', message: '正在保存另一项修改。' }] };
    const before = Object.fromEntries(Object.keys(changes).map(key => [key, base.item[key] ?? null]));
    const order = historyOrder();
    const result = await write(target, changes, base.etag);
    if (result.ok) {
      const saved = targetOf(result.data, target);
      const after = Object.fromEntries(Object.keys(changes).map(key => [key, saved[key] ?? null]));
      if (!same(before, after)) {
        setHistory(old => ({ past: [...old.past, { target, before, after, order }], future: [] }));
      }
    }
    return result;
  }

  function restore(redo = false) {
    const { past, future } = history;
    const entry = (redo ? future : past).at(-1);
    if (!entry || busy.current) return false;
    const current = targetOf(data.canvas, entry.target);
    const expected = redo ? entry.before : entry.after;
    if (!current || Object.entries(expected).some(([key, value]) => !same(value, current[key] ?? null))) {
      setNotice('文件已变化，无法安全地' + (redo ? '重做' : '撤销') + '这项修改。');
      return true;
    }
    const changes = { ...(redo ? entry.after : entry.before) };
    if (changes.device && typeof changes.device === 'object' && current.device && typeof current.device === 'object') {
      // 旧设备对象里的未知键会在服务端合并时保留，无需重新送入白名单校验。
      changes.device = Object.fromEntries(Object.entries(changes.device).filter(([key, value]) =>
        key === 'w' || key === 'h' || key.startsWith('x-') || !same(value, current.device[key])));
    }
    if (Object.hasOwn(changes, 'context') && changes.context && typeof changes.context === 'object' &&
        current.context && typeof current.context === 'object') {
      const nextContext = {};
      for (const [key, value] of Object.entries(changes.context)) {
        if (!same(value, current.context[key])) nextContext[key] = value;
      }
      for (const key of Object.keys(current.context)) {
        if (!Object.hasOwn(changes.context, key)) nextContext[key] = null;
      }
      changes.context = nextContext;
    }
    void write(entry.target, changes, data.etags.canvas).then(result => {
      if (!result.ok) setNotice(writeMessage(result));
      else setHistory({
        past: redo ? [...past, entry] : past.slice(0, -1),
        future: redo ? future.slice(0, -1) : [...future, { ...entry, undone: historyOrder() }],
      });
    });
    return true;
  }

  return {
    save, restore, report: result => setNotice(writeMessage(result)), canUndo: history.past.length > 0, canRedo: history.future.length > 0, pending, notice,
    undoOrder: history.past.at(-1)?.order, redoOrder: history.future.at(-1)?.undone };
}

function deviceValue(text) {
  const size = /^([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)\s*[×x]\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?)$/i.exec(text);
  if (!size) {
    if (text.includes('×')) throw new Error('请输入有效的宽 × 高。');
    return text;
  }
  const [w, h] = size.slice(1).map(Number);
  if (![w, h].every(value => Number.isFinite(value) && value > 0)) throw new Error('宽和高必须大于 0。');
  return { w, h };
}

function BoardField({ field, value, onChange, pending, error, describedBy }) {
  const id = useId();
  const [custom, setCustom] = useState(false);
  const options = field.options && Object.entries(field.options).map(([value, label]) => ({ value, label }));
  const input = <Field icon={field.icon && <Glyph name={field.icon} />} id={id} aria-label={field.label} placeholder={field.placeholder} value={value} readOnly={pending}
    aria-invalid={Boolean(error) || undefined} aria-describedby={describedBy} onChange={event => onChange(event.target.value)} />;
  if (!options) return input;
  const known = Object.hasOwn(field.options, value);
  return <VStack gap={1}>
    <Field icon={<Glyph name={field.icon} />} className="ui-board-select">
      <Selector label={field.label} aria-label={field.label} isLabelHidden size="sm" variant="ghost" value={!value || known ? value : customProperty}
        width="100%" options={[{ value: '', label: '未设置' }, ...options, { value: customProperty, label: '自定义…' }]}
        isDisabled={pending} onChange={next => {
          setCustom(next === customProperty);
          if (next !== customProperty) onChange(next);
        }} />
    </Field>
    {(custom || (value && !known)) && <>
      {input}
      <Text type="caption" color="tertiary">可保存自定义值，显示时使用默认样式。</Text>
    </>}
  </VStack>;
}

function PropertyForm({ target, item, fields, etag, history, children }) {
  const [draft, setDraft] = useState(null);
  const [errors, setErrors] = useState({});
  const dirty = Boolean(draft && Object.keys(draft.values).length);
  const changedOutside = dirty && draft.base.etag !== etag;

  function change(key, value) {
    setErrors(old => ({ ...old, [key]: undefined, form: undefined }));
    setDraft(old => {
      const base = old?.base ?? { item, etag };
      const values = { ...old?.values };
      if (value === asText(base.item[key])) delete values[key];
      else values[key] = value;
      return Object.keys(values).length ? { base, values } : null;
    });
  }

  async function submit(event) {
    event.preventDefault();
    if (!dirty || history.pending || changedOutside) return;
    const changes = { ...draft.values };
    for (const key of ['device', 'status', 'theme']) {
      if (Object.hasOwn(changes, key)) changes[key] = changes[key].trim() || null;
    }
    if (changes.device) {
      try { changes.device = deviceValue(changes.device); } catch (error) {
        setErrors({ device: error.message });
        return;
      }
    }
    const result = await history.save(target, changes, draft.base);
    if (result.ok) {
      setDraft(null);
      setErrors({});
      return;
    }
    const next = {};
    for (const issue of result.diagnostics ?? []) {
      if (issue.level !== 'error') continue;
      const key = Object.keys(fields).find(field => issue.path?.split('/').slice(3).includes(field));
      if (key) next[key] ??= issue.message;
    }
    if (!Object.keys(next).length) next.form = writeMessage(result);
    setErrors(next);
  }

  const value = key => draft?.values[key] ?? asText(draft?.base.item[key] ?? item[key]);
  function field(key) {
    const errorId = (target.scene ?? target.link) + '-' + key + '-error';
    return <VStack gap={1}>
      <BoardField field={fields[key]} value={value(key)} onChange={next => change(key, next)}
        pending={history.pending} error={errors[key]} describedBy={errors[key] ? errorId : undefined} />
      {errors[key] && <Text id={errorId} type="caption" role="alert">{errors[key]}</Text>}
    </VStack>;
  }
  function device({ board, data, oversizedServices, stack, onSelect, onCategory, onOrientation }) {
    const raw = draft?.values.device;
    const [w, h] = raw?.split('×').map(part => part.trim()) ?? [board.w, board.h];
    const stackText = stack?.stackActive
      ? (stack.stackNotice
        ? `页面栈：第 ${stack.depth} 层 / 上限 ${stack.maxDepth} · ${stack.stackNotice}`
        : `页面栈：第 ${stack.depth} 层 / 上限 ${stack.maxDepth}`)
      : null;
    return <VStack gap={1}>
      <DeviceSelector board={board} data={data} device={item.device ?? data.canvas.defaults?.device ?? 'phone'}
        orientation={board.device.orientation} disabled={history.pending || dirty}
        onSelect={onSelect} onCategory={onCategory} onOrientation={onOrientation} />
      <HStack className="ui-board-dimensions" gap={1}>
        <Field icon={<span aria-hidden="true">W</span>} unit="px" aria-label="画板宽度" inputMode="decimal" value={w}
          readOnly={history.pending} onChange={event => change('device', event.target.value + ' × ' + h)} />
        <Field icon={<span aria-hidden="true">H</span>} unit="px" aria-label="画板高度" inputMode="decimal" value={h ?? board.h}
          readOnly={history.pending} onChange={event => change('device', w + ' × ' + event.target.value)} />
      </HStack>
      <Text type="caption" data-testid="safe-area-rewrite-status">{rewriteStatusText(board, data, oversizedServices)}</Text>
      {stackText && <Text type="caption" data-testid="stack-status">{stackText}</Text>}
      {stack?.tabNotice && <Text type="caption" data-testid="tab-diagnostic">{stack.tabNotice}</Text>}
      {errors.device && <Text type="caption" role="alert">{errors.device}</Text>}
    </VStack>;
  }
  return <form data-board-dirty={dirty || undefined} onSubmit={submit} onKeyDown={event => {
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
  }}>
    <VStack gap={1}>
      {children({ field, device })}
      {(errors.form || changedOutside) && <Text role="status" type="caption">{errors.form || '文件已变化，草稿已保留。'}</Text>}
      {(dirty || history.pending) && <HStack gap={1}>
        <ShortcutTooltip label="保存" shortcut={['⏎']}>
          <Button size="sm" type="submit" variant="primary" isDisabled={history.pending || changedOutside}>保存</Button>
        </ShortcutTooltip>
        <Button size="sm" variant="ghost" isDisabled={history.pending} onClick={() => { setDraft(null); setErrors({}); }}>取消</Button>
      </HStack>}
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

export function BoardHistoryMenu({ history }) {
  return <DropdownMenu placement="below" alignment="end" presentation="popover"
    renderTrigger={trigger => <IconButton {...trigger} size="sm" variant="ghost" label="属性修改记录"
      icon={<Glyph name="Ellipsis" />} />}
    items={[
      { label: "撤销属性修改", icon: <Glyph name="Undo2" />, isDisabled: history.pending || !history.canUndo, onClick: () => history.restore() },
      { label: "重做属性修改", icon: <Glyph name="Redo2" />, isDisabled: history.pending || !history.canRedo, onClick: () => history.restore(true) },
    ]} />;
}

export function BoardProperties({ data, id, boards, bridges, history, oversizedServices }) {
  const [expanded, setExpanded] = usePanelState('miyoo-board-property-groups', boardGroups);
  const [customPreset, setCustomPreset] = useState(false);
  const [sizeDialog, setSizeDialog] = useState(null);
  const stack = useAppStackState(bridges, id);
  const item = data.canvas.scenes?.find(scene => scene.id === id);
  if (!item) return null;
  const etag = data.etags.canvas;
  const board = boards.get(id);
  const links = (data.canvas.links ?? []).filter(link => link.from === id || link.to === id);
  const section = (title, content) => <InspectorSection title={title} expanded={expanded.includes(title)}
    onToggle={() => setExpanded(expanded.includes(title) ? expanded.filter(group => group !== title) : [...expanded, title])}>
    {content}
  </InspectorSection>;
  async function saveDevice(device, base) {
    const result = await history.save({ scene: id }, { device }, base);
    setSizeDialog(null);
    if (!result.ok) history.report(result);
  }
  async function saveOrientation(orientation) {
    if (orientation === board.device.orientation) return;
    const base = { item, etag };
    const next = orientation === 'portrait' && !item.context?.orientation ? null : orientation;
    const result = await history.save({ scene: id }, { context: { orientation: next } }, base);
    if (!result.ok) history.report(result);
  }
  function selectDevice(next) {
    const base = { item, etag };
    setCustomPreset(next === customPresetOption);
    if (next === customPresetOption) return;
    if (next === customSize) setSizeDialog(base);
    else void saveDevice(next, base);
  }
  async function selectCategory(nextCategory) {
    const currentCategory = categoryForDevice(item.device ?? data.canvas.defaults?.device ?? 'phone', data.devices);
    if (nextCategory === currentCategory) return;
    setCustomPreset(false);
    const changes = { device: defaultDeviceForCategory(nextCategory) };
    if (currentCategory === 'pc' && nextCategory !== 'pc' && item.context?.orientation) {
      changes.context = { orientation: null };
    }
    const result = await history.save({ scene: id }, changes, { item, etag });
    if (!result.ok) history.report(result);
  }
  return <VStack gap={0} className="inspector-fields ui-board-properties">
    <PropertyForm key={id} target={{ scene: id }} item={item} fields={scenesFields} etag={etag} history={history}>
      {({ field, device }) => <>
        {section('基本', <>{field('title')}<HStack gap={1} className="ui-board-dimensions">{field('status')}{field('theme')}</HStack></>)}
        {section('设备', <>{device({ board, data, oversizedServices, stack, onSelect: selectDevice, onCategory: selectCategory, onOrientation: saveOrientation })}{customPreset && field('device')}</>)}
      </>}
    </PropertyForm>
    {section('安全区', <SafeAreaSetting id={id} item={item} board={board} data={data} bridges={bridges} history={history}
      etag={etag} oversizedServices={oversizedServices} />)}
    {section('连线', links.length ? links.map(link => <PropertyForm key={link.id} target={{ link: link.id }}
      item={link} fields={linkFields} etag={etag} history={history}>
      {({ field }) => <>
        <Text type="caption" color="tertiary">{(boards.get(link.from)?.title ?? link.from) + ' → ' + (boards.get(link.to)?.title ?? link.to)}</Text>
        {field('label')}
      </>}
    </PropertyForm>) : <Text type="caption" color="tertiary">暂无连线</Text>)}
    {sizeDialog && <SizeDialog size={board} pending={history.pending} onClose={() => setSizeDialog(null)}
      onApply={next => saveDevice(next, sizeDialog)} />}
  </VStack>;
}

const customSize = ':custom';
const customPresetOption = ':custom-preset';
const deviceCategories = [
  { value: 'mobile', label: '移动端' },
  { value: 'tablet', label: '平板' },
  { value: 'pc', label: 'PC' },
];
const orientationOptions = [
  { value: 'portrait', label: '竖屏' },
  { value: 'landscape', label: '横屏' },
];
const presetName = id => Object.hasOwn(devicePresets, id) ? devicePresets[id].label : id;
const optionFor = ([id, { w, h }]) => ({ label: `${presetName(id)} · ${w} × ${h}`, value: id });
const isSize = value => /^\d{1,4}$/.test(value) && Number(value) >= 1 && Number(value) <= 4096;

function rewriteStatusText(board, data, oversizedServices) {
  if (board.device.isPc) return '安全区改写：PC 不改写';
  if (board.source?.kind !== 'url' || !board.source.service) return '安全区改写：已关闭';
  const service = data.runtime?.services?.find(item => item.id === board.source.service);
  if (!service || service.proxy === false || service.safeAreaRewrite === false) return '安全区改写：已关闭';
  if (oversizedServices?.includes(service.id)) return '安全区改写：超限未改写';
  return '安全区改写：已启用';
}

const safeAreaModeOptions = [
  { value: 'auto', label: '自动' },
  { value: 'page', label: '页面自理' },
  { value: 'host', label: '画布代垫' },
];
// App 容器：全屏 / 非全屏的判定来源。
const formSourceLabels = {
  hint: '网址带全屏参数', ack: '页面声明了已适配', bridge: '页面通过桥取了状态栏高度', env: '检测到页面用了 env() 安全区',
  override: '画板设置', service: '服务配置', remembered: '沿用该路由上次判定', fallback: '未检测到适配，已退回', default: '默认',
};
const appModeOptions = [
  { value: 'auto', label: '自动' },
  { value: 'page', label: '全屏' },
  { value: 'host', label: '非全屏' },
];
export function appFormText(shell) {
  const source = formSourceLabels[shell.formSource] ?? formSourceLabels.default;
  if (shell.form === 'fullscreen') return '全屏（' + (shell.formSource === 'override' || shell.formSource === 'service' ? source : '检测到适配：' + source) + '）';
  if (shell.form === 'titlebar') return '非全屏（' + source + '）';
  return '判定中…（默认全屏，等页面渲染完再确认）';
}
const safeAreaSourceLabels = {
  override: '画板设置', declared: '页面主动声明', service: '服务配置', adapter: '容器适配器',
  detected: '检测到页面使用 env()', cover: '页面声明 viewport-fit=cover', remembered: '沿用该路由上次判定', default: '默认',
};
const edgeLabels = { top: '上', right: '右', bottom: '下', left: '左' };

export function safeAreaDecisionText(board, shell) {
  if (board.device.isPc) return 'PC 没有安全区';
  const edges = Object.keys(edgeLabels).filter(edge => shell.consumed[edge] && board.device[edge] > 0);
  const source = safeAreaSourceLabels[shell.source] ?? safeAreaSourceLabels.default;
  if (!edges.length) return '当前：画布代垫（' + source + '）';
  return '当前：页面自理 ' + edges.map(edge => edgeLabels[edge]).join('、') + '（' + source + '）';
}

function SafeAreaSetting({ id, item, board, data, bridges, history, etag, oversizedServices }) {
  const shell = useBridgeShell(bridges, id);
  const mode = item.context?.safeAreaMode ?? 'auto';
  const live = board.source?.kind === 'url' && !board.device.isPc;
  const service = board.source?.kind === 'url' ? data.runtime?.services?.find(entry => entry.id === board.source.service) : null;
  const appContainer = service?.container?.kind === 'app' && board.context?.host !== 'browser';
  async function save(next) {
    if (next === mode) return;
    const result = await history.save({ scene: id }, { context: { safeAreaMode: next === 'auto' ? null : next } }, { item, etag });
    if (!result.ok) history.report(result);
  }
  return <VStack gap={1}>
    <Segmented label="安全区" layout="fill" options={appContainer ? appModeOptions : safeAreaModeOptions} value={mode}
      isDisabled={!live || history.pending} onChange={save} />
    <Text type="caption" data-testid="safe-area-decision">{!live ? (board.device.isPc ? 'PC 没有安全区' : '仅网页画板可用')
      : appContainer ? appFormText(shell) : safeAreaDecisionText(board, shell)}</Text>
    {service?.container && <Text type="caption" color="tertiary" data-testid="container-adapter">
      {'容器：' + (service.container.label || (service.container.kind === 'app' ? 'App 容器' : '浏览器'))}
    </Text>}
    {live && (shell.native ?? []).filter(call => !call.handled).map(call => <Text key={call.channel + call.name} type="caption" color="tertiary" data-testid="native-unmocked">
      {'未模拟的原生方法 ' + (call.channel === 'legacy' ? '旧通道 ' : '') + call.name + (call.count > 1 ? '（' + call.count + ' 次）' : '')}
    </Text>)}
    {oversizedServices?.includes(board.source?.service) && <Text type="caption" color="tertiary">页面超限，未改写 env()</Text>}
  </VStack>;
}

function SizeDialog({ size, pending, onClose, onApply }) {
  const id = useId();
  const [width, setWidth] = useState(() => String(Math.round(size.w)));
  const [height, setHeight] = useState(() => String(Math.round(size.h)));
  const [validate, setValidate] = useState(false);
  const status = { type: 'error', message: '请输入 1 到 4096 的整数。' };
  return <PreviewDialog title="自定义画板尺寸" onClose={onClose} purpose="form" width={360}
    footer={<>
      <Button label="取消" size="sm" onClick={onClose} />
      <Button label="应用尺寸" size="sm" type="submit" form={id} variant="primary" isLoading={pending} />
    </>}>
    <form id={id} onSubmit={event => {
      event.preventDefault();
      setValidate(true);
      if (!pending && isSize(width) && isSize(height)) void onApply({ w: Number(width), h: Number(height) });
    }}>
      <HStack gap={2} align="start">
        <TextInput label="宽度（px）" inputMode="numeric" width="100%" value={width} onChange={setWidth}
          status={validate && !isSize(width) ? status : undefined} statusVariant="detached" />
        <TextInput label="高度（px）" inputMode="numeric" width="100%" value={height} onChange={setHeight}
          status={validate && !isSize(height) ? status : undefined} statusVariant="detached" />
      </HStack>
    </form>
  </PreviewDialog>;
}

function DeviceSelector({ board, data, device, orientation, disabled, onSelect, onCategory, onOrientation }) {
  const category = categoryForDevice(device, data.devices);
  const defaults = listedPresetsForCategory(category);
  const profile = Object.entries(data.devices).filter(([id]) => !Object.hasOwn(devicePresets, id));
  const sections = [
    { type: 'section', title: deviceCategoryLabels[category] + '机型', options: defaults.map(optionFor) },
    ...(profile.length ? [{ type: 'section', title: '项目预设', options: profile.map(optionFor) }] : []),
    { type: 'divider' },
    { value: customSize, label: '自定义尺寸…' },
    { value: customPresetOption, label: '输入预设名…' },
  ];
  const inOptions = typeof device === 'string' &&
    (defaults.some(([id]) => id === device) || profile.some(([id]) => id === device));
  const value = inOptions ? device : '';
  const placeholder = typeof device === 'string'
    ? presetName(device)
    : `${Math.round(device.w)} × ${Math.round(device.h)}`;
  return <VStack gap={1}>
    <Segmented label="设备类别" layout="fill" options={deviceCategories} value={category}
      isDisabled={disabled} onChange={onCategory} />
    <Field icon={<Glyph name="Monitor" />} className="ui-board-select">
      <Selector label="设备尺寸" isLabelHidden size="sm" variant="ghost" width="100%" value={value} options={sections}
        renderValue={option => presetName(option.value)}
        placeholder={placeholder}
        isDisabled={disabled} onChange={onSelect} />
    </Field>
    {category !== 'pc' && !board.device.isPc && <>
      <Segmented label="屏幕方向" layout="fill" options={orientationOptions}
        value={orientation} isDisabled={disabled || Boolean(board.device.orientationLocked)} onChange={onOrientation} />
      {board.device.orientationLocked && <Text type="caption" color="tertiary" data-testid="orientation-lock-reason">iPhone Duo 不支持横竖屏切换</Text>}
    </>}
  </VStack>;
}
