// @ts-check
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AstryxDivider as RawAstryxDivider,
  AstryxHeading as RawAstryxHeading,
  AstryxHStack as RawAstryxHStack,
  AstryxSelector as RawAstryxSelector,
  AstryxText as RawAstryxText,
  AstryxTextInput as RawAstryxTextInput,
  AstryxVStack as RawAstryxVStack,
  Badge as RawBadge,
  Button as RawButton,
  Center,
  Layout as RawLayout,
  LayoutContent as RawLayoutContent,
  LayoutHeader as RawLayoutHeader,
  LibraryEmptyState as RawLibraryEmptyState,
  Section as RawSection,
  SegmentedControl,
  SegmentedControlItem,
  SurfaceCard as RawSurfaceCard,
  Toolbar as RawToolbar,
} from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import { LayoutGroup, SHARED_LAYOUT_SPRING, motion, useReducedMotion } from '../ui/motion';
import { StateView as RawStateView } from '../ui';
import {
  PROJECT_SORT_OPTIONS,
  PROJECT_STAGES,
  buildProjectUrl,
  getOrderedKanbanColumns,
  groupProjectsByStage,
  moveProjectInBoard,
  normalizeColumnOrder,
  normalizeProjectStage,
} from './project-list-model.mjs';
import { ProjectBoardCard, ProjectBoardColumn, ProjectCardBody } from './project-kanban-parts';
import { useProjectColumnDrag } from './use-project-column-drag';
import { useProjectKanbanDrag } from './use-project-kanban-drag';
import { ThemeToggle } from './theme-toggle';

const AstryxDivider = /** @type {import('react').ComponentType<any>} */ (RawAstryxDivider);
const AstryxHeading = /** @type {import('react').ComponentType<any>} */ (RawAstryxHeading);
const AstryxHStack = /** @type {import('react').ComponentType<any>} */ (RawAstryxHStack);
const AstryxSelector = /** @type {import('react').ComponentType<any>} */ (RawAstryxSelector);
const AstryxText = /** @type {import('react').ComponentType<any>} */ (RawAstryxText);
const AstryxTextInput = /** @type {import('react').ComponentType<any>} */ (RawAstryxTextInput);
const AstryxVStack = /** @type {import('react').ComponentType<any>} */ (RawAstryxVStack);
const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const Layout = /** @type {import('react').ComponentType<any>} */ (RawLayout);
const LayoutContent = /** @type {import('react').ComponentType<any>} */ (RawLayoutContent);
const LayoutHeader = /** @type {import('react').ComponentType<any>} */ (RawLayoutHeader);
const LibraryEmptyState = /** @type {import('react').ComponentType<any>} */ (RawLibraryEmptyState);
const Section = /** @type {import('react').ComponentType<any>} */ (RawSection);
const SurfaceCard = /** @type {import('react').ComponentType<any>} */ (RawSurfaceCard);
const Toolbar = /** @type {import('react').ComponentType<any>} */ (RawToolbar);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const StateView = /** @type {import('react').ComponentType<any>} */ (RawStateView);

export const PROJECT_BOARD_TITLE = '我的项目看板';

const CARD_LIFT_SPRING = /** @type {any} */ ({ type: 'spring', stiffness: 420, damping: 32 });
const COL_LIFT_SPRING = /** @type {any} */ ({ type: 'spring', stiffness: 400, damping: 32 });

/** @param {Response} response */
async function parseResponseJson(response) {
  const text = await response.text();
  if (!text) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    return { message: err instanceof Error ? err.message : '响应格式无效' };
  }
}

/** @param {any} props */
export function ProjectBoardToolbar({ totalCount, filters, onUpdateFilters }) {
  return (
    <Toolbar
      label="项目看板操作"
      gap={2}
      startContent={
        <>
          <AstryxHeading level={3} accessibilityLevel={1}>{PROJECT_BOARD_TITLE}</AstryxHeading>
          <Badge label={String(totalCount)} variant="neutral" />
        </>
      }
      endContent={
        <AstryxHStack gap={2} wrap="wrap" vAlign="center">
          <AstryxTextInput
            type="search"
            label="搜索项目"
            isLabelHidden
            width={220}
            value={filters.query}
            onChange={(/** @type {string} */ query) => onUpdateFilters({ query })}
            placeholder="搜索项目名、路径或目录…"
            startIcon={<Glyph name="Search" size={14} />}
            hasClear
          />
          <SegmentedControl size="sm" label="项目状态" value={filters.status} onChange={(/** @type {string} */ status) => onUpdateFilters({ status })}>
            <SegmentedControlItem value="all" label="全部" />
            <SegmentedControlItem value="loaded" label="运行中" />
          </SegmentedControl>
          <AstryxSelector label="排序方式" isLabelHidden width={132} value={filters.sort} onChange={(/** @type {string} */ sort) => onUpdateFilters({ sort })} options={PROJECT_SORT_OPTIONS} />
          <AstryxDivider variant="strong" orientation="vertical" className="project-board-toolbar-divider" />
          <ThemeToggle />
        </AstryxHStack>
      }
    />
  );
}

