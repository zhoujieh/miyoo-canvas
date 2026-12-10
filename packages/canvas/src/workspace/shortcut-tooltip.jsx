import React, { cloneElement, useEffect, useId, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Presence } from '../ui/motion';
import { KbdCombo, Tooltip } from '../ui/controls';

export function ShortcutTooltip({ label, shortcut, children, keepFocus = false }) {
  const keys = Array.isArray(shortcut) ? shortcut : [shortcut];
  const content = <span className="canvas-shortcut-tip"><span>{label}</span><KbdCombo keys={keys} /></span>;
  return keepFocus ? <FocusTooltip content={content}>{children}</FocusTooltip>
    : <Tooltip focusTrigger="always" content={content}>{children}</Tooltip>;
}

let lastTooltip = -Infinity;

function FocusTooltip({ content, children }) {
  const id = useId();
  const anchor = useRef(null);
  const delay = useRef(null);
  useEffect(() => () => clearTimeout(delay.current), []);
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const [position, setPosition] = useState(null);
  function locate() {
    const { left, top, height } = anchor.current.getBoundingClientRect();
    setPosition({ left: left - 8, top: top + height / 2 });
  }
  const opened = (hovered || focused) && position;
  return <span className="ui-tool-tip-trigger" ref={anchor}
    onPointerEnter={event => {
      if (event.pointerType !== 'mouse') return;
      const reveal = () => { locate(); setHovered(true); lastTooltip = performance.now(); };
      delay.current = setTimeout(reveal, performance.now() - lastTooltip < 400 ? 0 : 400);
    }}
    onPointerLeave={() => {
      clearTimeout(delay.current);
      if (hovered) lastTooltip = performance.now();
      setHovered(false);
    }}
    onFocus={() => { locate(); setFocused(true); }} onBlur={() => setFocused(false)}
    onKeyDown={event => { if (event.key === 'Escape') { setFocused(false); setHovered(false); } }}>
    {cloneElement(children, { 'aria-describedby': opened ? id : undefined })}
    {createPortal(<Presence show={Boolean(opened)} motion="fast" className="ui-tool-tip" role="tooltip" id={id}
      style={position}>{content}</Presence>, document.body)}
  </span>;
}
