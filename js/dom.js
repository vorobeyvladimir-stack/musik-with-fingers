import { state } from "./state.js";

// DOM references
export const video = document.getElementById("video");
export const canvas = document.getElementById("canvas");
export const ctx = canvas.getContext("2d");
export const bgFileInput = document.getElementById("bgFileInput");
export const statusPill = document.getElementById("statusPill");
export const cameraBtn = document.getElementById("cameraBtn");
export const maskSelect = document.getElementById("maskSelect");
export const virtualBgBtn = document.getElementById("virtualBgBtn");
export const bgBtn = document.getElementById("bgBtn");
export const clearBtn = document.getElementById("clearBtn");

// Offscreen canvases for fast selfie background removal
export const segCanvas = document.createElement("canvas");
export const segCtx = segCanvas.getContext("2d");
export const personCanvas = document.createElement("canvas");
export const personCtx = personCanvas.getContext("2d");

export function setStatus(text) {
  statusPill.textContent = text || "";
  statusPill.classList.toggle("hidden", !text);
}

export function resizeCanvas() {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  state.viewWidth = window.innerWidth;
  state.viewHeight = window.innerHeight;
  canvas.width = Math.max(1, Math.floor(state.viewWidth * dpr));
  canvas.height = Math.max(1, Math.floor(state.viewHeight * dpr));
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  personCanvas.width = Math.max(1, Math.floor(state.viewWidth));
  personCanvas.height = Math.max(1, Math.floor(state.viewHeight));
}