/** @param {{ groupedProjects: Record<string, any[]>, colId: string, orderedColumns: any[], drag: any, reduced: boolean, handlers: any }} props */
function renderBoardColumnCards({ groupedProjects, colId, orderedColumns, drag, reduced, handlers }) {
  const colItems = groupedProjects[colId] ?? [];
  const remaining = drag ? colItems.filter(item => item.slug !== drag.slug) : colItems;
  const showGhost = Boolean(drag?.target && drag.target.stage === colId);
  const layoutTransition = /** @type {any} */ (reduced ? { duration: 0.06 } : SHARED_LAYOUT_SPRING);

  const nodes = remaining.map(project => (
    <motion.div
      key={project.slug}
      layoutId={reduced ? undefined : `project-card-${project.slug}`}
      layout="position"
      transition={layoutTransition}
    >
      <ProjectBoardCard
        project={project}
        stage={colId}
        orderedColumns={orderedColumns}
        cardRef={handlers.getCardRef(project.slug)}
        onPointerDown={handlers.handleCardPointerDown}
        onOpen={handlers.openProject}
        onMove={handlers.handleMenuMove}
      />
    </motion.div>
  ));
  if (showGhost && drag) {
    nodes.splice(
      Math.min(drag.target.index, nodes.length),
      0,
      <motion.div key="drag-ghost" layout="position" transition={layoutTransition} data-drag-ghost="true">
        <SurfaceCard variant="muted" padding={0} height={drag.height} aria-hidden="true" />
      </motion.div>,
    );
  }
  return <AstryxVStack gap={2}>{nodes}</AstryxVStack>;
}

/** @param {any} props */
function FloatingOverlays({ drag, draggedProject, colDrag, draggedColMeta, dragX, dragY, colX, colY, groupedProjects, orderedColumns, reduced }) {
  const cardTransition = reduced ? { duration: 0.06 } : CARD_LIFT_SPRING;
  const colTransition = reduced ? { duration: 0.06 } : COL_LIFT_SPRING;
  return (
    <>
      {drag && draggedProject ? (
        <motion.div className="project-board-floating" style={{ width: drag.width, x: dragX, y: dragY }}>
          <motion.div
            layoutId={reduced ? undefined : `project-card-${drag.slug}`}
            initial={reduced ? false : { scale: 1, rotate: 0 }}
            animate={reduced ? { scale: 1 } : { scale: 1.02, rotate: 0.5 }}
            transition={cardTransition}
          >
            <SurfaceCard variant="transparent" padding={3} elevation="low" className="project-board-card">
              <ProjectCardBody project={draggedProject} stage={normalizeProjectStage(draggedProject.stage)} orderedColumns={orderedColumns} onOpen={() => {}} onMove={() => {}} />
            </SurfaceCard>
          </motion.div>
        </motion.div>
      ) : null}
      {colDrag && draggedColMeta ? (
        <motion.div className="project-board-floating" style={{ width: colDrag.width, height: colDrag.height, x: colX, y: colY }}>
          <motion.div
            layoutId={reduced ? undefined : `project-col-${colDrag.id}`}
            initial={reduced ? false : { scale: 1 }}
            animate={reduced ? { scale: 1 } : { scale: 1.01 }}
            transition={colTransition}
            className="project-board-column"
          >
            <ProjectBoardColumn meta={draggedColMeta} count={(groupedProjects[colDrag.id] ?? []).length} contentRef={null} isEmpty={(groupedProjects[colDrag.id] ?? []).length === 0} isFloating>
              <AstryxVStack gap={2}>
                {(groupedProjects[colDrag.id] ?? []).map((/** @type {any} */ project) => (
                  <SurfaceCard key={project.slug} variant="transparent" padding={3} className="project-board-card">
                    <ProjectCardBody project={project} stage={colDrag.id} orderedColumns={orderedColumns} onOpen={() => {}} onMove={() => {}} />
                  </SurfaceCard>
                ))}
              </AstryxVStack>
            </ProjectBoardColumn>
          </motion.div>
        </motion.div>
      ) : null}
    </>
  );
}

