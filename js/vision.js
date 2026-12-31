import { LANDMARK_HOLD_MS } from "./config.js";
import {
  cameraBtn,
  personCanvas,
  personCtx,
  segCanvas,
  segCtx,
  setStatus,
  video
} from "./dom.js";
import { state } from "./state.js";
import { mapLandmarkToCanvas } from "./utils.js";
import { ensureAudio } from "./audio.js";
import { resetMaskFilters } from "./masks.js";

// Versioned, same-origin MediaPipe runtime and models (vendored from
// @mediapipe/tasks-vision@0.10.14 and mediapipe-models v1).
const MEDIAPIPE_BUNDLE_URL = new URL("../vendor/mediapipe/vision_bundle.mjs", import.meta.url).href;
const MEDIAPIPE_WASM_URL = new URL("../vendor/mediapipe/wasm", import.meta.url).href;
const HAND_MODEL_URL = new URL("../models/hand_landmarker.task", import.meta.url).href;
const FACE_MODEL_URL = new URL("../models/face_landmarker.task", import.meta.url).href;
const SEGMENTER_MODEL_URL = new URL("../models/selfie_multiclass_256x256.tflite", import.meta.url).href;

let visionModule = null;
let visionResolver = null;
let handLandmarker = null;
let faceLandmarker = null;
let imageSegmenter = null;
let cameraStream = null;
let cameraBusy = false;
let delegateMode = "GPU";
let lastVideoTime = -1;
let lastDetectTs = 0;

// Detect whether any hand overlaps the current head/mask region (occlusion guard)
function isAnyHandOverHead(hands, box, vt) {
  if (!hands || hands.length === 0 || !box || !vt) return false;
  const padX = box.w * 0.58;
  const padY = box.h * 0.58;
  const left = box.cx - padX;
  const right = box.cx + padX;
  const top = box.cy - padY;
  const bottom = box.cy + padY;

  for (let hIdx = 0; hIdx < hands.length; hIdx++) {
    const lm = hands[hIdx];
    for (let i = 0; i < lm.length; i += 2) {
      const p = mapLandmarkToCanvas(lm[i], vt);
      if (p.x >= left && p.x <= right && p.y >= top && p.y <= bottom) {
        return true;
      }
    }
  }
  return false;
}

