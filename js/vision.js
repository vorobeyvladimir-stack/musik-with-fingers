import {
  FACE_HOLD_MS,
  FACE_INFER_INTERVAL_MS,
  HAND_INFER_INTERVAL_MS,
  LANDMARK_HOLD_MS,
  MAX_TASK_RECOVERIES,
  OCCLUDED_HOLD_MS,
  SEG_INFER_INTERVAL_MS,
  TRACKING_ERROR_THRESHOLD
} from "./config.js";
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
import { createFacePoseTracker } from "./pose.js";
import {
  processSegmentation,
  resetSegmentationState,
  resolveSegmenterLabels
} from "./segmentation.js";
import { diagnostics, recordCounter, recordModel, startTiming } from "./diagnostics.js";

// Versioned, same-origin MediaPipe runtime and models (vendored from
// @mediapipe/tasks-vision@0.10.14 and mediapipe-models v1).
const MEDIAPIPE_BUNDLE_URL = new URL("../vendor/mediapipe/vision_bundle.mjs", import.meta.url).href;
const MEDIAPIPE_WASM_URL = new URL("../vendor/mediapipe/wasm", import.meta.url).href;
const HAND_MODEL_URL = new URL("../models/hand_landmarker.task", import.meta.url).href;
const FACE_MODEL_URL = new URL("../models/face_landmarker.task", import.meta.url).href;
const SEGMENTER_MODEL_URL = new URL("../models/selfie_multiclass_256x256.tflite", import.meta.url).href;

const TASK_NAMES = ["hand", "face", "seg"];

let visionModule = null;
let visionResolver = null;
let runtimePromise = null;

let handLandmarker = null;
let faceLandmarker = null;
let imageSegmenter = null;

let cameraStream = null;
let cameraBusy = false;
let sessionEpoch = 0;
let lastVideoTime = -1;
let lastPlayAttempt = 0;
let stalledSince = 0;
let stallRecoveries = 0;
let lifecycleInstalled = false;

const poseTracker = createFacePoseTracker();
const trackListeners = [];

// Independent per-model health and scheduling state
const taskHealth = {
  hand: { errors: 0, recovering: false, recoveries: 0, failed: false, lastTs: 0, nextAt: 0, delegate: null },
  face: { errors: 0, recovering: false, recoveries: 0, failed: false, lastTs: 0, nextAt: 0, delegate: null },
  seg: { errors: 0, recovering: false, recoveries: 0, failed: false, lastTs: 0, nextAt: 0, delegate: null }
};

// Diagnostics overlay reads this snapshot only while it is open.
diagnostics.provider = function () {
  return {
    delegates: {
      hand: state.delegates.hand,
      face: state.delegates.face,
      seg: state.delegates.seg
    },
    counts: diagnostics.counters,
    maskAgeMs: state.lastHeadBoxTime ? performance.now() - state.lastHeadBoxTime : null,
    segAgeMs: state.lastSegDetectTime ? performance.now() - state.lastSegDetectTime : null,
    pose: state.facePose,
    segLabels: state.segLabels
  };
};

// All MediaPipe instance disposal is serialized through this chain so a quick
// Disable/Enable (or recovery racing stopCamera) never closes an old WASM/
// WebGL-backed instance concurrently with creating a new one.
let disposalChain = Promise.resolve();

function enqueueDisposal(promise) {
  disposalChain = disposalChain.then(
    function () { return promise; },
    function () { return promise; }
  );
  return disposalChain;
}

// Never let a stuck/failed instance.close() wedge disposalChain (and thereby a
// later startCamera waiting on it): each close is bounded by a short timeout.
const DISPOSE_TIMEOUT_MS = 1500;

function safeClose(instance) {
  if (!instance) return Promise.resolve();
  return new Promise(function (resolve) {
    let settled = false;
    let timer = null;
    const finish = function () {
      if (settled) return;
      settled = true;
      if (timer !== null) clearTimeout(timer);
      resolve();
    };
    timer = setTimeout(finish, DISPOSE_TIMEOUT_MS);
    try {
      if (typeof instance.close === "function") {
        const result = instance.close();
        if (result && typeof result.then === "function") {
          result.then(finish, finish);
        } else {
          finish();
        }
      } else {
        finish();
      }
    } catch (_) {
      finish();
    }
  });
}