export function ProjectListPage() {
  const reduced = Boolean(useReducedMotion());
  const [projects, setProjects] = useState(/** @type {any[] | null} */ (null));
  const [columnOrder, setColumnOrder] = useState(/** @type {string[]} */ ([...PROJECT_STAGES]));
  const [statusMsg, setStatusMsg] = useState({ fatal: '', persist: '' });
  const [filters, setFilters] = useState({ query: '', status: 'all', sort: 'manual' });
  const projectsRef = useRef(/** @type {any[] | null} */ (null));
  projectsRef.current = projects;

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/projects', { signal: controller.signal })
      .then(async response => {
        const payload = /** @type {any} */ (await parseResponseJson(response));
        if (!response.ok) throw new Error(payload.message || 'HTTP ' + response.status);
        setProjects(Array.isArray(payload.projects) ? payload.projects : []);
        if (Array.isArray(payload.columnOrder)) setColumnOrder(normalizeColumnOrder(payload.columnOrder));
      })
      .catch(err => {
        if (err.name !== 'AbortError') setStatusMsg(prev => ({ ...prev, fatal: err.message || '无法读取项目列表' }));
      });
    return () => controller.abort();
  }, []);

  const search = typeof window !== 'undefined' ? window.location.search : '';
  const updateFilters = useCallback((/** @type {Partial<typeof filters>} */ patch) => setFilters(prev => ({ ...prev, ...patch })), []);
  const orderedColumns = useMemo(() => getOrderedKanbanColumns(columnOrder), [columnOrder]);
  const groupedProjects = useMemo(() => groupProjectsByStage(projects ?? [], filters), [projects, filters]);
  const filteredTotal = useMemo(() => orderedColumns.reduce((sum, col) => sum + (groupedProjects[col.id]?.length ?? 0), 0), [groupedProjects, orderedColumns]);
  const openProject = useCallback((/** @type {any} */ project) => { window.location.href = buildProjectUrl(project, search); }, [search]);

  const persistMove = useCallback(async (/** @type {string} */ slug, /** @type {string} */ toStage, /** @type {number | undefined} */ toIndex) => {
    const prevProjects = projectsRef.current;
    if (!Array.isArray(prevProjects)) return;
    const prevTarget = prevProjects.find(item => item?.slug === slug);
    if (!prevTarget) return;
    const prevManual = groupProjectsByStage(prevProjects, { query: '', status: 'all', sort: 'manual' });
    const moveResult = moveProjectInBoard(prevProjects, { slug, toStage, toIndex });
    const prevOrder = (prevManual[moveResult.stage] ?? []).map(item => item.slug);
    if (normalizeProjectStage(prevTarget.stage) === moveResult.stage && prevOrder.length === moveResult.orderedSlugs.length && prevOrder.every((s, i) => s === moveResult.orderedSlugs[i])) return;

    setStatusMsg(prev => ({ ...prev, persist: '' }));
    setProjects(moveResult.projects);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(slug)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ stage: moveResult.stage, orderedSlugs: moveResult.orderedSlugs }) });
      const payload = /** @type {any} */ (await parseResponseJson(response));
      if (!response.ok) throw new Error(payload.message || 'HTTP ' + response.status);
      if (Array.isArray(payload.projects)) setProjects(payload.projects);
    } catch (err) {
      setProjects(prevProjects);
      setStatusMsg(prev => ({ ...prev, persist: `保存阶段失败：${err instanceof Error ? err.message : '网络异常'}` }));
    }
  }, []);

  const persistColumnOrder = useCallback(async (/** @type {string[]} */ nextOrder) => {
    const prevOrder = columnOrder;
    setStatusMsg(prev => ({ ...prev, persist: '' }));
    setColumnOrder(nextOrder);
    try {
      const response = await fetch('/api/projects/columns', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ columnOrder: nextOrder }) });
      const payload = /** @type {any} */ (await parseResponseJson(response));
      if (!response.ok) throw new Error(payload.message || 'HTTP ' + response.status);
      if (Array.isArray(payload.columnOrder)) setColumnOrder(normalizeColumnOrder(payload.columnOrder));
    } catch (err) {
      setColumnOrder(prevOrder);
      setStatusMsg(prev => ({ ...prev, persist: `保存列顺序失败：${err instanceof Error ? err.message : '网络异常'}` }));
    }
  }, [columnOrder]);

  const handleMenuMove = useCallback((/** @type {string} */ slug, /** @type {string} */ toStage) => { void persistMove(slug, toStage, undefined); }, [persistMove]);
  const cardDrag = useProjectKanbanDrag({ groupedProjects, projectsRef, onOpen: openProject, onPersistMove: persistMove });
  const columnDrag = useProjectColumnDrag({ columnOrder, disabled: cardDrag.drag !== null, onPersistColumnOrder: persistColumnOrder });

  if (statusMsg.fatal) {
    return <Center axis="both" minHeight="100dvh" padding={4}><StateView kind="project-list-failed" diagnostic={{ summary: statusMsg.fatal }} onReload={() => window.location.reload()} onBackToProjects={() => { window.location.href = '/'; }} /></Center>;
  }
  if (projects === null) {
    return <Center axis="both" minHeight="100dvh" padding={4}><AstryxText role="status">正在读取…</AstryxText></Center>;
  }

  const hasActiveFilter = filters.query.trim().length > 0 || filters.status !== 'all';
  const activeCardDrag = cardDrag.drag;
  const activeColDrag = columnDrag.colDrag;
  const draggedProject = activeCardDrag ? projects.find(item => item.slug === activeCardDrag.slug) ?? null : null;
  const draggedColMeta = activeColDrag ? orderedColumns.find(col => col.id === activeColDrag.id) ?? null : null;
  const handlers = { getCardRef: cardDrag.getCardRef, handleCardPointerDown: cardDrag.handleCardPointerDown, openProject, handleMenuMove };
  const layoutTransition = /** @type {any} */ (reduced ? { duration: 0.06 } : SHARED_LAYOUT_SPRING);
  const displaySlots = /** @type {Array<any>} */ (activeColDrag ? orderedColumns.filter(col => col.id !== activeColDrag.id) : orderedColumns.slice());
  if (activeColDrag) displaySlots.splice(Math.min(activeColDrag.targetIndex, displaySlots.length), 0, { __colGhost: true, id: '__col-ghost__' });

  return (
    <LayoutGroup id="project-kanban">
      <Section height="100dvh">
        <Layout
          height="fill"
          header={<LayoutHeader hasDivider padding={4}><ProjectBoardToolbar totalCount={projects.length} filters={filters} onUpdateFilters={updateFilters} /></LayoutHeader>}
          content={
            <LayoutContent role="main" padding={0}>
              {statusMsg.persist && <div className="project-board-error" role="alert"><AstryxText type="supporting" color="secondary">{statusMsg.persist}</AstryxText></div>}
              {projects.length === 0 ? (
                <div className="project-board-empty-screen"><LibraryEmptyState icon={<Glyph name="FolderOpen" size={24} />} title="暂无已登记项目" description="在项目目录启动画布服务后会自动显示在这里" /></div>
              ) : hasActiveFilter && filteredTotal === 0 ? (
                <div className="project-board-empty-screen"><LibraryEmptyState icon={<Glyph name="Search" size={24} />} title="未找到匹配项目" actions={<Button size="sm" variant="ghost" label="清除筛选" onClick={() => updateFilters({ query: '', status: 'all' })} />} /></div>
              ) : (
                <AstryxHStack ref={columnDrag.boardRef} gap={4} className="project-board-columns" aria-label="项目阶段看板">
                  {displaySlots.map(slot => slot.__colGhost ? (
                    <motion.div key="col-drag-ghost" layout="position" transition={layoutTransition} className="project-board-column-slot" data-col-drag-ghost="true">
                      <SurfaceCard variant="muted" padding={0} height="100%" aria-hidden="true" />
                    </motion.div>
                  ) : (
                    <motion.div key={slot.id} ref={columnDrag.getSlotRef(slot.id)} layoutId={reduced ? undefined : `project-col-${slot.id}`} layout="position" transition={layoutTransition} className="project-board-column-slot">
                      <ProjectBoardColumn meta={slot} count={(groupedProjects[slot.id] ?? []).length} contentRef={cardDrag.getColumnRef(slot.id)} isEmpty={(groupedProjects[slot.id] ?? []).length === 0 && !(cardDrag.drag?.target && cardDrag.drag.target.stage === slot.id)} onHeaderPointerDown={columnDrag.handleHeaderPointerDown}>
                        {renderBoardColumnCards({ groupedProjects, colId: slot.id, orderedColumns, drag: cardDrag.drag, reduced, handlers })}
                      </ProjectBoardColumn>
                    </motion.div>
                  ))}
                </AstryxHStack>
              )}
            </LayoutContent>
          }
        />
        <FloatingOverlays drag={cardDrag.drag} draggedProject={draggedProject} colDrag={columnDrag.colDrag} draggedColMeta={draggedColMeta} dragX={cardDrag.dragX} dragY={cardDrag.dragY} colX={columnDrag.colX} colY={columnDrag.colY} groupedProjects={groupedProjects} orderedColumns={orderedColumns} reduced={reduced} />
      </Section>
    </LayoutGroup>
  );
}
