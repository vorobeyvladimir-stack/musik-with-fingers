import { buildScale } from "./config.js";

// Single shared mutable state for the canvas app.
// Kept in one place so frame-loop systems (vision, masks, strings, backgrounds)
// can cooperate without prop-drilling dozens of mutable variables.
export const state = {
  // Viewport
  viewWidth: window.innerWidth,
  viewHeight: window.innerHeight,

  // Music
  currentKey: "C",
  currentScale: buildScale("C"),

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
  detectedHeadBox: null,
  lastHeadBoxTime: 0,
  emaHeadCount: 0,
  lastHeadOccluded: false,
  segIsMulticlass: false,

  // Camera / MediaPipe detection freshness
  cameraActive: false,
  lastDetectTime: 0,
  lastFaceDetectTime: 0,
  lastLandmarks: [],
  lastFaceLandmarks: null,

  // Hand interaction / strings / particles
  activeDraft: null,
  isPinchingPair: false,
  prevTips: new Map(),
  prevPointer: null,
  strings: [],
  particles: []
};