function disposeModelSet(instances) {
  if (!instances) return Promise.resolve();
  const list = [];
  if (instances.hand && instances.hand.instance) list.push(instances.hand.instance);
  if (instances.face && instances.face.instance) list.push(instances.face.instance);
  if (instances.seg && instances.seg.instance) list.push(instances.seg.instance);
  return Promise.allSettled(list.map(safeClose));
}

export function disposeLandmarkers() {
  const old = [handLandmarker, faceLandmarker, imageSegmenter];
  handLandmarker = null;
  faceLandmarker = null;
  imageSegmenter = null;
  state.delegates = { hand: null, face: null, seg: null };
  state.segActive = false;
  return enqueueDisposal(Promise.allSettled(old.map(safeClose)));
}

function resetTaskHealth() {
  for (let i = 0; i < TASK_NAMES.length; i++) {
    const h = taskHealth[TASK_NAMES[i]];
    h.errors = 0;
    h.recovering = false;
    h.recoveries = 0;
    h.failed = false;
    h.lastTs = 0;
    h.nextAt = 0;
    h.delegate = null;
  }
}

function resetSessionTracking() {
  lastVideoTime = -1;
  stalledSince = 0;
  stallRecoveries = 0;
  lastPlayAttempt = 0;
  poseTracker.reset();
  resetSegmentationState();
  state.lastLandmarks = [];
  state.lastFaceLandmarks = null;
  state.lastHandedness = [];
  state.lastDetectTime = 0;
  state.lastFaceDetectTime = 0;
  state.lastFaceMatrixTime = 0;
  state.facePose = null;
  state.lastSegDetectTime = 0;
  state.segHeadBox = null;
  state.segHeadBoxTime = 0;
  state.detectedHeadBox = null;
  state.lastHeadBoxTime = 0;
  state.emaHeadCount = 0;
  state.lastHeadOccluded = false;
  state.segLabels = [];
  state.personReady = false;
}

// ---------------------------------------------------------------------------
// MediaPipe model lifecycle: independent per-model GPU -> CPU fallback
// ---------------------------------------------------------------------------

function ensureRuntime() {
  if (!runtimePromise) {
    runtimePromise = (async function () {
      if (!visionModule) {
        visionModule = await import(MEDIAPIPE_BUNDLE_URL);
      }
      if (!visionResolver) {
        visionResolver = await visionModule.FilesetResolver.forVisionTasks(MEDIAPIPE_WASM_URL);
      }
      return visionModule;
    })().catch(function (err) {
      runtimePromise = null;
      throw err;
    });
  }
  return runtimePromise;
}

const TASK_DEFINITIONS = {
  hand: {
    label: "HandLandmarker",
    create: function (vm, resolver, delegate) {
      if (!vm.HandLandmarker) throw new Error("HandLandmarker is unavailable in vision bundle");
      return vm.HandLandmarker.createFromOptions(resolver, {
        baseOptions: { modelAssetPath: HAND_MODEL_URL, delegate: delegate },
        runningMode: "VIDEO",
        numHands: 2
      });
    }
  },
  face: {
    label: "FaceLandmarker",
    create: function (vm, resolver, delegate) {
      if (!vm.FaceLandmarker) throw new Error("FaceLandmarker is unavailable in vision bundle");
      return vm.FaceLandmarker.createFromOptions(resolver, {
        baseOptions: { modelAssetPath: FACE_MODEL_URL, delegate: delegate },
        runningMode: "VIDEO",
        numFaces: 1,
        outputFaceBlendshapes: false,
        outputFacialTransformationMatrixes: true
      });
    }
  },
  seg: {
    label: "ImageSegmenter",
    create: function (vm, resolver, delegate) {
      if (!vm.ImageSegmenter) throw new Error("ImageSegmenter is unavailable in vision bundle");
      return vm.ImageSegmenter.createFromOptions(resolver, {
        baseOptions: { modelAssetPath: SEGMENTER_MODEL_URL, delegate: delegate },
        runningMode: "VIDEO",
        outputCategoryMask: false,
        outputConfidenceMasks: true
      });
    }
  }
};

