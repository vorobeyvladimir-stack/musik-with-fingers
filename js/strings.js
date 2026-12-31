import {
  buildScale,
  getTuning,
  getTuningStringOffset,
  PITCH_COLORS,
  PLUCK_COOLDOWN_MS,
  shiftScaleNote
} from "./config.js";
import { canvas, ctx } from "./dom.js";
import { state } from "./state.js";
import { segmentsIntersect } from "./utils.js";
import { ensureAudio, resetAudioVoiceState, triggerStringPluck } from "./audio.js";

// Resolve the note of a string for the current key + tuning. state.currentScale
// already includes the tuning's base offset (offsets[0]); per-string offsets are
// applied relative to that base so dynamic string counts work for any tuning.
export function getStringNote(scaleIdx, stringIndex) {
  const idx = Math.max(0, Math.min(state.currentScale.length - 1, Math.round(Number(scaleIdx) || 0)));
  const note = state.currentScale[idx];
  const tuning = getTuning(state.activeTuningId, state.customTuningOffsets);
  const base = tuning.offsets[0] || 0;
  const off = getTuningStringOffset(state.activeTuningId, stringIndex, state.customTuningOffsets);
  const shift = off - base;
  return shift ? shiftScaleNote(note, shift) : note;
}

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
      note: getStringNote(idx, i),
      amp: 0,
      phase: 0,
      lastPluck: 0
    });
  }
}

// Retune existing strings when the key or tuning changes. Preserves the active
// riff, tuning, sequence mode and amp profile.
export function retuneStringsToCurrentKey() {
  state.currentScale = buildScale(state.currentKey, state.activeTuningId, state.customTuningOffsets);
  for (let i = 0; i < state.strings.length; i++) {
    const idx = Math.max(0, Math.min(state.currentScale.length - 1, state.strings[i].scaleIdx || 0));
    state.strings[i].scaleIdx = idx;
    state.strings[i].note = getStringNote(idx, i);
    state.strings[i].lastPluck = 0;
  }
}

export function getScaleIndexFromLength(pxLen) {
  const minLen = 65;
  const maxLen = Math.max(minLen + 1, Math.min(state.viewWidth, state.viewHeight) * 0.92);
  const norm = Math.max(0, Math.min(1, (pxLen - minLen) / (maxLen - minLen)));
  return Math.round((1 - norm) * (state.currentScale.length - 1));
}

const MAX_PARTICLES = 320;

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
  // Hard cap keeps drawParticles cost bounded during dense two-hand play.
  const overflow = state.particles.length - MAX_PARTICLES;
  if (overflow > 0) state.particles.splice(0, overflow);
}

// Cache axis-aligned bounds per string endpoint pair for fast pluck rejection.
function ensureStringBounds(s) {
  if (s._bx1 !== s.x1 || s._by1 !== s.y1 || s._bx2 !== s.x2 || s._by2 !== s.y2) {
    s._minX = Math.min(s.x1, s.x2);
    s._maxX = Math.max(s.x1, s.x2);
    s._minY = Math.min(s.y1, s.y2);
    s._maxY = Math.max(s.y1, s.y2);
    s._bx1 = s.x1;
    s._by1 = s.y1;
    s._bx2 = s.x2;
    s._by2 = s.y2;
  }
}

const MIN_SWIPE_DIST = 1.5;

