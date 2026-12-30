// @ts-check
import React, { useEffect, useState } from 'react';
import { agentDisplayColor } from '../agents/agent-palette.mjs';
import { avatarSourceOf } from './review-author.mjs';

export function ReviewAvatar(/** @type {any} */ { name = '我', avatar, src, size = 28, className, title }) {
  const resolvedSrc = src ?? avatarSourceOf(avatar, name);
  const [broken, setBroken] = useState(false);

  useEffect(() => {
    setBroken(false);
  }, [resolvedSrc]);

  const initial = Array.from(String(name || '我').trim() || '我')[0];
  const dimension = `${size}px`;
  const style = {
    inlineSize: dimension,
    blockSize: dimension,
    '--review-avatar-color': agentDisplayColor({ name }),
  };

  if (broken || !resolvedSrc) {
    return (
      <span className={['review-avatar', 'review-avatar-fallback', className].filter(Boolean).join(' ')}
        style={style} title={title ?? name} aria-hidden="true">{initial}</span>
    );
  }

  return (
    <img src={resolvedSrc} alt="" width={size} height={size} draggable={false}
      className={['review-avatar', 'review-avatar-image', className].filter(Boolean).join(' ')}
      style={style} title={title ?? name} onError={() => setBroken(true)} />
  );
}
