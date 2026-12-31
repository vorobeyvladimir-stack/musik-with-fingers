import { video } from "./dom.js";
import { state } from "./state.js";

// Helper to load an image with optional file:/// fallback when opened directly
export function loadLocalImage(relUrl, fileFallbackUrl, onSuccess, onFail) {
  const candidates = [relUrl];
  if (window.location.protocol === "file:" && fileFallbackUrl) {
    candidates.push(fileFallbackUrl);
  }
  let attempt = 0;
  function tryLoadNext() {
    if (attempt >= candidates.length) {
      if (onFail) onFail();
      return;
    }
    const img = new Image();
    img.onload = function () {
      onSuccess(img);
    };
    img.onerror = function () {
      tryLoadNext();
    };
    img.src = candidates[attempt++];
  }
  tryLoadNext();
}

// Compute cover-fit geometry for live mirrored camera video on canvas
export function getVideoCoverTransform() {
  const vw = video.videoWidth || 640;
  const vh = video.videoHeight || 480;
  const scale = Math.max(state.viewWidth / vw, state.viewHeight / vh);
  const dw = vw * scale;
  const dh = vh * scale;
  const dx = (state.viewWidth - dw) * 0.5;
  const dy = (state.viewHeight - dh) * 0.5;
  return { vw: vw, vh: vh, dw: dw, dh: dh, dx: dx, dy: dy };
}

export function mapLandmarkToCanvas(p, vt) {
  return {
    x: vt.dx + (1 - p.x) * vt.dw,
    y: vt.dy + p.y * vt.dh
  };
}

export function dist2D(a, b) {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

export function segmentsIntersect(a, b, c, d) {
  const ccw = function (p1, p2, p3) {
    return (p3.y - p1.y) * (p2.x - p1.x) > (p2.y - p1.y) * (p3.x - p1.x);
  };
  return ccw(a, c, d) !== ccw(b, c, d) && ccw(a, b, c) !== ccw(a, b, d);
}