function errorMessage(err) {
  return err && err.message ? err.message : String(err);
}

// Distinguish model/asset loading errors from GPU delegate initialization
// errors. Model-load failures will fail on CPU too, so we do not retry them.
function classifyModelError(err) {
  const msg = errorMessage(err);
  // Explicit GPU/delegate failures must be checked first: some WebGL/EGL
  // shader or context messages also contain generic "failed to load" wording,
  // but they are safe to retry on CPU. Only real asset/model errors skip CPU.
  if (/gpu|webgl|webgl2|gl context|context lost|createTexture|texture|shader|egl|delegate|metal|openGL/i.test(msg)) {
    return "gpu-init";
  }
  if (
    /failed to load|unable to (open|load|read)|could not (open|load|read)|no such file|not found|404|network|fetch|modelAssetPath|model asset|flatbuffer|tflite|decode|invalid model|unexpected end/i.test(
      msg
    )
  ) {
    return "model-load";
  }
  // Unknown init errors are treated as GPU-init so CPU fallback still runs.
  return "gpu-init";
}

async function createTask(taskName, preferredDelegate) {
  const vm = await ensureRuntime();
  const def = TASK_DEFINITIONS[taskName];
  const delegates = preferredDelegate === "CPU" ? ["CPU"] : ["GPU", "CPU"];
  let lastError = null;

  for (let i = 0; i < delegates.length; i++) {
    const delegate = delegates[i];
    let instance = null;
    try {
      instance = await def.create(vm, visionResolver, delegate);
      if (!instance) throw new Error(def.label + " returned no instance");
      if (taskName === "seg") {
        let labels = [];
        try {
          labels = typeof instance.getLabels === "function" ? instance.getLabels() : [];
        } catch (_) {
          labels = [];
        }
        state.segLabels = Array.isArray(labels) ? labels.slice() : [];
        // Resolve and validate labels once; the label order is logged for the
        // diagnostics overlay (getLabels() is the source of truth).
        resolveSegmenterLabels(state.segLabels);
      }
      return { instance: instance, delegate: delegate };
    } catch (err) {
      if (instance) await safeClose(instance);
      lastError = err;
      const kind = classifyModelError(err);
      if (kind === "model-load" || delegate === "CPU") {
        const wrapped = new Error(def.label + " init failed [" + delegate + "/" + kind + "]: " + errorMessage(err));
        wrapped.kind = kind;
        wrapped.original = err;
        throw wrapped;
      }
      // GPU delegate error -> try CPU below.
    }
  }
  throw lastError || new Error(def.label + " init failed");
}

async function createAllModels() {
  const results = await Promise.all(
    TASK_NAMES.map(async function (taskName) {
      try {
        const created = await createTask(taskName, "GPU");
        return { task: taskName, ok: true, instance: created.instance, delegate: created.delegate, error: null };
      } catch (err) {
        return { task: taskName, ok: false, instance: null, delegate: null, error: err };
      }
    })
  );
  const instances = { hand: null, face: null, seg: null };
  const errors = {};
  for (let i = 0; i < results.length; i++) {
    const r = results[i];
    if (r.ok) {
      instances[r.task] = { instance: r.instance, delegate: r.delegate };
    } else {
      errors[r.task] = r.error;
      recordCounter("errors", r.task);
    }
  }
  return { instances: instances, errors: errors };
}

function commitModelSet(set) {
  if (!set || !set.instances) return null;
  const hand = set.instances.hand;
  const face = set.instances.face;
  const seg = set.instances.seg;

  const previous = {
    hand: handLandmarker ? { instance: handLandmarker } : null,
    face: faceLandmarker ? { instance: faceLandmarker } : null,
    seg: imageSegmenter ? { instance: imageSegmenter } : null
  };

  handLandmarker = hand ? hand.instance : null;
  faceLandmarker = face ? face.instance : null;
  imageSegmenter = seg ? seg.instance : null;

  state.delegates = {
    hand: hand ? hand.delegate : null,
    face: face ? face.delegate : null,
    seg: seg ? seg.delegate : null
  };
  taskHealth.hand.delegate = state.delegates.hand;
  taskHealth.face.delegate = state.delegates.face;
  taskHealth.seg.delegate = state.delegates.seg;
  taskHealth.hand.failed = !hand;
  taskHealth.face.failed = !face;
  taskHealth.seg.failed = !seg;
  state.segActive = Boolean(seg);
  return previous;
}

