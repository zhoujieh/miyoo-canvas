// @ts-check
import React, { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from '@astryxdesign/core/Icon';
import { canvasTheme as baseCanvasTheme } from '@zhoujieh/miyoo-design/themes/canvas';
import {
  Activity, AlignCenter, AlignCenterHorizontal, AlignCenterVertical,
  AlignEndHorizontal, AlignEndVertical, AlignHorizontalSpaceBetween,
  AlignJustify, AlignLeft, AlignRight, AlignStartHorizontal,
  AlignStartVertical, AlignVerticalSpaceBetween, ArrowDown, ArrowDownUp, ArrowLeft, ArrowLeftRight, ArrowRight,
  BarChart3, Bell, BetweenHorizontalStart, Bold, Bookmark, BookOpen, Briefcase, Calendar, Camera, ChevronDown as StepperChevron, ChevronsLeft, ChevronsRight, CircleAlert, CircleCheck, CircleHelp, ClipboardCheck, Cloud, Code, Compass, Component, Cpu, createLucideIcon, CreditCard, Crosshair,
  Database, Download, Eraser, Eye, FileCode2, FileText, Film, Flag, Focus, Folder, FolderOpen, Frame, Gift, Globe, Hand, Heart, Home, ImagePlus, Info, KeyRound, Layers, LayoutGrid, Link, Link2, List, ListTodo,
  LockKeyhole, LogIn, Mail, MapPin, Maximize2, MessageSquare, MessageSquarePlus, MessagesSquare, Mic, MicOff, Minimize2, Minus, Monitor, MonitorSmartphone, Moon, MousePointer2, Music, Navigation,
  Package, PaintBucket, PaintbrushVertical, Palette, PanelLeft, PanelLeftClose, PanelLeftOpen, PanelRight, Paperclip, Pause, Pencil, Phone, PictureInPicture2, Pin, PinOff, Play, Plug, Plus,
  RectangleHorizontal, RectangleVertical, Redo2, RefreshCw, Rocket, RotateCcw, Scan, SendHorizontal, SeparatorHorizontal, SeparatorVertical, Settings, Share, Shield, ShoppingBag, ShoppingCart, SlidersHorizontal, Smartphone, Sparkles, SquareDashed,
  SquareSquare, Star, Store, Sun, Tablet, Tags, Terminal, Ticket, Trash2, TriangleAlert, Tv, Type, Undo2, Upload, User, Users, Video, Wallet, Wifi, WifiOff, Workflow, Zap,
} from 'lucide-react';
import {
  Check, ChevronDown, ChevronRight, ChevronsLeft as ChevronsLeftData, ChevronsRight as ChevronsRightData,
  Copy, Eye as EyeData, EyeOff, Maximize2 as Maximize2Data, Menu, Minimize2 as Minimize2Data,
  Monitor as MonitorData, Moon as MoonData, Pencil as PencilData,
  Pin as PinData, PinOff as PinOffData, RectangleHorizontal as RectangleHorizontalData,
  RectangleVertical as RectangleVerticalData, Sun as SunData, X,
} from 'lucide';
import { animate } from 'motion/mini';
import { MorphIcon } from 'morphicons/react';
import { buildBoardCoverLayout } from '../workspace/project-list-model.mjs';
import './icons.css';

export const icons = Object.freeze({
  Activity, AlignCenter, AlignCenterHorizontal, AlignCenterVertical,
  AlignEndHorizontal, AlignEndVertical, AlignHorizontalSpaceBetween,
  AlignJustify, AlignLeft, AlignRight, AlignStartHorizontal,
  AlignStartVertical, AlignVerticalSpaceBetween, ArrowDown, ArrowDownUp, ArrowLeft,
  ArrowLeftRight, ArrowRight, ArrowUp: 'arrowUp', BarChart3, Bell, BetweenHorizontalStart, Bold, Bookmark, BookOpen, Briefcase, Calendar, Camera, Check: 'check',
  ChevronDown: 'chevronDown', ChevronRight: 'chevronRight', ChevronsLeft, ChevronsRight, CircleHelp, ClipboardCheck, Clock: 'clock', Cloud, Code, Compass, Component, Cpu, CreditCard,
  Copy: 'copy', Crosshair, Database, Download, Ellipsis: 'moreHorizontal', Eraser, ExternalLink: 'externalLink', Eye,
  EyeOff: 'eyeSlash', FileText, Film, Flag, Focus, Folder, FolderOpen, Gift, Globe, Hand, Heart, Home, ImagePlus, Info, Layers, LayoutGrid, Link, Link2, List, ListTodo,
  LockKeyhole, Mail, MapPin, Maximize2, Menu: 'menu', MessageSquare, MessageSquarePlus, MessagesSquare, Minimize2, Minus, Monitor, MonitorSmartphone, Moon,
  MousePointer2, Music, Navigation, Package, PaintbrushVertical, PaintBucket, Palette, PanelLeft, PanelLeftClose, PanelLeftOpen, PanelRight, Paperclip, Phone, PictureInPicture2,
  Pencil, Pin, PinOff, Plug, Plus, RectangleHorizontal, RectangleVertical, Redo2, RefreshCw, Rocket, RotateCcw, Scan, Search: 'search', SendHorizontal,
  SeparatorHorizontal, SeparatorVertical, Settings, Share, Shield, ShoppingBag, ShoppingCart, SlidersHorizontal, Smartphone, Sparkles, Square: 'stop', SquareDashed, SquareSquare, Star, Store, Sun,
  Tablet, Tags, Terminal, Ticket, Trash2, Tv, Type, Undo2, Upload, User, Users, Video, Wallet, Wifi, Workflow, X: 'close', Zap,
});

/** @type {typeof baseCanvasTheme} */
export const canvasUiTheme = {
  ...baseCanvasTheme,
  icons: { ...baseCanvasTheme.icons, 'numberInput:stepperDown': <StepperChevron size="1em" aria-hidden="true" /> },
};

const morphIcons = /** @type {Record<string, any>} */ ({
  Check, ChevronDown, ChevronRight, ChevronsLeft: ChevronsLeftData, ChevronsRight: ChevronsRightData,
  Copy, Eye: EyeData, EyeOff, Maximize2: Maximize2Data, Menu, Minimize2: Minimize2Data,
  Monitor: MonitorData, Moon: MoonData, Pencil: PencilData,
  Pin: PinData, PinOff: PinOffData, RectangleHorizontal: RectangleHorizontalData,
  RectangleVertical: RectangleVerticalData, Sun: SunData, X,
});

const LUCIDE_CHUNK_URL = '/ui/lucide-icons-chunk.js';
const DYNAMIC_LUCIDE_NAME_RE = /^[A-Z][A-Za-z0-9]*$/;
const EMPTY_LUCIDE_NAMES = /** @type {readonly any[]} */ (Object.freeze([]));
const dynamicIconComponentCache = new Map();
let lucideLoadPromise = /** @type {any} */ (null);
let lucideSnapshot = { loaded: false, icons: null, names: EMPTY_LUCIDE_NAMES };
const lucideListeners = new Set();

function notifyLucideListeners() {
  for (const listener of lucideListeners) listener();
}

function subscribeLucideIcons(/** @type {any} */ listener) {
  lucideListeners.add(listener);
  return () => lucideListeners.delete(listener);
}

function getLucideSnapshot() {
  return lucideSnapshot;
}

function resolveDynamicLucideComponent(/** @type {any} */ name) {
  const cached = dynamicIconComponentCache.get(name);
  if (cached) return cached;
  const raw = lucideSnapshot.icons?.[name];
  if (!raw) return undefined;
  const component = Array.isArray(raw) ? createLucideIcon(name, raw) : raw;
  dynamicIconComponentCache.set(name, component);
  return component;
}

export function preloadLucideIcons() {
  if (lucideSnapshot.loaded) return Promise.resolve(lucideSnapshot);
  if (!lucideLoadPromise) {
    const chunkUrl = LUCIDE_CHUNK_URL;
    lucideLoadPromise = import(chunkUrl)
      .then(mod => {
        const iconMap = mod.icons && typeof mod.icons === 'object' ? mod.icons : mod;
        const names = Object.freeze(Object.keys(iconMap).filter(name => DYNAMIC_LUCIDE_NAME_RE.test(name)).sort());
        lucideSnapshot = { loaded: true, icons: iconMap, names };
        notifyLucideListeners();
        return lucideSnapshot;
      })
      .catch(error => {
        lucideLoadPromise = null;
        throw error;
      });
  }
  return lucideLoadPromise;
}

export function useLucideIcons() {
  return useSyncExternalStore(subscribeLucideIcons, getLucideSnapshot, getLucideSnapshot);
}

function GlyphPlaceholder(/** @type {any} */ { name, size, className, ref }) {
  return <span ref={ref} className={className} data-glyph={name} data-glyph-size={size} aria-hidden="true" />;
}

function LazyGlyph(/** @type {any} */ { name, size, className, ref }) {
  const snapshot = useLucideIcons();
  useEffect(() => {
    if (!snapshot.loaded) void preloadLucideIcons().catch((/** @type {unknown} */ err) => {
      console.debug?.('[icons] 预加载 lucide 图标失败', err);
    });
  }, [snapshot.loaded]);
  const resolved = snapshot.loaded ? resolveDynamicLucideComponent(name) : undefined;
  if (!resolved) {
    return <GlyphPlaceholder name={name} size={size} className={className} ref={ref} />;
  }
  return <Icon icon={resolved} size={size >= 20 ? 'md' : 'sm'} color="inherit" ref={ref}
    className={className} data-glyph={name} data-glyph-size={size} />;
}

const uiOnlyIcons = /** @type {Record<string, any>} */ (Object.freeze({
  CircleAlert, CircleCheck, FileCode2, Frame, KeyRound, LogIn, Mic, MicOff, Pause, Play, TriangleAlert, WifiOff,
}));

/** @param {any} props */
export function Glyph(/** @type {any} */ { name, size = 16, className, ref }) {
  const staticIcon = /** @type {Record<string, any>} */ (icons)[name] ?? uiOnlyIcons[name];
  if (staticIcon !== undefined) {
    return <Icon icon={staticIcon} size={size >= 20 ? 'md' : 'sm'} color="inherit" ref={ref}
      className={className} data-glyph={name} data-glyph-size={size} />;
  }
  if (lucideSnapshot.loaded) {
    const lazyIcon = resolveDynamicLucideComponent(name);
    if (lazyIcon !== undefined) {
      return <Icon icon={lazyIcon} size={size >= 20 ? 'md' : 'sm'} color="inherit" ref={ref}
        className={className} data-glyph={name} data-glyph-size={size} />;
    }
    return <GlyphPlaceholder name={name} size={size} className={className} ref={ref} />;
  }
  if (typeof name === 'string' && DYNAMIC_LUCIDE_NAME_RE.test(name)) {
    return <LazyGlyph name={name} size={size} className={className} ref={ref} />;
  }
  return <GlyphPlaceholder name={name} size={size} className={className} ref={ref} />;
}

/**
 * Figma / Kibo 风格协作光标指针 SVG（尖端精准对齐左上角坐标原点，供 AgentCursorsLayer 使用）。
 */
export function AgentCursorPointer(/** @type {any} */ { size = 22, className, ref }) {
  return <svg ref={ref} className={className} width={size} height={size} viewBox="0 0 24 24" fill="none" aria-hidden="true" data-agent-pointer-svg="">
    <path d="M4.2 3.2C3.55 2.92 2.92 3.55 3.2 4.2L9.15 19.65C9.45 20.42 10.55 20.4 10.82 19.62L12.92 13.68C13.06 13.28 13.38 12.96 13.78 12.82L19.72 10.72C20.5 10.45 20.52 9.35 19.75 9.05L4.2 3.2Z" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round" />
  </svg>;
}

const motionQuery = '(prefers-reduced-motion: reduce)';
function subscribeMotion(/** @type {any} */ listener) {
  const media = matchMedia(motionQuery);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

function AnimatedGlyph(/** @type {any} */ { name, size }) {
  const target = morphIcons[name];
  const initial = useRef(target);
  const previous = useRef(target);
  const morph = useRef(/** @type {any} */ (null));
  const [animating, setAnimating] = useState(false);

  useLayoutEffect(() => {
    if (previous.current === target) return;
    previous.current = target;
    morph.current?.morphTo?.(target);
    setAnimating(true);
    const timer = setTimeout(() => {
      morph.current?.set?.(target);
      setAnimating(false);
    }, 320);
    return () => clearTimeout(timer);
  }, [target]);

  return <>
    <span hidden={animating}><Glyph name={name} size={size} /></span>
    <span hidden={!animating}><MorphIcon ref={morph} icon={initial.current} size={size}
      strokeWidth={1.5} spring="snappy" reducedMotion="user" data-glyph={name}
      data-glyph-size={size} data-morph-frame="" /></span>
  </>;
}

export function MorphGlyph(/** @type {any} */ { name, kind, size = 16 }) {
  const reduced = useSyncExternalStore(subscribeMotion, () => matchMedia(motionQuery).matches, () => true);
  return <span className="ui-morph-glyph" data-morph={kind || undefined} data-motion={reduced ? 'reduce' : 'animate'}
    aria-hidden="true">
    {reduced ? <Glyph name={name} size={size} /> : <AnimatedGlyph name={name} size={size} />}
  </span>;
}

const pathSelector = 'svg:not([data-morph-frame]) :is(path, circle, rect, line, polyline, polygon)';

function clearPathStyles(/** @type {any} */ root) {
  if (!root) return;
  for (const shape of root.querySelectorAll(pathSelector)) {
    shape.removeAttribute('pathLength');
    shape.style.removeProperty('stroke-dasharray');
    shape.style.removeProperty('stroke-dashoffset');
  }
}

export function PathGlyph(/** @type {any} */ { name, size = 16, morph = false, morphKind, active = false, trigger = 0, className }) {
  const reduced = useSyncExternalStore(subscribeMotion, () => matchMedia(motionQuery).matches, () => true);
  const hostRef = useRef(/** @type {any} */ (null));
  const mounted = useRef(false);
  const prevName = useRef(name);
  const prevActive = useRef(active);
  const prevTrigger = useRef(trigger);
  const runIdRef = useRef(0);
  const animationsRef = useRef(/** @type {any[]} */ ([]));
  const canMorph = Boolean(morph && morphIcons[name]);

  const stopAnimations = useCallback(() => {
    for (const animation of animationsRef.current) animation.stop();
    animationsRef.current = [];
    clearPathStyles(hostRef.current);
  }, []);

  useLayoutEffect(() => () => {
    runIdRef.current += 1;
    stopAnimations();
  }, [stopAnimations]);

  useLayoutEffect(() => {
    if (reduced) {
      prevName.current = name;
      prevActive.current = active;
      prevTrigger.current = trigger;
      runIdRef.current += 1;
      stopAnimations();
      return;
    }
    if (!mounted.current) {
      mounted.current = true;
      prevName.current = name;
      prevActive.current = active;
      prevTrigger.current = trigger;
      return;
    }
    const nameChanged = prevName.current !== name;
    const activeChanged = prevActive.current !== active;
    const triggerChanged = prevTrigger.current !== trigger;
    prevName.current = name;
    prevActive.current = active;
    prevTrigger.current = trigger;
    if (!triggerChanged && !activeChanged) return;
    if (nameChanged && canMorph) return;

    const root = hostRef.current;
    if (!root) return;
    const shapes = [...root.querySelectorAll(pathSelector)];
    if (!shapes.length) return;

    const runId = ++runIdRef.current;
    stopAnimations();

    const started = /** @type {any[]} */ ([]);
    shapes.forEach((shape, index) => {
      shape.setAttribute('pathLength', '1');
      shape.style.strokeDasharray = '1.05 1.05';
      shape.style.strokeDashoffset = '1.05';
      try {
        started.push(animate(
          shape,
          { strokeDashoffset: ['1.05', '0'] },
          { duration: 0.26, delay: index * 0.024, ease: /** @type {[number, number, number, number]} */ ([0.2, 0.8, 0.2, 1]) },
        ));
      } catch {
        shape.removeAttribute('pathLength');
        shape.style.removeProperty('stroke-dasharray');
        shape.style.removeProperty('stroke-dashoffset');
      }
    });
    animationsRef.current = started;
    if (started.length) {
      void Promise.allSettled(started.map(item => item.finished)).then(() => {
        if (runIdRef.current !== runId) return;
        animationsRef.current = [];
        clearPathStyles(hostRef.current);
      });
    }
  }, [name, active, trigger, canMorph, reduced, stopAnimations]);

  return <span ref={hostRef} className={['ui-path-glyph', className].filter(Boolean).join(' ')}
    data-path-motion={reduced ? 'reduce' : 'animate'} aria-hidden="true">
    {canMorph ? <MorphGlyph kind={morphKind} name={name} size={size} /> : <Glyph name={name} size={size} />}
  </span>;
}

// This SVG hosts canvas geometry, with no icon path or size variant.
export function AlignmentLayer(/** @type {any} */ { children }) {
  return <svg className="ui-alignment-layer" aria-hidden="true">{children}</svg>;
}

// This SVG hosts board-local link lead geometry, with no icon path or size variant.
export function LinkLeadLayer(/** @type {any} */ { width, height, children }) {
  return <svg className="flow-link-leads" width={width} height={height}
    viewBox={`0 0 ${width} ${height}`} aria-hidden="true">{children}</svg>;
}

// This SVG hosts board-local target arrival border glow geometry, with no icon path or size variant.
export function BoardArrivalLayer(/** @type {any} */ { width, height, linkId, start, end, children }) {
  return <svg className="ui-board-arrival-glow" data-board-arrival-glow={linkId}
    data-arrival-start={`${start.x},${start.y}`} data-arrival-end={`${end.x},${end.y}`}
    width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">{children}</svg>;
}

// This hidden 0x0 SVG hosts the native liquid glass refraction filter defs for the right toolbar hover pilot.
export function LiquidGlassDefs() {
  return <svg className="ui-liquid-glass-defs" aria-hidden="true" focusable="false" width="0" height="0">
    <defs>
      <filter id="miyoo-liquid-glass" x="-8%" y="-8%" width="116%" height="116%" colorInterpolationFilters="sRGB">
        <feTurbulence type="fractalNoise" baseFrequency="0.012 0.018" numOctaves="2" seed="7" result="noise" />
        <feGaussianBlur in="noise" stdDeviation="2.4" result="softNoise" />
        <feDisplacementMap in="SourceGraphic" in2="softNoise" scale="3.2" xChannelSelector="R" yChannelSelector="G" />
      </filter>
    </defs>
  </svg>;
}

function AntigravityBrandArtwork() {
  const uid = useId().replace(/:/g, '');
  const id = (/** @type {any} */ index) => `${uid}-antigravity-${index}`;
  return <>
    <mask height="23" id={id(0)} maskUnits="userSpaceOnUse" width="24" x="0" y="1">
      <path d="M21.751 22.607c1.34 1.005 3.35.335 1.508-1.508C17.73 15.74 18.904 1 12.037 1 5.17 1 6.342 15.74.815 21.1c-2.01 2.009.167 2.511 1.507 1.506 5.192-3.517 4.857-9.714 9.715-9.714 4.857 0 4.522 6.197 9.714 9.715z" fill="#fff" />
    </mask>
    <g mask={`url(#${id(0)})`}>
      <g filter={`url(#${id(1)})`}>
        <path d="M-1.018-3.992c-.408 3.591 2.686 6.89 6.91 7.37 4.225.48 7.98-2.043 8.387-5.633.408-3.59-2.686-6.89-6.91-7.37-4.225-.479-7.98 2.043-8.387 5.633z" fill="#FFE432" />
      </g>
      <g filter={`url(#${id(2)})`}>
        <path d="M15.269 7.747c1.058 4.557 5.691 7.374 10.348 6.293 4.657-1.082 7.575-5.653 6.516-10.21-1.058-4.556-5.691-7.374-10.348-6.292-4.657 1.082-7.575 5.653-6.516 10.21z" fill="#FC413D" />
      </g>
      <g filter={`url(#${id(3)})`}>
        <path d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z" fill="#00B95C" />
      </g>
      <g filter={`url(#${id(4)})`}>
        <path d="M-12.443 10.804c1.338 4.703 7.36 7.11 13.453 5.378 6.092-1.733 9.947-6.95 8.61-11.652C8.282-.173 2.26-2.58-3.833-.848-9.925.884-13.78 6.1-12.443 10.804z" fill="#00B95C" />
      </g>
      <g filter={`url(#${id(5)})`}>
        <path d="M-7.608 14.703c3.352 3.424 9.126 3.208 12.896-.483 3.77-3.69 4.108-9.459.756-12.883C2.69-2.087-3.083-1.871-6.853 1.82c-3.77 3.69-4.108 9.458-.755 12.883z" fill="#00B95C" />
      </g>
      <g filter={`url(#${id(6)})`}>
        <path d="M9.932 27.617c1.04 4.482 5.384 7.303 9.7 6.3 4.316-1.002 6.971-5.448 5.93-9.93-1.04-4.483-5.384-7.304-9.7-6.301-4.316 1.002-6.971 5.448-5.93 9.93z" fill="#3186FF" />
      </g>
      <g filter={`url(#${id(7)})`}>
        <path d="M2.572-8.185C.392-3.329 2.778 2.472 7.9 4.771c5.122 2.3 11.042.227 13.222-4.63 2.18-4.855-.205-10.656-5.327-12.955-5.122-2.3-11.042-.227-13.222 4.63z" fill="#FBBC04" />
      </g>
      <g filter={`url(#${id(8)})`}>
        <path d="M-3.267 38.686c-5.277-2.072 3.742-19.117 5.984-24.83 2.243-5.712 8.34-8.664 13.616-6.592 5.278 2.071 11.533 13.482 9.29 19.195-2.242 5.713-23.613 14.298-28.89 12.227z" fill="#3186FF" />
      </g>
      <g filter={`url(#${id(9)})`}>
        <path d="M28.71 17.471c-1.413 1.649-5.1.808-8.236-1.878-3.135-2.687-4.531-6.201-3.118-7.85 1.412-1.649 5.1-.808 8.235 1.878s4.532 6.2 3.119 7.85z" fill="#749BFF" />
      </g>
      <g filter={`url(#${id(10)})`}>
        <path d="M18.163 9.077c5.81 3.93 12.502 4.19 14.946.577 2.443-3.612-.287-9.727-6.098-13.658-5.81-3.931-12.502-4.19-14.946-.577-2.443 3.612.287 9.727 6.098 13.658z" fill="#FC413D" />
      </g>
      <g filter={`url(#${id(11)})`}>
        <path d="M-.915 2.684c-1.44 3.473-.97 6.967 1.05 7.804 2.02.837 4.824-1.3 6.264-4.772 1.44-3.473.97-6.967-1.05-7.804-2.02-.837-4.824 1.3-6.264 4.772z" fill="#FFEE48" />
      </g>
    </g>
    <defs>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="17.587" id={id(1)} width="19.838" x="-3.288" y="-11.917">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="1.117" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="38.565" id={id(2)} width="38.9" x="4.251" y="-13.493">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="5.4" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="36.517" id={id(3)} width="40.955" x="-21.889" y="-10.592">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="4.591" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="36.517" id={id(4)} width="40.955" x="-21.889" y="-10.592">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="4.591" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="36.595" id={id(5)} width="36.632" x="-19.099" y="-10.278">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="4.591" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="34.087" id={id(6)} width="33.533" x=".981" y="8.758">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="4.363" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="35.276" id={id(7)} width="35.978" x="-6.143" y="-21.659">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="3.954" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="46.523" id={id(8)} width="45.114" x="-11.96" y="-.46">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="3.531" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="24.054" id={id(9)} width="25.094" x="10.485" y=".58">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="3.159" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="30.007" id={id(10)} width="33.508" x="5.833" y="-12.467">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="2.669" />
      </filter>
      <filter colorInterpolationFilters="sRGB" filterUnits="userSpaceOnUse" height="26.151" id={id(11)} width="22.194" x="-8.355" y="-8.876">
        <feFlood floodOpacity="0" result="BackgroundImageFix" />
        <feBlend in="SourceGraphic" in2="BackgroundImageFix" result="shape" />
        <feGaussianBlur result="effect1_foregroundBlur_977_115" stdDeviation="3.303" />
      </filter>
    </defs>
  </>;
}

const brandPaths = /** @type {Record<string, any>} */ ({
  // 来自 @lobehub/icons-static-svg (MIT): claude-color.svg
  claude: () => <path d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" fill="#D97757" fillRule="nonzero" />,
  // 来自 @lobehub/icons-static-svg (MIT): antigravity-color.svg
  antigravity: AntigravityBrandArtwork,
  // 来自 @lobehub/icons-static-svg (MIT): openai.svg
  codex: () => <path d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" fill="currentColor" fillRule="evenodd" />,
  // 来自 @lobehub/icons-static-svg (MIT): cursor.svg
  cursor: () => <path d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z" fill="currentColor" fillRule="evenodd" />,
  // 来自 @lobehub/icons-static-svg (MIT): githubcopilot.svg
  copilot: () => <path d="M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864zm-7.244 4.328c-.284 0-.613.016-.962.05-.123.447-.305.85-.57 1.108-1.05 1.023-2.316 1.18-2.994 1.18-.638 0-1.306-.13-1.851-.464-.516.165-1.012.403-1.044.996a65.882 65.882 0 00-.063 2.884l-.002.48c-.002.563-.005 1.126-.013 1.69.002.326.204.63.51.765 2.482 1.102 4.83 1.657 6.99 1.657 2.156 0 4.504-.555 6.985-1.657a.854.854 0 00.51-.766c.03-1.682.006-3.372-.076-5.053-.031-.596-.528-.83-1.046-.996-.546.333-1.212.464-1.85.464-.677 0-1.942-.157-2.993-1.18-.266-.258-.447-.661-.57-1.108-.32-.032-.64-.049-.96-.05zm-2.525 4.013c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zm5 0c.539 0 .976.426.976.95v1.753c0 .525-.437.95-.976.95a.964.964 0 01-.976-.95v-1.752c0-.525.437-.951.976-.951zM7.635 5.087c-1.05.102-1.935.438-2.385.906-.975 1.037-.765 3.668-.21 4.224.405.394 1.17.657 1.995.657h.09c.649-.013 1.785-.176 2.73-1.11.435-.41.705-1.433.675-2.47-.03-.834-.27-1.52-.63-1.813-.39-.336-1.275-.482-2.265-.394zm6.465.394c-.36.292-.6.98-.63 1.813-.03 1.037.24 2.06.675 2.47.968.957 2.136 1.104 2.776 1.11h.044c.825 0 1.59-.263 1.995-.657.555-.556.765-3.187-.21-4.224-.45-.468-1.335-.804-2.385-.906-.99-.088-1.875.058-2.265.394zM12 7.615c-.24 0-.525.015-.84.044.03.16.045.336.06.526l-.001.159a2.94 2.94 0 01-.014.25c.225-.022.425-.027.612-.028h.366c.187 0 .387.006.612.028-.015-.146-.015-.277-.015-.409.015-.19.03-.365.06-.526a9.29 9.29 0 00-.84-.044z" fill="currentColor" fillRule="evenodd" />,
  // xAI Grok 单色轨道斜杠标志（适配浅/深双主题）
  grok: () => <>
    <path d="M9.27 15.29L17.24 9.41c.39-.29.95-.08 1.06.39.98 4.2-.84 8.53-4.63 10.22-3.44 1.53-7.43.54-9.73-2.19l2.44-1.8c1.55 1.54 3.92 2.06 6.08 1.1 2.06-.92 3.24-3.03 3.04-5.22l-4.53 3.34-1.7.04z" fill="currentColor" />
    <path d="M8.56 13.73C7.92 11.79 8.71 9.57 10.58 8.56c1.66-.9 3.68-.61 5 .6l2.45-1.8C15.53 4.86 11.61 4.2 8.27 6.01 5.01 7.77 3.45 11.53 4.44 15.1l.43 1.24 3.69-2.61z" fill="currentColor" />
    <path d="M21.48 3.23a.9.9 0 00-1.26-.15L2.52 16.43a.9.9 0 00-.15 1.26.9.9 0 001.26.15L21.33 4.49a.9.9 0 00.15-1.26z" fill="currentColor" />
  </>,
  // Pi Coding Agent 单色 π 标志（适配浅/深双主题）
  pi: () => <path d="M4.25 6.5C4.25 5.67 4.92 5 5.75 5h12.5a1.25 1.25 0 110 2.5H16.5v8.2c0 1.06.42 1.55 1.18 1.55.34 0 .64-.08.92-.22a1.1 1.1 0 111.02 1.95c-.62.33-1.35.52-2.18.52-2.06 0-3.44-1.32-3.44-3.72V7.5H10v7.9c0 1.46-.45 2.75-1.36 3.74a1.2 1.2 0 11-1.78-1.62c.44-.48.64-1.15.64-2.12V7.5H5.75A1.5 1.5 0 014.25 6.5z" fill="currentColor" />,
});

export function AgentBrandGlyph(/** @type {any} */ { brand, size = 13 }) {
  const Artwork = brandPaths[brand];
  return Artwork ? <svg className="agent-brand-svg" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true"><Artwork /></svg> : null;
}
const platformPaths = /** @type {Record<string, string>} */ ({
  ios: 'M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z',
  android: 'M17.523 15.341a.999.999 0 11-.001-1.998.999.999 0 01.001 1.998m-11.046 0a.999.999 0 11-.001-1.998.999.999 0 01.001 1.998m11.405-6.02l1.997-3.46a.416.416 0 00-.152-.567.416.416 0 00-.568.152l-2.022 3.503C15.59 8.244 13.853 7.85 12 7.85s-3.59.394-5.137 1.099L4.841 5.446a.416.416 0 00-.568-.152.416.416 0 00-.152.567l1.997 3.46C2.688 11.186.343 14.658 0 18.761h24c-.343-4.103-2.688-7.575-6.118-9.44',
});
export function PlatformGlyph(/** @type {any} */ { platform, size = 13, className }) {
  const d = platformPaths[platform];
  return d
    ? <svg className={['platform-glyph-svg', className].filter(Boolean).join(' ')} width={size} height={size} viewBox="0 0 24 24" fill="currentColor" data-platform-glyph={platform} aria-hidden="true"><path d={d} /></svg>
    : <Glyph name="Smartphone" size={size} className={className} />;
}
/** @type {Record<string, string>} */
const BRAND_AVATAR_DATA_URLS = { claude: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="12" fill="linen"/><path transform="translate(4 4) scale(0.667)" d="M4.709 15.955l4.72-2.647.08-.23-.08-.128H9.2l-.79-.048-2.698-.073-2.339-.097-2.266-.122-.571-.121L0 11.784l.055-.352.48-.321.686.06 1.52.103 2.278.158 1.652.097 2.449.255h.389l.055-.157-.134-.098-.103-.097-2.358-1.596-2.552-1.688-1.336-.972-.724-.491-.364-.462-.158-1.008.656-.722.881.06.225.061.893.686 1.908 1.476 2.491 1.833.365.304.145-.103.019-.073-.164-.274-1.355-2.446-1.446-2.49-.644-1.032-.17-.619a2.97 2.97 0 01-.104-.729L6.283.134 6.696 0l.996.134.42.364.62 1.414 1.002 2.229 1.555 3.03.456.898.243.832.091.255h.158V9.01l.128-1.706.237-2.095.23-2.695.08-.76.376-.91.747-.492.584.28.48.685-.067.444-.286 1.851-.559 2.903-.364 1.942h.212l.243-.242.985-1.306 1.652-2.064.73-.82.85-.904.547-.431h1.033l.76 1.129-.34 1.166-1.064 1.347-.881 1.142-1.264 1.7-.79 1.36.073.11.188-.02 2.856-.606 1.543-.28 1.841-.315.833.388.091.395-.328.807-1.969.486-2.309.462-3.439.813-.042.03.049.061 1.549.146.662.036h1.622l3.02.225.79.522.474.638-.079.485-1.215.62-1.64-.389-3.829-.91-1.312-.329h-.182v.11l1.093 1.068 2.006 1.81 2.509 2.33.127.578-.322.455-.34-.049-2.205-1.657-.851-.747-1.926-1.62h-.128v.17l.444.649 2.345 3.521.122 1.08-.17.353-.608.213-.668-.122-1.374-1.925-1.415-2.167-1.143-1.943-.14.08-.674 7.254-.316.37-.729.28-.607-.461-.322-.747.322-1.476.389-1.924.315-1.53.286-1.9.17-.632-.012-.042-.14.018-1.434 1.967-2.18 2.945-1.726 1.845-.414.164-.717-.37.067-.662.401-.589 2.388-3.036 1.44-1.882.93-1.086-.006-.158h-.055L4.132 18.56l-1.13.146-.487-.456.061-.746.231-.243 1.908-1.312-.006.006z" fill="chocolate"/></svg>')}`, codex: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="12" fill="whitesmoke"/><path transform="translate(4 4) scale(0.667)" d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z" fill="darkslategray"/></svg>')}`, cursor: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="12" fill="whitesmoke"/><path transform="translate(4 4) scale(0.667)" d="M22.106 5.68L12.5.135a.998.998 0 00-.998 0L1.893 5.68a.84.84 0 00-.419.726v11.186c0 .3.16.577.42.727l9.607 5.547a.999.999 0 00.998 0l9.608-5.547a.84.84 0 00.42-.727V6.407a.84.84 0 00-.42-.726zm-.603 1.176L12.228 22.92c-.063.108-.228.064-.228-.061V12.34a.59.59 0 00-.295-.51l-9.11-5.26c-.107-.062-.063-.228.062-.228h18.55c.264 0 .428.286.296.514z" fill="darkslategray"/></svg>')}`, copilot: `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><rect width="24" height="24" rx="12" fill="whitesmoke"/><path transform="translate(4 4) scale(0.667)" d="M19.245 5.364c1.322 1.36 1.877 3.216 2.11 5.817.622 0 1.2.135 1.592.654l.73.964c.21.278.323.61.323.955v2.62c0 .339-.173.669-.453.868C20.239 19.602 16.157 21.5 12 21.5c-4.6 0-9.205-2.583-11.547-4.258-.28-.2-.452-.53-.453-.868v-2.62c0-.345.113-.679.321-.956l.73-.963c.392-.517.974-.654 1.593-.654l.029-.297c.25-2.446.81-4.213 2.082-5.52 2.461-2.54 5.71-2.851 7.146-2.864h.198c1.436.013 4.685.323 7.146 2.864z" fill="darkslategray"/></svg>')}` };
/** @param {string | null | undefined} brand */ export const getBrandAvatarDataUrl = brand => (brand && BRAND_AVATAR_DATA_URLS[brand]) || '';

