import { FACE_HOLD_MS, MASK_PRESETS } from "./config.js";
import { ctx, setStatus } from "./dom.js";
import { state } from "./state.js";
import { loadLocalImage, mapLandmarkToCanvas } from "./utils.js";

// Shortest-angle interpolation so head tilt wraps smoothly around +/-PI
export function lerpAngle(a, b, t) {
  let diff = b - a;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  return a + diff * t;
}

// True continuous One-Euro Filter (zero stick-slip deadzone steps!)
function createOneEuroFilter(minCutoff, beta, dCutoff) {
  let prevX = null;
  let prevDx = 0;
  const alphaFor = function (cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / Math.max(0.001, dt));
  };
  return {
    reset: function () {
      prevX = null;
      prevDx = 0;
    },
    filter: function (x, dt, isAngle) {
      if (prevX === null) {
        prevX = x;
        prevDx = 0;
        return x;
      }
      let diff = x - prevX;
      if (isAngle) {
        while (diff > Math.PI) diff -= Math.PI * 2;
        while (diff < -Math.PI) diff += Math.PI * 2;
      }
      const dx = diff / Math.max(0.001, dt);
      const aD = alphaFor(dCutoff, dt);
      const edx = prevDx + (dx - prevDx) * aD;
      prevDx = edx;

      const cutoff = minCutoff + beta * Math.abs(edx);
      const a = alphaFor(cutoff, dt);
      const nextX = prevX + diff * a;
      prevX = nextX;
      return nextX;
    }
  };
}

const MASK_VERTICAL_OFFSET = 0.10;
const maskFilterX = createOneEuroFilter(0.9, 0.018, 1.0);
const maskFilterY = createOneEuroFilter(0.9, 0.018, 1.0);
const maskFilterW = createOneEuroFilter(0.35, 0.006, 1.0);
const maskFilterH = createOneEuroFilter(0.35, 0.006, 1.0);
const maskFilterAngle = createOneEuroFilter(0.8, 0.12, 1.0);

let lastMaskDrawTime = 0;

export function resetMaskFilters() {
  state.smoothMaskPose = null;
  lastMaskDrawTime = 0;
  maskFilterX.reset();
  maskFilterY.reset();
  maskFilterW.reset();
  maskFilterH.reset();
  maskFilterAngle.reset();
}

// Load & cache a mask preset by id ("harley", "blonde", "dark", "cyber", or "off")
export function setActiveMask(maskId) {
  state.currentMaskId = maskId;
  if (maskId === "off") {
    state.maskEnabled = false;
    resetMaskFilters();
    setStatus("Face mask disabled");
    return;
  }
  const preset = MASK_PRESETS[maskId] || MASK_PRESETS.harley;
  state.maskEnabled = true;

  const cached = state.maskCache.get(maskId);
  if (cached) {
    state.maskImage = cached;
    state.maskLoaded = true;
    setStatus("Mask: " + preset.label);
    return;
  }

  state.maskLoaded = false;
  loadLocalImage(
    preset.url,
    function (img) {
      state.maskCache.set(maskId, img);
      if (state.currentMaskId === maskId) {
        state.maskImage = img;
        state.maskLoaded = true;
      }
    },
    function () {
      if (state.currentMaskId === maskId) {
        state.maskLoaded = false;
      }
    }
  );
}

// Preload default & alternate mask textures so switching is instant
export function initFaceMask() {
  setActiveMask(state.currentMaskId);
  Object.keys(MASK_PRESETS).forEach(function (id) {
    if (id === state.currentMaskId || state.maskCache.has(id)) return;
    const p = MASK_PRESETS[id];
    loadLocalImage(p.url, function (img) {
      state.maskCache.set(id, img);
    });
  });
}

