// @ts-check
import React, { useState } from 'react';
import { IconButton as _IconButton, VStack } from '../ui/controls';
import { Field as _Field } from '../ui';
import { Glyph as _Glyph } from '../ui/icons';
import { InspectorSection as _InspectorSection, stepNumericValue } from '../inspector/canvas-inspector-controls';
import { usePanelState } from '../ui/use-panel-state';
import {
  alignBoards,
  boardSpacing,
  distributeBoards,
  resolveAlignedOverlaps,
  spaceBoards,
} from '../canvas/board-selection.mjs';
import { planArrangedNodesWithSectionExpand } from '../history/canvas-commands.mjs';
import { categoryForDevice, defaultDeviceForCategory, deviceSelectorCategory } from './devices.mjs';
import { DeviceSelector } from './device-selector';
import { deviceValue } from './board-properties';
import { sameJson as same } from '../canvas/shared-utils.mjs';

const IconButton = /** @type {any} */ (_IconButton);
const Field = /** @type {any} */ (_Field);
const Glyph = /** @type {any} */ (_Glyph);
const InspectorSection = /** @type {any} */ (_InspectorSection);

const batchGroups = ['排列', '设备'];
const allEqual = (/** @type {any} */ list) => list.length > 0 && list.every((/** @type {any} */ value) => value === list[0]);
const allEqualJson = (/** @type {any} */ list) => list.length > 0 && list.every((/** @type {any} */ value) => same(value, list[0]));

const arrangeActions = [
  { id: 'left', kind: 'align', label: '左对齐', icon: 'AlignStartVertical' },
  { id: 'center-x', kind: 'align', label: '水平居中', icon: 'AlignCenterVertical' },
  { id: 'right', kind: 'align', label: '右对齐', icon: 'AlignEndVertical' },
  { id: 'horizontal', kind: 'distribute', label: '水平等距分布', icon: 'AlignHorizontalSpaceBetween', minCount: 3 },
  { id: 'top', kind: 'align', label: '顶对齐', icon: 'AlignStartHorizontal' },
  { id: 'center-y', kind: 'align', label: '垂直居中', icon: 'AlignCenterHorizontal' },
  { id: 'bottom', kind: 'align', label: '底对齐', icon: 'AlignEndHorizontal' },
  { id: 'vertical', kind: 'distribute', label: '垂直等距分布', icon: 'AlignVerticalSpaceBetween', minCount: 3 },
];

