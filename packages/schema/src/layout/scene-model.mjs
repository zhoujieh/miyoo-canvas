/**
 * 前后端共享画布场景图模型、父容器局部坐标换算与容器化自动落位入口。
 */

import {
  BOARD_HEADING_HEIGHT,
  DEFAULT_FLOW_GAP,
  DEFAULT_MAX_BOARDS_PER_ROW,
  OVERVIEW_ID,
  SECTION_DEFAULT_HEIGHT,
  SECTION_DEFAULT_WIDTH,
  SECTION_GAP,
  STANDARD_COL_GAP,
  STANDARD_ROW_GAP,
  UNGROUPED_ID,
} from './constants.mjs';
import { deviceGeometry, resolveEffectiveDefaults } from './devices.mjs';
import { findFlowPlacement } from './placement.mjs';
import {
  computeSectionFrame,
  isSectionGroup,
  resolveContainerPlacementBox,
} from './section.mjs';

export const overviewId = OVERVIEW_ID;

function collectLocalBoards(items, ox = 0, oy = 0, out = []) {
  for (const item of items ?? []) {
    const x = ox + (item.x ?? 0);
    const y = oy + (item.y ?? 0);
    if (item.type === 'board') {
      out.push({ x, y, w: item.w, h: item.h });
    } else if (item.children?.length) {
      collectLocalBoards(item.children, x, y, out);
    }
  }
  return out;
}

function spanOf(entry, vertical) {
  if (isSectionGroup(entry)) {
    return {
      isSection: true,
      offset: vertical ? (entry.outerTop ?? 0) : (entry.outerLeft ?? 0),
      size: vertical ? (entry.outerH ?? entry.h) : (entry.outerW ?? entry.w),
    };
  }
  return { isSection: false, offset: 0, size: vertical ? entry.h : entry.w };
}

