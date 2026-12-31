import { state } from "./state.js";

// DOM references are resolved lazily by initDom() so module import order
// never depends on the <script> tag being placed at the end of <body>.
export let video;
export let canvas;
export let ctx;
export let bgFileInput;
export let statusPill;
export let cameraBtn;
export let maskSelect;
export let virtualBgBtn;
export let bgBtn;
export let clearBtn;
export let devOverlay;
export let audioModeSelect;
export let tuningSelect;
export let riffSelect;
export let ampSelect;
export let seqSelect;
export let palmMuteSlider;
export let resetStepBtn;

// Offscreen canvases for fast selfie background removal
export let segCanvas;
export let segCtx;
export let personCanvas;
export let personCtx;

const REQUIRED_IDS = [
  "video",
  "canvas",
  "bgFileInput",
  "statusPill",
  "cameraBtn",
  "maskSelect",
  "virtualBgBtn",
  "bgBtn",
  "clearBtn",
  "audioModeSelect",
  "tuningSelect",
  "riffSelect",
  "ampSelect",
  "seqSelect",
  "palmMuteSlider",
  "resetStepBtn"
];

export function initDom(root = document) {
  const missing = [];
  const elements = {};
  for (const id of REQUIRED_IDS) {
    const el = root.getElementById(id);
    if (!el) missing.push("#" + id);
    elements[id] = el;
  }
  if (missing.length > 0) {
    throw new Error("Air Strings: missing required DOM element(s): " + missing.join(", "));
  }

  video = elements.video;
  canvas = elements.canvas;
  bgFileInput = elements.bgFileInput;
  statusPill = elements.statusPill;
  cameraBtn = elements.cameraBtn;
  maskSelect = elements.maskSelect;
  virtualBgBtn = elements.virtualBgBtn;
  bgBtn = elements.bgBtn;
  clearBtn = elements.clearBtn;
  audioModeSelect = elements.audioModeSelect;
  tuningSelect = elements.tuningSelect;
  riffSelect = elements.riffSelect;
  ampSelect = elements.ampSelect;
  seqSelect = elements.seqSelect;
  palmMuteSlider = elements.palmMuteSlider;
  resetStepBtn = elements.resetStepBtn;

  devOverlay = root.getElementById("devOverlay");
  if (!devOverlay) {
    devOverlay = document.createElement("pre");
    devOverlay.id = "devOverlay";
    devOverlay.className = "dev-overlay hidden";
    devOverlay.setAttribute("aria-hidden", "true");
    document.body.appendChild(devOverlay);
  }

  ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("Air Strings: 2D canvas context is unavailable");
  }

  segCanvas = document.createElement("canvas");
  segCtx = segCanvas.getContext("2d");
  personCanvas = document.createElement("canvas");
  personCtx = personCanvas.getContext("2d");
  if (!segCtx || !personCtx) {
    throw new Error("Air Strings: offscreen 2D canvas context is unavailable");
  }
}

export function setStatus(text) {
  if (!statusPill) return;
  statusPill.textContent = text || "";
  statusPill.classList.toggle("hidden", !text);
}

export function resizeCanvas() {
  if (!canvas || !ctx || !personCanvas) {
    throw new Error("Air Strings: initDom() must be called before resizeCanvas()");
  }
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  state.viewWidth = window.innerWidth;
  state.viewHeight = window.innerHeight;
  canvas.width = Math.max(1, Math.floor(state.viewWidth * dpr));
  canvas.height = Math.max(1, Math.floor(state.viewHeight * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  personCanvas.width = Math.max(1, Math.floor(state.viewWidth));
  personCanvas.height = Math.max(1, Math.floor(state.viewHeight));
}