export function AgentPlaceholderGlyph(/** @type {any} */ { size = 22, className }) {
  return <svg className={className ? `agent-placeholder-svg ${className}` : 'agent-placeholder-svg'}
    width={size} height={size} viewBox="0 0 22 22" fill="none" aria-hidden="true">
    <circle cx="11" cy="11" r="9.25" stroke="currentColor" strokeWidth="1.25"
      strokeDasharray="3 3" strokeLinecap="round" />
  </svg>;
}

/**
 * Pure frontend vector SVG cover illustrating staggered device boards and canvas grid.
 * Automatically adapts to light/dark themes via CSS design tokens.
 */
export function ProjectBoardCover(/** @type {any} */ { boardCount = 0, loaded = false }) {
  const patternId = useId();
  const layout = buildBoardCoverLayout(boardCount, loaded);
  const accentColor = layout.loaded ? 'var(--colors-success)' : 'var(--colors-border-strong)';

  return (
    <div className="project-card-cover" data-loaded={layout.loaded || undefined} aria-hidden="true">
      <svg
        className="project-card-cover-svg"
        viewBox="0 0 320 180"
        width="100%"
        height="100%"
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
      >
        <defs>
          <pattern id={patternId} width="16" height="16" patternUnits="userSpaceOnUse">
            <circle cx="2" cy="2" r="1" fill="var(--colors-border-strong)" opacity="0.45" />
          </pattern>
        </defs>

        <rect width="320" height="180" fill="var(--colors-canvas)" />
        <rect width="320" height="180" fill={`url(#${patternId})`} />

        {layout.connectors.map(connector => (
          <path
            key={connector.id}
            d={connector.d}
            stroke={layout.loaded ? 'var(--colors-inspect)' : 'var(--colors-border-strong)'}
            strokeWidth="1.5"
            strokeDasharray="3 3"
            strokeLinecap="round"
            opacity={layout.loaded ? 0.65 : 0.75}
          />
        ))}

        {layout.frames.map(frame => (
          <g key={frame.id} data-cover-frame={frame.kind}>
            <rect
              x={frame.x}
              y={frame.y}
              width={frame.w}
              height={frame.h}
              rx={frame.rx}
              fill="var(--colors-surface)"
              stroke="var(--colors-border-strong)"
              strokeWidth="1.25"
              strokeDasharray={frame.dashed ? '4 4' : undefined}
            />
            {frame.kind === 'placeholder' ? (
              <>
                <line
                  x1={frame.x + frame.w / 2 - 10}
                  y1={frame.y + frame.h / 2}
                  x2={frame.x + frame.w / 2 + 10}
                  y2={frame.y + frame.h / 2}
                  stroke="var(--colors-text-tertiary)"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  opacity="0.5"
                />
                <line
                  x1={frame.x + frame.w / 2}
                  y1={frame.y + frame.h / 2 - 10}
                  x2={frame.x + frame.w / 2}
                  y2={frame.y + frame.h / 2 + 10}
                  stroke="var(--colors-text-tertiary)"
                  strokeWidth="1.5"
                  strokeLinecap="round"
                  opacity="0.5"
                />
              </>
            ) : frame.kind === 'mobile' ? (
              <>
                <rect
                  x={frame.x + frame.w / 2 - 10}
                  y={frame.y + 6}
                  width="20"
                  height="3"
                  rx="1.5"
                  fill="var(--colors-border-strong)"
                />
                <rect
                  x={frame.x + 10}
                  y={frame.y + 18}
                  width={frame.w - 20}
                  height="22"
                  rx="4"
                  fill="var(--fill-hover)"
                />
                <rect
                  x={frame.x + 10}
                  y={frame.y + 46}
                  width={frame.w - 26}
                  height="6"
                  rx="3"
                  fill="var(--colors-border)"
                />
                <rect
                  x={frame.x + 10}
                  y={frame.y + 58}
                  width={frame.w - 34}
                  height="6"
                  rx="3"
                  fill="var(--colors-border)"
                />
              </>
            ) : (
              <>
                <line
                  x1={frame.x}
                  y1={frame.y + 18}
                  x2={frame.x + frame.w}
                  y2={frame.y + 18}
                  stroke="var(--colors-border)"
                  strokeWidth="1"
                />
                <circle cx={frame.x + 10} cy={frame.y + 9} r="2.2" fill={accentColor} />
                <circle cx={frame.x + 18} cy={frame.y + 9} r="2.2" fill="var(--colors-border-strong)" />
                <circle cx={frame.x + 26} cy={frame.y + 9} r="2.2" fill="var(--colors-border-strong)" />
                <rect
                  x={frame.x + 12}
                  y={frame.y + 28}
                  width={frame.w - 24}
                  height={Math.max(18, Math.round(frame.h * 0.28))}
                  rx="4"
                  fill="var(--fill-hover)"
                />
                <rect
                  x={frame.x + 12}
                  y={frame.y + 28 + Math.max(18, Math.round(frame.h * 0.28)) + 8}
                  width={Math.round((frame.w - 24) * 0.62)}
                  height="6"
                  rx="3"
                  fill="var(--colors-border)"
                />
                <rect
                  x={frame.x + 12}
                  y={frame.y + 28 + Math.max(18, Math.round(frame.h * 0.28)) + 19}
                  width={Math.round((frame.w - 24) * 0.42)}
                  height="6"
                  rx="3"
                  fill="var(--colors-border)"
                />
              </>
            )}
          </g>
        ))}
      </svg>
    </div>
  );
}

