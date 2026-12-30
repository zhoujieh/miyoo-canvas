export const iconNames = Object.freeze([
  'Activity', 'AlignCenter', 'AlignCenterHorizontal', 'AlignCenterVertical',
  'AlignEndHorizontal', 'AlignEndVertical', 'AlignHorizontalSpaceBetween',
  'AlignJustify', 'AlignLeft', 'AlignRight', 'AlignStartHorizontal',
  'AlignStartVertical', 'AlignVerticalSpaceBetween', 'ArrowDown', 'ArrowDownUp', 'ArrowLeft',
  'ArrowLeftRight', 'ArrowRight', 'ArrowUp', 'BarChart3', 'Bell', 'BetweenHorizontalStart', 'Bold', 'Bookmark', 'BookOpen', 'Briefcase', 'Calendar', 'Camera', 'Check',
  'ChevronDown', 'ChevronRight', 'ChevronsLeft', 'ChevronsRight', 'CircleHelp', 'ClipboardCheck', 'Clock', 'Cloud', 'Code', 'Compass', 'Component', 'Cpu', 'CreditCard',
  'Copy', 'Crosshair', 'Database', 'Download', 'Ellipsis', 'Eraser', 'ExternalLink', 'Eye',
  'EyeOff', 'FileText', 'Film', 'Flag', 'Focus', 'Folder', 'FolderOpen', 'Gift', 'Globe', 'Hand', 'Heart', 'Home', 'ImagePlus', 'Info', 'Layers', 'LayoutGrid', 'Link', 'Link2', 'List', 'ListTodo',
  'LockKeyhole', 'Mail', 'MapPin', 'Maximize2', 'Menu', 'MessageSquare', 'MessageSquarePlus', 'MessagesSquare', 'Minimize2', 'Minus', 'Monitor', 'MonitorSmartphone', 'Moon',
  'MousePointer2', 'Music', 'Navigation', 'Package', 'PaintbrushVertical', 'PaintBucket', 'Palette', 'PanelLeft', 'PanelLeftClose', 'PanelLeftOpen', 'PanelRight', 'Paperclip', 'Phone', 'PictureInPicture2',
  'Pencil', 'Pin', 'PinOff', 'Plug', 'Plus', 'RectangleHorizontal', 'RectangleVertical', 'Redo2', 'RefreshCw', 'Rocket', 'RotateCcw', 'Scan', 'Search', 'SendHorizontal',
  'SeparatorHorizontal', 'SeparatorVertical', 'Settings', 'Share', 'Shield', 'ShoppingBag', 'ShoppingCart', 'SlidersHorizontal', 'Smartphone', 'Sparkles', 'Square', 'SquareDashed', 'SquareSquare', 'Star', 'Store', 'Sun',
  'Tablet', 'Tags', 'Terminal', 'Ticket', 'Trash2', 'Tv', 'Type', 'Undo2', 'Upload', 'User', 'Users', 'Video', 'Wallet', 'Wifi', 'Workflow', 'X', 'Zap',
]);

export const defaultTabIcon = 'LayoutGrid';
export const iconNameSet = new Set(iconNames);
/** @param {unknown} name */
export const resolveTabIcon = name => (typeof name === 'string' && iconNameSet.has(name) ? name : defaultTabIcon);
