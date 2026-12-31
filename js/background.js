import { DEFAULT_BG_URL } from "./config.js";
import { ctx, personCanvas, setStatus, video } from "./dom.js";
import { state } from "./state.js";
import { loadLocalImage } from "./utils.js";

// Deterministic river reflection shimmer seeds (used only if bg.jpg is missing)
const shimmerLines = [];
for (let i = 0; i < 42; i++) {
  shimmerLines.push({
    yFrac: Math.random(),
    xFrac: Math.random(),
    wFrac: 0.04 + Math.random() * 0.14,
    speed: 0.35 + Math.random() * 0.9,
    alpha: 0.06 + Math.random() * 0.16
  });
}

// Load default background photo
export function initDefaultBackground() {
  loadLocalImage(
    DEFAULT_BG_URL,
    function (img) {
      state.defaultBgImage = img;
      state.defaultBgLoaded = true;
    },
    function () {
      state.defaultBgLoaded = false;
    }
  );
}

export function setCustomBackgroundFile(file) {
  if (!file) return;
  if (state.customBgUrl) {
    URL.revokeObjectURL(state.customBgUrl);
    state.customBgUrl = null;
  }
  state.customBgUrl = URL.createObjectURL(file);
  const img = new Image();
  img.onload = function () {
    state.customBgImage = img;
    setStatus("Background loaded: " + file.name);
  };
  img.onerror = function () {
    setStatus("Failed to load background photo");
  };
  img.src = state.customBgUrl;
}

// Fallback stylized Kyiv Livoberezhna background (only if bg.jpg cannot be loaded)
function drawStylizedLivoberezhnaBackground(now) {
  const { viewWidth, viewHeight } = state;
  const t = now * 0.001;
  const horizonY = viewHeight * 0.56;

  // Twilight sky gradient
  const sky = ctx.createLinearGradient(0, 0, 0, horizonY);
  sky.addColorStop(0, "#090e1c");
  sky.addColorStop(0.55, "#162447");
  sky.addColorStop(1, "#2a355b");
  ctx.fillStyle = sky;
  ctx.fillRect(0, 0, viewWidth, horizonY + 2);

  // Soft sunset/city glow on horizon
  const glow = ctx.createRadialGradient(
    viewWidth * 0.52, horizonY, 10,
    viewWidth * 0.52, horizonY, viewWidth * 0.55
  );
  glow.addColorStop(0, "rgba(251, 191, 36, 0.16)");
  glow.addColorStop(0.45, "rgba(56, 189, 248, 0.09)");
  glow.addColorStop(1, "rgba(15, 23, 42, 0)");
  ctx.fillStyle = glow;
  ctx.fillRect(0, 0, viewWidth, horizonY + 40);

  // Distant right-bank silhouette (Pechersk hills & spire hints)
  ctx.fillStyle = "#0e1629";
  ctx.beginPath();
  ctx.moveTo(0, horizonY);
  ctx.lineTo(0, horizonY - 26);
  ctx.lineTo(viewWidth * 0.12, horizonY - 38);
  ctx.lineTo(viewWidth * 0.24, horizonY - 22);
  ctx.lineTo(viewWidth * 0.36, horizonY - 46);
  ctx.lineTo(viewWidth * 0.44, horizonY - 34);
  ctx.lineTo(viewWidth * 0.58, horizonY - 54);
  ctx.lineTo(viewWidth * 0.72, horizonY - 28);
  ctx.lineTo(viewWidth * 0.86, horizonY - 40);
  ctx.lineTo(viewWidth, horizonY - 24);
  ctx.lineTo(viewWidth, horizonY);
  ctx.closePath();
  ctx.fill();

  // Bridge silhouette across the Dnipro (Metro / Paton inspired arches & pylons)
  const bridgeY = horizonY - 12;
  ctx.save();
  ctx.strokeStyle = "rgba(15, 23, 42, 0.92)";
  ctx.lineWidth = Math.max(3, viewHeight * 0.006);
  ctx.beginPath();
  ctx.moveTo(0, bridgeY);
  ctx.lineTo(viewWidth, bridgeY - 6);
  ctx.stroke();

  // Bridge deck lights
  ctx.fillStyle = "rgba(253, 224, 71, 0.48)";
  for (let x = 16; x < viewWidth; x += 28) {
    ctx.fillRect(x, bridgeY - 8, 5, 2);
  }

  // Support pylons & cable/arch hints
  const pylons = [0.22, 0.48, 0.76];
  ctx.fillStyle = "#0b1120";
  for (let i = 0; i < pylons.length; i++) {
    const px = viewWidth * pylons[i];
    ctx.fillRect(px - 3, bridgeY - 34, 6, 42);
    ctx.strokeStyle = "rgba(148, 163, 184, 0.22)";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(px, bridgeY - 32);
    ctx.lineTo(px - viewWidth * 0.08, bridgeY - 2);
    ctx.moveTo(px, bridgeY - 32);
    ctx.lineTo(px + viewWidth * 0.08, bridgeY - 2);
    ctx.stroke();
  }
  ctx.restore();

  // Dnipro river surface
  const river = ctx.createLinearGradient(0, horizonY, 0, viewHeight);
  river.addColorStop(0, "#0d1b33");
  river.addColorStop(0.55, "#091224");
  river.addColorStop(1, "#050914");
  ctx.fillStyle = river;
  ctx.fillRect(0, horizonY, viewWidth, viewHeight - horizonY);

  // Animated water reflections
  ctx.save();
  for (let i = 0; i < shimmerLines.length; i++) {
    const s = shimmerLines[i];
    const y = horizonY + 8 + s.yFrac * (viewHeight - horizonY) * 0.78;
    const drift = Math.sin(t * s.speed + i) * 18;
    const x = ((s.xFrac * viewWidth + drift) % viewWidth + viewWidth) % viewWidth;
    const w = s.wFrac * viewWidth;
    ctx.fillStyle = "rgba(125, 211, 252, " + s.alpha + ")";
    ctx.fillRect(x, y, w, 2);
  }
  ctx.restore();

  // Foreground Livoberezhna embankment parapet
  const bankY = viewHeight * 0.88;
  ctx.fillStyle = "#060913";
  ctx.beginPath();
  ctx.moveTo(0, viewHeight);
  ctx.lineTo(0, bankY);
  ctx.lineTo(viewWidth, bankY - 10);
  ctx.lineTo(viewWidth, viewHeight);
  ctx.closePath();
  ctx.fill();

  // Subtle dark contrast overlay so strings and skeleton pop
  ctx.fillStyle = "rgba(5, 8, 18, 0.34)";
  ctx.fillRect(0, 0, viewWidth, viewHeight);
}

