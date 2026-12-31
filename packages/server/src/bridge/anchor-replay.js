// @ts-check
import { BRIDGE_COMMANDS, BRIDGE_PAGE_TYPES } from '@miyoo/schema/bridge-messages';
import {
  normalizeAnchorRouteKey,
  normalizeElementAnchor,
  sanitizeAnchorRoute,
} from '@miyoo/schema/element-anchor';
import {
  buildSafeSelector,
  compactSemanticClasses,
  dispatchSyntheticClick,
  extractFrameworkSourceHint,
  safeQueryAll,
  scheduleAsyncCropCapture,
} from './anchor-fingerprint.js';
import { resolveElementByFingerprint } from './anchor-locator.js';
import { pushAnchorTrailStep, recordAnchorRouteTransition } from './anchor-trail.js';
import { installReplayWriteGuard } from './replay-write-guard.js';

export {
  buildSafeSelector,
  compactSemanticClasses,
  extractFrameworkSourceHint,
  installReplayWriteGuard,
  scheduleAsyncCropCapture,
};

const routeKey = normalizeAnchorRouteKey;
const readDomSignature = () =>
  `${document?.title || ''}|${typeof document?.body?.innerHTML === 'string' ? document.body.innerHTML.length : -1}|${document?.body?.childElementCount ?? -1}`;

/** @param {string} targetRoute */
function resolveSafeNavigationUrl(targetRoute) {
  if (typeof targetRoute !== 'string' || !targetRoute.startsWith('/') || targetRoute.startsWith('//')) {
    return { skip: true, href: null, relative: '', hashOnly: false, hash: '' };
  }
  const hasRedacted = targetRoute.includes('[REDACTED]') || /%5BREDACTED%5D/i.test(targetRoute);
  let url;
  try {
    url = new URL(targetRoute, location.href);
  } catch {
    return { skip: true, href: null, relative: '', hashOnly: false, hash: '' };
  }
  if (url.origin !== location.origin) return { skip: true, href: null, relative: '', hashOnly: false, hash: '' };
  if (hasRedacted) {
    if (url.pathname === location.pathname) {
      return { skip: true, href: null, relative: '', hashOnly: false, hash: '' };
    }
    for (const [k, v] of [...url.searchParams.entries()]) {
      if (String(v).includes('[REDACTED]')) url.searchParams.delete(k);
    }
    if (url.hash && url.hash.includes('[REDACTED]')) url.hash = '';
  }
  try {
    const liveUrl = new URL(location.href);
    const liveTheme = liveUrl.searchParams.get('theme');
    if ((liveTheme === 'light' || liveTheme === 'dark') && url.searchParams.has('theme')) {
      url.searchParams.set('theme', liveTheme);
    }
  } catch { /* 忽略 liveUrl 解析异常 */ }
  const hashOnly = url.pathname === location.pathname && url.search === location.search && url.hash !== location.hash;
  return { skip: false, href: url.href, relative: url.pathname + url.search + url.hash, hashOnly, hash: url.hash };
}

/**
 * @param {any} anchor
 * @param {string} currentRoute
 */
function resolveNextStepRoute(anchor, currentRoute) {
  const normalizedCurrent = routeKey(currentRoute);
  const targetRoute = anchor.topology?.route ? sanitizeAnchorRoute(anchor.topology.route) : '';
  const targetKey = routeKey(targetRoute);
  if (targetKey && normalizedCurrent === targetKey) return '';
  /** @type {string[]} */
  const chain = [];
  /** @type {string[]} */
  const keys = [];
  /** @param {string | null | undefined} rawRoute */
  const appendUnique = rawRoute => {
    const route = rawRoute ? sanitizeAnchorRoute(rawRoute) : '';
    const key = routeKey(route);
    if (!key) return;
    const existingIdx = keys.indexOf(key);
    if (existingIdx >= 0) {
      chain.length = existingIdx + 1;
      keys.length = existingIdx + 1;
      chain[existingIdx] = route;
    } else {
      chain.push(route);
      keys.push(key);
    }
  };
  for (const step of anchor.trail ?? []) if (step?.kind === 'navigate') appendUnique(step.route);
  appendUnique(targetRoute);
  if (!chain.length) return '';
  const idx = normalizedCurrent ? keys.indexOf(normalizedCurrent) : -1;
  if (idx >= 0) return chain[idx + 1] ?? '';
  return keys[0] === normalizedCurrent ? (chain[1] ?? '') : chain[0];
}

/**
 * @param {any} anchor
 * @param {string} desiredRoute
 * @param {{
 *   resolveByFingerprint: (a: any) => Element | null,
 *   isVisibleNode: (el: Element | null | undefined) => boolean,
 *   isUnsafeReplayTarget?: (el: any) => boolean,
 * }} helpers
 */
