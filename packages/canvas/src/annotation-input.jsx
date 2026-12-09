import React, { useLayoutEffect, useRef } from 'react';
import { TextArea } from '@astryxdesign/core/TextArea';

export function AnnotationInput({ value, ...props }) {
  const input = useRef(null);
  useLayoutEffect(() => {
    const node = input.current;
    if (!node) return;
    function resize() {
      const style = getComputedStyle(node);
      const line = parseFloat(style.lineHeight) || parseFloat(style.fontSize) * 1.5;
      const padding = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      const border = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth);
      const scroll = node.scrollTop;
      node.style.height = '0px';
      const height = Math.max(line + padding + border, Math.min(line * 8 + padding + border, node.scrollHeight + border));
      node.style.height = Math.ceil(height) + 'px';
      node.style.overflowY = node.scrollHeight > height + 1 ? 'auto' : 'hidden';
      node.scrollTop = scroll;
    }
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [value]);
  return <TextArea ref={input} {...props} value={value} rows={1} width="100%" isLabelHidden maxLength={2000}
    containerClassName="canvas-comment-input" />;
}