// Draw background photo (when camera is off or virtual BG mode is ON),
// and composite the segmented person on top so the real room stays hidden.
export function drawBackground(now, vt) {
  if (
    state.cameraActive &&
    vt &&
    !state.virtualBgEnabled &&
    video.readyState >= 2 &&
    video.videoWidth > 0
  ) {
    ctx.save();
    ctx.translate(state.viewWidth, 0);
    ctx.scale(-1, 1);
    ctx.drawImage(video, state.viewWidth - vt.dx - vt.dw, vt.dy, vt.dw, vt.dh);
    ctx.restore();
    return;
  }

  const activeImg =
    state.customBgImage && state.customBgImage.complete && state.customBgImage.naturalWidth > 0
      ? state.customBgImage
      : state.defaultBgLoaded && state.defaultBgImage && state.defaultBgImage.complete && state.defaultBgImage.naturalWidth > 0
        ? state.defaultBgImage
        : null;

  if (activeImg) {
    const iw = activeImg.naturalWidth;
    const ih = activeImg.naturalHeight;
    const scale = Math.max(state.viewWidth / iw, state.viewHeight / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    const dx = (state.viewWidth - dw) * 0.5;
    const dy = (state.viewHeight - dh) * 0.5;
    ctx.drawImage(activeImg, dx, dy, dw, dh);
  } else {
    drawStylizedLivoberezhnaBackground(now);
  }

  // Draw segmented body over virtual background (real room hidden).
  // Ignore a stale person cutout if segmentation paused or went off.
  if (
    state.cameraActive &&
    state.virtualBgEnabled &&
    state.personReady &&
    state.lastSegDetectTime > 0 &&
    now - state.lastSegDetectTime <= 600
  ) {
    ctx.drawImage(personCanvas, 0, 0, state.viewWidth, state.viewHeight);
  }
}