// Build mirrored person cutout from ImageSegmenter masks.
// With selfie_multiclass_256x256:
//   0=background, 1=hair, 2=body-skin, 3=face-skin, 4=clothes, 5=others
// When hands occlude the face, keep the last stable head box frozen so the mask
// stays calmly behind the hands instead of snapping sideways!
function updatePersonCutout(segResult, vt, now, handsOccluding) {
  if (!segResult || !segResult.confidenceMasks || segResult.confidenceMasks.length === 0) return;
  const masks = segResult.confidenceMasks;
  try {
    const mw = masks[0].width;
    const mh = masks[0].height;
    if (!mw || !mh) return;
    if (segCanvas.width !== mw || segCanvas.height !== mh || !state.segImageData) {
      segCanvas.width = mw;
      segCanvas.height = mh;
      state.segImageData = segCtx.createImageData(mw, mh);
    }

    const data = state.segImageData.data;
    const lo = 0.35;
    const hi = 0.68;
    const invSpan = 1 / (hi - lo);

    if (masks.length >= 6) {
      // Multiclass segmentation mode (full real-head removal!)
      state.segIsMulticlass = true;
      const bgArr = masks[0].getAsFloat32Array();
      const hairArr = masks[1].getAsFloat32Array();
      const faceArr = masks[3].getAsFloat32Array();

      // Use probability-weighted centroid & standard deviation (mu, sigma)
      // instead of raw min/max pixels — 100% immune to single-pixel flicker outliers!
      let sumW = 0;
      let sumX = 0;
      let sumY = 0;
      let sumX2 = 0;
      let sumY2 = 0;
      let headCount = 0;

      for (let y = 0; y < mh; y++) {
        const row = y * mw;
        for (let x = 0; x < mw; x++) {
          const i = row + x;
          const personProb = 1.0 - bgArr[i];
          const headProb = hairArr[i] + faceArr[i];

          // Accumulate robust weighted moments for head (hair + face-skin)
          if (headProb > 0.55) {
            const wt = Math.min(1.0, headProb);
            headCount++;
            sumW += wt;
            sumX += x * wt;
            sumY += y * wt;
            sumX2 += x * x * wt;
            sumY2 += y * y * wt;
          }

          // Keep person, but erase real hair + face-skin when full-head mask is active
          let keepProb = personProb;
          if (state.maskEnabled) {
            keepProb = Math.max(0, personProb - headProb * 1.15);
          }

          const t = Math.max(0, Math.min(1, (keepProb - lo) * invSpan));
          const alpha = t * t * (3 - 2 * t);
          const idx = i * 4;
          data[idx] = 255;
          data[idx + 1] = 255;
          data[idx + 2] = 255;
          data[idx + 3] = (alpha * 255) | 0;
        }
      }

      const occludedByDrop = state.emaHeadCount > 120 && headCount < state.emaHeadCount * 0.72;
      const isOccluded = Boolean(handsOccluding) || occludedByDrop;
      state.lastHeadOccluded = isOccluded;

      if (isOccluded && state.detectedHeadBox) {
        // Hold the last stable head position/size behind the hands — never snap sideways!
        state.lastHeadBoxTime = now;
      } else if (headCount > 80 && sumW > 40) {
        state.emaHeadCount = state.emaHeadCount > 0 ? state.emaHeadCount * 0.90 + headCount * 0.10 : headCount;

        const meanX = sumX / sumW;
        const meanY = sumY / sumW;
        const varX = Math.max(1, sumX2 / sumW - meanX * meanX);
        const varY = Math.max(1, sumY2 / sumW - meanY * meanY);
        // For a solid oval, full width/height is ~3.85 * sigma
        const halfW = Math.sqrt(varX) * 1.925;
        const halfH = Math.sqrt(varY) * 1.925;

        const pCenter = mapLandmarkToCanvas({ x: meanX / mw, y: meanY / mh }, vt);
        const pSpan = mapLandmarkToCanvas({ x: (meanX - halfW) / mw, y: (meanY + halfH) / mh }, vt);
        const nextW = Math.abs(pSpan.x - pCenter.x) * 2;
        const nextH = Math.abs(pSpan.y - pCenter.y) * 2;

        if (state.detectedHeadBox && now - state.lastHeadBoxTime < 250) {
          // Clamp sudden single-frame spikes (e.g. when a hand enters the face edge)
          const maxStepPos = Math.max(24, state.detectedHeadBox.h * 0.14);
          const dx = pCenter.x - state.detectedHeadBox.cx;
          const dy = pCenter.y - state.detectedHeadBox.cy;
          const dist = Math.hypot(dx, dy);
          const scalePos = dist > maxStepPos ? maxStepPos / dist : 1;

          const clampedW = Math.max(state.detectedHeadBox.w * 0.88, Math.min(state.detectedHeadBox.w * 1.12, nextW));
          const clampedH = Math.max(state.detectedHeadBox.h * 0.88, Math.min(state.detectedHeadBox.h * 1.12, nextH));

          state.detectedHeadBox = {
            cx: state.detectedHeadBox.cx + dx * scalePos,
            cy: state.detectedHeadBox.cy + dy * scalePos,
            w: clampedW,
            h: clampedH
          };
        } else {
          state.detectedHeadBox = {
            cx: pCenter.x,
            cy: pCenter.y,
            w: nextW,
            h: nextH
          };
        }
        state.lastHeadBoxTime = now;
      }
    } else {
      // Fallback single-class selfie segmenter
      state.segIsMulticlass = false;
      const conf = masks[0].getAsFloat32Array();
      for (let i = 0; i < conf.length; i++) {
        const t = Math.max(0, Math.min(1, (conf[i] - lo) * invSpan));
        const alpha = t * t * (3 - 2 * t);
        const idx = i * 4;
        data[idx] = 255;
        data[idx + 1] = 255;
        data[idx + 2] = 255;
        data[idx + 3] = (alpha * 255) | 0;
      }
    }

    segCtx.putImageData(state.segImageData, 0, 0);

    personCtx.clearRect(0, 0, personCanvas.width, personCanvas.height);
    personCtx.save();
    personCtx.translate(state.viewWidth, 0);
    personCtx.scale(-1, 1);
    personCtx.drawImage(video, state.viewWidth - vt.dx - vt.dw, vt.dy, vt.dw, vt.dh);
    personCtx.globalCompositeOperation = "destination-in";
    personCtx.drawImage(segCanvas, state.viewWidth - vt.dx - vt.dw, vt.dy, vt.dw, vt.dh);
    personCtx.restore();
    state.personReady = true;
  } finally {
    for (let k = 0; k < masks.length; k++) {
      if (masks[k] && typeof masks[k].close === "function") {
        masks[k].close();
      }
    }
  }
}