// Draw rigid full-head replacement image (NO stretching, NO expression warping)
// sized directly from the real hair + face-skin bounding box detected by selfie_multiclass!
// 2D fallback renderer: uses eye-line roll and the fused head box. The 3D pose
// (state.facePose.yaw/pitch/roll, position, scale) is filtered separately in
// pose.js and exposed for the future 3D head renderer.
export function drawFullHeadReplacement(faceLm, headBox, vt, dt, now) {
  if (!state.maskEnabled || !state.maskLoaded || !state.maskImage) return;
  const maskImage = state.maskImage;
  const nowMs = now == null ? performance.now() : now;

  // Hard resync: after a gap longer than FACE_HOLD_MS, discard stale filter
  // history so the mask snaps to the new pose instead of gliding across.
  if (lastMaskDrawTime > 0 && nowMs - lastMaskDrawTime > FACE_HOLD_MS) {
    resetMaskFilters();
  }

  let targetX = null;
  let targetY = null;
  let targetW = null;
  let targetH = null;
  let targetAngle = 0;

  const imgAspect = maskImage.naturalHeight / maskImage.naturalWidth;

  // Head roll tilt angle from FaceLandmarker (when visible)
  if (faceLm && faceLm.length >= 455) {
    const rOuter = mapLandmarkToCanvas(faceLm[33], vt);
    const rInner = mapLandmarkToCanvas(faceLm[133], vt);
    const lInner = mapLandmarkToCanvas(faceLm[362], vt);
    const lOuter = mapLandmarkToCanvas(faceLm[263], vt);
    const eyeA = { x: (rOuter.x + rInner.x) * 0.5, y: (rOuter.y + rInner.y) * 0.5 };
    const eyeB = { x: (lInner.x + lOuter.x) * 0.5, y: (lInner.y + lOuter.y) * 0.5 };
    const leftEye = eyeA.x < eyeB.x ? eyeA : eyeB;
    const rightEye = eyeA.x < eyeB.x ? eyeB : eyeA;
    targetAngle = Math.atan2(rightEye.y - leftEye.y, rightEye.x - leftEye.x);
  }

  if (headBox) {
    // Exact full-head bounding box (hair + face combined!) with gentle coverage margin
    const coverScale = Math.max((headBox.w * 1.18) / maskImage.naturalWidth, (headBox.h * 1.14) / maskImage.naturalHeight);
    targetW = maskImage.naturalWidth * coverScale;
    targetH = maskImage.naturalHeight * coverScale;
    targetX = headBox.cx;
    targetY = headBox.cy;
  } else if (faceLm && faceLm.length >= 455) {
    // Fallback if multiclass head box isn't available yet
    const forehead = mapLandmarkToCanvas(faceLm[10], vt);
    const chin = mapLandmarkToCanvas(faceLm[152], vt);
    const faceH = Math.hypot(chin.x - forehead.x, chin.y - forehead.y);
    targetH = faceH * 1.65;
    targetW = targetH / imgAspect;
    targetX = (forehead.x + chin.x) * 0.5;
    targetY = (forehead.y + chin.y) * 0.5 - faceH * 0.08;
  } else {
    return;
  }

  // Nudge the mask slightly downward so the chin is fully covered
  targetY += targetH * MASK_VERTICAL_OFFSET;

  // Continuous One-Euro filtering: silky-smooth motion with zero deadzone stepping
  const pose = state.facePose;
  state.smoothMaskPose = {
    x: maskFilterX.filter(targetX, dt, false),
    y: maskFilterY.filter(targetY, dt, false),
    w: maskFilterW.filter(targetW, dt, false),
    h: maskFilterH.filter(targetH, dt, false),
    angle: maskFilterAngle.filter(targetAngle, dt, true),
    yaw: pose ? pose.yaw : null,
    pitch: pose ? pose.pitch : null,
    roll: pose ? pose.roll : null,
    pose3d: pose || null
  };
  lastMaskDrawTime = nowMs;

  ctx.save();
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = "high";
  ctx.translate(state.smoothMaskPose.x, state.smoothMaskPose.y);
  ctx.rotate(state.smoothMaskPose.angle);
  ctx.drawImage(
    maskImage,
    -state.smoothMaskPose.w * 0.5,
    -state.smoothMaskPose.h * 0.5,
    state.smoothMaskPose.w,
    state.smoothMaskPose.h
  );
  ctx.restore();
}
