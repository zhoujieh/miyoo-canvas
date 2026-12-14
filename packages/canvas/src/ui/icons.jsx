import React, { useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react';
import { Icon } from '@astryxdesign/core/Icon';
import { neutralTheme } from '@astryxdesign/theme-neutral/built';
import {
  Activity, AlignCenter, AlignJustify, AlignLeft, AlignRight, ArrowDownUp, ArrowLeft, ArrowLeftRight, ArrowRight,
  BetweenHorizontalStart, Bold, ChevronDown as StepperChevron, CircleHelp, ClipboardCheck, Code, Crosshair,
  Eraser, Eye, FileText, Film, Focus, Folder, FolderOpen, Globe, Hand, ImagePlus, Layers, LayoutGrid, Link, Link2, List,
  LockKeyhole, MessageSquare, MessageSquarePlus, MessagesSquare, Minus, Monitor, Moon, MousePointer2, Navigation,
  PaintBucket, PaintbrushVertical, Palette, PanelLeft, PanelLeftClose, PanelLeftOpen, PanelRight, Paperclip, Pencil, PictureInPicture2, Pin, PinOff, Plus,
  Redo2, RefreshCw, RotateCcw, Scan, SeparatorHorizontal, SeparatorVertical, Share, ShoppingBag, SquareDashed,
  SquareSquare, Sun, Tags, Trash2, Type, Undo2, User, Users, Workflow,
} from 'lucide-react';
import {
  Check, ChevronDown, ChevronRight, Copy, Eye as EyeData, EyeOff, Menu, Moon as MoonData,
  Pin as PinData, PinOff as PinOffData, Sun as SunData, X,
} from 'lucide';
import { MorphIcon } from 'morphicons/react';
import './icons.css';

export const icons = Object.freeze({
  Activity, AlignCenter, AlignJustify, AlignLeft, AlignRight, ArrowDownUp, ArrowLeft,
  ArrowLeftRight, ArrowRight, ArrowUp: 'arrowUp', BetweenHorizontalStart, Bold, Check: 'check',
  ChevronDown: 'chevronDown', ChevronRight: 'chevronRight', CircleHelp, ClipboardCheck, Clock: 'clock', Code,
  Copy: 'copy', Crosshair, Ellipsis: 'moreHorizontal', Eraser, ExternalLink: 'externalLink', Eye,
  EyeOff: 'eyeSlash', FileText, Film, Focus, Folder, FolderOpen, Globe, Hand, ImagePlus, Layers, LayoutGrid, Link, Link2, List,
  LockKeyhole, Menu: 'menu', MessageSquare, MessageSquarePlus, MessagesSquare, Minus, Monitor, Moon,
  MousePointer2, Navigation, PaintbrushVertical, PaintBucket, Palette, PanelLeft, PanelLeftClose, PanelLeftOpen, PanelRight, Paperclip, PictureInPicture2,
  Pencil, Pin, PinOff, Plus, Redo2, RefreshCw, RotateCcw, Scan, Search: 'search',
  SeparatorHorizontal, SeparatorVertical, Share, ShoppingBag, Square: 'stop', SquareDashed, SquareSquare, Sun,
  Tags, Trash2, Type, Undo2, User, Users, Workflow, X: 'close',
});

export const iconTheme = {
  ...neutralTheme,
  icons: { ...neutralTheme.icons, 'numberInput:stepperDown': <StepperChevron size="1em" aria-hidden="true" /> },
};

const morphIcons = {
  Check, ChevronDown, ChevronRight, Copy, Eye: EyeData, EyeOff, Menu, Moon: MoonData,
  Pin: PinData, PinOff: PinOffData, Sun: SunData, X,
};

export function Glyph({ name, size = 16, className, ref }) {
  return <Icon icon={icons[name]} size={size === 20 ? 'md' : 'sm'} color="inherit" ref={ref}
    className={className} data-glyph={name} data-glyph-size={size} />;
}

const motionQuery = '(prefers-reduced-motion: reduce)';
function subscribeMotion(listener) {
  const media = matchMedia(motionQuery);
  media.addEventListener('change', listener);
  return () => media.removeEventListener('change', listener);
}

function AnimatedGlyph({ name, size }) {
  const target = morphIcons[name];
  const initial = useRef(target);
  const previous = useRef(target);
  const morph = useRef(null);
  const [animating, setAnimating] = useState(false);

  useLayoutEffect(() => {
    if (previous.current === target) return;
    previous.current = target;
    morph.current.morphTo(target);
    setAnimating(true);
    const timer = setTimeout(() => {
      morph.current.set(target);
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

export function MorphGlyph({ name, kind, size = 16 }) {
  const reduced = useSyncExternalStore(subscribeMotion, () => matchMedia(motionQuery).matches, () => true);
  return <span className="ui-morph-glyph" data-morph={kind} data-motion={reduced ? 'reduce' : 'animate'}
    aria-hidden="true">
    {reduced ? <Glyph name={name} size={size} /> : <AnimatedGlyph name={name} size={size} />}
  </span>;
}

// This SVG hosts canvas geometry, with no icon path or size variant.
export function AlignmentLayer({ children }) {
  return <svg className="ui-alignment-layer" aria-hidden="true">{children}</svg>;
}

// This SVG hosts board-local link lead geometry, with no icon path or size variant.
export function LinkLeadLayer({ width, height, children }) {
  return <svg className="flow-link-leads" width={width} height={height}
    viewBox={`0 0 ${width} ${height}`} aria-hidden="true">{children}</svg>;
}
