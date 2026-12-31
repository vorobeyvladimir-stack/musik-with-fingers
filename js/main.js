import { FACE_HOLD_MS, LANDMARK_HOLD_MS, OCCLUDED_HOLD_MS, RIFF_PRESETS } from "./config.js";
import { state } from "./state.js";
import {
  ampSelect,
  audioModeSelect,
  bgBtn,
  bgFileInput,
  cameraBtn,
  clearBtn,
  ctx,
  devOverlay,
  initDom,
  maskSelect,
  palmMuteSlider,
  resetStepBtn,
  resizeCanvas,
  riffSelect,
  seqSelect,
  setStatus,
  tuningSelect,
  video,
  virtualBgBtn
} from "./dom.js";
import { getVideoCoverTransform } from "./utils.js";
import {
  drawBackground,
  initDefaultBackground,
  setCustomBackgroundFile
} from "./background.js";
import {
  drawFullHeadReplacement,
  initFaceMask,
  resetMaskFilters,
  setActiveMask
} from "./masks.js";
import {
  bindPointerControls,
  clearInteraction,
  drawParticles,
  drawStrings,
  initDefaultStrings,
  retuneStringsToCurrentKey
} from "./strings.js";
import { updateHandInteraction } from "./hands.js";
import { installCameraLifecycle, startCamera, stopCamera, updateVision } from "./vision.js";
import { installAudioUnlock, resetSequenceSteps, updateAudioChain } from "./audio.js";
import { setDiagEnabled, setOverlayElement, tickDiagnostics, toggleDiagnostics } from "./diagnostics.js";

let lastFrameTime = performance.now();

// Main animation loop
function renderLoop(now) {
  requestAnimationFrame(renderLoop);
  const dt = Math.min(0.05, Math.max(0.001, (now - lastFrameTime) / 1000));
  lastFrameTime = now;

  const vt = state.cameraActive && video.videoWidth > 0 ? getVideoCoverTransform() : null;
  updateVision(now, vt);
  tickDiagnostics(now, video, state);

  ctx.clearRect(0, 0, state.viewWidth, state.viewHeight);
  drawBackground(now, vt);

  const holdLimit = state.lastHeadOccluded ? OCCLUDED_HOLD_MS : FACE_HOLD_MS;
  const hasFreshFace =
    state.cameraActive &&
    state.maskEnabled &&
    state.lastFaceLandmarks &&
    now - state.lastFaceDetectTime <= holdLimit;
  const hasFreshHeadBox =
    state.cameraActive &&
    state.maskEnabled &&
    state.detectedHeadBox &&
    now - state.lastHeadBoxTime <= holdLimit;
  if ((hasFreshHeadBox || hasFreshFace) && vt) {
    drawFullHeadReplacement(
      hasFreshFace ? state.lastFaceLandmarks : null,
      hasFreshHeadBox ? state.detectedHeadBox : null,
      vt,
      dt,
      now
    );
  } else if (!hasFreshHeadBox && !hasFreshFace) {
    resetMaskFilters();
  }

  const hasFreshHands =
    state.cameraActive && state.lastLandmarks.length > 0 && now - state.lastDetectTime <= LANDMARK_HOLD_MS;
  const hands = hasFreshHands ? state.lastLandmarks : [];
  updateHandInteraction(hands, vt, now);

  drawStrings(dt);
  drawParticles();
}

function bootstrap() {
  initDom();
  installAudioUnlock();
  installCameraLifecycle();

  // Controls
  cameraBtn.addEventListener("click", function () {
    if (state.cameraActive) {
      stopCamera();
    } else {
      startCamera();
    }
  });

  maskSelect.addEventListener("change", function () {
    setActiveMask(maskSelect.value);
  });

  virtualBgBtn.addEventListener("click", function () {
    state.virtualBgEnabled = !state.virtualBgEnabled;
    virtualBgBtn.textContent = state.virtualBgEnabled ? "BG: Virtual" : "BG: Real";
    if (!state.virtualBgEnabled) {
      state.personReady = false;
    }
    setStatus(
      state.virtualBgEnabled
        ? "Virtual background ON (real room hidden)"
        : "Real camera background ON"
    );
  });

  bgBtn.addEventListener("click", function () {
    bgFileInput.click();
  });

  bgFileInput.addEventListener("change", function () {
    const file = bgFileInput.files && bgFileInput.files[0];
    if (!file) return;
    setCustomBackgroundFile(file);
    bgFileInput.value = "";
  });

  clearBtn.addEventListener("click", clearInteraction);

  // Audio v2 controls: mode, tuning, riff, amp profile, sequencer mode, mute.
  for (let i = 0; i < RIFF_PRESETS.length; i++) {
    const opt = document.createElement("option");
    opt.value = RIFF_PRESETS[i].id;
    opt.textContent = "Riff: " + RIFF_PRESETS[i].name;
    riffSelect.appendChild(opt);
  }
  audioModeSelect.value = state.audioMode;
  tuningSelect.value = state.activeTuningId;
  riffSelect.value = state.activeRiffId;
  ampSelect.value = state.ampProfile;
  seqSelect.value = state.sequenceMode;
  palmMuteSlider.value = String(Math.round(state.palmMuteAmount * 100));

  audioModeSelect.addEventListener("change", function () {
    state.audioMode = audioModeSelect.value;
    setStatus("Audio: " + audioModeSelect.value);
  });
  tuningSelect.addEventListener("change", function () {
    state.activeTuningId = tuningSelect.value;
    retuneStringsToCurrentKey();
    setStatus(
      state.activeTuningId === "custom"
        ? "Custom tuning: edit state.customTuningOffsets or config.TUNINGS.custom"
        : "Tuning: " + tuningSelect.options[tuningSelect.selectedIndex].text
    );
  });
  riffSelect.addEventListener("change", function () {
    state.activeRiffId = riffSelect.value;
  });
  ampSelect.addEventListener("change", function () {
    state.ampProfile = ampSelect.value;
    updateAudioChain();
  });
  seqSelect.addEventListener("change", function () {
    state.sequenceMode = seqSelect.value;
  });
  palmMuteSlider.addEventListener("input", function () {
    state.palmMuteAmount = Math.max(0, Math.min(1, Number(palmMuteSlider.value) / 100));
  });
  resetStepBtn.addEventListener("click", function () {
    resetSequenceSteps();
    setStatus("Sequence step reset");
  });

  window.addEventListener("resize", resizeCanvas);
  resizeCanvas();
  initDefaultBackground();
  initFaceMask();
  initDefaultStrings();
  bindPointerControls();

  // Optional dev diagnostics overlay (off by default; D or ?diag=1 toggles).
  setOverlayElement(devOverlay);
  let diagFromQuery = false;
  try {
    diagFromQuery = new URLSearchParams(window.location.search).get("diag") === "1";
  } catch (_) {
    diagFromQuery = false;
  }
  if (diagFromQuery) setDiagEnabled(true);
  window.addEventListener("keydown", function (e) {
    if (e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
    const t = e.target;
    if (t && (t.tagName === "INPUT" || t.tagName === "TEXTAREA" || t.tagName === "SELECT" || t.isContentEditable)) return;
    if (e.key === "d" || e.key === "D") {
      toggleDiagnostics();
    }
  });

  requestAnimationFrame(renderLoop);
}

if (document.readyState === "loading") {
  document.addEventListener("DOMContentLoaded", bootstrap, { once: true });
} else {
  bootstrap();
}
