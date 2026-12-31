// @ts-check
import { lazy } from 'react';

/** @type {import('react').ComponentType<any> | null} */
let resolvedSessionCard = null;
/** @type {Promise<{ default: import('react').ComponentType<any> }> | null} */
let sessionCardPreloadPromise = null;

export const isCompanionSessionCardLoaded = () => Boolean(resolvedSessionCard);
export const getResolvedCompanionSessionCard = () => resolvedSessionCard;

export const preloadCompanionSessionCard = () => {
  if (resolvedSessionCard) return Promise.resolve({ default: resolvedSessionCard });
  if (!sessionCardPreloadPromise) {
    sessionCardPreloadPromise = import('./companion-session-card')
      .then((m) => {
        resolvedSessionCard = m.CompanionSessionCard;
        return { default: m.CompanionSessionCard };
      })
      .catch((err) => {
        sessionCardPreloadPromise = null;
        throw err;
      });
  }
  return sessionCardPreloadPromise;
};

export const LazyCompanionSessionCard = /** @type {import('react').ComponentType<any>} */ (
  lazy(preloadCompanionSessionCard)
);