function buildLiveStatus(errors) {
  const handOk = Boolean(handLandmarker);
  const faceOk = Boolean(faceLandmarker);
  const segOk = Boolean(imageSegmenter);
  const parts = [];
  if (handOk) parts.push("H:" + (state.delegates.hand || "?"));
  if (faceOk) parts.push("F:" + (state.delegates.face || "?"));
  if (segOk) parts.push("S:" + (state.delegates.seg || "?"));
  if (parts.length === 0) {
    return "Camera live · tracking unavailable" + (errors && errors.hand ? " (" + errorMessage(errors.hand) + ")" : "");
  }
  if (handOk && faceOk && segOk && state.delegates.hand === "GPU" && state.delegates.face === "GPU" && state.delegates.seg === "GPU") {
    return "Camera live (GPU) · face mask active";
  }
  const missing = [];
  if (!handOk) missing.push("hands");
  if (!faceOk) missing.push("face");
  if (!segOk) missing.push("seg");
  return "Camera live (" + parts.join(" ") + ") · " + (segOk ? "face mask active" : "mask limited") +
    (missing.length ? " · " + missing.join("/") + " off" : "");
}

function maybeFallbackNotice(errors) {
  const detailed = [];
  for (let i = 0; i < TASK_NAMES.length; i++) {
    const name = TASK_NAMES[i];
    if (errors && errors[name]) {
      const kind = errors[name].kind || classifyModelError(errors[name]);
      detailed.push(name + ": " + kind);
    }
  }
  if (detailed.length > 0 && typeof console !== "undefined" && console.warn) {
    console.warn("[Air Strings] model init issues: " + detailed.join(", "));
  }
}

// ---------------------------------------------------------------------------
// Per-task health and atomic recovery
// ---------------------------------------------------------------------------

function onTaskSuccess(taskName) {
  taskHealth[taskName].errors = 0;
}

function onTaskError(taskName) {
  const h = taskHealth[taskName];
  h.errors++;
  recordCounter("errors", taskName);
  if (h.errors >= TRACKING_ERROR_THRESHOLD) {
    scheduleTaskRecovery(taskName);
  }
}

function assignTaskInstance(taskName, created) {
  if (taskName === "hand") {
    handLandmarker = created.instance;
  } else if (taskName === "face") {
    faceLandmarker = created.instance;
  } else if (taskName === "seg") {
    imageSegmenter = created.instance;
    state.segActive = true;
  }
  state.delegates[taskName] = created.delegate;
  taskHealth[taskName].delegate = created.delegate;
  taskHealth[taskName].failed = false;
}

function scheduleTaskRecovery(taskName) {
  const h = taskHealth[taskName];
  if (h.recovering || h.failed || cameraBusy || !state.cameraActive) return;
  if (h.recoveries >= MAX_TASK_RECOVERIES) {
    h.failed = true;
    if (taskName === "seg") {
      state.segActive = false;
      state.delegates.seg = null;
    }
    setStatus(taskName + " tracking unavailable after recovery attempts");
    return;
  }

  const epoch = sessionEpoch;
  h.recovering = true;
  h.errors = 0;
  h.recoveries++;
  recordCounter("recoveries", taskName);
  setStatus("Restoring " + taskName + " tracking (CPU)...");

  createTask(taskName, "CPU")
    .then(function (created) {
      if (epoch !== sessionEpoch || !state.cameraActive) {
        return safeClose(created.instance);
      }
      // Atomic swap: build in temp above, verify session, then replace refs.
      const old =
        taskName === "hand"
          ? handLandmarker
          : taskName === "face"
            ? faceLandmarker
            : imageSegmenter;
      assignTaskInstance(taskName, created);
      h.errors = 0;
      h.recovering = false;
      return enqueueDisposal(safeClose(old)).then(function () {
        if (epoch === sessionEpoch && state.cameraActive) {
          setStatus(buildLiveStatus());
        }
      });
    })
    .catch(function (err) {
      if (epoch !== sessionEpoch) return;
      h.recovering = false;
      h.failed = true;
      if (taskName === "seg") {
        state.segActive = false;
        state.delegates.seg = null;
      }
      recordCounter("errors", taskName);
      setStatus(taskName + " recovery failed: " + errorMessage(err));
    });
}

