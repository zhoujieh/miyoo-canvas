import React, { useEffect, useRef } from 'react';
import { motion } from 'motion/react';
import { PanelHeader, PanelShell, SectionHeader } from '../ui';
import { Dialog, KbdCombo, Tooltip, redoKeys, undoKeys } from '../ui/controls';
import { Glyph } from '../ui/icons';
import { reducedMotion } from '../ui/motion';
import { filterShortcutGroups } from '../workspace/capabilities.mjs';

export const SHORTCUT_GROUPS = [
  ['视图与导航', [
    { keys: ['⌘', '0'], label: '显示全部' },
    { keys: [['⌘', '+'], ['⌘', '=']], label: '放大画布' },
    { keys: ['⌘', '−'], label: '缩小画布' },
    { keys: ['␣'], label: '平移画布', hint: '按住空格并拖动以平移画布' },
    { keys: ['⎋'], label: '关闭浮层', hint: '逐层关闭弹窗、元素点选、评论与检查器' },
    { keys: ['?'], label: '快捷键一览' },
  ]],
  ['编辑与撤销', [
    { keys: ['V'], label: '元素编辑', hint: '进入或退出元素属性编辑模式' },
    { keys: ['T'], label: '文本工具', hint: '进入或退出自由文本工具' },
    { keys: [['⌘', '点击'], ['⌃', '点击']], label: '点选元素', hint: '进入属性编辑并直接点选画板内元素' },
    { keys: undoKeys, label: '撤销', hint: '撤销属性、样式或画板移动（输入框外生效）' },
    { keys: redoKeys, label: '重做', hint: '重做属性、样式或画板移动（输入框外生效）' },
    { keys: [['Delete'], ['⌫']], label: '删除选中', hint: '删除选中的画板、分组、自由元素或辅助线' },
  ]],
  ['画板与分组', [
    { keys: [['⌘', 'G'], ['⌃', 'G']], label: '成组', hint: '将选中画板成组' },
    { keys: [['⌘', '⇧', 'G'], ['⌃', '⇧', 'G']], label: '解散分组', hint: '解散当前选中分组并保留画板' },
    { keys: ['⇧', 'S'], label: '绘制分组', hint: '进入或退出框选绘制分组模式' },
    { keys: ['⌥'], label: '禁用吸附', hint: '拖动画板或边框时按住关闭对齐吸附；触摸长按标题带拖动' },
    { keys: [['ContextMenu'], ['⇧', 'F10']], label: '画板菜单', hint: '在当前焦点左下角打开画板操作菜单' },
    { keys: [['⌥', '↑'], ['⌥', '↓']], label: '排序场景', hint: '在左侧场景栏内上移或下移当前场景' },
  ]],
  ['面板与协作', [
    { keys: ['C'], label: '添加标注' },
    { keys: ['⏎'], label: '交给 Agent', hint: '提交标注给 Agent，或确认属性修改与回复' },
    { keys: [['⌘', '⏎'], ['⌃', '⏎']], label: '仅存修改单', hint: '仅保存评论到修改单，暂不触发 Agent' },
    { keys: ['⇧', '⏎'], label: '评论换行' },
    { keys: [['⌘', '.'], ['⇥']], label: '收放面板', hint: '收放侧栏与辅助浮层；使用 Tab 时焦点须在画布空白处' },
    { keys: [['↑'], ['↓'], ['Home'], ['End']], label: '菜单导航', hint: '在打开的菜单内上下或首尾移动焦点' },
    { keys: [['⏎'], ['␣']], label: '确认菜单项', hint: '选择当前高亮菜单项或激活聚焦按钮' },
  ]],
];

const editableSelector = 'input,textarea,select,[role="textbox"],[role="searchbox"],[role="combobox"],[role="spinbutton"]';

