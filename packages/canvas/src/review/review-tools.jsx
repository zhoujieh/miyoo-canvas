// @ts-check
import React, { useEffect, useRef } from 'react';
import { PanelHeader, PanelShell, SectionHeader } from '../ui';
import { Dialog, KbdCombo, Tooltip } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { filterShortcutGroups } from '../workspace/capabilities.mjs';

export function detectMacPlatform(nav = typeof navigator !== 'undefined' ? navigator : null) {
  if (!nav) return true;
  const platform = String(/** @type {any} */ (nav).userAgentData?.platform || nav.platform || nav.userAgent || '');
  if (!platform) return true;
  return /mac|iphone|ipad|ipod/i.test(platform);
}

export function resolvePlatformShortcutGroups(isMac = true) {
  const mod = isMac ? '⌘' : 'Ctrl';
  const alt = isMac ? '⌥' : 'Alt';
  return [
    ['视图与导航', [
      { keys: [mod, '0'], label: '显示全部' },
      { keys: [[mod, '+'], [mod, '=']], label: '放大画布' },
      { keys: [mod, '−'], label: '缩小画布' },
      { keys: ['Z'], label: '框选放大', hint: `按住或轻按 Z 框选区域放大，单击放大、按住 ${alt} 单击缩小` },
      { keys: ['␣'], label: '平移画布', hint: '按住空格并拖动以平移画布' },
      { keys: ['⎋'], label: '关闭浮层', hint: '逐层关闭弹窗、元素点选、评论与检查器' },
      { keys: ['?'], label: '快捷键一览' },
    ]],
    ['编辑与撤销', [
      { keys: [mod, 'A'], label: '全选', hint: '分组内画板先全选本组，再按升级为全选顶层对象' },
      { keys: ['V'], label: '元素编辑', hint: '进入或退出元素属性编辑模式' },
      { keys: ['T'], label: '文本工具', hint: '进入或退出自由文本工具' },
      { keys: [mod, '点击'], label: '点选元素', hint: '进入属性编辑并直接点选画板内元素' },
      { keys: [mod, 'Z'], label: '撤销', hint: '撤销属性、样式或画板移动（输入框外生效）' },
      { keys: isMac ? ['⌘', '⇧', 'Z'] : ['Ctrl', 'Y'], label: '重做', hint: '重做属性、样式或画板移动（输入框外生效）' },
      { keys: [isMac ? '⌫' : 'Delete'], label: '删除选中', hint: '删除选中的画板、分组、自由元素或辅助线' },
    ]],
    ['画板与分组', [
      { keys: [mod, 'G'], label: '成组', hint: '将选中画板成组' },
      { keys: [mod, '⇧', 'G'], label: '解散分组', hint: '解散当前选中分组并保留画板' },
      { keys: ['⇧', 'S'], label: '绘制分组', hint: '进入或退出框选绘制分组模式' },
      { keys: [alt], label: '禁用吸附', hint: '拖动画板或边框时按住关闭对齐吸附；触摸长按标题带拖动' },
      { keys: isMac ? ['右键菜单'] : [['右键菜单'], ['⇧', 'F10']], label: '画板菜单', hint: '在当前焦点左下角打开画板操作菜单' },
      { keys: [[alt, '↑'], [alt, '↓']], label: '排序场景', hint: '在左侧场景栏内上移或下移当前场景' },
    ]],
    ['面板与协作', [
      { keys: ['C'], label: '添加标注' },
      { keys: ['⏎'], label: '交给 AI', hint: '提交标注给 AI，或确认属性修改与回复' },
      { keys: [mod, '⏎'], label: '仅存修改单', hint: '仅保存评论到修改单，暂不触发 AI' },
      { keys: ['⇧', '⏎'], label: '评论换行' },
      { keys: [['⇥'], [mod, '\\']], label: '全屏画布', hint: '一键隐藏或恢复左右侧栏与状态栏，保留连线与气泡；非输入态按 Tab 直接切换' },
      { keys: [mod, '.'], label: '隐藏/显示连线、气泡与 Agent 动效', hint: '等同点击右侧工具栏眼睛按钮，切换连线、标注气泡与 Agent 动效显隐' },
      { keys: [['↑'], ['↓'], ['Home'], ['End']], label: '菜单导航', hint: '在打开的菜单内上下或首尾移动焦点' },
      { keys: [['⏎'], ['␣']], label: '确认菜单项', hint: '选择当前高亮菜单项或激活聚焦按钮' },
    ]],
  ];
}