// ---------------------------------------------------------------------------
// Camera stream lifecycle
// ---------------------------------------------------------------------------

function getVideoTracks(stream) {
  return stream && typeof stream.getVideoTracks === "function" ? stream.getVideoTracks() : [];
}

function hasEndedVideoTrack() {
  const tracks = getVideoTracks(cameraStream);
  return tracks.length === 0 || tracks.some(function (t) {
    return t.readyState === "ended";
  });
}

function tryPlayVideo() {
  if (!state.cameraActive) return;
  const nowMs = performance.now();
  if (nowMs - lastPlayAttempt < 1000) return;
  lastPlayAttempt = nowMs;
  try {
    const p = video.play();
    if (p && typeof p.catch === "function") p.catch(function () {});
  } catch (_) {}
}

function restartCameraStream() {
  if (!state.cameraActive || cameraBusy) return;
  for (let i = 0; i < TASK_NAMES.length; i++) {
    if (taskHealth[TASK_NAMES[i]].recovering) return;
  }
  stopCamera();
  startCamera();
}

function handleTrackEnded(epoch) {
  if (epoch !== sessionEpoch || !state.cameraActive || cameraBusy) return;
  setTimeout(function () {
    if (epoch !== sessionEpoch || !state.cameraActive || cameraBusy) return;
    if (document.visibilityState === "hidden") return;
    if (hasEndedVideoTrack()) restartCameraStream();
  }, 250);
}

function bindStreamTracks(stream, epoch) {
  getVideoTracks(stream).forEach(function (track) {
    if (typeof track.addEventListener !== "function") return;
    const onEnded = function () {
      handleTrackEnded(epoch);
    };
    const onUnmute = function () {
      tryPlayVideo();
    };
    track.addEventListener("ended", onEnded);
    track.addEventListener("unmute", onUnmute);
    trackListeners.push({ track: track, event: "ended", handler: onEnded });
    trackListeners.push({ track: track, event: "unmute", handler: onUnmute });
  });
}

function clearTrackListeners() {
  for (let i = 0; i < trackListeners.length; i++) {
    const item = trackListeners[i];
    try {
      if (item.track && typeof item.track.removeEventListener === "function") {
        item.track.removeEventListener(item.event, item.handler);
      }
    } catch (_) {}
  }
  trackListeners.length = 0;
}

// iOS Safari pauses camera video on background/interruption; revive it on return.
export function installCameraLifecycle() {
  if (lifecycleInstalled) return;
  lifecycleInstalled = true;
  const revive = function () {
    if (!state.cameraActive || cameraBusy) return;
    for (let i = 0; i < TASK_NAMES.length; i++) {
      if (taskHealth[TASK_NAMES[i]].recovering) return;
    }
    if (document.visibilityState === "hidden") return;
    if (hasEndedVideoTrack()) {
      restartCameraStream();
      return;
    }
    tryPlayVideo();
  };
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible") revive();
  });
  window.addEventListener("pageshow", revive);
  window.addEventListener("focus", revive);
}

export function stopCamera() {
  sessionEpoch++;
  state.cameraActive = false;
  const stream = cameraStream;
  cameraStream = null;
  clearTrackListeners();
  if (stream) {
    getVideoTracks(stream).forEach(function (t) {
      try { t.stop(); } catch (_) {}
    });
  }
  // Stop the actual tracks from video.srcObject if cameraStream was replaced
  if (video.srcObject) {
    getVideoTracks(video.srcObject).forEach(function (t) {
      try { t.stop(); } catch (_) {}
    });
  }
  video.srcObject = null;

  resetTaskHealth();
  resetSessionTracking();
  resetMaskFilters();
  disposeLandmarkers();
  resetSegmentationState();

  state.personReady = false;
  state.activeDraft = null;
  state.isPinchingPair = false;
  state.prevTips = new Map();
  state.prevHandTracks = [];
  state.prevPointer = null;
  state.activePointerId = null;
  if (cameraBtn) cameraBtn.textContent = "Enable Camera";
  setStatus("Camera off · swipe strings");
}

