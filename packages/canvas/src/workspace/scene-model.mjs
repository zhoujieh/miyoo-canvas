import { deviceGeometry } from '../board/devices.mjs';
import {
  computeSectionFrame,
  isSectionGroup,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_WIDTH,
} from '../canvas/section-model.mjs';
import { findFlowPlacement } from '../flow/flow-layout.mjs';

export const overviewId = ':overview';
const ungroupedId = ':ungrouped';
const gap = 188;

export function createSceneModel(canvas, layout, devices) {
  const children = new Map();
  const boards = new Map();
  const pages = new Map();
  const sections = new Map();
  const graph = new Map();
  const groupOf = new Map();
  const positions = layout?.nodes ?? {};
  const titleOf = item => item.title ?? item.id;
  for (const [type, nodes] of [['group', canvas.groups], ['page', canvas.pages], ['board', canvas.scenes]]) {
    for (const item of nodes ?? []) {
      const siblings = children.get(item.parent) ?? [];
      siblings.push({ ...item, type, title: titleOf(item) });
      children.set(item.parent, siblings);
    }
  }

  function arrange(items, kind = 'flow', root = false, stack = false) {
    const vertical = root || kind === 'state' || stack;
    const spacing = root || vertical ? 400 : gap;
    const measured = items.map(item => {
      const placed = Object.hasOwn(positions, item.id) ? positions[item.id] : undefined;
      if (item.type === 'board') {
        const device = deviceGeometry(item, placed, canvas.defaults, devices);
        return { ...item, placed, device, w: device.w, h: device.h, theme: (item.theme ?? canvas.defaults?.theme) === 'dark' ? 'dark' : 'light' };
      }
      // 同排且固定位置的页面各自占一列，缺省子板向下排，避免侵占下一页。
      const hasPageToRight = item.type === 'page' && placed && items.some(sibling =>
        sibling.type === 'page' && Object.hasOwn(positions, sibling.id) &&
        positions[sibling.id].y === placed.y && positions[sibling.id].x > placed.x);
      const next = arrange(children.get(item.id) ?? [], item.kind ?? kind, false, hasPageToRight);
      const fallbackW = isSectionGroup(item) && !next.items.length ? SECTION_DEFAULT_WIDTH : next.w;
      const fallbackH = isSectionGroup(item) && !next.items.length ? SECTION_DEFAULT_HEIGHT : next.h;
      return { ...item, placed, children: next.items, w: placed?.w ?? fallbackW, h: placed?.h ?? fallbackH };
    });
    let cursor = 0, w = 0, h = 0;
    const placedItems = measured.filter(item => item.placed).toSorted((left, right) =>
      vertical ? left.placed.y - right.placed.y : left.placed.x - right.placed.x);
    const placedRects = placedItems.map(item => ({
      id: item.id, x: item.placed.x, y: item.placed.y, w: item.w, h: item.h,
    }));
    for (const item of measured) {
      if (item.placed) {
        item.x = item.placed.x;
        item.y = item.placed.y;
      } else if (!root && !vertical && item.type === 'board') {
        const pos = findFlowPlacement({
          boardId: item.id,
          w: item.w,
          h: item.h,
          siblings: placedRects,
          links: canvas.links,
        });
        item.x = pos.x;
        item.y = pos.y;
        placedRects.push({ id: item.id, x: item.x, y: item.y, w: item.w, h: item.h });
      } else {
        // 缺省位置按数组顺序，并避开同一容器内已手工指定的位置。
        for (const existing of placedItems) {
          const start = vertical ? existing.placed.y : existing.placed.x;
          const end = start + (vertical ? existing.h : existing.w);
          if (cursor < end + spacing && cursor + (vertical ? item.h : item.w) + spacing > start) cursor = end + spacing;
        }
        item.x = vertical ? 0 : cursor;
        item.y = vertical ? cursor : 0;
        cursor += (vertical ? item.h : item.w) + spacing;
        if (!root && !vertical) placedRects.push({ id: item.id, x: item.x, y: item.y, w: item.w, h: item.h });
      }
      w = Math.max(w, item.x + item.w);
      h = Math.max(h, item.y + item.h);
    }
    return { items: measured, w, h };
  }

  function flatten(items, x, y, group, hiddenInOverview = false) {
    const entries = [];
    for (const item of items) {
      const world = { ...item, x: x + item.x, y: y + item.y, hiddenInOverview };
      entries.push(world);
      groupOf.set(item.id, group);
      if (item.type === 'board') boards.set(item.id, world);
      else {
        if (item.type === 'page') pages.set(item.id, world);
        entries.push(...flatten(item.children, world.x, world.y, group, hiddenInOverview || Boolean(item.placed?.collapsed)));
      }
    }
    return entries;
  }

  const root = children.get(undefined) ?? [];
  const other = root.filter(item => item.type !== 'group');
  const groups = root.filter(item => item.type === 'group');
  if (other.length) {
    children.set(ungroupedId, other);
    groups.push({ id: ungroupedId, type: 'group', title: '未分组' });
  }
  const topLevel = arrange(groups, 'flow', true).items;
  for (const group of topLevel) {
    const members = flatten(group.children, group.x, group.y, group.id);
    if (isSectionGroup(group)) {
      const groupBoards = members.filter(item => item.type === 'board');
      group.frame = computeSectionFrame(group, groupBoards, group.placed);
      const sectionNode = { ...group, hiddenInOverview: false };
      sections.set(group.id, sectionNode);
      graph.set(group.id, [sectionNode, ...members]);
    } else {
      graph.set(group.id, members);
    }
    groupOf.set(group.id, group.id);
  }
  const elements = new Map();
  for (const element of canvas.elements ?? []) {
    const placed = Object.hasOwn(positions, element.id) ? positions[element.id] : undefined;
    const defaultW = element.kind === 'image' ? (element.naturalWidth ?? 320) : 200;
    const defaultH = element.kind === 'image' ? (element.naturalHeight ?? 240) : 36;
    const fixedWidth = element.kind === 'text' ? Number.isFinite(placed?.w) : true;
    elements.set(element.id, {
      ...element,
      type: 'element',
      placed,
      fixedWidth,
      x: placed?.x ?? 0,
      y: placed?.y ?? 0,
      w: placed?.w ?? defaultW,
      h: placed?.h ?? defaultH,
    });
  }
  const overview = topLevel.flatMap(group => [
    { ...group, hiddenInOverview: false },
    ...(group.placed?.collapsed ? [] : graph.get(group.id).filter(item => item.id !== group.id && !item.hiddenInOverview)),
  ]);
  graph.set(overviewId, overview);
  const navItem = group => ({ id: group.id, title: group.title, group: group.kind, navIcon: group.navIcon });
  const navigation = [
    { id: 'flow', title: '用户使用场景', items: topLevel.filter(group => group.kind === 'flow').map(navItem) },
    { id: 'state', title: '交互状态展示', items: topLevel.filter(group => group.kind === 'state').map(navItem) },
    { id: 'free', title: '场景分组', items: topLevel.filter(group => group.kind !== 'flow' && group.kind !== 'state').map(navItem) },
  ];

  return {
    navigation, boards, pages, sections, elements,
    groupOf: id => groupOf.get(id),
    initialGroup: groupOf.get(layout?.view?.focus) ?? topLevel[0]?.id ?? overviewId,
    scene(id) {
      const items = graph.get(id) ?? [];
      const boards = items.filter(item => item.type === 'board');
      const ids = new Set(boards.map(item => item.id));
      // 自由元素在 layout.nodes 中一律保存世界坐标；scene 仅决定在哪个分组视图显示，
      // 未指定 scene 的全局元素会在总览及每个分组视图中以同一世界坐标出现。
      const sceneElements = [...elements.values()].filter(element =>
        id === overviewId || !element.scene || element.scene === id);
      return {
        id, boards, captions: items.filter(item => item.type !== 'board'),
        elements: sceneElements,
        edges: (canvas.links ?? []).filter(link => ids.has(link.from) && ids.has(link.to)),
      };
    },
  };
}
