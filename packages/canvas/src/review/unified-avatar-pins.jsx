// @ts-check
/**
 * 统一头像钉兼容出口（实体已迁入 `.canvas-plane` 世界锚点层 `world-avatar-pins.jsx`）。
 */
/** @public */
export {
  WorldAvatarPinLayer,
  WorldAvatarPinLayer as UnifiedAvatarPinsPortal,
  WorldAvatarPinStage,
  WorldAvatarPinStage as UnifiedAvatarPinStage,
  clearDoneStyleRulesOnBridges,
  computeWorldPinEntries,
  createEventDrivenPinScheduler,
  projectUnifiedPinToScreen,
  undoPendingStyleItems,
} from './world-avatar-pins';
