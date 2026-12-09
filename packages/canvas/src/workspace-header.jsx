import React from 'react';
import { ChevronDown } from 'lucide-react';
import { Button } from '@astryxdesign/core/Button';
import { Heading } from '@astryxdesign/core/Heading';
import { HStack } from '@astryxdesign/core/HStack';
import { Icon } from '@astryxdesign/core/Icon';
import { LayoutHeader } from '@astryxdesign/core/Layout';
import { VStack } from '@astryxdesign/core/VStack';

export function WorkspaceHeader({ title, onToggleScenes, scenesOpen }) {
  return <LayoutHeader padding={0} className="workspace-topbar">
    <HStack className="workspace-header" align="center" justify="between" gap={2}>
      <HStack align="center" gap={2} className="workspace-project">
        <VStack gap={0} className="workspace-project-text">
          <Heading level={1} maxLines={onToggleScenes ? undefined : 1} className="workspace-title">
            {onToggleScenes
              ? <Button size="sm" variant="ghost" label={title} className="workspace-scene-trigger"
                  aria-label={`${title} · 切换场景`} aria-haspopup="dialog" aria-expanded={scenesOpen}
                  endContent={<Icon icon={ChevronDown} />} onClick={onToggleScenes} />
              : title}
          </Heading>
        </VStack>
      </HStack>
    </HStack>
  </LayoutHeader>;
}