export function checkPluck(prev, curr, now) {
  if (!prev || now - prev.t > 160) return;
  const swipeDx = curr.x - prev.x;
  const swipeDy = curr.y - prev.y;
  const travel = Math.hypot(swipeDx, swipeDy);
  // Ignore micro-intersections from fingertip jitter so the riff sequencer is
  // not advanced by sub-pixel motion.
  if (travel < MIN_SWIPE_DIST) return;

  // Swipe AABB is computed once; each string gets an AABB reject before the
  // exact segment intersection test.
  const swipeMinX = Math.min(prev.x, curr.x);
  const swipeMaxX = Math.max(prev.x, curr.x);
  const swipeMinY = Math.min(prev.y, curr.y);
  const swipeMaxY = Math.max(prev.y, curr.y);
  let played = false;
  for (let i = 0; i < state.strings.length; i++) {
    const s = state.strings[i];
    if (now - s.lastPluck < PLUCK_COOLDOWN_MS) continue;
    ensureStringBounds(s);
    if (
      swipeMaxX < s._minX ||
      swipeMinX > s._maxX ||
      swipeMaxY < s._minY ||
      swipeMinY > s._maxY
    ) {
      continue;
    }
    const a = { x: s.x1, y: s.y1 };
    const b = { x: s.x2, y: s.y2 };
    if (segmentsIntersect(prev, curr, a, b)) {
      const dtSec = Math.max(0.016, (now - prev.t) / 1000);
      const speed = travel / dtSec;
      const velocity = Math.min(1, Math.max(0.25, speed / 1300));
      s.amp = 10 + velocity * 22;
      s.phase = 0;
      s.lastPluck = now;
      triggerStringPluck({
        stringIndex: i,
        scaleIdx: s.scaleIdx,
        freq: s.note.freq,
        pitchKey: s.note.pitchKey,
        velocity: velocity,
        speed: speed,
        direction: { dx: swipeDx, dy: swipeDy },
        palmMuteHint: 0,
        now: now
      });
      spawnSparks(curr.x, curr.y, 10 + Math.round(velocity * 10), s.note.color.hex);
      played = true;
    }
  }
  return played;
}

// Pointer/touch swipe interaction
function getCanvasPoint(e) {
  const rect = canvas.getBoundingClientRect();
  return { x: e.clientX - rect.left, y: e.clientY - rect.top };
}

export function bindPointerControls() {
  canvas.addEventListener("pointerdown", function (e) {
    ensureAudio();
    // Capture the pointer so fast swipes keep tracking even if the finger/mouse
    // leaves the canvas bounds (touch dragging on iOS/Android).
    state.activePointerId = e.pointerId;
    try {
      if (typeof canvas.setPointerCapture === "function") {
        canvas.setPointerCapture(e.pointerId);
      }
    } catch (_) {}
    const pt = getCanvasPoint(e);
    state.prevPointer = { x: pt.x, y: pt.y, t: performance.now() };
  });

  canvas.addEventListener("pointermove", function (e) {
    if (state.activePointerId != null && e.pointerId !== state.activePointerId) return;
    if (!state.prevPointer && e.buttons === 0 && e.pointerType === "mouse") return;
    const pt = getCanvasPoint(e);
    const now = performance.now();
    const curr = { x: pt.x, y: pt.y, t: now };
    if (state.prevPointer) {
      checkPluck(state.prevPointer, curr, now);
    }
    state.prevPointer = curr;
  });

  const releasePointer = function (e) {
    if (state.activePointerId != null && e && e.pointerId !== state.activePointerId) return;
    if (e && state.activePointerId != null && typeof canvas.releasePointerCapture === "function") {
      try {
        canvas.releasePointerCapture(state.activePointerId);
      } catch (_) {}
    }
    state.activePointerId = null;
    state.prevPointer = null;
  };
  canvas.addEventListener("pointerup", releasePointer);
  canvas.addEventListener("pointercancel", releasePointer);
  canvas.addEventListener("lostpointercapture", releasePointer);
}

const PILL_FONT = "600 12px Inter, -apple-system, sans-serif";
const PILL_HEIGHT = 22;
const PILL_PAD = 1;
const MAX_PILL_CACHE = 96;
const pillCache = new Map();