/** @public */
export const SHORTCUT_GROUPS = resolvePlatformShortcutGroups(true);

const editableSelector = 'input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]';
const nonTextInputTypes = new Set(['button', 'checkbox', 'radio', 'file', 'range', 'submit', 'reset', 'image', 'color', 'hidden']);

function isTextInputNode(/** @type {any} */ node) {
  if (!node || typeof node !== 'object') return false;
  if (node.isContentEditable === true) return true;
  if (typeof node.isContentEditable !== 'boolean' && node.matches?.('[contenteditable]:not([contenteditable="false"])')) return true;
  const tag = String(node.tagName ?? node.localName ?? '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    const type = String(node.type ?? node.getAttribute?.('type') ?? 'text').toLowerCase();
    return !nonTextInputTypes.has(type);
  }
  const role = String(node.getAttribute?.('role') ?? node.role ?? '').toLowerCase();
  if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton') return true;
  if (role === 'combobox') {
    return String(node.getAttribute?.('aria-expanded') ?? node['aria-expanded'] ?? '') === 'true';
  }
  return false;
}

export function isTextInputEvent(/** @type {any} */ event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path?.length) {
    const primary = path.find((/** @type {any} */ node) => node && (typeof node.matches === 'function' || typeof node.closest === 'function' || typeof node.isContentEditable === 'boolean'));
    if (primary) {
      if (isTextInputNode(primary)) return true;
      if (primary.isContentEditable === false) return path.some((/** @type {any} */ node) => node !== primary && isTextInputNode(node));
      return path.some(isTextInputNode);
    }
  }
  const target = (typeof window !== 'undefined' && event.target === window) || (typeof document !== 'undefined' && event.target === document)
    ? document.activeElement
    : event.target;
  for (let cur = target; cur; cur = cur.parentElement) {
    if (isTextInputNode(cur)) return true;
    if (cur.isContentEditable === false && cur !== target) break;
  }
  return false;
}