/** 14×14 纤细渐隐弧 Spinner SVG 原语（底轨圆 + 270° 线性渐变渐隐弧，供 SceneWorkingRing 复用）。 */
export function SceneWorkingArcSvg(/** @type {any} */ { size = 14 }) {
  const gradientId = useId();
  return (
    <svg
      className="scene-working-ring-svg"
      width={size}
      height={size}
      viewBox="0 0 14 14"
      fill="none"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id={gradientId} x1="0%" y1="100%" x2="100%" y2="0%">
          <stop offset="0%" stopColor="var(--scene-ring-color, var(--colors-inspect))" stopOpacity="0" />
          <stop offset="55%" stopColor="var(--scene-ring-color, var(--colors-inspect))" stopOpacity="0.45" />
          <stop offset="100%" stopColor="var(--scene-ring-color, var(--colors-inspect))" stopOpacity="1" />
        </linearGradient>
      </defs>
      <circle
        className="scene-working-ring-track"
        cx="7"
        cy="7"
        r="5.5"
        stroke="var(--edge-weak)"
        strokeWidth="1.5"
        fill="none"
      />
      <path
        className="scene-working-ring-arc"
        d="M 7 12.5 A 5.5 5.5 0 1 1 12.5 7"
        stroke={`url(#${gradientId})`}
        strokeWidth="1.5"
        strokeLinecap="round"
        fill="none"
      />
    </svg>
  );
}
