// @ts-check
import React, { Suspense, lazy, useState } from 'react';
import { COMPANION_STATES } from './companion-entry-model.mjs';
import { preloadCompanionSessionCard } from './companion-session-card-loader.mjs';

/** @type {import('react').ComponentType<any> | null} */
let resolvedEntryPortal = null;
/** @type {Promise<{ default: import('react').ComponentType<any> }> | null} */
let entryPortalPromise = null;

export function preloadCompanionEntryPortal() {
  if (resolvedEntryPortal) return Promise.resolve({ default: resolvedEntryPortal });
  if (!entryPortalPromise) {
    entryPortalPromise = import('./companion-entry')
      .then((m) => {
        resolvedEntryPortal = m.CompanionEntryPortal;
        return { default: m.CompanionEntryPortal };
      })
      .catch((err) => {
        entryPortalPromise = null;
        throw err;
      });
  }
  return entryPortalPromise;
}

export { preloadCompanionSessionCard };

const LazyCompanionEntryPortal = /** @type {import('react').ComponentType<any>} */ (lazy(preloadCompanionEntryPortal));

/**
 * 随行 AI 顶层浮层按需挂载门：首屏无激活锚点时不阻塞同步主包，首次出现锚点或空闲预热后无缝挂载
 * @param {any} props
 */
export function CompanionEntryPortal(props) {
  const [everActivated, setEverActivated] = useState(false);
  const hasActiveState = Boolean(
    props.canCollaborateAgent
      && (props.state?.anchor || (props.state?.phase && props.state.phase !== COMPANION_STATES.HIDDEN)),
  );
  if (hasActiveState && !everActivated) {
    setEverActivated(true);
  }
  if (!props.canCollaborateAgent || (!hasActiveState && !everActivated && !resolvedEntryPortal)) {
    return null;
  }
  const Comp = resolvedEntryPortal ?? LazyCompanionEntryPortal;
  return (
    <Suspense fallback={null}>
      <Comp {...props} />
    </Suspense>
  );
}
