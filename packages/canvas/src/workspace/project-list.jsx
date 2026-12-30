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
import {
  LayoutGroup,
  SHARED_LAYOUT_SPRING,
  motion,
  useReducedMotion,
} from '../ui/motion';
import { StateView as RawStateView } from '../ui';
import {
  PROJECT_KANBAN_COLUMNS,
  PROJECT_SORT_OPTIONS,
  buildProjectUrl,
  groupProjectsByStage,
  moveProjectInBoard,
  normalizeProjectStage,
} from './project-list-model.mjs';
import { ProjectBoardCard, ProjectBoardColumn, ProjectCardBody } from './project-kanban-parts';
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

const FLOAT_LIFT_SPRING = /** @type {any} */ ({ type: 'spring', stiffness: 420, damping: 30 });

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
          <SegmentedControl
            size="sm"
            label="项目状态"
            value={filters.status}
            onChange={(/** @type {string} */ status) => onUpdateFilters({ status })}
          >
            <SegmentedControlItem value="all" label="全部" />
            <SegmentedControlItem value="loaded" label="运行中" />
          </SegmentedControl>
          <AstryxSelector
            label="排序方式"
            isLabelHidden
            width={132}
            value={filters.sort}
            onChange={(/** @type {string} */ sort) => onUpdateFilters({ sort })}
            options={PROJECT_SORT_OPTIONS}
          />
          <AstryxDivider
            variant="strong"
            orientation="vertical"
            className="project-board-toolbar-divider"
          />
          <ThemeToggle />
        </AstryxHStack>
      }
    />
  );
}

/** @param {{ groupedProjects: Record<string, any[]>, colId: string, drag: any, reduced: boolean, handlers: any }} props */
function renderBoardColumnCards({ groupedProjects, colId, drag, reduced, handlers }) {
  const colItems = groupedProjects[colId] ?? [];
  const remaining = drag ? colItems.filter(item => item.slug !== drag.slug) : colItems;
  const carried = drag ? colItems.find(item => item.slug === drag.slug) ?? null : null;
  const showGhost = Boolean(drag?.target && drag.target.stage === colId);
  const layoutTransition = /** @type {any} */ (reduced ? { duration: 0.06 } : SHARED_LAYOUT_SPRING);

  const nodes = remaining.map(project => (
    <motion.div
      key={project.slug}
      layout="position"
      transition={layoutTransition}
    >
      <ProjectBoardCard
        project={project}
        stage={colId}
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
      <motion.div
        key="drag-ghost"
        layout="position"
        transition={layoutTransition}
        data-drag-ghost="true"
      >
        <SurfaceCard
          variant="muted"
          padding={0}
          height={drag.height}
          aria-hidden="true"
        />
      </motion.div>,
    );
  }
  if (carried) {
    nodes.push(
      <ProjectBoardCard
        key={carried.slug}
        project={carried}
        stage={colId}
        cardRef={handlers.getCardRef(carried.slug)}
        onPointerDown={handlers.handleCardPointerDown}
        onOpen={handlers.openProject}
        onMove={handlers.handleMenuMove}
        isCarried
      />,
    );
  }
  return <AstryxVStack gap={2}>{nodes}</AstryxVStack>;
}

