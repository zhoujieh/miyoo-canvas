import React, { useEffect, useState } from 'react';
import { Center, Text } from '../ui/controls';
import { ListRow, PanelHeader, PanelShell } from '../ui';

export function ProjectListPage() {
  const [projects, setProjects] = useState(null);
  const [error, setError] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    fetch('/api/projects', { signal: controller.signal })
      .then(async response => {
        const data = await response.json().catch(() => ({}));
        if (!response.ok) throw new Error(data.message || 'HTTP ' + response.status);
        setProjects(Array.isArray(data.projects) ? data.projects : []);
      })
      .catch(err => {
        if (err.name !== 'AbortError') setError(err.message || '无法读取项目列表');
      });
    return () => controller.abort();
  }, []);

  if (error) {
    return <Center axis="both" minHeight="100dvh" padding={4}>
      <Text role="status">{error}</Text>
    </Center>;
  }
  if (projects === null) {
    return <Center axis="both" minHeight="100dvh" padding={4}>
      <Text role="status">正在读取…</Text>
    </Center>;
  }

  const search = typeof window !== 'undefined' ? window.location.search : '';
  const targetUrl = project => (search && new URLSearchParams(search).has('scene'))
    ? `${project.url}${search}`
    : project.url;

  return <Center axis="both" minHeight="100dvh" padding={4}>
    <PanelShell className="project-list-panel" header={<PanelHeader title="项目" />}>
      {projects.length === 0
        ? <Text role="status">暂无项目</Text>
        : <nav className="project-list-nav" aria-label="项目列表">
            {projects.map(project => (
              <ListRow
                key={project.slug}
                text={project.title || project.slug}
                meta={`/${project.slug}/`}
                onClick={() => window.location.assign(targetUrl(project))}
              />
            ))}
          </nav>}
    </PanelShell>
  </Center>;
}