export async function startCamera() {
  if (cameraBusy) return;
  cameraBusy = true;
  cameraBtn.disabled = true;
  ensureAudio();
  const epoch = ++sessionEpoch;
  setStatus("Requesting camera access...");
  let stream = null;

  try {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      throw new Error("Camera is unavailable in this browser or iframe");
    }

    stream = await navigator.mediaDevices.getUserMedia({
      video: { facingMode: "user", width: { ideal: 1280 }, height: { ideal: 720 } },
      audio: false
    });
    if (epoch !== sessionEpoch) {
      getVideoTracks(stream).forEach(function (t) {
        try { t.stop(); } catch (_) {}
      });
      return;
    }

    cameraStream = stream;
    bindStreamTracks(stream, epoch);
    video.srcObject = stream;
    await video.play();
    if (epoch !== sessionEpoch) return;

    resetTaskHealth();
    resetSessionTracking();
    resetMaskFilters();
    poseTracker.reset();
    resetSegmentationState();
    setStatus("Loading hand & face tracking...");

    // Let any queued disposal from a prior stopCamera() finish before creating
    // new WASM/WebGL model instances.
    await disposalChain;
    if (epoch !== sessionEpoch) return;

    // Build the new model set in temporaries; swap refs only after checking
    // that this session is still current, then close the previous instances.
    const set = await createAllModels();
    if (epoch !== sessionEpoch) {
      await enqueueDisposal(disposeModelSet(set.instances));
      return;
    }

    const oldInstances = commitModelSet(set);
    await enqueueDisposal(disposeModelSet(oldInstances));
    if (epoch !== sessionEpoch) return;
    maybeFallbackNotice(set.errors);
    state.cameraActive = true;
    cameraBtn.textContent = "Disable Camera";
    setStatus(buildLiveStatus(set.errors));
  } catch (err) {
    if (epoch === sessionEpoch) {
      stopCamera();
      const msg = errorMessage(err);
      if (/permission|denied|notallowed/i.test(msg)) {
        setStatus("Camera permission denied. Check browser or iframe settings.");
      } else {
        setStatus("Camera error: " + msg);
      }
    } else if (stream && stream !== cameraStream) {
      getVideoTracks(stream).forEach(function (t) {
        try { t.stop(); } catch (_) {}
      });
    }
  } finally {
    cameraBusy = false;
    if (cameraBtn) {
      cameraBtn.disabled = false;
      if (!state.cameraActive) cameraBtn.textContent = "Enable Camera";
    }
  }
}

// ---------------------------------------------------------------------------
// Head geometry fusion: FaceLandmarker + segmentation percentiles
// ---------------------------------------------------------------------------

function computeFaceHeadBox(faceLm, vt) {
  if (!faceLm || faceLm.length < 455 || !vt) return null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
  for (let i = 0; i < faceLm.length; i++) {
    const p = faceLm[i];
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.y < minY) minY = p.y;
    if (p.y > maxY) maxY = p.y;
  }
  if (!(maxX > minX && maxY > minY)) return null;
  const cxN = (minX + maxX) * 0.5;
  const cyN = (minY + maxY) * 0.5;
  const pCenter = mapLandmarkToCanvas({ x: cxN, y: cyN }, vt);
  const pLeft = mapLandmarkToCanvas({ x: minX, y: cyN }, vt);
  const pBottom = mapLandmarkToCanvas({ x: cxN, y: maxY }, vt);
  const faceW = Math.abs(pLeft.x - pCenter.x) * 2;
  const faceH = Math.abs(pBottom.y - pCenter.y) * 2;
  if (!(faceW > 4 && faceH > 4 && Number.isFinite(faceW) && Number.isFinite(faceH))) return null;
  // Expand face-mesh bounds to approximate full head (hair/ears margins).
  const w = faceW * 1.42;
  const h = faceH * 1.55;
  return {
    cx: pCenter.x,
    cy: pCenter.y - faceH * 0.10,
    w: w,
    h: h
  };
}

