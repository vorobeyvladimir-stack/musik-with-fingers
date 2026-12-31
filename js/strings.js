import { buildScale, PITCH_COLORS, PLUCK_COOLDOWN_MS } from "./config.js";
import { canvas, ctx } from "./dom.js";
import { state } from "./state.js";
import { segmentsIntersect } from "./utils.js";
import { ensureAudio, playKarplusStrong } from "./audio.js";

// Initialize 3 default strings across the Dnipro view
export function initDefaultStrings() {
  state.strings.length = 0;
  const padX = Math.max(28, state.viewWidth * 0.12);
  const x1 = padX;
  const x2 = state.viewWidth - padX;
  const presets = [
    { idx: 5, yFrac: 0.34 },  // C4
    { idx: 7, yFrac: 0.48 },  // Eb4
    { idx: 8, yFrac: 0.62 }   // G4
  ];
  for (let i = 0; i < presets.length; i++) {
    const idx = Math.min(state.currentScale.length - 1, presets[i].idx);
    const y = state.viewHeight * presets[i].yFrac;
    state.strings.push({
      x1: x1,
      y1: y,
      x2: x2,
      y2: y,
      scaleIdx: idx,
      note: state.currentScale[idx],
      amp: 0,
      phase: 0,
      lastPluck: 0
    });
  }
}

// Retune existing strings when the user changes tonality/key
export function retuneStringsToCurrentKey() {
  state.currentScale = buildScale(state.currentKey);
  for (let i = 0; i < state.strings.length; i++) {
    const idx = Math.max(0, Math.min(state.currentScale.length - 1, state.strings[i].scaleIdx || 0));
    state.strings[i].scaleIdx = idx;
    state.strings[i].note = state.currentScale[idx];
  }
}

export function getScaleIndexFromLength(pxLen) {
  const minLen = 65;
  const maxLen = Math.max(minLen + 1, Math.min(state.viewWidth, state.viewHeight) * 0.92);
  const norm = Math.max(0, Math.min(1, (pxLen - minLen) / (maxLen - minLen)));
  return Math.round((1 - norm) * (state.currentScale.length - 1));
}

export function spawnSparks(x, y, count, colorHex) {
  for (let i = 0; i < count; i++) {
    const angle = Math.random() * Math.PI * 2;
    const speed = 1.5 + Math.random() * 4.5;
    state.particles.push({
      x: x,
      y: y,
      vx: Math.cos(angle) * speed,
      vy: Math.sin(angle) * speed,
      life: 1,
      decay: 0.025 + Math.random() * 0.03,
      color: colorHex || "#7ce7ff"
    });
  }
}

export function checkPluck(prev, curr, now) {
  if (!prev || now - prev.t > 160) return;
  for (let i = 0; i < state.strings.length; i++) {
    const s = state.strings[i];
    if (now - s.lastPluck < PLUCK_COOLDOWN_MS) continue;
    const a = { x: s.x1, y: s.y1 };
    const b = { x: s.x2, y: s.y2 };
    if (segmentsIntersect(prev, curr, a, b)) {
      const dtSec = Math.max(0.016, (now - prev.t) / 1000);
      const speed = Math.hypot(curr.x - prev.x, curr.y - prev.y) / dtSec;
      const velocity = Math.min(1, Math.max(0.25, speed / 1300));
      s.amp = 10 + velocity * 22;
      s.phase = 0;
      s.lastPluck = now;
      playKarplusStrong(s.note.freq, velocity);
      spawnSparks(curr.x, curr.y, 10 + Math.round(velocity * 10), s.note.color.hex);
    }
  }
}

// Pointer/touch swipe interaction
function getCanvasPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

export function bindPointerControls() {
  canvas.addEventListener("pointerdown", function (e) {
    ensureAudio();
    const pt = getCanvasPoint(e);
    state.prevPointer = { x: pt.x, y: pt.y, t: performance.now() };
  });

  canvas.addEventListener("pointermove", function (e) {
    if (!state.prevPointer && e.buttons === 0 && e.pointerType === "mouse") return;
    const pt = getCanvasPoint(e);
    const now = performance.now();
    const curr = { x: pt.x, y: pt.y, t: now };
    if (state.prevPointer) {
      checkPluck(state.prevPointer, curr, now);
    }
    state.prevPointer = curr;
  });

  canvas.addEventListener("pointerup", function () {
    state.prevPointer = null;
  });
  canvas.addEventListener("pointercancel", function () {
    state.prevPointer = null;
  });
}