export function createSceneModel(canvas, layout, devices) {
  const children = new Map();
  const boards = new Map();
  const pages = new Map();
  const sections = new Map();
  const groupsMap = new Map();
  const graph = new Map();
  const groupOf = new Map();
  const sectionOf = new Map();
  const positions = layout?.nodes ?? {};
  const titleOf = item => item.title ?? item.id;

  for (const [type, nodes] of [['group', canvas?.groups], ['page', canvas?.pages], ['board', canvas?.scenes]]) {
    for (const item of nodes ?? []) {
      const siblings = children.get(item.parent) ?? [];
      siblings.push({ ...item, type, title: titleOf(item) });
      children.set(item.parent, siblings);
    }
  }

  function arrange(items, kind = 'flow', root = false, stack = false, containerBox = null, inheritedDefaults = canvas?.defaults) {
    const vertical = root || kind === 'state' || stack;
    const spacing = root || vertical ? 400 : DEFAULT_FLOW_GAP;
    const measured = items.map(item => {
      const placed = Object.hasOwn(positions, item.id) ? positions[item.id] : undefined;
      if (item.type === 'board') {
        const device = deviceGeometry(item, placed, inheritedDefaults, devices);
        return {
          ...item,
          placed,
          device,
          w: device.w,
          h: device.h,
          theme: (item.theme ?? inheritedDefaults?.theme) === 'dark' ? 'dark' : 'light',
        };
      }
      // 同排且固定位置的页面各自占一列，缺省子板向下排，避免侵占下一页。
      const hasPageToRight = item.type === 'page' && placed && items.some(sibling =>
        sibling.type === 'page' && Object.hasOwn(positions, sibling.id) &&
        positions[sibling.id].y === placed.y && positions[sibling.id].x > placed.x);
      const itemIsSection = isSectionGroup(item);
      const childContainer = itemIsSection
        ? resolveContainerPlacementBox(placed)
        : null;
      const nextDefaults = item.type === 'group' && !itemIsSection && item.defaults
        ? resolveEffectiveDefaults(inheritedDefaults, item.defaults)
        : inheritedDefaults;
      const next = arrange(children.get(item.id) ?? [], item.kind ?? kind, false, hasPageToRight, childContainer, nextDefaults);
      const fallbackW = itemIsSection && !next.items.length ? SECTION_DEFAULT_WIDTH : next.w;
      const fallbackH = itemIsSection && !next.items.length ? SECTION_DEFAULT_HEIGHT : next.h;
      const measuredItem = { ...item, placed, children: next.items, w: placed?.w ?? fallbackW, h: placed?.h ?? fallbackH };
      if (itemIsSection) {
        const localPlaced = placed ? { ...placed, x: 0, y: 0 } : undefined;
        const localFrame = computeSectionFrame({ x: 0, y: 0 }, collectLocalBoards(next.items), localPlaced);
        measuredItem.outerLeft = localFrame.x;
        measuredItem.outerTop = localFrame.y;
        measuredItem.outerW = localFrame.w;
        measuredItem.outerH = localFrame.h;
      }
      return measuredItem;
    });

    let cursorEnd = null;
    let sectionCursorEnd = null;
    let w = 0;
    let h = 0;

    // 布局内核隔离 Section：
    // 第 1 阶段仅排非 Section 节点（普通画板、页面、场景），严禁混入 Section 作为锚点或碰撞障碍；
    // 第 2 阶段再排 Section（已落盘取显式坐标；未落盘旧版 Section 按 SECTION_GAP 避让所有已确定位置的节点）。
    const nonSectionPlacedItems = measured
      .filter(item => item.placed && !isSectionGroup(item))
      .toSorted((left, right) => {
        const leftStart = vertical ? left.placed.y : left.placed.x;
        const rightStart = vertical ? right.placed.y : right.placed.x;
        return leftStart - rightStart;
      });
    // 保留声明/加入顺序供 findFlowPlacement 识别“最近新增兄弟”（不含任何 Section）。
    const placedRects = measured
      .filter(item => item.placed && !isSectionGroup(item))
      .map(item => ({ id: item.id, x: item.placed.x, y: item.placed.y, w: item.w, h: item.h }));

    for (const item of measured) {
      if (isSectionGroup(item)) continue;
      const itemSpan = spanOf(item, vertical);
      if (item.placed) {
        item.x = item.placed.x;
        item.y = item.placed.y;
      } else if (!root && !vertical && item.type === 'board') {
        const pos = findFlowPlacement({
          boardId: item.id,
          w: item.w,
          h: item.h,
          siblings: placedRects,
          links: canvas?.links,
          container: containerBox,
        });
        item.x = pos.x;
        item.y = pos.y;
        placedRects.push({ id: item.id, x: item.x, y: item.y, w: item.w, h: item.h });
      } else {
        // 缺省位置按数组顺序，仅避开已手工指定的非 Section 节点，不受任何 Section 影响。
        const leadGap = cursorEnd === null ? 0 : spacing;
        let desiredOuter = cursorEnd === null ? itemSpan.offset : cursorEnd + leadGap;
        for (const existing of nonSectionPlacedItems) {
          const exSpan = spanOf(existing, vertical);
          const exStart = (vertical ? existing.placed.y : existing.placed.x) + exSpan.offset;
          const exEnd = exStart + exSpan.size;
          if (desiredOuter < exEnd + spacing && desiredOuter + itemSpan.size + spacing > exStart) {
            desiredOuter = exEnd + spacing;
          }
        }
        const pos = desiredOuter - itemSpan.offset;
        item.x = vertical ? 0 : pos;
        item.y = vertical ? pos : 0;
        cursorEnd = desiredOuter + itemSpan.size;
        if (!root && !vertical) {
          placedRects.push({ id: item.id, x: item.x, y: item.y, w: item.w, h: item.h });
        }
      }
    }

    for (const item of measured) {
      if (!isSectionGroup(item) || !item.placed) continue;
      item.x = item.placed.x;
      item.y = item.placed.y;
    }

    const unplacedSections = measured.filter(item => isSectionGroup(item) && !item.placed);
    if (unplacedSections.length) {
      const sectionObstacles = measured
        .filter(item => !isSectionGroup(item) || item.placed)
        .toSorted((left, right) => {
          const leftStart = (vertical ? left.y : left.x) + spanOf(left, vertical).offset;
          const rightStart = (vertical ? right.y : right.x) + spanOf(right, vertical).offset;
          return leftStart - rightStart;
        });
      for (const item of unplacedSections) {
        const itemSpan = spanOf(item, vertical);
        const leadGap = sectionCursorEnd === null ? 0 : SECTION_GAP;
        let desiredOuter = sectionCursorEnd === null ? itemSpan.offset : sectionCursorEnd + leadGap;
        for (const existing of sectionObstacles) {
          const exSpan = spanOf(existing, vertical);
          const exStart = (vertical ? existing.y : existing.x) + exSpan.offset;
          const exEnd = exStart + exSpan.size;
          if (desiredOuter < exEnd + SECTION_GAP && desiredOuter + itemSpan.size + SECTION_GAP > exStart) {
            desiredOuter = exEnd + SECTION_GAP;
          }
        }
        const pos = desiredOuter - itemSpan.offset;
        item.x = vertical ? 0 : pos;
        item.y = vertical ? pos : 0;
        sectionCursorEnd = desiredOuter + itemSpan.size;
      }
    }

    for (const item of measured) {
      const itemSpan = spanOf(item, vertical);
      const itemRight = itemSpan.isSection ? item.x + item.outerLeft + item.outerW : item.x + item.w;
      const itemBottom = itemSpan.isSection ? item.y + item.outerTop + item.outerH : item.y + item.h;
      w = Math.max(w, itemRight);
      h = Math.max(h, itemBottom);
    }
    return { items: measured, w, h };
  }

  function flatten(items, x, y, group, hiddenInOverview = false, currentSection = null) {
    const entries = [];
    for (const item of items) {
      const world = { ...item, x: x + item.x, y: y + item.y, hiddenInOverview };
      groupOf.set(item.id, group);
      if (item.type === 'board') {
        if (currentSection) sectionOf.set(item.id, currentSection);
        boards.set(item.id, world);
        entries.push(world);
      } else if (item.type === 'group') {
        const itemIsSection = isSectionGroup(item);
        const nextSection = itemIsSection ? item.id : currentSection;
        if (nextSection) sectionOf.set(item.id, nextSection);
        const nested = flatten(item.children, world.x, world.y, group, hiddenInOverview || Boolean(item.placed?.collapsed), nextSection);
        if (itemIsSection) {
          const secBoards = nested.filter(entry => entry.type === 'board');
          const worldPlaced = item.placed ? { ...item.placed, x: world.x, y: world.y } : undefined;
          world.frame = computeSectionFrame(world, secBoards, worldPlaced);
          sections.set(item.id, world);
          groupsMap.set(item.id, world);
          entries.push(world);
        } else {
          groupsMap.set(item.id, world);
        }
        entries.push(...nested);
      } else {
        if (currentSection) sectionOf.set(item.id, currentSection);
        if (item.type === 'page') pages.set(item.id, world);
        entries.push(world);
        entries.push(...flatten(item.children, world.x, world.y, group, hiddenInOverview || Boolean(item.placed?.collapsed), currentSection));
      }
    }
    return entries;
  }

  const root = children.get(undefined) ?? [];
  const other = root.filter(item => item.type !== 'group');
  const groups = root.filter(item => item.type === 'group');
  const topLevel = arrange(groups, 'flow', true).items;
  if (other.length) {
    // `:ungrouped` 始终锚定固定世界坐标原点 (0, 0)，消除动态原点与子板/外部分组的循环依赖。
    // 仅用非 Section 顶层场景底部留白作为缺省起始 Y，确保顶层 Section 绝不推移未固化未分组画板。
    const topScenes = topLevel.filter(group => !isSectionGroup(group));
    const groupsBottom = topScenes.reduce((max, group) => Math.max(max, group.y + group.h), 0);
    const defaultTop = topScenes.length ? groupsBottom + 400 : 0;
    const next = arrange(other, 'flow', false, false, {
      explicit: false,
      left: null,
      top: defaultTop,
      right: null,
    });
    topLevel.push({
      id: UNGROUPED_ID,
      type: 'group',
      title: '未分组',
      nav: false,
      placed: undefined,
      children: next.items,
      x: 0,
      y: 0,
      w: next.w,
      h: next.h,
    });
  }
  for (const group of topLevel) {
    const isSec = isSectionGroup(group);
    const members = flatten(group.children, group.x, group.y, group.id, false, isSec ? group.id : null);
    if (isSec) {
      const groupBoards = members.filter(item => item.type === 'board');
      const worldPlaced = group.placed ? { ...group.placed, x: group.x, y: group.y } : undefined;
      group.frame = computeSectionFrame(group, groupBoards, worldPlaced);
      const sectionNode = { ...group, hiddenInOverview: false };
      sections.set(group.id, sectionNode);
      groupsMap.set(group.id, sectionNode);
      sectionOf.set(group.id, group.id);
      graph.set(group.id, [sectionNode, ...members]);
    } else {
      if (group.id !== UNGROUPED_ID) groupsMap.set(group.id, { ...group, hiddenInOverview: false });
      graph.set(group.id, members);
    }
    groupOf.set(group.id, group.id);
  }
  const elements = new Map();
  for (const element of canvas?.elements ?? []) {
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
    ...(isSectionGroup(group) ? [sections.get(group.id)] : []),
    ...(group.placed?.collapsed ? [] : graph.get(group.id).filter(item => item.id !== group.id && !item.hiddenInOverview)),
  ]);
  graph.set(OVERVIEW_ID, overview);
  const EXPLICIT_CATEGORY_TITLES = {
    flow: '用户使用场景',
    state: '交互状态展示',
  };
  const CATEGORY_TITLE_TO_KIND = {
    用户使用场景: 'flow',
    交互状态展示: 'state',
  };
  const explicitCategoryOf = group => {
    if (typeof group?.category === 'string' && group.category.trim()) {
      const title = group.category.trim();
      const kindId = CATEGORY_TITLE_TO_KIND[title];
      return kindId ? { id: kindId, title } : { id: `category:${title}`, title };
    }
    if (group?.kind === 'flow' || group?.kind === 'state') {
      return { id: group.kind, title: EXPLICIT_CATEGORY_TITLES[group.kind] };
    }
    return null;
  };
  const isNavGroup = group => group.id !== UNGROUPED_ID && group.kind !== 'section' && group.nav !== false;
  const navGroups = topLevel.filter(isNavGroup);
  const navItem = group => ({
    id: group.id,
    title: group.title,
    group: group.kind,
    ...(typeof group.category === 'string' && group.category.trim() ? { category: group.category.trim() } : {}),
    navIcon: group.navIcon,
  });

  const navigation = [];
  if (navGroups.length) {
    const hasAnyExplicitCategory = navGroups.some(group => typeof group?.category === 'string' && group.category.trim());
    const orderedBuckets = [];
    const bucketById = new Map();
    const categorizedIds = new Set();
    const ensureBucket = (id, title, flat) => {
      if (!bucketById.has(id)) {
        const bucket = { id, title, flat, items: [] };
        bucketById.set(id, bucket);
        orderedBuckets.push(bucket);
      }
      return bucketById.get(id);
    };
    for (const group of navGroups) {
      const cat = explicitCategoryOf(group);
      if (cat) {
        categorizedIds.add(cat.id);
        ensureBucket(cat.id, cat.title, false).items.push(navItem(group));
      } else {
        ensureBucket('uncategorized', null, true).items.push(navItem(group));
      }
    }
    // 若未设置任何显式 category 且派生分类 < 2，则沿用单组平铺（默认渲染为「场景」）；
    // 一旦存在显式 category，即使仅 1 组也按 groups[] 真实出现顺序展示各分组标题。
    if (!hasAnyExplicitCategory && categorizedIds.size < 2) {
      navigation.push({ id: 'flat', title: null, flat: true, items: navGroups.map(navItem) });
    } else {
      navigation.push(...orderedBuckets);
    }
  }

  const focusGroup = groupOf.get(layout?.view?.focus);
  const navGroupIds = new Set(navGroups.map(group => group.id));
  const initialGroup = (focusGroup && navGroupIds.has(focusGroup) ? focusGroup : null)
    ?? (focusGroup && sections.has(focusGroup) ? OVERVIEW_ID : null)
    ?? navGroups[0]?.id
    ?? OVERVIEW_ID;

  return {
    navigation, boards, pages, sections, groups: groupsMap, elements,
    groupOf: id => groupOf.get(id),
    sectionOf: id => sectionOf.get(id),
    initialGroup,
    scene(id) {
      const items = graph.get(id) ?? [];
      const sceneBoards = items.filter(item => item.type === 'board');
      const ids = new Set(sceneBoards.map(item => item.id));
      // 自由元素在 layout.nodes 中一律保存世界坐标；scene 决定其归属的场景视图，
      // 未指定 scene 的自由元素仅在总览视图（:overview）汇聚展示，不串入具体或新建场景。
      const sceneElements = [...elements.values()].filter(element =>
        id === OVERVIEW_ID || element.scene === id);
      const edges = (canvas?.links ?? []).filter(link => {
        if (!ids.has(link.from) || !ids.has(link.to)) return false;
        // 不渲染跨不同 Section（kind === 'section'）的连线；原始 canvas.json 数据保持不动。
        const fromSection = sectionOf.get(link.from);
        const toSection = sectionOf.get(link.to);
        if (fromSection && toSection && fromSection !== toSection) return false;
        if (id === OVERVIEW_ID) {
          const fromGroup = groupOf.get(link.from);
          const toGroup = groupOf.get(link.to);
          const fromScene = fromGroup && fromGroup !== UNGROUPED_ID && !sections.has(fromGroup) ? fromGroup : null;
          const toScene = toGroup && toGroup !== UNGROUPED_ID && !sections.has(toGroup) ? toGroup : null;
          if (fromScene !== toScene) return false;
        }
        return true;
      });
      return {
        id,
        boards: sceneBoards,
        captions: items.filter(item => item.type !== 'board'),
        elements: sceneElements,
        edges,
      };
    },
  };
}

