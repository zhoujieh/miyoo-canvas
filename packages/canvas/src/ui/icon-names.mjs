export const iconNames = Object.freeze([
  'Activity', 'AlignCenter', 'AlignCenterHorizontal', 'AlignCenterVertical',
  'AlignEndHorizontal', 'AlignEndVertical', 'AlignHorizontalSpaceBetween',
  'AlignJustify', 'AlignLeft', 'AlignRight', 'AlignStartHorizontal',
  'AlignStartVertical', 'AlignVerticalSpaceBetween', 'ArrowDownUp', 'ArrowLeft',
  'ArrowLeftRight', 'ArrowRight', 'ArrowUp', 'BetweenHorizontalStart', 'Bold', 'Check',
  'ChevronDown', 'ChevronRight', 'CircleHelp', 'ClipboardCheck', 'Clock', 'Code',
  'Copy', 'Crosshair', 'Ellipsis', 'Eraser', 'ExternalLink', 'Eye',
  'EyeOff', 'FileText', 'Film', 'Focus', 'Folder', 'FolderOpen', 'Globe', 'Hand', 'ImagePlus', 'Info', 'Layers', 'LayoutGrid', 'Link', 'Link2', 'List',
  'LockKeyhole', 'Menu', 'MessageSquare', 'MessageSquarePlus', 'MessagesSquare', 'Minus', 'Monitor', 'Moon',
  'MousePointer2', 'Navigation', 'PaintbrushVertical', 'PaintBucket', 'Palette', 'PanelLeft', 'PanelLeftClose', 'PanelLeftOpen', 'PanelRight', 'Paperclip', 'PictureInPicture2',
  'Pencil', 'Pin', 'PinOff', 'Plus', 'RectangleHorizontal', 'RectangleVertical', 'Redo2', 'RefreshCw', 'RotateCcw', 'Scan', 'Search', 'SendHorizontal',
  'SeparatorHorizontal', 'SeparatorVertical', 'Share', 'ShoppingBag', 'Sparkles', 'Square', 'SquareDashed', 'SquareSquare', 'Sun',
  'Tags', 'Trash2', 'Type', 'Undo2', 'User', 'Users', 'Workflow', 'X',
]);

export const defaultTabIcon = 'LayoutGrid';
export const iconNameSet = new Set(iconNames);
export const resolveTabIcon = name => (typeof name === 'string' && iconNameSet.has(name) ? name : defaultTabIcon);
