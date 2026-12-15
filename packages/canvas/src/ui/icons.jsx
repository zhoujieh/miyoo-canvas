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

const brandPaths = {
  // Claude starburst spark
  claude: <g fill="currentColor">
    <path d="M12 2.2c.55 0 1 .45 1 1v4.1l2.9-2.9a1 1 0 1 1 1.4 1.4L14.4 8.7h4.1a1 1 0 1 1 0 2h-4.1l2.9 2.9a1 1 0 1 1-1.4 1.4L13 12.1v4.1a1 1 0 1 1-2 0v-4.1l-2.9 2.9a1 1 0 1 1-1.4-1.4l2.9-2.9H5.5a1 1 0 1 1 0-2h4.1L6.7 5.8a1 1 0 1 1 1.4-1.4L11 7.3V3.2c0-.55.45-1 1-1Z" transform="translate(0 2.3)" />
  </g>,
  // Antigravity orbital delta mark
  antigravity: <g fill="currentColor">
    <path d="M12 3.2 4.3 20.2h2.7l1.8-4.2h6.4l1.8 4.2h2.7L12 3.2Zm0 5.3 2.2 5.3H9.8L12 8.5Z" />
    <path d="M5.2 14.8c2.1-1.9 4.5-2.8 6.8-2.8 2.4 0 4.7.9 6.8 2.8-.6.6-1.3.9-2.1.6-1.5-.7-3.1-1.1-4.7-1.1s-3.2.4-4.7 1.1c-.8.3-1.5 0-2.1-.6Z" opacity="0.88" />
  </g>,
  // Codex / OpenAI geometric blossom
  codex: <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
    <circle cx="12" cy="12" r="3.1" />
    <path d="M12 3.5a3.5 3.5 0 0 1 3.5 3.5v2M19.4 7.75a3.5 3.5 0 0 1-1.28 4.78l-1.73 1M19.4 16.25a3.5 3.5 0 0 1-4.78 1.28l-1.73-1M12 20.5a3.5 3.5 0 0 1-3.5-3.5v-2M4.6 16.25a3.5 3.5 0 0 1 1.28-4.78l1.73-1M4.6 7.75a3.5 3.5 0 0 1 4.78-1.28l1.73 1" />
  </g>,
  // Cursor prism pointer
  cursor: <g fill="currentColor">
    <path d="M6.2 3.4 18.9 10.6c.7.4.6 1.4-.1 1.7l-5.3 2.1-2.1 5.3c-.3.7-1.3.8-1.7.1L5.1 4.9c-.4-.7.4-1.6 1.1-1.5Z" />
  </g>,
  // Copilot rounded visor
  copilot: <g fill="currentColor">
    <path d="M7.5 7A4.5 4.5 0 0 0 3 11.5v2A3.5 3.5 0 0 0 6.5 17h11a3.5 3.5 0 0 0 3.5-3.5v-2A4.5 4.5 0 0 0 16.5 7h-9Zm1.8 4a1.4 1.4 0 1 1 0 2.8 1.4 1.4 0 0 1 0-2.8Zm5.4 0a1.4 1.4 0 1 1 0 2.8 1.4 1.4 0 0 1 0-2.8Z" />
  </g>,
};

export function AgentBrandGlyph({ brand, size = 13 }) {
  const artwork = brandPaths[brand];
  if (!artwork) return null;
  return <svg className="agent-brand-svg" width={size} height={size} viewBox="0 0 24 24" aria-hidden="true">
    {artwork}
  </svg>;
}