// Pre-render note pills to offscreen canvases keyed by note label, palette
// colors and DPR so per-frame drawing is a single drawImage (no measureText /
// roundRect / text shaping in the hot loop).
function getPillSprite(label, colorObj) {
  const dpr = Math.max(1, Math.min(2, window.devicePixelRatio || 1));
  const key = label + "|" + colorObj.hex + "|" + colorObj.pillBorder + "|" + dpr.toFixed(2);
  const cached = pillCache.get(key);
  if (cached) return cached;

  const measure = document.createElement("canvas").getContext("2d");
  measure.font = PILL_FONT;
  const pw = measure.measureText(label).width + 14;
  const ph = PILL_HEIGHT;
  const w = pw + PILL_PAD * 2;
  const h = ph + PILL_PAD * 2;
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.ceil(w * dpr));
  c.height = Math.max(1, Math.ceil(h * dpr));
  const g = c.getContext("2d");
  g.setTransform(dpr, 0, 0, dpr, 0, 0);

  g.fillStyle = "rgba(7, 11, 22, 0.84)";
  g.strokeStyle = colorObj.pillBorder;
  g.lineWidth = 1.2;
  g.beginPath();
  g.roundRect(PILL_PAD, PILL_PAD, pw, ph, 11);
  g.fill();
  g.stroke();

  g.fillStyle = colorObj.hex;
  g.font = PILL_FONT;
  g.textAlign = "center";
  g.textBaseline = "middle";
  g.fillText(label, PILL_PAD + pw / 2, PILL_PAD + ph / 2 + 0.5);

  const sprite = { canvas: c, w: w, h: h };
  if (pillCache.size >= MAX_PILL_CACHE) {
    pillCache.delete(pillCache.keys().next().value);
  }
  pillCache.set(key, sprite);
  return sprite;
}

function drawNotePill(label, x, y, colorObj) {
  const sprite = getPillSprite(label, colorObj);
  ctx.drawImage(sprite.canvas, x - sprite.w / 2, y - sprite.h / 2, sprite.w, sprite.h);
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

    // No shadowBlur in the per-string loop: build the curve path once and
    // stroke it in layers (wide soft halo -> pitch glow -> crisp white core)
    // to keep the same luminous look without per-string blur passes.
    ctx.beginPath();
    ctx.moveTo(s.x1, s.y1);
    ctx.quadraticCurveTo(cx, cy, s.x2, s.y2);
    ctx.lineCap = "round";
    ctx.lineJoin = "round";

    ctx.strokeStyle = colorObj.glow;
    ctx.globalAlpha = 0.30;
    ctx.lineWidth = 11 + glow * 11;
    ctx.stroke();
    ctx.globalAlpha = 1;
    ctx.lineWidth = 6 + glow * 5;
    ctx.stroke();

    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2.6 + glow * 1.4;
    ctx.stroke();

    // Endpoint knots (both in one path, one fill + one stroke pass)
    ctx.fillStyle = colorObj.hex;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.arc(s.x1, s.y1, 5.5, 0, Math.PI * 2);
    ctx.moveTo(s.x2 + 5.5, s.y2);
    ctx.arc(s.x2, s.y2, 5.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();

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
    ctx.lineCap = "round";
    ctx.lineJoin = "round";
    ctx.beginPath();
    ctx.moveTo(state.activeDraft.x1, state.activeDraft.y1);
    ctx.lineTo(state.activeDraft.x2, state.activeDraft.y2);
    // Soft layered halo instead of shadowBlur
    ctx.strokeStyle = colorObj.glow;
    ctx.globalAlpha = 0.30;
    ctx.lineWidth = 14;
    ctx.stroke();
    ctx.globalAlpha = 1;

    ctx.setLineDash([10, 8]);
    ctx.strokeStyle = colorObj.hex;
    ctx.lineWidth = 3.5;
    ctx.stroke();
    ctx.setLineDash([]);

    ctx.fillStyle = colorObj.hex;
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(state.activeDraft.x1, state.activeDraft.y1, 7, 0, Math.PI * 2);
    ctx.moveTo(state.activeDraft.x2 + 7, state.activeDraft.y2);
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
    // No save/restore per particle: globalAlpha is set explicitly and reset once.
    ctx.globalAlpha = Math.max(0, p.life);
    ctx.fillStyle = p.color;
    ctx.beginPath();
    ctx.arc(p.x, p.y, 2.5 * p.life, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
}

export function clearInteraction() {
  state.strings.length = 0;
  state.particles.length = 0;
  state.activeDraft = null;
  state.isPinchingPair = false;
  state.prevPointer = null;
  // Reset per-string voice state (lastNote, activeNodes, per-string steps) and
  // the global riff step so the next pluck starts cleanly from step 0.
  resetAudioVoiceState();
}
