// @ts-check
import React, { useEffect, useMemo, useState } from 'react';
import {
  AspectRatio,
  Badge as RawBadge,
  Button as RawButton,
  Center,
  ClickableCard as RawClickableCard,
  Grid,
  Heading,
  HStack,
  LibraryEmptyState,
  SegmentedControl,
  SegmentedControlItem,
  Text as RawText,
  TextInput as RawTextInput,
  VStack,
} from '../ui/controls';
import { Glyph as RawGlyph, ProjectBoardCover as RawProjectBoardCover } from '../ui/icons';
import { StateView as RawStateView } from '../ui';
import { buildProjectUrl, filterProjects, formatLastUsed, formatProjectPath } from './project-list-model.mjs';
import { ThemeToggle } from './theme-toggle';

const Badge = /** @type {import('react').ComponentType<any>} */ (RawBadge);
const Button = /** @type {import('react').ComponentType<any>} */ (RawButton);
const ClickableCard = /** @type {import('react').ComponentType<any>} */ (RawClickableCard);
const Text = /** @type {import('react').ComponentType<any>} */ (RawText);
const TextInput = /** @type {import('react').ComponentType<any>} */ (RawTextInput);
const Glyph = /** @type {import('react').ComponentType<any>} */ (RawGlyph);
const ProjectBoardCover = /** @type {import('react').ComponentType<any>} */ (RawProjectBoardCover);
const StateView = /** @type {import('react').ComponentType<any>} */ (RawStateView);

export function ProjectListPage() {
  const [projects, setProjects] = useState(/** @type {any[] | null} */ (null));
  const [error, setError] = useState('');
  const [query, setQuery] = useState('');
  const [status, setStatus] = useState('all');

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

  const filteredProjects = useMemo(
    () => filterProjects(projects ?? [], { query, status }),
    [projects, query, status],
  );

  if (error) {
    return (
      <Center axis="both" minHeight="100dvh" padding={4}>
        <StateView
          kind="project-list-failed"
          diagnostic={{ summary: error }}
          onReload={() => window.location.reload()}
          onBackToProjects={() => { window.location.href = '/'; }}
        />
      </Center>
    );
  }

  if (projects === null) {
    return (
      <Center axis="both" minHeight="100dvh" padding={4}>
        <Text role="status">正在读取…</Text>
      </Center>
    );
  }

  const search = typeof window !== 'undefined' ? window.location.search : '';
  const hasActiveFilter = query.trim().length > 0 || status !== 'all';

  return (
    <main className="project-library-page">
      <div className="project-library-container">
        <header className="project-library-header">
          <HStack className="project-library-title-bar" align="center" justify="between" gap={2}>
            <HStack align="center" gap={1.5}>
              <Heading level={1} className="project-library-title">项目</Heading>
              <Badge variant="neutral" label={String(projects.length)} />
            </HStack>
            <ThemeToggle />
          </HStack>

          <HStack className="project-library-toolbar" align="center" justify="between" gap={2} wrap="wrap">
            <div className="project-library-search">
              <TextInput
                type="search"
                label="搜索项目"
                isLabelHidden
                size="sm"
                width="100%"
                value={query}
                onChange={setQuery}
                placeholder="搜索项目名、路径或目录…"
                startIcon={<Glyph name="Search" size={14} />}
                hasClear
              />
            </div>
            <SegmentedControl
              size="sm"
              label="项目状态"
              value={status}
              onChange={setStatus}
            >
              <SegmentedControlItem value="all" label="全部" />
              <SegmentedControlItem value="loaded" label="运行中" />
            </SegmentedControl>
          </HStack>
        </header>

        {projects.length === 0 ? (
          <div className="project-library-empty">
            <LibraryEmptyState
              icon={<Glyph name="FolderOpen" size={24} />}
              title="暂无项目"
            />
          </div>
        ) : filteredProjects.length === 0 ? (
          <div className="project-library-empty">
            <LibraryEmptyState
              icon={<Glyph name="Search" size={24} />}
              title="未找到匹配项目"
              actions={hasActiveFilter ? (
                <Button
                  size="sm"
                  variant="ghost"
                  label="清除筛选"
                  onClick={() => {
                    setQuery('');
                    setStatus('all');
                  }}
                />
              ) : undefined}
            />
          </div>
        ) : (
          <nav className="project-library-grid" aria-label="项目列表">
            <Grid columns={{ minWidth: 280, max: 3 }} gap={3}>
              {filteredProjects.map(project => {
                const title = project.title || project.slug;
                const loaded = Boolean(project.loaded);
                const boardCount = Number.isFinite(Number(project.boardCount)) ? Number(project.boardCount) : 0;
                const href = buildProjectUrl(project, search);
                const lastUsedLabel = formatLastUsed(project.lastUsedAt);
                const hasLastUsed = Boolean(lastUsedLabel && lastUsedLabel !== '—');
                const shortDir = formatProjectPath(project.projectDir);

                return (
                  <ClickableCard
                    key={project.slug}
                    className="project-library-card"
                    label={title}
                    href={href}
                    padding={0}
                    elevation="low"
                  >
                    <AspectRatio ratio={16 / 9} className="project-library-card-cover-box">
                      <ProjectBoardCover boardCount={boardCount} loaded={loaded} />
                    </AspectRatio>
                    <VStack className="project-library-card-body" gap={1.5} padding={2}>
                      <HStack className="project-library-card-title-row" align="center" justify="between" gap={1}>
                        <Text
                          as="h2"
                          className="project-library-card-title"
                          type="title"
                          maxLines={1}
                          title={title}
                        >
                          {title}
                        </Text>
                        <Badge
                          variant={loaded ? 'success' : 'neutral'}
                          label={loaded ? '运行中' : '未运行'}
                        />
                      </HStack>

                      <HStack className="project-library-card-meta" align="center" gap={2} wrap="wrap">
                        <HStack align="center" gap={0.5}>
                          <Glyph name="Layers" size={13} />
                          <Text size="sm" color="secondary">{`${boardCount} 个画板`}</Text>
                        </HStack>
                        {hasLastUsed && (
                          <HStack align="center" gap={0.5}>
                            <Glyph name="Clock" size={13} />
                            <Text size="sm" color="secondary">{lastUsedLabel}</Text>
                          </HStack>
                        )}
                      </HStack>

                      {shortDir && (
                        <HStack
                          className="project-library-card-path"
                          align="center"
                          gap={0.5}
                          title={project.projectDir || ''}
                        >
                          <Glyph name="Folder" size={13} />
                          <Text
                            as="code"
                            type="mono"
                            color="tertiary"
                            className="project-library-card-path-text"
                            maxLines={1}
                          >
                            {shortDir}
                          </Text>
                        </HStack>
                      )}

                      <HStack className="project-library-card-footer" align="center" justify="end" gap={1}>
                        <HStack className="project-library-card-open" align="center" gap={0.5}>
                          <Text size="sm" weight="medium">打开画布</Text>
                          <Glyph name="ArrowRight" size={14} />
                        </HStack>
                      </HStack>
                    </VStack>
                  </ClickableCard>
                );
              })}
            </Grid>
          </nav>
        )}
      </div>
    </main>
  );
}
