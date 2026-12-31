// @ts-check
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  applySlashSelection,
  filterSlashItems,
  handleSlashKeyDown,
  parseSlashTrigger,
  prepareSlashCandidates,
  shouldHideEmptySlashMenu,
} from './slash-command-model.mjs';

const EMPTY = /** @type {readonly any[]} */ (Object.freeze([]));
const useIsomorphicLayoutEffect = typeof window !== 'undefined' ? useLayoutEffect : useEffect;

/**
 * 共享 `/` 斜杠触发状态与列表检索 Hook（`CompanionCapsule` 与 `CompanionSessionCard` 复用）
 */
export function useSlashCommandTrigger(/** @type {any} */ {
  text = '',
  skills = EMPTY,
  mcps = EMPTY,
  slashCandidates = null,
  inputRef = null,
  onChangeText = null,
  onSelectSlashItem = null,
  onOpenChange = null,
  enabled = true,
} = {}) {
  const [caret, setCaret] = useState(() => (typeof text === 'string' ? text.length : 0));
  const [dismissedSig, setDismissedSig] = useState('');
  const menuRef = useRef(/** @type {any} */ (null));
  const hasSlashChar = Boolean(enabled && typeof text === 'string' && text.includes('/'));

  if (!hasSlashChar && dismissedSig !== '') {
    setDismissedSig('');
  }

  const slashTrigger = useMemo(
    () => (hasSlashChar ? parseSlashTrigger(text, caret) : null),
    [hasSlashChar, text, caret],
  );
  const slashSig = slashTrigger ? `${slashTrigger.start}:${slashTrigger.query}` : '';
  const slashCandidateOpen = Boolean(slashTrigger && slashSig !== dismissedSig);

  const preparedCandidates = useMemo(
    () => (slashCandidates || (hasSlashChar ? prepareSlashCandidates({ skills, mcps }) : null)),
    [slashCandidates, hasSlashChar, skills, mcps],
  );
  const slashQuery = slashTrigger?.query ?? null;
  const slashItems = useMemo(
    () => (slashCandidateOpen && slashQuery !== null ? filterSlashItems({ skills, mcps, candidates: preparedCandidates, query: slashQuery }) : EMPTY),
    [slashCandidateOpen, skills, mcps, preparedCandidates, slashQuery],
  );
  const slashOpen = slashCandidateOpen && !shouldHideEmptySlashMenu(text, slashTrigger, slashItems.length);

  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;
  const prevOpenRef = useRef(false);

  useIsomorphicLayoutEffect(() => {
    if (prevOpenRef.current !== slashOpen) {
      prevOpenRef.current = slashOpen;
      onOpenChangeRef.current?.(slashOpen);
    }
  }, [slashOpen]);

  useIsomorphicLayoutEffect(() => () => {
    if (prevOpenRef.current) {
      prevOpenRef.current = false;
      onOpenChangeRef.current?.(false);
    }
  }, []);

  const handleInputChange = useCallback((/** @type {any} */ nextValue, /** @type {any} */ nextCaret) => {
    if (typeof nextValue === 'string' && nextValue.includes('/')) {
      const resolvedCaret = Number.isFinite(nextCaret) ? nextCaret : nextValue.length;
      setCaret(prev => (prev === resolvedCaret ? prev : resolvedCaret));
    }
    setDismissedSig(prev => (prev === '' ? prev : ''));
  }, []);

  const handleInputSelect = useCallback((/** @type {any} */ event) => {
    if (!hasSlashChar) return;
    const nextCaret = event?.currentTarget?.selectionStart;
    if (Number.isFinite(nextCaret)) {
      setCaret(prev => (prev === nextCaret ? prev : nextCaret));
    }
  }, [hasSlashChar]);

  const closeSlashMenu = useCallback(() => {
    if (slashSig) setDismissedSig(slashSig);
  }, [slashSig]);

  const handleChooseSlashItem = useCallback((/** @type {any} */ item) => {
    if (!item) return;
    onSelectSlashItem?.(item);
    if (!slashTrigger) return;
    const { nextText, nextCaret } = applySlashSelection(text, slashTrigger, item);
    onChangeText?.(nextText);
    setCaret(nextCaret);
    setDismissedSig('');
    if (typeof requestAnimationFrame === 'function') {
      requestAnimationFrame(() => {
        const el = inputRef?.current;
        if (el) {
          el.focus?.({ preventScroll: true });
          el.setSelectionRange?.(nextCaret, nextCaret);
        }
      });
    }
  }, [onSelectSlashItem, slashTrigger, text, onChangeText, inputRef]);

  const handleKeyDown = useCallback((/** @type {any} */ event) => {
    if (!slashOpen) return false;
    const handled = menuRef.current
      ? menuRef.current.handleKeyDown(event)
      : handleSlashKeyDown(event, {
          items: slashItems,
          activeIndex: 0,
          onSelect: handleChooseSlashItem,
          onClose: closeSlashMenu,
        });
    if (handled) {
      event.stopPropagation?.();
      return true;
    }
    return false;
  }, [slashOpen, slashItems, handleChooseSlashItem, closeSlashMenu]);

  return {
    menuRef,
    slashOpen,
    slashSig,
    slashItems,
    query: slashTrigger?.query ?? '',
    handleInputChange,
    handleInputSelect,
    handleKeyDown,
    handleChooseSlashItem,
    closeSlashMenu,
  };
}
