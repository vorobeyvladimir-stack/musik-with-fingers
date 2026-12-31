import { buildScale, RIFF_PRESETS, TUNINGS } from "./config.js";

// Single shared mutable state for the canvas app.
// Kept in one place so frame-loop systems (vision, masks, strings, backgrounds)
// can cooperate without prop-drilling dozens of mutable variables.
export const state = {
  // Viewport
  viewWidth: window.innerWidth,
  viewHeight: window.innerHeight,

  // Music
  currentKey: "C",
  currentScale: buildScale("C", "standard"),

  // Audio engine v2 (single / power / riff)
  audioMode: "single",
  activeTuningId: "standard",
  customTuningOffsets: TUNINGS.custom.offsets.slice(),
  activeRiffId: RIFF_PRESETS[0].id,
  sequenceMode: "global",
  globalRiffStep: 0,
  perStringSteps: new Map(),
  palmMuteAmount: 0,
  ampProfile: "clean",
  voiceRegistry: new Map(),
  irStatus: "fallback-eq",

  // Background
  customBgImage: null,
  customBgUrl: null,
  defaultBgImage: null,
  defaultBgLoaded: false,
  virtualBgEnabled: true,
  personReady: false,

  // Face masks
  maskImage: null,
  maskLoaded: false,
  maskEnabled: true,
  maskCache: new Map(),
  currentMaskId: "harley",
  smoothMaskPose: null,

  // Segmentation / head tracking
  segImageData: null,
  segHeadBox: null,
  segHeadBoxTime: 0,
  detectedHeadBox: null,
  lastHeadBoxTime: 0,
  emaHeadCount: 0,
  lastHeadOccluded: false,
  segIsMulticlass: false,
  segActive: false,
  segLabels: [],
  lastSegDetectTime: 0,

  // 3D face pose extracted from MediaPipe facialTransformationMatrixes
  // (mirrored into selfie/Three.js renderer coordinates, filtered separately)
  facePose: null,
  lastFaceMatrixTime: 0,

  // Camera / MediaPipe detection freshness
  cameraActive: false,
  lastDetectTime: 0,
  lastFaceDetectTime: 0,
  lastLandmarks: [],
  lastFaceLandmarks: null,
  lastHandedness: [],
  delegates: { hand: null, face: null, seg: null },

  // Hand interaction / strings / particles
  activeDraft: null,
  isPinchingPair: false,
  prevTips: new Map(),
  prevHandTracks: [],
  prevPointer: null,
  activePointerId: null,
  strings: [],
  particles: []
};