export function ProjectListPage() {
  const reduced = Boolean(useReducedMotion());
  const [projects, setProjects] = useState(/** @type {any[] | null} */ (null));
  const [error, setError] = useState('');
  const [persistError, setPersistError] = useState('');
  const [filters, setFilters] = useState({ query: '', status: 'all', sort: 'manual' });
  const projectsRef = useRef(/** @type {any[] | null} */ (null));
  projectsRef.current = projects;

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/projects', { signal: controller.signal })
      .then(async response => {
        let data = {};
        try {
          data = await response.json();
        } catch {
          data = {};
        }
        const payload = /** @type {any} */ (data);
        if (!response.ok) throw new Error(payload.message || 'HTTP ' + response.status);
        setProjects(Array.isArray(payload.projects) ? payload.projects : []);
      })
      .catch(err => {
        if (err.name !== 'AbortError') setError(err.message || '无法读取项目列表');
      });
    return () => controller.abort();
  }, []);

  const search = typeof window !== 'undefined' ? window.location.search : '';
  const updateFilters = useCallback((/** @type {Partial<typeof filters>} */ patch) => {
    setFilters(prev => ({ ...prev, ...patch }));
  }, []);

  const groupedProjects = useMemo(() => groupProjectsByStage(projects ?? [], filters), [projects, filters]);
  const filteredTotal = useMemo(
    () => PROJECT_KANBAN_COLUMNS.reduce((sum, col) => sum + (groupedProjects[col.id]?.length ?? 0), 0),
    [groupedProjects],
  );
  const openProject = useCallback((/** @type {any} */ project) => {
    window.location.href = buildProjectUrl(project, search);
  }, [search]);

  const persistMove = useCallback(async (/** @type {string} */ slug, /** @type {string} */ toStage, /** @type {number | undefined} */ toIndex) => {
    const prevProjects = projectsRef.current;
    if (!Array.isArray(prevProjects)) return;
    const prevTarget = prevProjects.find(item => item?.slug === slug);
    if (!prevTarget) return;
    const prevManual = groupProjectsByStage(prevProjects, { query: '', status: 'all', sort: 'manual' });
    const moveResult = moveProjectInBoard(prevProjects, { slug, toStage, toIndex });
    const prevOrder = (prevManual[moveResult.stage] ?? []).map(item => item.slug);
    if (normalizeProjectStage(prevTarget.stage) === moveResult.stage
      && prevOrder.length === moveResult.orderedSlugs.length
      && prevOrder.every((itemSlug, index) => itemSlug === moveResult.orderedSlugs[index])) return;

    setPersistError('');
    setProjects(moveResult.projects);
    try {
      const response = await fetch(`/api/projects/${encodeURIComponent(slug)}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ stage: moveResult.stage, orderedSlugs: moveResult.orderedSlugs }),
      });
      let data = {};
      try {
        data = await response.json();
      } catch {
        data = {};
      }
      const payload = /** @type {any} */ (data);
      if (!response.ok) throw new Error(payload.message || 'HTTP ' + response.status);
      if (Array.isArray(payload.projects)) setProjects(payload.projects);
    } catch (err) {
      setProjects(prevProjects);
      setPersistError(`保存阶段失败：${err instanceof Error ? err.message : '网络异常'}`);
    }
  }, []);

  const handleMenuMove = useCallback((/** @type {string} */ slug, /** @type {string} */ toStage) => {
    void persistMove(slug, toStage, undefined);
  }, [persistMove]);

  const { drag, getColumnRef, getCardRef, handleCardPointerDown } = useProjectKanbanDrag({
    groupedProjects,
    projectsRef,
    onOpen: openProject,
    onPersistMove: persistMove,
  });

  if (error) {
    return (
      <Center axis="both" minHeight="100dvh" padding={4}>
        <StateView kind="project-list-failed" diagnostic={{ summary: error }} onReload={() => window.location.reload()} onBackToProjects={() => { window.location.href = '/'; }} />
      </Center>
    );
  }
  if (projects === null) {
    return (
      <Center axis="both" minHeight="100dvh" padding={4}>
        <AstryxText role="status">正在读取…</AstryxText>
      </Center>
    );
  }

  const hasActiveFilter = filters.query.trim().length > 0 || filters.status !== 'all';
  const draggedProject = drag ? projects.find(item => item.slug === drag.slug) ?? null : null;
  const handlers = { getCardRef, handleCardPointerDown, openProject, handleMenuMove };

  return (
    <Section height="100dvh">
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider padding={4}>
            <ProjectBoardToolbar totalCount={projects.length} filters={filters} onUpdateFilters={updateFilters} />
          </LayoutHeader>
        }
        content={
          <LayoutContent role="main" padding={0}>
            {persistError && (
              <div className="project-board-error" role="alert">
                <AstryxText type="supporting" color="secondary">{persistError}</AstryxText>
              </div>
            )}
            {projects.length === 0 ? (
              <div className="project-board-empty-screen">
                <LibraryEmptyState icon={<Glyph name="FolderOpen" size={24} />} title="暂无已登记项目" description="在项目目录启动画布服务后会自动显示在这里" />
              </div>
            ) : hasActiveFilter && filteredTotal === 0 ? (
              <div className="project-board-empty-screen">
                <LibraryEmptyState icon={<Glyph name="Search" size={24} />} title="未找到匹配项目" actions={<Button size="sm" variant="ghost" label="清除筛选" onClick={() => updateFilters({ query: '', status: 'all' })} />} />
              </div>
            ) : (
              <LayoutGroup id="project-kanban">
                <AstryxHStack gap={4} className="project-board-columns" aria-label="项目阶段看板">
                  {PROJECT_KANBAN_COLUMNS.map(meta => {
                    const colItems = groupedProjects[meta.id] ?? [];
                    return (
                      <ProjectBoardColumn
                        key={meta.id}
                        meta={meta}
                        count={colItems.length}
                        contentRef={getColumnRef(meta.id)}
                        isEmpty={colItems.length === 0 && !(drag?.target && drag.target.stage === meta.id)}
                      >
                        {renderBoardColumnCards({ groupedProjects, colId: meta.id, drag, reduced, handlers })}
                      </ProjectBoardColumn>
                    );
                  })}
                </AstryxHStack>
              </LayoutGroup>
            )}
          </LayoutContent>
        }
      />
      {drag && draggedProject ? (
        <div
          className="project-board-floating"
          style={{
            width: drag.width,
            transform: `translate(${drag.pointerX - drag.offsetX}px, ${drag.pointerY - drag.offsetY}px)`,
          }}
        >
          <motion.div
            initial={reduced ? false : { scale: 1, rotate: 0 }}
            animate={reduced ? { scale: 1 } : { scale: 1.02, rotate: 1 }}
            transition={reduced ? { duration: 0.06 } : FLOAT_LIFT_SPRING}
          >
            <SurfaceCard padding={3} elevation="high">
              <ProjectCardBody
                project={draggedProject}
                stage={normalizeProjectStage(draggedProject.stage)}
                onOpen={() => {}}
                onMove={() => {}}
              />
            </SurfaceCard>
          </motion.div>
        </div>
      ) : null}
    </Section>
  );
}
