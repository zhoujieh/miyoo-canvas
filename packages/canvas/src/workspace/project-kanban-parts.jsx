// @ts-check
import React, { useMemo } from 'react';
import {
  Badge as RawBadge,
  HStack,
  InfoTip as RawInfoTip,
  Layout as RawLayout,
  LayoutContent as RawLayoutContent,
  LayoutHeader as RawLayoutHeader,
  LibraryEmptyState as RawLibraryEmptyState,
  MoreMenu as RawMoreMenu,
  StatusDot as RawStatusDot,
  SurfaceCard as RawSurfaceCard,
  Text as RawText,
  VStack,
} from '../ui/controls';
import { Glyph as RawGlyph } from '../ui/icons';
import {
  PROJECT_KANBAN_COLUMNS,
  formatLastUsed,
  formatProjectPath,
} from './project-list-model.mjs';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const InfoTip = /** @type {import('react').ComponentType<any>} */ (RawInfoTip);
const Layout = /** @type {import('react').ComponentType<any>} */ (RawLayout);
const LayoutContent = /** @type {import('react').ComponentType<any>} */ (RawLayoutContent);
const LayoutHeader = /** @type {import('react').ComponentType<any>} */ (RawLayoutHeader);
const LibraryEmptyState = /** @type {import('react').ComponentType<any>} */ (RawLibraryEmptyState);
const MoreMenu = /** @type {import('react').ComponentType<any>} */ (RawMoreMenu);
const StatusDot = /** @type {import('react').ComponentType<any>} */ (RawStatusDot);
const SurfaceCard = /** @type {import('react').ComponentType<any>} */ (RawSurfaceCard);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);

/** @param {any} props */
export function ProjectCardBody({ project, stage, onOpen, onMove }) {
  const title = project.title || project.slug;
  const loaded = Boolean(project.loaded);
  const boardCount = Number.isFinite(Number(project.boardCount)) ? Number(project.boardCount) : 0;
  const lastUsedLabel = formatLastUsed(project.lastUsedAt);
  const hasLastUsed = Boolean(lastUsedLabel && lastUsedLabel !== '—');
  const shortDir = formatProjectPath(project.projectDir);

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
    <VStack gap={1.5}>
      <HStack align="center" justify="between" gap={1}>
        <HStack align="center" gap={1} wrap="wrap">
          <Badge variant={loaded ? 'success' : 'neutral'} label={loaded ? '运行中' : '未运行'} />
          <Badge variant="neutral" label={`${boardCount} 个画板`} />
        </HStack>
        <div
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
        </div>
      </HStack>

      <VStack gap={0.5} className="project-board-card-main">
        <Text as="h3" type="title" maxLines={1} title={title} className="project-board-card-title">
          {title}
        </Text>
        {shortDir && (
          <HStack align="center" gap={0.5} className="project-board-card-path" title={project.projectDir || ''}>
            <Glyph name="Folder" size={13} />
            <Text as="code" type="mono" color="tertiary" maxLines={1} className="project-board-card-path-text">
              {shortDir}
            </Text>
          </HStack>
        )}
      </VStack>

      <HStack align="center" gap={0.5} className="project-board-card-footer">
        <Glyph name="Clock" size={12} />
        <Text size="sm" color="secondary">{hasLastUsed ? lastUsedLabel : '暂无记录'}</Text>
      </HStack>
    </VStack>
  );
}

/** @param {any} props */
export function ProjectBoardCard({ project, stage, cardRef, onPointerDown, onOpen, onMove, isCarried = false }) {
  const title = project.title || project.slug;
  return (
    <SurfaceCard
      ref={cardRef}
      padding={3}
      elevation="low"
      className="project-board-card"
      data-project-slug={project.slug}
      data-project-stage={stage}
      data-carried={isCarried ? 'true' : undefined}
      role="link"
      tabIndex={0}
      aria-label={title}
      onPointerDown={(/** @type {any} */ event) => onPointerDown(event, project)}
      onKeyDown={(/** @type {any} */ event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          onOpen(project);
        }
      }}
    >
      <ProjectCardBody project={project} stage={stage} onOpen={onOpen} onMove={onMove} />
    </SurfaceCard>
  );
}

/** @param {any} props */
export function ProjectBoardColumn({ meta, count, contentRef, isEmpty, children }) {
  return (
    <SurfaceCard
      variant="muted"
      padding={0}
      className="project-board-column"
      data-kanban-column={meta.id}
    >
      <Layout
        height="fill"
        header={
          <LayoutHeader hasDivider padding={3}>
            <HStack align="center" justify="between" gap={1}>
              <HStack align="center" gap={1}>
                <StatusDot variant={meta.variant} label={`${meta.title}状态`} />
                <Text as="h2" type="title" className="project-board-column-title">{meta.title}</Text>
                <InfoTip content={meta.tooltip} label={`关于${meta.title}`} size="sm" />
              </HStack>
              <Badge variant="neutral" label={String(count)} />
            </HStack>
          </LayoutHeader>
        }
        content={
          <LayoutContent ref={contentRef} padding={2} className="project-board-column-content">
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
