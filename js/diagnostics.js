// Optional dev diagnostics overlay (off by default).
// All timing/p95 bookkeeping is skipped when disabled so the hot render loop
// only pays for a single boolean check.
import { getAudioDiagnostics } from "./audio.js";

export const diagnostics = {
  enabled: false,
  overlayEl: null,
  fps: { render: 0, camera: 0 },
  samples: {
    hand: [],
    face: [],
    seg: [],
    post: []
  },
  last: {
    hand: 0,
    face: 0,
    seg: 0,
    post: 0
  },
  counters: {
    recoveries: { hand: 0, face: 0, seg: 0 },
    errors: { hand: 0, face: 0, seg: 0 }
  },
  provider: null,
  lastOverlayUpdate: 0,
  frameCount: 0,
  frameWindowStart: 0,
  lastVideoTime: -1,
  cameraFrames: 0,
  cameraWindowStart: 0
};

const MAX_SAMPLES = 120;

export function isDiagEnabled() {
  return diagnostics.enabled;
}

export function startTiming() {
  return diagnostics.enabled ? performance.now() : 0;
}

function pushSample(key, ms) {
  const arr = diagnostics.samples[key];
  arr.push(ms);
  if (arr.length > MAX_SAMPLES) arr.shift();
}

export function recordModel(key, t0) {
  if (!diagnostics.enabled || !t0) return;
  const ms = performance.now() - t0;
  diagnostics.last[key] = ms;
  pushSample(key, ms);
}

export function recordCounter(group, task) {
  const bucket = diagnostics.counters[group];
  if (bucket && task in bucket) bucket[task]++;
}

export function setOverlayElement(el) {
  diagnostics.overlayEl = el || null;
}

export function setDiagEnabled(enabled, overlayEl) {
  diagnostics.enabled = Boolean(enabled);
  if (overlayEl != null) diagnostics.overlayEl = overlayEl;
  if (diagnostics.overlayEl) {
    diagnostics.overlayEl.classList.toggle("hidden", !diagnostics.enabled);
  }
  if (!diagnostics.enabled) {
    for (const key of Object.keys(diagnostics.samples)) diagnostics.samples[key].length = 0;
    for (const key of Object.keys(diagnostics.last)) diagnostics.last[key] = 0;
    diagnostics.fps.render = 0;
    diagnostics.fps.camera = 0;
  } else {
    diagnostics.frameCount = 0;
    diagnostics.frameWindowStart = performance.now();
    diagnostics.cameraFrames = 0;
    diagnostics.cameraWindowStart = performance.now();
    diagnostics.lastOverlayUpdate = 0;
  }
}

export function toggleDiagnostics() {
  setDiagEnabled(!diagnostics.enabled);
}

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function formatMs(value) {
  return value > 0 ? value.toFixed(1) : "-";
}

function p95For(key) {
  const arr = diagnostics.samples[key];
  if (!arr || arr.length === 0) return 0;
  return percentile(arr.slice().sort((a, b) => a - b), 95);
}

function p50For(key) {
  const arr = diagnostics.samples[key];
  if (!arr || arr.length === 0) return 0;
  return percentile(arr.slice().sort((a, b) => a - b), 50);
}

export function tickDiagnostics(now, video, state) {
  if (!diagnostics.enabled) return;
  if (!diagnostics.frameWindowStart) diagnostics.frameWindowStart = now;
  diagnostics.frameCount++;
  const frameElapsed = now - diagnostics.frameWindowStart;
  if (frameElapsed >= 500) {
    diagnostics.fps.render = (diagnostics.frameCount * 1000) / frameElapsed;
    diagnostics.frameCount = 0;
    diagnostics.frameWindowStart = now;
  }

  if (!diagnostics.cameraWindowStart) diagnostics.cameraWindowStart = now;
  if (video && video.readyState >= 2 && video.currentTime !== diagnostics.lastVideoTime) {
    diagnostics.lastVideoTime = video.currentTime;
    diagnostics.cameraFrames++;
  }
  const camElapsed = now - diagnostics.cameraWindowStart;
  if (camElapsed >= 500) {
    diagnostics.fps.camera = (diagnostics.cameraFrames * 1000) / camElapsed;
    diagnostics.cameraFrames = 0;
    diagnostics.cameraWindowStart = now;
  }

  if (now - diagnostics.lastOverlayUpdate < 200) return;
  diagnostics.lastOverlayUpdate = now;
  const el = diagnostics.overlayEl;
  if (!el || el.classList.contains("hidden")) return;

  let info = null;
  if (typeof diagnostics.provider === "function") {
    try {
      info = diagnostics.provider();
    } catch (_) {
      info = null;
    }
  }
  const delegates = (info && info.delegates) || {};
  const counts = (info && info.counts) || diagnostics.counters;
  const lines = [
    "Air Strings diagnostics (D to hide)",
    "render FPS: " + diagnostics.fps.render.toFixed(0) +
      " | camera FPS: " + (state.cameraActive ? diagnostics.fps.camera.toFixed(0) : "off"),
    "hand: " + formatMs(diagnostics.last.hand) + " ms  p50 " + formatMs(p50For("hand")) +
      " p95 " + formatMs(p95For("hand")) + " | delegate " + (delegates.hand || "-") +
      " | err " + (counts.errors.hand || 0) + " rec " + (counts.recoveries.hand || 0),
    "face: " + formatMs(diagnostics.last.face) + " ms  p50 " + formatMs(p50For("face")) +
      " p95 " + formatMs(p95For("face")) + " | delegate " + (delegates.face || "-") +
      " | err " + (counts.errors.face || 0) + " rec " + (counts.recoveries.face || 0),
    "seg : " + formatMs(diagnostics.last.seg) + " ms  p50 " + formatMs(p50For("seg")) +
      " p95 " + formatMs(p95For("seg")) + " | delegate " + (delegates.seg || "-") +
      " | err " + (counts.errors.seg || 0) + " rec " + (counts.recoveries.seg || 0),
    "post: " + formatMs(diagnostics.last.post) + " ms  p50 " + formatMs(p50For("post")) +
      " p95 " + formatMs(p95For("post")),
    "mask age: " + (info && info.maskAgeMs != null ? info.maskAgeMs.toFixed(0) + " ms" : "n/a") +
      " | seg age: " + (info && info.segAgeMs != null ? info.segAgeMs.toFixed(0) + " ms" : "n/a") +
      " | face pose: " + (info && info.pose ? (
        "yaw " + (info.pose.yaw * 180 / Math.PI).toFixed(0) + "° " +
        "pitch " + (info.pose.pitch * 180 / Math.PI).toFixed(0) + "° " +
        "roll " + (info.pose.roll * 180 / Math.PI).toFixed(0) + "°"
      ) : "n/a"),
    "seg labels: " + (info && info.segLabels && info.segLabels.length
      ? info.segLabels.join(", ")
      : "n/a"),
    (function () {
      const a = getAudioDiagnostics();
      return "audio: " + a.mode + " | amp " + a.ampProfile + " | tuning " + a.tuning +
        " | riff " + a.riff + " | step " + a.globalStep + " (" + a.sequenceMode + ")" +
        " | voices " + a.voices + " | ir " + a.irStatus + " | ctx " + a.contextState;
    })()
  ];
  el.textContent = lines.join("\n");
}