// MediaPipe HandLandmarker + FaceLandmarker lifecycle (same @mediapipe/tasks-vision package)
async function createLandmarkers() {
  if (!visionModule) {
    visionModule = await import(MEDIAPIPE_BUNDLE_URL);
  }
  if (!visionResolver) {
    visionResolver = await visionModule.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
  }
  if (handLandmarker && typeof handLandmarker.close === "function") {
    handLandmarker.close();
    handLandmarker = null;
  }
  if (faceLandmarker && typeof faceLandmarker.close === "function") {
    faceLandmarker.close();
    faceLandmarker = null;
  }
  if (imageSegmenter && typeof imageSegmenter.close === "function") {
    imageSegmenter.close();
    imageSegmenter = null;
  }

  const createWithDelegate = async function (delegate) {
    const handPromise = visionModule.HandLandmarker.createFromOptions(visionResolver, {
      baseOptions: {
        modelAssetPath: HAND_MODEL_URL,
        delegate: delegate
      },
      runningMode: "VIDEO",
      numHands: 2
    });
    const facePromise = visionModule.FaceLandmarker.createFromOptions(visionResolver, {
      baseOptions: {
        modelAssetPath: FACE_MODEL_URL,
        delegate: delegate
      },
      runningMode: "VIDEO",
      numFaces: 1
    });
    const segPromise = visionModule.ImageSegmenter
      ? visionModule.ImageSegmenter.createFromOptions(visionResolver, {
          baseOptions: {
            modelAssetPath: SEGMENTER_MODEL_URL,
            delegate: delegate
          },
          runningMode: "VIDEO",
          outputCategoryMask: false,
          outputConfidenceMasks: true
        }).catch(function () {
          return null;
        })
      : Promise.resolve(null);
    return Promise.all([handPromise, facePromise, segPromise]);
  };

  let results;
  try {
    results = await createWithDelegate("GPU");
    delegateMode = "GPU";
  } catch (err) {
    setStatus("GPU unavailable, falling back to CPU...");
    results = await createWithDelegate("CPU");
    delegateMode = "CPU";
  }
  handLandmarker = results[0];
  faceLandmarker = results[1];
  imageSegmenter = results[2];
}

export function stopCamera() {
  state.cameraActive = false;
  if (cameraStream) {
    cameraStream.getTracks().forEach(function (t) {
      t.stop();
    });
    cameraStream = null;
  }
  video.srcObject = null;
  state.lastLandmarks = [];
  state.lastFaceLandmarks = null;
  resetMaskFilters();
  state.detectedHeadBox = null;
  state.emaHeadCount = 0;
  state.lastHeadOccluded = false;
  state.personReady = false;
  state.activeDraft = null;
  state.isPinchingPair = false;
  state.prevTips = new Map();
  cameraBtn.textContent = "Enable Camera";
  setStatus("Camera off · swipe strings");
}

export async function startCamera() {
  if (cameraBusy) return;
  cameraBusy = true;
  cameraBtn.disabled = true;
  ensureAudio();
  setStatus("Requesting camera access...");

  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Camera is unavailable in this browser or iframe");
    }

    cameraStream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    video.srcObject = cameraStream;
    await video.play();

    setStatus("Loading hand & face tracking...");
    await createLandmarkers();

    state.cameraActive = true;
    cameraBtn.textContent = "Disable Camera";
    setStatus("Camera live (" + delegateMode + ") · face mask active");
  } catch (err) {
    stopCamera();
    const msg = err && err.message ? err.message : String(err);
    if (/permission|denied|notallowed/i.test(msg)) {
      setStatus("Camera permission denied. Check browser or iframe settings.");
    } else {
      setStatus("Camera error: " + msg);
    }
  } finally {
    cameraBusy = false;
    cameraBtn.disabled = false;
  }
}

// Run MediaPipe detections and segmentation for the latest video frame.
export function updateVision(now, vt) {
  if (
    !(
      state.cameraActive &&
      video.readyState >= 2 &&
      video.videoWidth > 0 &&
      video.currentTime !== lastVideoTime
    )
  ) {
    return;
  }

  lastVideoTime = video.currentTime;
  const ts = Math.max(lastDetectTs + 1, performance.now());
  lastDetectTs = ts;

  // Run hand detection FIRST so we know whether hands are occluding the face
  if (handLandmarker) {
    try {
      const results = handLandmarker.detectForVideo(video, ts);
      if (results && Array.isArray(results.landmarks) && results.landmarks.length > 0) {
        state.lastLandmarks = results.landmarks;
        state.lastDetectTime = now;
      }
    } catch (_) {
      // Keep cached landmarks across transient frame errors
    }
  }

  const activeHandList =
    state.lastLandmarks.length > 0 && now - state.lastDetectTime <= LANDMARK_HOLD_MS
      ? state.lastLandmarks
      : [];
  const refHeadBox = state.smoothMaskPose
    ? { cx: state.smoothMaskPose.x, cy: state.smoothMaskPose.y, w: state.smoothMaskPose.w, h: state.smoothMaskPose.h }
    : state.detectedHeadBox;
  const handsOccluding = isAnyHandOverHead(activeHandList, refHeadBox, vt);

  if (imageSegmenter && (state.virtualBgEnabled || state.maskEnabled) && vt) {
    try {
      const segRes = imageSegmenter.segmentForVideo(video, ts);
      updatePersonCutout(segRes, vt, now, handsOccluding);
    } catch (_) {
      // Keep last segmented frame across transient errors
    }
  }
  if (faceLandmarker && state.maskEnabled && !handsOccluding) {
    try {
      const faceResults = faceLandmarker.detectForVideo(video, ts);
      if (faceResults && Array.isArray(faceResults.faceLandmarks) && faceResults.faceLandmarks.length > 0) {
        state.lastFaceLandmarks = faceResults.faceLandmarks[0];
        state.lastFaceDetectTime = now;
      }
    } catch (_) {
      // Keep cached face pose across transient frame errors
    }
  }
}