function fuseBoxes(segBox, faceBox) {
  if (segBox && faceBox) {
    const sw = 0.65;
    const fw = 0.35;
    return {
      cx: segBox.cx * sw + faceBox.cx * fw,
      cy: segBox.cy * sw + faceBox.cy * fw,
      w: segBox.w * sw + faceBox.w * fw,
      h: segBox.h * sw + faceBox.h * fw
    };
  }
  return segBox || faceBox || null;
}

function updateHeadGeometry(now, vt, handsOccluding) {
  const isOccluded = Boolean(handsOccluding || state.lastHeadOccluded);
  if (isOccluded) {
    // Hold the last stable box behind hands / during temporary face loss.
    if (state.detectedHeadBox) {
      state.lastHeadBoxTime = now;
    }
    return;
  }

  const faceFresh =
    state.lastFaceLandmarks &&
    now - state.lastFaceDetectTime <= FACE_HOLD_MS;
  const faceBox = faceFresh ? computeFaceHeadBox(state.lastFaceLandmarks, vt) : null;

  const segTtl = state.lastHeadOccluded ? OCCLUDED_HOLD_MS : FACE_HOLD_MS;
  const segFresh =
    state.segHeadBox &&
    now - state.segHeadBoxTime <= segTtl;
  const segBox = segFresh ? state.segHeadBox : null;

  const fused = fuseBoxes(segBox, faceBox);
  if (!fused || !(fused.w > 4 && fused.h > 4)) return;

  if (state.detectedHeadBox && now - state.lastHeadBoxTime > 0 && now - state.lastHeadBoxTime < 250) {
    // Clamp single-frame spikes while preserving fast natural movement.
    const prev = state.detectedHeadBox;
    const maxStepPos = Math.max(24, prev.h * 0.14);
    const dx = fused.cx - prev.cx;
    const dy = fused.cy - prev.cy;
    const dist = Math.hypot(dx, dy);
    const posScale = dist > maxStepPos ? maxStepPos / dist : 1;
    const w = Math.max(prev.w * 0.88, Math.min(prev.w * 1.12, fused.w));
    const h = Math.max(prev.h * 0.88, Math.min(prev.h * 1.12, fused.h));
    state.detectedHeadBox = {
      cx: prev.cx + dx * posScale,
      cy: prev.cy + dy * posScale,
      w: w,
      h: h
    };
  } else {
    state.detectedHeadBox = {
      cx: fused.cx,
      cy: fused.cy,
      w: fused.w,
      h: fused.h
    };
  }
  state.lastHeadBoxTime = now;
}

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
    for (let i = 0; i < lm.length; i++) {
      const p = mapLandmarkToCanvas(lm[i], vt);
      if (p.x >= left && p.x <= right && p.y >= top && p.y <= bottom) {
        return true;
      }
    }
  }
  return false;
}

function nextTimestamp(taskName) {
  const h = taskHealth[taskName];
  const ts = Math.max(h.lastTs + 1, performance.now());
  h.lastTs = ts;
  return ts;
}

