import React, { useId, useRef, useState } from 'react';
import { Button } from '@astryxdesign/core/Button';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { IconButton } from '@astryxdesign/core/IconButton';
import { Selector } from '@astryxdesign/core/Selector';
import { Text } from '@astryxdesign/core/Text';
import { TextInput } from '@astryxdesign/core/TextInput';
import { VStack } from '@astryxdesign/core/VStack';
import { Redo2, Undo2 } from 'lucide-react';
import { writeMessage } from './canvas-data';
import { ShortcutTooltip } from './shortcut-tooltip';
import { devicePresets } from './devices.mjs';
import { PreviewDialog } from './preview-dialog';

const builtinDevices = Object.keys(devicePresets);
const scenesFields = {
  title: { label: '标题' },
  device: { label: '设备', placeholder: '预设名或宽 × 高' },
  status: { label: '状态', options: ['draft', 'ready', 'todo', 'deprecated'] },
  theme: { label: '主题', options: ['light', 'dark'] },
};
const linkFields = { label: { label: '连线标签' } };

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
    const result = await write(target, changes, base.etag);
    if (result.ok) {
      const saved = targetOf(result.data, target);
      const after = Object.fromEntries(Object.keys(changes).map(key => [key, saved[key] ?? null]));
      if (!same(before, after)) {
        setHistory(old => ({ past: [...old.past, { target, before, after }], future: [] }));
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
    void write(entry.target, changes, data.etags.canvas).then(result => {
      if (!result.ok) setNotice(writeMessage(result));
      else setHistory({
        past: redo ? [...past, entry] : past.slice(0, -1),
        future: redo ? future.slice(0, -1) : [...future, entry],
      });
    });
    return true;
  }

  return {
    save, restore, report: result => setNotice(writeMessage(result)), canUndo: history.past.length > 0, canRedo: history.future.length > 0, pending, notice };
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

function PropertyForm({ target, item, fields, etag, devices, history, linkTitle }) {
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

  return <form data-board-dirty={dirty || undefined} onSubmit={submit} onKeyDown={event => {
    if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
  }}>
    <VStack gap={2}>
      {linkTitle && <Text type="caption" color="secondary">{linkTitle}</Text>}
      {Object.entries(fields).map(([key, field]) => {
        const value = draft?.values[key] ?? asText(draft?.base.item[key] ?? item[key]);
        const options = key === 'device' ? devices : field.options;
        const unknown = options && value.trim() && !options.includes(value.trim()) &&
          !(key === 'device' && /^[+\d.\-].*[x×]/i.test(value));
        const hint = options && (unknown ? (key === 'device' ? '自定义预设名，未注册时使用默认尺寸。' : '可保存自定义值，显示时使用默认样式。')
          : '可用值 · ' + options.join(' / '));
        return <VStack key={key} gap={0.5}>
          <TextInput label={field.label} value={value} placeholder={field.placeholder} onChange={text => change(key, text)}
            aria-invalid={errors[key] ? true : undefined} isReadOnly={history.pending} />
          {(errors[key] || hint) && <Text type="caption" color="secondary" role={errors[key] ? 'alert' : undefined}>{errors[key] || hint}</Text>}
        </VStack>;
      })}
      {(errors.form || changedOutside) && <Text role="status" type="caption">{errors.form || '文件已变化，草稿已保留。取消后可按最新内容重新编辑。'}</Text>}
      {(dirty || history.pending) && <HStack gap={1}>
        <ShortcutTooltip label="保存" shortcut="Enter">
          <Button size="sm" type="submit" variant="primary" isDisabled={history.pending || changedOutside}>保存</Button>
        </ShortcutTooltip>
        <Button size="sm" variant="ghost" isDisabled={history.pending} onClick={() => { setDraft(null); setErrors({}); }}>取消</Button>
      </HStack>}
    </VStack>
  </form>;
}

export function HistoryActions({ history, subject = '属性修改' }) {
  return <>
    <ShortcutTooltip label={'撤销' + subject} shortcut="⌘ / Ctrl + Z">
      <IconButton size="sm" variant="ghost" label={'撤销' + subject} aria-keyshortcuts="Meta+Z Control+Z" icon={<Icon icon={Undo2} />}
        isDisabled={history.pending || !history.canUndo} onClick={() => history.restore()} />
    </ShortcutTooltip>
    <ShortcutTooltip label={'重做' + subject} shortcut="⌘ / Ctrl + Shift + Z">
      <IconButton size="sm" variant="ghost" label={'重做' + subject} aria-keyshortcuts="Meta+Shift+Z Control+Shift+Z" icon={<Icon icon={Redo2} />}
        isDisabled={history.pending || !history.canRedo} onClick={() => history.restore(true)} />
    </ShortcutTooltip>
  </>;
}

export function BoardProperties({ data, id, boards, history }) {
  const item = data.canvas.scenes?.find(scene => scene.id === id);
  if (!item) return null;
  const etag = data.etags.canvas;
  const devices = [...new Set([...builtinDevices, ...Object.keys(data.devices)])];
  const links = (data.canvas.links ?? []).filter(link => link.from === id || link.to === id);
  return <VStack gap={3} className="inspector-fields">
    <PropertyForm key={id} target={{ scene: id }} item={item} fields={scenesFields} etag={etag} devices={devices} history={history} />
    {links.map(link => <PropertyForm key={link.id} target={{ link: link.id }} item={link} fields={linkFields} etag={etag} history={history}
      linkTitle={(boards.get(link.from)?.title ?? link.from) + ' → ' + (boards.get(link.to)?.title ?? link.to)} />)}
  </VStack>;
}

const presetLabels = {
  phone: '手机', 'phone-small': '小屏手机', tablet: '平板', desktop: '桌面', 'desktop-wide': '宽屏桌面',
};
const customSize = ':custom';
const presetName = id => Object.hasOwn(presetLabels, id) ? presetLabels[id] : id;
const optionFor = ([id, { w, h }]) => ({ label: `${presetName(id)} · ${w} × ${h}`, value: id });
const isSize = value => /^\d{1,4}$/.test(value) && Number(value) >= 1 && Number(value) <= 4096;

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

export function DeviceSelector({ data, board, history }) {
  const [base, setBase] = useState(null);
  const item = data.canvas.scenes?.find(scene => scene.id === board.id);
  if (!item) return null;
  const device = item.device ?? data.canvas.defaults?.device ?? 'phone';
  const defaults = Object.entries(devicePresets);
  const profile = Object.entries(data.devices).filter(([id]) => !Object.hasOwn(devicePresets, id));
  const sections = [
    { type: 'section', title: '手机与平板', options: defaults.filter(([, preset]) => preset.kind !== 'pc').map(optionFor) },
    { type: 'section', title: '桌面', options: defaults.filter(([, preset]) => preset.kind === 'pc').map(optionFor) },
    ...(profile.length ? [{ type: 'section', title: '项目预设', options: profile.map(optionFor) }] : []),
    { type: 'divider' },
    { value: customSize, label: '自定义尺寸…' },
  ];
  const value = typeof device === 'string' && (Object.hasOwn(devicePresets, device) || Object.hasOwn(data.devices, device))
    ? device : '';
  const current = { item, etag: data.etags.canvas };
  async function apply(next, snapshot) {
    const result = await history.save({ scene: item.id }, { device: next }, snapshot);
    setBase(null);
    if (!result.ok) history.report(result);
  }

  return <>
    <Selector label="设备尺寸" isLabelHidden size="sm" variant="ghost" value={value} options={sections}
      renderValue={option => presetName(option.value)}
      placeholder={typeof device === 'string' ? device : `${device.w} × ${device.h}`}
      isDisabled={history.pending} onChange={next => {
        if (next === customSize) setBase({ ...current, size: { w: board.w, h: board.h } });
        else void apply(next, current);
      }} />
    {base && <SizeDialog size={base.size} pending={history.pending} onClose={() => setBase(null)}
      onApply={next => apply(next, base)} />}
  </>;
}