/**
 * 将世界坐标换算为目标画板所属父容器（Section / 场景 / Page / 未分组）的局部坐标。
 */
export function boardLocalPosition(model, board, position) {
  const group = model.groupOf(board.id);
  const parentId = board.parent ?? group;
  if (!board.parent || parentId === UNGROUPED_ID) {
    return { x: position.x, y: position.y };
  }
  const parent = model.groups?.get(parentId)
    ?? model.pages?.get(parentId)
    ?? model.sections?.get(parentId)
    ?? model.scene(group).captions.find(caption => caption.id === parentId)
    ?? model.scene(OVERVIEW_ID).captions.find(caption => caption.id === parentId);
  return { x: position.x - (parent?.x ?? 0), y: position.y - (parent?.y ?? 0) };
}

/**
 * 为新增或迁移父容器的画板计算容器内自动落位（前后端与 MCP 共享同一套容器语义）。
 */
export function computeAutoPosition({
  boardId,
  parent,
  after = null,
  row = null,
  branchOf = null,
  rowIndexById = null,
  branchIndex = null,
  maxBoardsPerRow = DEFAULT_MAX_BOARDS_PER_ROW,
  w,
  h,
  canvas,
  layout,
  profile,
  devices,
  colGap = STANDARD_COL_GAP,
  rowGap = STANDARD_ROW_GAP,
  headingHeight = BOARD_HEADING_HEIGHT,
}) {
  const normalizedParent = parent ?? undefined;
  const filteredCanvas = {
    ...(canvas ?? {}),
    scenes: (canvas?.scenes ?? []).filter(scene => scene.id !== boardId),
  };
  const resolvedDevices = devices ?? profile?.devices ?? {};
  const model = createSceneModel(filteredCanvas, layout ?? {}, resolvedDevices);

  // 同容器兄弟按声明顺序收集：先收直接子页面，再收直接子画板，确保末尾是最近新增兄弟。
  const siblings = [];
  for (const page of model.pages.values()) {
    if ((page.parent ?? undefined) !== normalizedParent) continue;
    const local = boardLocalPosition(model, page, page);
    siblings.push({ id: page.id, x: local.x, y: local.y, w: page.w, h: page.h });
  }
  for (const scene of filteredCanvas.scenes) {
    if ((scene.parent ?? undefined) !== normalizedParent) continue;
    const board = model.boards.get(scene.id);
    if (!board) continue;
    const local = boardLocalPosition(model, board, board);
    siblings.push({ id: board.id, x: local.x, y: local.y, w: board.w, h: board.h });
  }

  const section = normalizedParent ? model.sections?.get(normalizedParent) : null;
  const placedParent = normalizedParent && Object.hasOwn(layout?.nodes ?? {}, normalizedParent)
    ? layout.nodes[normalizedParent]
    : undefined;
  const container = section
    ? resolveContainerPlacementBox(placedParent, section.frame, { origin: section, siblings })
    : null;

  return findFlowPlacement({
    boardId,
    w,
    h,
    siblings,
    links: canvas?.links,
    after,
    row,
    branchOf,
    rowIndexById,
    branchIndex,
    maxBoardsPerRow,
    container,
    colGap,
    rowGap,
    headingHeight,
  });
}