function findRouteNavigationOpener(anchor, desiredRoute, { resolveByFingerprint, isVisibleNode, isUnsafeReplayTarget }) {
  const desiredKey = routeKey(desiredRoute);
  if (!desiredKey) return null;
  for (const step of anchor.trail ?? []) {
    if (step?.kind === 'navigate' && step.target && routeKey(step.route) === desiredKey) {
      const el = resolveByFingerprint({
        target: step.target,
        element: { selector: step.target.css, tag: step.target.tag, text: step.target.text, testId: step.target.testId },
      });
      if (isVisibleNode(el) && !isUnsafeReplayTarget?.(el)) return el;
    }
  }
  for (const link of safeQueryAll('a[href]')) {
    if (!isVisibleNode(link) || isUnsafeReplayTarget?.(link)) continue;
    try {
      const u = new URL(link.getAttribute('href') || '', location.href);
      if (u.origin === location.origin && routeKey(u.pathname + u.search + u.hash) === desiredKey) return link;
    } catch { /* 忽略非法 href */ }
  }
  return null;
}

/**
 * @param {Element} el
 * @param {any} anchor
 * @param {{
 *   resolveByFingerprint: (a: any) => Element | null,
 *   point?: (el: Element, a: any) => any,
 *   scheduleAnchors?: (force?: boolean) => void,
 * }} helpers
 */
function scrollElementIntoViewAndSync(el, anchor, { resolveByFingerprint, point, scheduleAnchors }) {
  for (const s of [...(anchor.scroll?.containers ?? [])].reverse()) {
    const container = resolveByFingerprint({
      target: s.target,
      element: { selector: s.target?.css, tag: s.target?.tag, text: s.target?.text },
    });
    container?.scrollTo?.({ top: s.top, left: s.left, behavior: 'instant' });
  }
  if (typeof window.scrollTo === 'function' && anchor.scroll?.window) {
    window.scrollTo({ top: anchor.scroll.window.y || 0, left: anchor.scroll.window.x || 0, behavior: 'instant' });
  }
  const alreadyInView = Boolean(point ? point(el, anchor?.element?.point ?? anchor) : false);
  el.scrollIntoView?.({ block: alreadyInView ? 'nearest' : 'center', inline: 'nearest', behavior: 'instant' });
  scheduleAnchors?.(true);
  if (typeof setTimeout === 'function') {
    /** @type {any} */ (setTimeout(() => scheduleAnchors?.(true), 120))?.unref?.();
    /** @type {any} */ (setTimeout(() => scheduleAnchors?.(true), 340))?.unref?.();
  }
}

/**
 * @param {any} ctx
 * @param {any} opts
 */
