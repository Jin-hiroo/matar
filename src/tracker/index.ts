/**
 * Tracker (ARCHITECTURE.md §6, §8). The lead re-exports `createTracker` and
 * `listCameras` from `src/index.ts`.
 */
export { createTracker, type TrackerEnv } from './tracker.js';
export { canvasFrameSource, defaultFrameSource, type FrameSource } from './grab.js';