export function editingEvent(event) {
  const path = typeof event.composedPath === 'function' ? event.composedPath() : null;
  if (path?.length) {
    const primary = path.find(node => node && (typeof node.matches === 'function' || typeof node.closest === 'function' || typeof node.isContentEditable === 'boolean'));
    if (primary) {
      if (typeof primary.isContentEditable === 'boolean') {
        if (primary.isContentEditable) return true;
        return path.some(node => Boolean(node?.matches?.(editableSelector))) || Boolean(primary.closest?.(editableSelector));
      }
      return path.some(node => Boolean(node?.matches?.(editableSelector + ',[contenteditable]:not([contenteditable="false"])'))) ||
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

export function composingEvent(event) {
  return event.isComposing || event.keyCode === 229;
}

function openLayer() {
  const role = ':is([role="menu"],[role="dialog"],[role="listbox"])';
  return document.querySelector('dialog[open], [popover]:popover-open' + role + ', [popover]:popover-open ' + role + ', [data-agent-picker-popover]:not([data-motion-exit])');
}

export function dispatchReviewKeydown(event, actions, hasOpenLayer = () => Boolean(openLayer())) {
  if (event.defaultPrevented || composingEvent(event) || event.repeat || event.altKey || hasOpenLayer()) return false;
  const {
    active, mode, changeMode, togglePanels, openHelp, dismissExpanded, dismissInspector, restore,
    canEditCanvas = true, canWriteAnnotation = true,
  } = actions;
  const key = event.key.toLowerCase();
  const editable = editingEvent(event);
  let handled = true;
  if (active && event.metaKey !== event.ctrlKey && key === 'z' && mode === 'edit' && !editable) {
    if (!canEditCanvas) return false;
    handled = restore(event.shiftKey);
  } else if (event.metaKey && !event.ctrlKey && key === '.' && !event.shiftKey) {
    togglePanels();
  } else if (event.metaKey || event.ctrlKey) return false;
  else if (key === 'tab' && !event.shiftKey && !editable && !event.target.closest?.('button,a,summary,[tabindex]:not([tabindex="-1"])')) {
    togglePanels();
  } else if (!active) return false;
  else if (key === 'escape' && !event.shiftKey) {
    if (!dismissExpanded() && !dismissInspector()) {
      if (mode === 'preview') return false;
      changeMode('preview');
    }
  } else if (editable) return false;
  else if (key === '?') openHelp();
  else if (event.shiftKey) return false;
  else if (key === 'v') {
    if (!canEditCanvas) return false;
    changeMode(mode === 'edit' ? 'preview' : 'edit');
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

export function dispatchCanvasDeleteKeydown(event, { active, mode, hasGuideSelection, selectedCount, canDeleteSingle = false, onDelete }) {
  if (!active || mode !== 'preview' || hasGuideSelection || (selectedCount < 2 && !(canDeleteSingle && selectedCount >= 1))) return false;
  if (event.defaultPrevented || event.repeat || event.metaKey || event.ctrlKey || event.altKey) return false;
  if (event.key !== 'Delete' && event.key !== 'Backspace') return false;
  if (composingEvent(event) || editingEvent(event)) return false;
  if (typeof document !== 'undefined' && openLayer()) return false;
  event.preventDefault();
  onDelete?.();
  return true;
}

export function useReviewShortcuts(actions) {
  const latest = useRef(actions);
  latest.current = actions;
  useEffect(() => {
    const keydown = event => dispatchReviewKeydown(event, latest.current);
    window.addEventListener('keydown', keydown);
    return () => window.removeEventListener('keydown', keydown);
  }, []);
}

export function ShortcutGuide({ open, setOpen, capabilities = null }) {
  const reduced = reducedMotion();
  const visibleGroups = filterShortcutGroups(SHORTCUT_GROUPS, capabilities);
  return <Dialog className="ui-shortcut-guide" data-state={open ? 'open' : 'closing'} isOpen={open} onOpenChange={setOpen} aria-label="快捷键一览"
    width="min(760px, calc(100vw - 32px))" maxHeight="min(72dvh, 560px)" padding={0}>
    <PanelShell header={<PanelHeader title="快捷键一览" onClose={() => setOpen(false)} />}>
      <motion.div
        className="ui-shortcut-grid"
        initial={false}
        animate={open ? { opacity: 1, y: 0 } : { opacity: 0, y: reduced ? 0 : 8 }}
        transition={open
          ? { duration: reduced ? 0.06 : 0.18, ease: [0.2, 0.8, 0.2, 1] }
          : { duration: reduced ? 0.06 : 0.12, ease: [0.4, 0, 0.2, 1] }}
      >
        {visibleGroups.map(([group, shortcuts]) => <section className="ui-shortcut-group" key={group}>
          <SectionHeader title={group} />
          <div className="ui-shortcut-list">
            {shortcuts.map(({ keys, label, hint }) => <div className="ui-shortcut-row" key={label}>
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
          </div>
        </section>)}
      </motion.div>
    </PanelShell>
  </Dialog>;
}