async function performRouteNavigationStep(ctx, opts) {
  const {
    state, wait, cleanURL, updatePage, signal, presentationOf, classifyStackNavigation,
    scheduleAnchors, resolveByFingerprint, isVisibleNode, isUnsafeReplayTarget, scrollIntoView,
  } = ctx;
  const { anchor, desiredRoute, targetRoute, effectiveTrust, isSingleStep, request, guard } = opts;
  const nav = resolveSafeNavigationUrl(desiredRoute);
  if (nav.skip || !nav.href) return null;

  let softNavigated = false;
  let foundAfterNav = null;
  const desiredKey = routeKey(desiredRoute);
  const reachedTargetRoute = Boolean(!targetRoute || desiredKey === routeKey(targetRoute));

  if (effectiveTrust !== 'public') {
    const routeOpener = findRouteNavigationOpener(anchor, desiredRoute, { resolveByFingerprint, isVisibleNode, isUnsafeReplayTarget });
    if (routeOpener) {
      state.lastRestoredStackPushUrl = null;
      dispatchSyntheticClick(routeOpener);
      for (let i = 0; i < 3; i += 1) {
        if (state.lastRestoredStackPushUrl) {
          state.lastRestoredStackPushUrl = null;
          return { navigating: true, stepped: isSingleStep, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
        }
        if (routeKey(cleanURL()) === desiredKey) { softNavigated = true; break; }
        await wait(50);
        if (state.restoring !== request) return { aborted: true };
      }
      if (softNavigated) {
        updatePage?.();
        for (let i = 0; i < 20; i += 1) {
          const candidate = reachedTargetRoute ? resolveByFingerprint(anchor) : null;
          if (isVisibleNode(candidate)) { foundAfterNav = candidate; break; }
          await wait(80);
          if (state.restoring !== request) return { aborted: true };
        }
      }
    }
  }
  if (!softNavigated && state.stackEnabled && !nav.hashOnly) {
    const classified = classifyStackNavigation?.(nav.href, '');
    if (classified?.intercept) {
      signal?.(BRIDGE_PAGE_TYPES.PUSH_PAGE, { url: classified.url, presentation: presentationOf?.(classified.url) ?? 'push' });
      return { navigating: true, stepped: isSingleStep, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
    }
  }
  if (!softNavigated && nav.hashOnly) {
    try {
      if (nav.hash) {
        location.hash = nav.hash;
      } else if (typeof history?.pushState === 'function') {
        history.pushState(null, '', nav.relative);
        window.dispatchEvent?.(typeof HashChangeEvent === 'function' ? new HashChangeEvent('hashchange') : new Event('hashchange'));
        window.dispatchEvent?.(typeof PopStateEvent === 'function' ? new PopStateEvent('popstate') : new Event('popstate'));
      }
      updatePage?.();
    } catch { /* 忽略同页 hash 派发差异 */ }
    softNavigated = true;
    for (let i = 0; i < 20; i += 1) {
      await wait(80);
      if (state.restoring !== request) return { aborted: true };
      const candidate = reachedTargetRoute ? resolveByFingerprint(anchor) : null;
      if (isVisibleNode(candidate)) { foundAfterNav = candidate; break; }
    }
  } else if (!softNavigated && typeof history?.pushState === 'function' && typeof window.dispatchEvent === 'function') {
    const prevRelative = location.pathname + location.search + location.hash;
    const domBefore = readDomSignature();
    try {
      history.pushState(null, '', nav.relative);
      window.dispatchEvent(typeof PopStateEvent === 'function' ? new PopStateEvent('popstate') : new Event('popstate'));
      if (nav.relative.includes('#')) window.dispatchEvent(typeof HashChangeEvent === 'function' ? new HashChangeEvent('hashchange') : new Event('hashchange'));
      for (let i = 0; i < 10; i += 1) {
        await wait(60);
        if (state.restoring !== request) return { aborted: true };
        const candidate = reachedTargetRoute ? resolveByFingerprint(anchor) : null;
        if (isVisibleNode(candidate)) { foundAfterNav = candidate; softNavigated = true; break; }
        if (readDomSignature() !== domBefore) { softNavigated = true; break; }
      }
      if (!softNavigated && typeof history?.replaceState === 'function') {
        history.replaceState(history.state, '', prevRelative);
      }
    } catch { /* 回退硬跳转 */ }
  }
  if (!softNavigated) {
    setTimeout(() => location.assign(nav.href), 0);
    return { navigating: true, stepped: isSingleStep, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
  }
  if (isSingleStep) {
    if (foundAfterNav) scrollIntoView(foundAfterNav, anchor);
    else {
      scheduleAnchors?.(true);
      if (typeof setTimeout === 'function') /** @type {any} */ (setTimeout(() => scheduleAnchors?.(true), 300))?.unref?.();
    }
    return { located: Boolean(foundAfterNav), stepped: true, stepKind: 'navigate', targetRoute: desiredRoute, anchorId: anchor.anchorId, blockedWrites: guard.blockedCalls.length };
  }
  return null;
}

/**
 * @param {any} ctx
 * @param {{ anchor: any, request: number, effectiveTrust: string }} opts
 */
async function restoreNestedFrameAnchor(ctx, { anchor, request, effectiveTrust }) {
  const { state, wait, find, visible, getNestedFrames, nestedRequest } = ctx;
  const frameSpec = anchor.topology.frames[0];
  const frameEl = find?.(frameSpec.selector) ?? document.querySelector(frameSpec.selector);
  const record = getNestedFrames?.()?.get(frameEl);
  if (!record || !frameEl || (visible && !visible(frameEl))) throw new Error('请先打开对应的组件页面');
  frameEl.scrollIntoView?.({ block: 'center', inline: 'nearest', behavior: 'instant' });
  const nextFrames = anchor.topology.frames.slice(1);
  const childAnchor = {
    ...anchor,
    route: frameSpec.route,
    topology: { ...anchor.topology, route: frameSpec.route, frames: nextFrames },
    frames: nextFrames,
  };
  const nestedRes = await nestedRequest(record, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
    anchor: childAnchor,
    request,
    trustDomain: effectiveTrust,
  });
  if (!nestedRes?.navigating) return nestedRes;
  for (let i = 0; i < 20; i += 1) {
    await wait(100);
    if (state.restoring !== request) return { aborted: true };
    if (record.synced && routeKey((await nestedRequest(record, BRIDGE_COMMANDS.GET_STATE)).route) === routeKey(childAnchor.topology.route)) {
      return await nestedRequest(record, BRIDGE_COMMANDS.RESTORE_ANCHOR_V2, {
        anchor: childAnchor,
        request,
        trustDomain: effectiveTrust,
      });
    }
  }
  throw new Error('请先打开对应的组件页面');
}

/**
 * @param {any} ctx
 * @param {{ anchor: any, request: number, effectiveTrust: string, isSingleStep: boolean, guard: any }} opts
 */
async function replayDisclosureSteps(ctx, { anchor, request, effectiveTrust, isSingleStep, guard }) {
  const { state, wait, visible, resolveByFingerprint, isVisibleNode, isUnsafeReplayTarget, scrollIntoView, scheduleAnchors } = ctx;
  let replayedSteps = 0;
  if (effectiveTrust === 'public') return { replayedSteps, earlyReturn: null };
  const steps = anchor.trail.filter((/** @type {any} */ step) => step.replayable === true && step.target);
  for (const step of steps) {
    if (state.restoring !== request) return { replayedSteps, earlyReturn: { aborted: true } };
    if (step.overlay && visible?.(resolveByFingerprint({
      target: step.overlay,
      element: { selector: step.overlay.css, tag: step.overlay.tag, text: step.overlay.text },
    }))) {
      continue;
    }
    let opener = null;
    const stepTarget = step.target;
    if (!stepTarget) continue;
    for (let i = 0; i < 15; i += 1) {
      opener = resolveByFingerprint({
        target: stepTarget,
        element: { selector: stepTarget.css, tag: stepTarget.tag, text: stepTarget.text, testId: stepTarget.testId },
      });
      if (isVisibleNode(opener)) break;
      await wait(60);
    }
    if (!isVisibleNode(opener) || isUnsafeReplayTarget?.(opener)) continue;
    dispatchSyntheticClick(opener);
    replayedSteps += 1;
    let afterStepEl = null;
    for (let i = 0; i < 10; i += 1) {
      await wait(50);
      if (state.restoring !== request) return { replayedSteps, earlyReturn: { aborted: true } };
      afterStepEl = resolveByFingerprint(anchor);
      if (isVisibleNode(afterStepEl)) break;
    }
    if (isSingleStep) {
      const stepLocated = isVisibleNode(afterStepEl);
      if (stepLocated && afterStepEl) scrollIntoView(afterStepEl, anchor);
      else scheduleAnchors?.(true);
      return {
        replayedSteps,
        earlyReturn: {
          located: stepLocated,
          stepped: true,
          stepKind: 'overlay',
          anchorId: anchor.anchorId,
          trustDomain: effectiveTrust,
          replayedSteps,
          blockedWrites: guard.blockedCalls.length,
        },
      };
    }
  }
  return { replayedSteps, earlyReturn: null };
}

/**
 * @param {any} replayCtx
 * @param {string} boardId
 * @param {{ anchor?: any, note?: any, request?: number, trustDomain?: string | null, stepMode?: string }} [payload]
 * @returns {Promise<any>}
 */
async function executeRestoreAnchorV2(replayCtx, boardId, payload = {}) {
  const { state, wait, cleanURL, resolveByFingerprint, isVisibleNode, scrollIntoView, scheduleAnchors } = replayCtx;
  const { anchor: rawAnchor, note = null, request = Date.now(), trustDomain = null, stepMode = 'full' } = payload;
  const raw = rawAnchor ?? note?.anchor ?? note?.['x-anchor'] ?? null;
  if (!raw || typeof raw !== 'object') throw new Error('缺少有效的元素锚点数据');
  const effectiveTrust = (trustDomain === 'public' || raw['x-trust-domain'] === 'public' || note?.['x-trust-domain'] === 'public')
    ? 'public'
    : 'local';
  const anchor = normalizeElementAnchor(raw, { trustDomain: effectiveTrust, boardId: boardId || null });
  const isSingleStep = stepMode === 'single';
  const isLocateOnly = stepMode === 'locate';
  const targetRoute = anchor.topology?.route ? sanitizeAnchorRoute(anchor.topology.route) : '';

  state.restoring = request;
  const guard = installReplayWriteGuard(window);
  try {
    const currentRoute = sanitizeAnchorRoute(cleanURL());
    const desiredRoute = isLocateOnly ? '' : (isSingleStep ? resolveNextStepRoute(anchor, currentRoute) : targetRoute);
    if (desiredRoute && routeKey(desiredRoute) !== routeKey(currentRoute)) {
      const navOutcome = await performRouteNavigationStep(replayCtx, {
        anchor, desiredRoute, targetRoute, effectiveTrust, isSingleStep, request, guard,
      });
      if (navOutcome) return navOutcome;
    }
    if (anchor.topology.frames.length > 0) {
      return await restoreNestedFrameAnchor(replayCtx, { anchor, request, effectiveTrust });
    }
    if (isSingleStep || isLocateOnly) {
      const alreadyPresent = resolveByFingerprint(anchor);
      if (isVisibleNode(alreadyPresent) && alreadyPresent) {
        scrollIntoView(alreadyPresent, anchor);
        return { located: true, anchorId: anchor.anchorId, trustDomain: effectiveTrust, replayedSteps: 0, blockedWrites: guard.blockedCalls.length };
      }
    }
    if (isLocateOnly) {
      let locatedEl = null;
      for (let i = 0; i < 16; i += 1) {
        if (state.restoring !== request) return { aborted: true };
        locatedEl = resolveByFingerprint(anchor);
        if (isVisibleNode(locatedEl)) break;
        await wait(50);
      }
      if (isVisibleNode(locatedEl) && locatedEl) scrollIntoView(locatedEl, anchor);
      else scheduleAnchors?.(true);
      return { located: isVisibleNode(locatedEl), stepped: true, anchorId: anchor.anchorId, trustDomain: effectiveTrust, replayedSteps: 0, blockedWrites: guard.blockedCalls.length };
    }
    const { replayedSteps, earlyReturn } = await replayDisclosureSteps(replayCtx, {
      anchor, request, effectiveTrust, isSingleStep, guard,
    });
    if (earlyReturn) return earlyReturn;
    let el = null;
    for (let i = 0; i < 20; i += 1) {
      if (state.restoring !== request) return { aborted: true };
      el = resolveByFingerprint(anchor);
      if (isVisibleNode(el)) break;
      await wait(50);
    }
    if (!isVisibleNode(el) || !el) throw new Error('目标元素尚未加载或不可见');
    scrollIntoView(el, anchor);
    return { located: true, anchorId: anchor.anchorId, trustDomain: effectiveTrust, replayedSteps, blockedWrites: guard.blockedCalls.length };
  } finally {
    guard.release();
    if (state.restoring === request) state.restoring = 0;
  }
}

/**
 * @param {import('./bridge-env.d.ts').BridgeEnv} env
 * @param {import('./bridge-env.d.ts').BridgeState} state
 * @param {Record<string, any>} [deps]
 */
export function createAnchorReplayModule(env, state, deps = {}) {
  const { wait, cleanURL, boardId } = env;
  const {
    signal,
    find,
    visible,
    point,
    isUnsafeReplayTarget,
    scheduleAnchors,
    presentationOf,
    classifyStackNavigation,
    updatePage,
    getNestedFrames,
    nestedRequest,
  } = deps;

  /** @param {Element | null | undefined} node */
  const isVisibleNode = node => Boolean(node && (!visible || visible(node)));
  /**
   * @param {any} anchor
   * @param {{ allowHidden?: boolean }} [options]
   */
  const resolveByFingerprint = (anchor, options = {}) =>
    resolveElementByFingerprint(anchor, { ...options, visible });
  /**
   * @param {Element} el
   * @param {any} anchor
   */
  const scrollIntoView = (el, anchor) =>
    scrollElementIntoViewAndSync(el, anchor, { resolveByFingerprint, point, scheduleAnchors });

  const replayCtx = {
    state,
    wait,
    cleanURL,
    find,
    visible,
    isVisibleNode,
    isUnsafeReplayTarget,
    resolveByFingerprint,
    scrollIntoView,
    scheduleAnchors,
    presentationOf,
    classifyStackNavigation,
    updatePage,
    signal,
    getNestedFrames,
    nestedRequest,
  };

  /**
   * @param {{ anchor?: any, note?: any, request?: number, trustDomain?: string | null, stepMode?: string }} [payload]
   * @returns {Promise<any>}
   */
  const restoreAnchorV2 = (payload = {}) => executeRestoreAnchorV2(replayCtx, boardId, payload);

  return {
    buildSafeSelector,
    compactSemanticClasses,
    extractFrameworkSourceHint,
    pushTrailStep: (/** @type {any} */ step) => pushAnchorTrailStep(state, step),
    recordRouteTransition: (/** @type {string | undefined} */ prevRoute, /** @type {string | undefined} */ nextRoute, /** @type {any} */ meta = null) =>
      recordAnchorRouteTransition(state, cleanURL, { prevRoute, nextRoute, meta }),
    resolveByFingerprint,
    restoreAnchorV2,
    scheduleAsyncCropCapture,
  };
}