function drawNotePill(label, x, y, colorObj) {
  ctx.save();
  ctx.font = "600 12px Inter, -apple-system, sans-serif";
  const tw = ctx.measureText(label).width;
  const pw = tw + 14;
  const ph = 22;
  const rx = x - pw / 2;
  const ry = y - ph / 2;

  ctx.fillStyle = "rgba(7, 11, 22, 0.84)";
  ctx.strokeStyle = colorObj.pillBorder;
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  ctx.roundRect(rx, ry, pw, ph, 11);
  ctx.fill();
  ctx.stroke();

  ctx.fillStyle = colorObj.hex;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText(label, x, y + 0.5);
  ctx.restore();
}

export function drawStrings(dt) {
  for (let i = 0; i < state.strings.length; i++) {
    const s = state.strings[i];
    const colorObj = s.note.color || PITCH_COLORS["C"];
    const mx = (s.x1 + s.x2) * 0.5;
    const my = (s.y1 + s.y2) * 0.5;
    const dx = s.x2 - s.x1;
    const dy = s.y2 - s.y1;
    const len = Math.hypot(dx, dy) || 1;
    const nx = -dy / len;
    const ny = dx / len;

    let offset = 0;
    if (s.amp > 0.25) {
      s.phase += dt * 44;
      offset = Math.sin(s.phase) * s.amp;
      s.amp *= Math.pow(0.06, dt);
    } else {
      s.amp = 0;
    }

    const glow = Math.min(1, s.amp / 16);
    const cx = mx + nx * offset;
    const cy = my + ny * offset;

    ctx.save();
    // Pitch-colored outer glow
    ctx.beginPath();
    ctx.moveTo(s.x1, s.y1);
    ctx.quadraticCurveTo(cx, cy, s.x2, s.y2);
    ctx.strokeStyle = colorObj.glow;
    ctx.lineWidth = 6 + glow * 5;
    ctx.lineCap = "round";
    ctx.shadowColor = colorObj.hex;
    ctx.shadowBlur = 14 + glow * 16;
    ctx.stroke();

    // Crisp white core
    ctx.shadowBlur = 0;
    ctx.beginPath();
    ctx.moveTo(s.x1, s.y1);
    ctx.quadraticCurveTo(cx, cy, s.x2, s.y2);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2.6 + glow * 1.4;
    ctx.stroke();

    // Endpoint knots
    ctx.fillStyle = colorObj.hex;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(s.x1, s.y1, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(s.x2, s.y2, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    drawNotePill(s.note.name, mx, my - 20, colorObj);
  }

  // Active dashed draft string while pinching with both hands
  if (state.activeDraft) {
    const len = Math.hypot(state.activeDraft.x2 - state.activeDraft.x1, state.activeDraft.y2 - state.activeDraft.y1);
    const idx = getScaleIndexFromLength(len);
    const note = state.currentScale[idx];
    const colorObj = note.color;
    const mx = (state.activeDraft.x1 + state.activeDraft.x2) * 0.5;
    const my = (state.activeDraft.y1 + state.activeDraft.y2) * 0.5;

    ctx.save();
    ctx.setLineDash([10, 8]);
    ctx.beginPath();
    ctx.moveTo(state.activeDraft.x1, state.activeDraft.y1);
    ctx.lineTo(state.activeDraft.x2, state.activeDraft.y2);
    ctx.strokeStyle = colorObj.hex;
    ctx.lineWidth = 3.5;
    ctx.lineCap = "round";
    ctx.shadowColor = colorObj.hex;
    ctx.shadowBlur = 18;
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.shadowBlur = 0;
    ctx.fillStyle = colorObj.hex;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(state.activeDraft.x1, state.activeDraft.y1, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.beginPath();
    ctx.arc(state.activeDraft.x2, state.activeDraft.y2, 7, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
    ctx.restore();

    drawNotePill(note.name, mx, my - 22, colorObj);
  }
}

export function drawParticles() {
  for (let i = state.particles.length - 1; i >= 0; i--) {
    const p = state.particles[i];
    p.x += p.vx;
    p.y += p.vy;
    p.life -= p.decay;
    if (p.life <= 0) {
      state.particles.splice(i, 1);
      continue;
    }
    ctx.save();
    ctx.globalAlpha = Math.max(0, p.life);
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2.5 * p.life, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
}

export function clearInteraction() {
  state.strings.length = 0;
  state.particles.length = 0;
  state.activeDraft = null;
  state.isPinchingPair = false;
}