// Run MediaPipe detections and segmentation with independent cadence and
// per-model health/recovery.
export function updateVision(now, vt) {
  if (!state.cameraActive) return;

  if (video.readyState < 2 || video.videoWidth <= 0) {
    tryPlayVideo();
    return;
  }

  if (video.currentTime === lastVideoTime) {
    if (stalledSince === 0) {
      stalledSince = now;
      return;
    }
    if (now - stalledSince < 1500) return;
    stalledSince = now;
    stallRecoveries++;
    if (stallRecoveries >= 3) {
      restartCameraStream();
    } else {
      tryPlayVideo();
    }
    return;
  }

  lastVideoTime = video.currentTime;
  stalledSince = 0;
  stallRecoveries = 0;

  // Hands first at up to ~30 FPS (occlusion guard needs fresh hand data).
  if (handLandmarker && !taskHealth.hand.failed && !taskHealth.hand.recovering && now >= taskHealth.hand.nextAt) {
    taskHealth.hand.nextAt = now + HAND_INFER_INTERVAL_MS;
    const ts = nextTimestamp("hand");
    const t0 = startTiming();
    try {
      const results = handLandmarker.detectForVideo(video, ts);
      onTaskSuccess("hand");
      if (results && Array.isArray(results.landmarks)) {
        state.lastLandmarks = results.landmarks;
        const hd = results.handedness || results.handednesses;
        if (Array.isArray(hd)) {
          state.lastHandedness = hd.map(function (entries) {
            const c = entries && entries[0];
            return c ? c.categoryName || c.displayName || "" : "";
          });
        }
        if (results.landmarks.length > 0) {
          state.lastDetectTime = now;
        } else {
          state.lastHandedness = [];
        }
      }
    } catch (_) {
      onTaskError("hand");
    }
    recordModel("hand", t0);
  }

  const activeHandList =
    state.lastLandmarks.length > 0 && now - state.lastDetectTime <= LANDMARK_HOLD_MS
      ? state.lastLandmarks
      : [];
  const refHeadBox = state.smoothMaskPose
    ? { cx: state.smoothMaskPose.x, cy: state.smoothMaskPose.y, w: state.smoothMaskPose.w, h: state.smoothMaskPose.h }
    : state.detectedHeadBox;
  const handsOccluding = isAnyHandOverHead(activeHandList, refHeadBox, vt);

  // Face landmarks + facial transformation matrix at ~25 FPS.
  if (
    faceLandmarker &&
    !taskHealth.face.failed &&
    !taskHealth.face.recovering &&
    state.maskEnabled &&
    !handsOccluding &&
    now >= taskHealth.face.nextAt
  ) {
    taskHealth.face.nextAt = now + FACE_INFER_INTERVAL_MS;
    const ts = nextTimestamp("face");
    const t0 = startTiming();
    try {
      const faceResults = faceLandmarker.detectForVideo(video, ts);
      onTaskSuccess("face");
      if (
        faceResults &&
        Array.isArray(faceResults.faceLandmarks) &&
        faceResults.faceLandmarks.length > 0
      ) {
        state.lastFaceLandmarks = faceResults.faceLandmarks[0];
        state.lastFaceDetectTime = now;
        const matrices = faceResults.facialTransformationMatrixes;
        if (Array.isArray(matrices) && matrices.length > 0) {
          const prev = state.lastFaceMatrixTime || now;
          const dt = Math.max(0.001, (now - prev) / 1000);
          const pose = poseTracker.update(matrices[0], dt, now);
          if (pose) {
            state.facePose = pose;
            state.lastFaceMatrixTime = now;
          }
        }
      }
    } catch (_) {
      onTaskError("face");
    }
    recordModel("face", t0);
  }

  // Segmentation at 10-15 FPS (masks are reused between segmentation frames).
  if (
    imageSegmenter &&
    state.segActive &&
    !taskHealth.seg.failed &&
    !taskHealth.seg.recovering &&
    vt &&
    (state.virtualBgEnabled || state.maskEnabled) &&
    now >= taskHealth.seg.nextAt
  ) {
    taskHealth.seg.nextAt = now + SEG_INFER_INTERVAL_MS;
    const ts = nextTimestamp("seg");
    const t0 = startTiming();
    let segRes = null;
    try {
      segRes = imageSegmenter.segmentForVideo(video, ts);
      onTaskSuccess("seg");
    } catch (_) {
      onTaskError("seg");
    }
    recordModel("seg", t0);
    if (segRes) {
      try {
        const freshFaceLm =
          state.lastFaceLandmarks && now - state.lastFaceDetectTime <= FACE_HOLD_MS
            ? state.lastFaceLandmarks
            : null;
        processSegmentation(segRes, vt, now, handsOccluding, freshFaceLm);
        state.lastSegDetectTime = now;
      } catch (_) {
        // Keep last cutout if post-processing fails; masks were closed in finally.
      }
    }
  }

  updateHeadGeometry(now, vt, handsOccluding);
}
