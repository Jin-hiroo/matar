/**
 * Camera (ARCHITECTURE.md §6.1, §6.4): `getUserMedia` constraints, lens
 * pinning as a pure decision, `listCameras`, a shorter exposure, and error codes. The lead
 * re-exports the public parts (`listCameras`) from `src/index.ts`.
 */
export { cameraConstraints, type CameraRequest } from './constraints.js';
export { currentPlatform, detectPlatform, type Platform } from './platform.js';
export {
  androidBackCameraIndex,
  chooseLens,
  classifyLensLabel,
  type LensDecision,
  type TrackLensInfo,
} from './lens.js';
export { cameraErrorCode, checkCameraEnvironment, MatarError, toCameraError } from './errors.js';
export { listCameras, toCameraList, type CameraInfo } from './list.js';
export { EXPOSURE_ATTEMPTS, ExposureKeeper, shortenExposure } from './exposure.js';
export {
  openCamera,
  reopenCamera,
  stopStream,
  type MediaDevicesLike,
  type OpenedCamera,
} from './open.js';
