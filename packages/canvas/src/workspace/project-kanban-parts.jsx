// @ts-check
import React, { useMemo } from 'react';
import {
  AstryxHeading as RawAstryxHeading,
  AstryxHStack as RawAstryxHStack,
  AstryxText as RawAstryxText,
  AstryxVStack as RawAstryxVStack,
  Badge as RawBadge,
  InfoTip as RawInfoTip,
  Layout as RawLayout,
  LayoutContent as RawLayoutContent,
  LayoutHeader as RawLayoutHeader,
  LibraryEmptyState as RawLibraryEmptyState,
  MoreMenu as RawMoreMenu,
  StatusDot as RawStatusDot,
  SurfaceCard as RawSurfaceCard,
} from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  PROJECT_KANBAN_COLUMNS,
  formatLastUsed,
  formatProjectDisplayTitle,
} from './project-list-model.mjs';

const AstryxHeading = /** @type {import('react').ComponentType<any>} */ (RawAstryxHeading);
const AstryxHStack = /** @type {import('react').ComponentType<any>} */ (RawAstryxHStack);
const AstryxText = /** @type {import('react').ComponentType<any>} */ (RawAstryxText);
const AstryxVStack = /** @type {import('react').ComponentType<any>} */ (RawAstryxVStack);
const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const InfoTip = /** @type {import('react').ComponentType<any>} */ (RawInfoTip);
const Layout = /** @type {import('react').ComponentType<any>} */ (RawLayout);
const LayoutContent = /** @type {import('react').ComponentType<any>} */ (RawLayoutContent);
const LayoutHeader = /** @type {import('react').ComponentType<any>} */ (RawLayoutHeader);
const LibraryEmptyState = /** @type {import('react').ComponentType<any>} */ (RawLibraryEmptyState);
const MoreMenu = /** @type {import('react').ComponentType<any>} */ (RawMoreMenu);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const SurfaceCard = /** @type {import('react').ComponentType<any>} */ (RawSurfaceCard);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {any} event */
const preventNativeDrag = event => {
  event.preventDefault();
};

/** @param {any} props */
export function ProjectCardBody({ project, stage, onOpen, onMove }) {
  const title = formatProjectDisplayTitle(project.title || project.slug, project.iteration) || project.slug;
  const lastUsedLabel = formatLastUsed(project.lastUsedAt);
  const hasLastUsed = Boolean(lastUsedLabel && lastUsedLabel !== '—');

  const menuItems = useMemo(() => [
    { id: 'open', label: '打开画布', onClick: () => onOpen(project) },
    { type: 'divider' },
    ...PROJECT_KANBAN_COLUMNS
      .filter(col => col.id !== stage)
      .map(col => ({
        id: `move-${col.id}`,
        label: `移至${col.title}`,
        onClick: () => onMove(project.slug, col.id),
      })),
  ], [onMove, onOpen, project, stage]);

  return (
    <AstryxVStack gap={1.5} draggable={false} onDragStart={preventNativeDrag}>
      <AstryxHStack hAlign="between" vAlign="start" gap={2}>
        <AstryxHeading level={4} accessibilityLevel={3} maxLines={2} className="project-board-card-title">
          {title}
        </AstryxHeading>
        <span
          className="project-board-card-menu"
          onPointerDown={event => event.stopPropagation()}
          onClick={event => event.stopPropagation()}
          onKeyDown={event => event.stopPropagation()}
        >
          <MoreMenu
            label={`${title}操作`}
            size="sm"
            placement="below"
            alignment="end"
            items={menuItems}
          />
        </span>
      </AstryxHStack>

      <AstryxText type="supporting" color="secondary">
        {hasLastUsed ? `最近使用 ${lastUsedLabel}` : '暂无使用记录'}
      </AstryxText>
    </AstryxVStack>
  );
}

/** @param {any} props */
export function ProjectBoardCard({ project, stage, cardRef, onPointerDown, onOpen, onMove }) {
  const title = formatProjectDisplayTitle(project.title || project.slug, project.iteration) || project.slug;
  return (
    <SurfaceCard
      ref={cardRef}
      variant="transparent"
      elevation="none"
      padding={3}
      className="project-board-card"
      data-project-slug={project.slug}
      data-project-stage={stage}
      role="link"
      tabIndex={0}
      aria-label={title}
      draggable={false}
      onDragStart={preventNativeDrag}
      onPointerDown={(/** @type {any} */ event) => onPointerDown(event, project)}
      onKeyDown={(/** @type {any} */ event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen(project);
        }
      }}
    >
      <ProjectCardBody
        project={project}
        stage={stage}
        onOpen={onOpen}
        onMove={onMove}
      />
    </SurfaceCard>
  );
}

/** @param {any} props */
export function ProjectBoardColumn({ meta, count, contentRef, isEmpty, children }) {
  return (
    <SurfaceCard
      variant="transparent"
      elevation="none"
      padding={0}
      className="project-board-column"
      data-kanban-column={meta.id}
    >
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider padding={3}>
            <AstryxHStack hAlign="between" vAlign="center">
              <AstryxHStack gap={2} vAlign="center">
                <StatusDot variant={meta.variant} label={`${meta.title}状态`} />
                <AstryxHeading level={4} accessibilityLevel={2}>
                  {meta.title}
                </AstryxHeading>
                <InfoTip content={meta.tooltip} label={`关于${meta.title}`} />
              </AstryxHStack>
              <Badge variant="neutral" label={String(count)} />
            </AstryxHStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent ref={contentRef} padding={3}>
            {isEmpty ? (
              <LibraryEmptyState
                isCompact
                className="project-board-column-empty"
                icon={<Glyph name={meta.emptyIcon} size={22} />}
                title={meta.emptyTitle}
                description={meta.emptyDescription}
              />
            ) : null}
            {children}
          </LayoutContent>
        }
      />
    </SurfaceCard>
  );
}