export function editingEvent(/** @type {any} */ event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path?.length) {
    const primary = path.find((/** @type {any} */ node) => node && (typeof node.matches === 'function' || typeof node.closest === 'function' || typeof node.isContentEditable === 'boolean'));
    if (primary) {
      if (typeof primary.isContentEditable === 'boolean') {
        if (primary.isContentEditable) return true;
        return path.some((/** @type {any} */ node) => Boolean(node?.matches?.(editableSelector))) || Boolean(primary.closest?.(editableSelector));
      }
      return path.some((/** @type {any} */ node) => Boolean(node?.matches?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'))) ||
        Boolean(primary.closest?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
    }
  }
  const target = (typeof window !== 'undefined' && event.target === window) || (typeof document !== 'undefined' && event.target === document)
    ? document.activeElement
    : event.target;
  if (typeof target?.isContentEditable === 'boolean') {
    if (target.isContentEditable) return true;
    return Boolean(target.closest?.(editableSelector));
  }
  return Boolean(target?.closest?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'));
}

export function composingEvent(/** @type {any} */ event) {
  return event.isComposing || event.keyCode === 229;
}

export function openLayer() {
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return document.querySelector('dialog[open], [data-anchored-panel-layer], [popover]:popover-open' + role + ', [popover]:popover-open ' + role + ', [data-agent-picker-popover]:not([data-motion-exit])');
}

function hasOpenModalDialog() {
  return typeof document !== 'undefined' && Boolean(document.querySelector('dialog[open]'));
}

export function dispatchReviewKeydown(/** @type {any} */ event, /** @type {any} */ actions, hasOpenLayer = () => Boolean(openLayer()), hasModalDialog = () => hasOpenModalDialog()) {
  if (event.defaultPrevented || composingEvent(event) || event.repeat || event.altKey) return false;
  const {
    active, mode, changeMode, togglePanels, toggleOverlays, openHelp, dismissExpanded, dismissInspector, restore,
    canEditCanvas = true, canWriteAnnotation = true, canManageScenarios = false,
    canUndoRedo = Boolean(canEditCanvas || canWriteAnnotation || canManageScenarios),
  } = actions;
  const key = event.key.toLowerCase();
  if (key === 'tab' && !event.shiftKey && !event.metaKey && !event.ctrlKey && !isTextInputEvent(event) && !hasModalDialog()) {
    togglePanels();
    event.preventDefault();
    return true;
  }
  const editable = editingEvent(event);
  if (hasOpenLayer()) return false;
  let handled = true;
  if (active && event.metaKey !== event.ctrlKey && key === 'z' && mode === 'edit' && !editable) {
    if (!canUndoRedo) return false;
    handled = restore(event.shiftKey);
  } else if (event.metaKey !== event.ctrlKey && key === '.' && !event.shiftKey) {
    if (!toggleOverlays) return false;
    toggleOverlays();
  } else if (event.metaKey !== event.ctrlKey && key === '\\' && !event.shiftKey) {
    togglePanels();
  } else if (event.metaKey || event.ctrlKey) return false;
  else if (!active) return false;
  else if (key === 'escape' && !event.shiftKey) {
    if (!dismissExpanded() && !dismissInspector()) {
      if (mode === 'preview') return false;
      changeMode('preview');
    }
  } else if (editable) return false;
  else if (key === '?') openHelp();
  else if (event.shiftKey) return false;
  else if (key === 'v') {
    if (mode === 'zoom') changeMode('preview');
    else if (!canEditCanvas) return false;
    else changeMode(mode === 'edit' ? 'preview' : 'edit');
  } else if (key === 't') {
    if (!canEditCanvas) return false;
    changeMode(mode === 'text' ? 'preview' : 'text');
  } else if (key === 'c') {
    if (!canWriteAnnotation) return false;
    changeMode('comment');
  } else handled = false;
  if (handled) event.preventDefault();
  return handled;
}

export function dispatchCanvasDeleteKeydown(/** @type {any} */ event, /** @type {any} */ { active, mode, hasGuideSelection, selectedCount, canDeleteSingle = false, onDelete }) {
  if (!active || mode !== 'preview' || hasGuideSelection || (selectedCount < 2 && !(canDeleteSingle && selectedCount >= 1))) return false;
  if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key !== 'Delete' && event.key !== 'Backspace') return false;
  if (composingEvent(event) || editingEvent(event)) return false;
  if (typeof document !== 'undefined' && openLayer()) return false;
  event.preventDefault();
  onDelete?.();
  return true;
}

export function useReviewShortcuts(/** @type {any} */ actions) {
  const latest = useRef(actions);
  latest.current = actions;
  useEffect(() => {
    const keydown = (/** @type {any} */ event) => dispatchReviewKeydown(event, latest.current);
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
}

export function ShortcutRowList(/** @type {any} */ { shortcuts, className = 'ui-shortcut-list' }) {
  return <div className={className}>
    {shortcuts.map((/** @type {any} */ { keys, label, hint }) => <div className="ui-shortcut-row" key={label}>
      <span className="ui-shortcut-label">
        <span>{label}</span>
        {hint && <Tooltip content={hint} placement="above" alignment="start" focusTrigger="always" hasHoverIndication={false}>
          <button type="button" className="ui-shortcut-hint" aria-label={`${label}说明：${hint}`}>
            <Glyph name="Info" size={12} />
          </button>
        </Tooltip>}
      </span>
      <KbdCombo keys={keys} />
    </div>)}
  </div>;
}

export function ShortcutGroupsList(/** @type {any} */ { groups, className = 'ui-shortcut-grid', testId }) {
  return <div className={className} data-testid={testId}>
    {groups.map((/** @type {any} */ [group, shortcuts]) => <section className="ui-shortcut-group" key={group}>
      <SectionHeader title={group} />
      <ShortcutRowList shortcuts={shortcuts} />
    </section>)}
  </div>;
}

export function ShortcutGuide(/** @type {any} */ { open, setOpen, capabilities = null, isMac = detectMacPlatform() }) {
  const visibleGroups = filterShortcutGroups(/** @type {Array<[string, any[]]>} */ (resolvePlatformShortcutGroups(isMac)), capabilities);
  return <Dialog className="ui-shortcut-guide" data-state={open ? 'open' : 'closing'} isOpen={open} onOpenChange={setOpen} aria-label="快捷键一览"
    width="min(760px, calc(100vw - 32px))" maxHeight="min(72dvh, 560px)" padding={0}>
    <PanelShell header={<PanelHeader title="快捷键一览" onClose={() => setOpen(false)} />}>
      <ShortcutGroupsList groups={visibleGroups} />
    </PanelShell>
  </Dialog>;
}