export function BatchBoardProperties(/** @type {any} */ {
  data,
  selectedIds,
  boards,
  history,
  boardMoves,
  canMoveBoards,
}) {
  const [expanded, setExpanded] = /** @type {[string[], (next: any) => void]} */ (usePanelState('miyoo-batch-board-groups', batchGroups));
  const [sizeDraft, setSizeDraft] = useState(/** @type {any} */ (null));
  const [gapDraft, setGapDraft] = useState(/** @type {any} */ (null));

  const selectedBoards = selectedIds.map((/** @type {any} */ id) => boards.get(id)).filter(Boolean);
  const sceneById = new Map((data.canvas?.scenes ?? []).map((/** @type {any} */ scene) => [scene.id, scene]));
  const selectedPairs = selectedBoards
    .map((/** @type {any} */ board) => ({ board, scene: sceneById.get(board.id) }))
    .filter((/** @type {any} */ pair) => Boolean(pair.scene));

  if (selectedPairs.length < 2) return null;

  const defaultDevice = data.canvas?.defaults?.device ?? 'phone';
  const categories = selectedPairs.map((/** @type {any} */ { scene }) => deviceSelectorCategory(scene.device ?? defaultDevice, data.devices));
  const sharedCategory = sizeDraft ? 'custom' : (allEqual(categories) ? categories[0] : '');
  const resolvedDevices = selectedPairs.map((/** @type {any} */ { scene }) => scene.device ?? defaultDevice);
  const sharedDevice = allEqualJson(resolvedDevices) ? resolvedDevices[0] : null;
  const followingDefault = selectedPairs.every((/** @type {any} */ { scene }) => !scene.device && !scene.context?.orientation);
  const orientations = selectedPairs.map((/** @type {any} */ { board }) => board.device.orientation);
  const sharedOrientation = allEqual(orientations) ? orientations[0] : 'portrait';
  const allPc = selectedPairs.every((/** @type {any} */ { board }) => board.device.isPc);
  const orientationLocked = selectedPairs.every((/** @type {any} */ { board }) => board.device.orientationLocked);

  const widths = selectedPairs.map((/** @type {any} */ { board }) => Math.round(board.w));
  const heights = selectedPairs.map((/** @type {any} */ { board }) => Math.round(board.h));
  const sharedWidth = allEqual(widths) ? String(widths[0]) : '';
  const sharedHeight = allEqual(heights) ? String(heights[0]) : '';
  const resolvedRadii = selectedPairs.map((/** @type {any} */ { scene }) => {
    const raw = scene.radius ?? (typeof scene.device === 'object' ? scene.device?.radius : undefined);
    return Number.isFinite(raw) ? raw : null;
  });
  const sharedRadius = allEqual(resolvedRadii) ? resolvedRadii[0] : undefined;

  const widthValue = sizeDraft ? sizeDraft.w : sharedWidth;
  const heightValue = sizeDraft ? sizeDraft.h : sharedHeight;
  const count = selectedPairs.length;

  const movingBoards = selectedPairs.map((/** @type {any} */ pair) => pair.board);
  const spacing = boardSpacing(movingBoards);
  const spacingIds = selectedIds.join(',');
  const activeGapDraft = gapDraft && gapDraft.ids === spacingIds ? gapDraft : null;
  const gapDisabled = !canMoveBoards || Boolean(boardMoves.pending);
  const gapAxes = [
    spacing.kind !== 'column' && { axis: 'horizontal', label: '水平间距', icon: 'AlignHorizontalSpaceBetween' },
    spacing.kind !== 'row' && { axis: 'vertical', label: '垂直间距', icon: 'AlignVerticalSpaceBetween' },
  ].filter(Boolean);

  const section = (/** @type {any} */ title, /** @type {any} */ content) => (
    <InspectorSection
      title={title}
      expanded={expanded.includes(title)}
      onToggle={() => setExpanded(expanded.includes(title) ? expanded.filter((/** @type {any} */ group) => group !== title) : [...expanded, title])}
    >
      {content}
    </InspectorSection>
  );

  async function commitArrangedPositions(/** @type {any} */ moving, /** @type {any} */ previousById, /** @type {any} */ nextPositions) {
    const arrangedItems = planArrangedNodesWithSectionExpand({
      data,
      model: { boards },
      movingBoards: moving,
      previousById,
      positionsById: nextPositions,
    });
    if (arrangedItems === null) return;
    if (arrangedItems.length > moving.length && typeof boardMoves.moveNodes === 'function') {
      await boardMoves.moveNodes(arrangedItems, boardMoves.etag);
      return;
    }
    await boardMoves.moveBatch(moving, previousById, nextPositions, boardMoves.etag);
  }

  async function handleArrange(/** @type {any} */ action) {
    if (!canMoveBoards) return;
    if (action.minCount && count < action.minCount) return;
    const movingBoards = selectedPairs.map((/** @type {any} */ pair) => pair.board);
    const previousById = Object.fromEntries(movingBoards.map((/** @type {any} */ board) => [board.id, boardMoves.position(board.id)]));
    const allBoards = [...boards.values()];
    const raw = action.kind === 'align'
      ? alignBoards(movingBoards, action.id)
      : distributeBoards(movingBoards, action.id);
    const nextPositions = action.kind === 'align'
      ? resolveAlignedOverlaps(raw, movingBoards, allBoards, action.id)
      : raw;
    await commitArrangedPositions(movingBoards, previousById, nextPositions);
  }

  function gapDisplay(/** @type {any} */ axis) {
    if (activeGapDraft?.axis === axis) return activeGapDraft.text;
    const current = /** @type {Record<string, any>} */ (spacing)[axis];
    return current && !current.mixed ? String(current.value) : '';
  }

  async function spaceAlong(/** @type {any} */ axis, /** @type {any} */ gap) {
    if (gapDisabled) return;
    const previousById = Object.fromEntries(movingBoards.map((/** @type {any} */ board) => [board.id, boardMoves.position(board.id)]));
    const positions = spaceBoards(movingBoards, { [axis]: gap });
    await commitArrangedPositions(movingBoards, previousById, positions);
  }

  async function commitGap(/** @type {any} */ axis, /** @type {any} */ text) {
    setGapDraft(null);
    const trimmed = text.trim();
    if (!/^\d+$/.test(trimmed)) return;
    await spaceAlong(axis, Number(trimmed));
  }

  function onGapKeyDown(/** @type {any} */ event, /** @type {any} */ axis) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void commitGap(axis, event.currentTarget.value);
      return;
    }
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const typed = Number(event.currentTarget.value);
    const current = /** @type {Record<string, any>} */ (spacing)[axis];
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(typed)
      ? typed
      : (current?.value ?? 0);
    setGapDraft(null);
    void spaceAlong(axis, /** @type {any} */ (stepNumericValue)(Math.round(base), event.key === 'ArrowUp' ? 1 : -1, { shift: event.shiftKey, min: 0 }));
  }

  function onGapBlur(/** @type {any} */ event, /** @type {any} */ axis) {
    const text = event.currentTarget.value;
    if (activeGapDraft?.axis !== axis || text.trim() === gapDisplay(axis).trim()) {
      setGapDraft(null);
      return;
    }
    void commitGap(axis, text);
  }

  async function commitUpdates(/** @type {any} */ updates) {
    if (!updates.length) return;
    const result = await history.saveBatch(updates);
    setSizeDraft(null);
    if (!result?.ok) history.report(result);
  }

  async function selectCategory(/** @type {any} */ nextCategory) {
    setSizeDraft(null);
    if (nextCategory === sharedCategory) return;
    if (nextCategory === 'custom') {
      const updates = selectedPairs.map((/** @type {any} */ { board, scene }) => {
        /** @type {Record<string, any>} */
        const changes = { device: { w: Math.round(board.w), h: Math.round(board.h) } };
        if (scene.context?.orientation) changes.context = { orientation: null };
        return { scene: scene.id, changes };
      });
      await commitUpdates(updates);
      return;
    }
    const nextDevice = defaultDeviceForCategory(nextCategory);
    const updates = selectedPairs.map((/** @type {any} */ { scene }) => {
      const prevBaseCategory = categoryForDevice(scene.device ?? defaultDevice, data.devices);
      /** @type {Record<string, any>} */
      const changes = { device: nextDevice };
      if (prevBaseCategory === 'pc' && nextCategory !== 'pc' && scene.context?.orientation) {
        changes.context = { orientation: null };
      }
      return { scene: scene.id, changes };
    });
    await commitUpdates(updates);
  }

  async function selectDevice(/** @type {any} */ nextDevice) {
    setSizeDraft(null);
    const updates = selectedPairs.map((/** @type {any} */ { scene }) => ({ scene: scene.id, changes: { device: nextDevice } }));
    await commitUpdates(updates);
  }

  async function saveOrientation(/** @type {any} */ nextOrientation) {
    const updates = [];
    for (const { board, scene } of selectedPairs) {
      if (board.device.isPc || board.device.orientationLocked) continue;
      if (board.device.orientation === nextOrientation) continue;
      const defaultOrientation = board.device.defaultOrientation ?? 'portrait';
      const targetOrientation = nextOrientation === defaultOrientation ? null : nextOrientation;
      if (!scene.device) {
        updates.push({
          scene: scene.id,
          changes: { device: defaultDevice, context: { orientation: targetOrientation } },
        });
      } else {
        updates.push({
          scene: scene.id,
          changes: { context: { orientation: targetOrientation } },
        });
      }
    }
    await commitUpdates(updates);
  }

  async function saveRadius(/** @type {any} */ nextRadius) {
    const updates = selectedPairs.map((/** @type {any} */ { scene }) => {
      /** @type {Record<string, any>} */
      const changes = { radius: nextRadius };
      if (nextRadius === null && typeof scene.device === 'object' && Object.hasOwn(scene.device, 'radius')) {
        changes.device = { ...scene.device, radius: null };
      }
      return { scene: scene.id, changes };
    });
    await commitUpdates(updates);
  }

  async function followDefault() {
    setSizeDraft(null);
    const updates = selectedPairs
      .filter((/** @type {any} */ { scene }) => Boolean(scene.device || scene.context?.orientation))
      .map((/** @type {any} */ { scene }) => ({
        scene: scene.id,
        changes: {
          device: null,
          ...(scene.context?.orientation !== undefined ? { context: { orientation: null } } : {}),
        },
      }));
    await commitUpdates(updates);
  }

  function updateDraft(/** @type {any} */ patch) {
    setSizeDraft((/** @type {any} */ old) => ({
      w: old ? old.w : sharedWidth,
      h: old ? old.h : sharedHeight,
      ...patch,
    }));
  }

  function stepDimension(/** @type {any} */ event, /** @type {any} */ currentText, /** @type {any} */ fallback, /** @type {any} */ apply) {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === 'Enter') {
      event.preventDefault();
      void commitSize();
      return;
    }
    if (event.key === 'Escape' && sizeDraft) {
      event.stopPropagation();
      setSizeDraft(null);
      return;
    }
    if (history.pending || event.altKey || event.ctrlKey || event.metaKey) return;
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const typed = Number(event.currentTarget.value);
    const base = event.currentTarget.value.trim() !== '' && Number.isFinite(typed)
      ? typed
      : (currentText !== '' && Number.isFinite(Number(currentText)) ? Number(currentText) : fallback);
    if (!Number.isFinite(base)) return;
    apply(String(/** @type {any} */ (stepNumericValue)(base, event.key === 'ArrowUp' ? 1 : -1, { shift: event.shiftKey, min: 1, max: 4096 })));
  }

  async function commitSize(/** @type {any} */ event = undefined) {
    event?.preventDefault();
    if (!sizeDraft || history.pending) return;
    const rawW = sizeDraft.w.trim();
    const rawH = sizeDraft.h.trim();
    if (!rawW && !rawH) {
      setSizeDraft(null);
      return;
    }
    try {
      const updates = selectedPairs.map((/** @type {any} */ { board, scene }) => {
        const wText = rawW || String(Math.round(board.w));
        const hText = rawH || String(Math.round(board.h));
        const parsed = deviceValue(`${wText} × ${hText}`);
        /** @type {Record<string, any>} */
        const changes = { device: parsed };
        if (scene.context?.orientation) changes.context = { orientation: null };
        return { scene: scene.id, changes };
      });
      await commitUpdates(updates);
    } catch {
      setSizeDraft(null);
    }
  }

  return (
    <VStack gap={0} className="inspector-fields ui-board-properties" data-batch-board-panel="">
      {section('排列', (
        <div className="ui-board-align-grid ui-panel-grid-span-2" role="group" aria-label="对齐与分布">
          {arrangeActions.map((/** @type {any} */ action) => (
            <IconButton
              key={action.id}
              size="sm"
              variant="secondary"
              className="ui-board-align-btn"
              data-batch-arrange={action.id}
              label={action.label}
              title={action.label}
              icon={<Glyph name={action.icon} />}
              isDisabled={!canMoveBoards || Boolean(action.minCount && count < action.minCount)}
              onClick={() => { void handleArrange(action); }}
            />
          ))}
          {gapAxes.length > 0 && (
            <div className="ui-board-dimensions ui-panel-grid-row" data-batch-spacing={spacing.kind}>
              {gapAxes.map((/** @type {any} */ { axis, label, icon }) => (
                <Field key={axis} icon={<Glyph name={icon} size={14} />} aria-label={label} inputMode="numeric"
                  data-batch-gap={axis} value={gapDisplay(axis)}
                  placeholder={/** @type {Record<string, any>} */ (spacing)[axis]?.mixed ? '混合' : undefined}
                  disabled={gapDisabled}
                  onChange={(/** @type {any} */ event) => setGapDraft({ axis, text: event.target.value, ids: spacingIds })}
                  onKeyDown={(/** @type {any} */ event) => onGapKeyDown(event, axis)}
                  onBlur={(/** @type {any} */ event) => onGapBlur(event, axis)} />
              ))}
            </div>
          )}
        </div>
      ))}
      <form onSubmit={commitSize} onKeyDown={(/** @type {any} */ event) => {
        if (event.key === 'Enter' && (event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
      }}>
        <VStack gap={1}>
          {section('设备', (
            <DeviceSelector
              device={sharedDevice}
              category={sharedCategory}
              devicePlaceholder={sharedDevice ? undefined : '混合设备'}
              widthPlaceholder={sharedWidth ? undefined : '混合'}
              heightPlaceholder={sharedHeight ? undefined : '混合'}
              customDevices={data.devices}
              orientation={sharedOrientation}
              isPc={allPc}
              orientationLocked={orientationLocked}
              width={widthValue}
              height={heightValue}
              radius={sharedRadius}
              radiusPlaceholder={sharedRadius === undefined ? '混合' : undefined}
              hasDraftSize={Boolean(sizeDraft)}
              followingDefault={followingDefault}
              canSetAsDefault={false}
              disabled={history.pending}
              readOnly={history.pending}
              onCategory={(/** @type {any} */ next) => { void selectCategory(next); }}
              onSelect={(/** @type {any} */ next) => { void selectDevice(next); }}
              onOrientation={(/** @type {any} */ next) => { void saveOrientation(next); }}
              onRadiusSelect={(/** @type {any} */ next) => { void saveRadius(next); }}
              onFollowDefault={() => { void followDefault(); }}
              onWidthChange={(/** @type {any} */ event) => updateDraft({ w: event.target.value })}
              onHeightChange={(/** @type {any} */ event) => updateDraft({ h: event.target.value })}
              onWidthBlur={() => { if (sizeDraft) void commitSize(); }}
              onHeightBlur={() => { if (sizeDraft) void commitSize(); }}
              onWidthKeyDown={(/** @type {any} */ event) => stepDimension(event, widthValue, widths[0], (/** @type {any} */ next) => updateDraft({ w: next }))}
              onHeightKeyDown={(/** @type {any} */ event) => stepDimension(event, heightValue, heights[0], (/** @type {any} */ next) => updateDraft({ h: next }))}
            />
          ))}
        </VStack>
      </form>
    </VStack>
  );
}
