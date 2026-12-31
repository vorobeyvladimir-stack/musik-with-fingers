import { FINGERTIPS, HAND_CONNECTIONS, PINCH_ON, PINCH_OFF } from "./config.js";
import { ctx } from "./dom.js";
import { state } from "./state.js";
import { dist2D, mapLandmarkToCanvas } from "./utils.js";
import { triggerStringPluck } from "./audio.js";
import { checkPluck, getScaleIndexFromLength, getStringNote, spawnSparks } from "./strings.js";

let handKeySeq = 0;

// Pinch metric normalized by palm size in canvas pixels so it is invariant to
// hand distance, video aspect ratio and canvas resolution.
function pinchRatio(lm, vt) {
  const thumb = mapLandmarkToCanvas(lm[4], vt);
  const index = mapLandmarkToCanvas(lm[8], vt);
  const wrist = mapLandmarkToCanvas(lm[0], vt);
  const midMcp = mapLandmarkToCanvas(lm[9], vt);
  const palm = Math.max(1, dist2D(wrist, midMcp));
  return dist2D(thumb, index) / palm;
}

// 21-point hand skeleton with square joints and pinch ring
export function drawHandSkeleton(lm, vt) {
  const pts = lm.map(function (p) {
    return mapLandmarkToCanvas(p, vt);
  });

  ctx.save();
  ctx.strokeStyle = "rgba(124, 231, 255, 0.9)";
  ctx.lineWidth = 2.4;
  ctx.lineCap = "round";
  ctx.shadowBlur = 0;
  ctx.beginPath();
  for (let i = 0; i < HAND_CONNECTIONS.length; i++) {
    const a = HAND_CONNECTIONS[i][0];
    const b = HAND_CONNECTIONS[i][1];
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();

  if (pinchRatio(lm, vt) < PINCH_ON) {
    const px = (pts[4].x + pts[8].x) * 0.5;
    const py = (pts[4].y + pts[8].y) * 0.5;
    ctx.beginPath();
    ctx.arc(px, py, 14, 0, Math.PI * 2);
    ctx.strokeStyle = "#7ce7ff";
    ctx.lineWidth = 2.5;
    ctx.shadowColor = "#7ce7ff";
    ctx.shadowBlur = 16;
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  // Batch non-tip joints (no per-joint shadow) and tips (one shadowed pass)
  // to avoid 21 separate shadowBlur rasterizations per hand per frame.
  const tipSet = new Set(FINGERTIPS);
  for (let pass = 0; pass < 2; pass++) {
    const wantTip = pass === 1;
    const size = wantTip ? 10 : 8;
    const half = size * 0.5;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      if (tipSet.has(i) !== wantTip) continue;
      ctx.rect(pts[i].x - half, pts[i].y - half, size, size);
    }
    ctx.fillStyle = wantTip ? "#38e8ff" : "#ffffff";
    ctx.strokeStyle = wantTip ? "#ffffff" : "#7ce7ff";
    ctx.lineWidth = 1.6;
    ctx.shadowColor = wantTip ? "#38e8ff" : "transparent";
    ctx.shadowBlur = wantTip ? 10 : 0;
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

// Assign stable per-hand keys using handedness + nearest previous centroid so
// left/right swaps between frames do not create phantom fingertip velocities.
function matchHandTracks(hands, vt) {
  const prev = Array.isArray(state.prevHandTracks) ? state.prevHandTracks : [];
  const labels = Array.isArray(state.lastHandedness) ? state.lastHandedness : [];
  const usedPrev = new Array(prev.length).fill(false);
  const keys = [];
  const nextTracks = [];

  for (let i = 0; i < hands.length; i++) {
    const lm = hands[i];
    let sx = 0;
    let sy = 0;
    for (let j = 0; j < lm.length; j++) {
      const p = mapLandmarkToCanvas(lm[j], vt);
      sx += p.x;
      sy += p.y;
    }
    const cx = sx / Math.max(1, lm.length);
    const cy = sy / Math.max(1, lm.length);
    const label = labels[i] || "";

    const maxMatchDist = Math.max(120, Math.min(360, Math.min(state.viewWidth, state.viewHeight) * 0.35));
    let best = -1;
    let bestDist = Infinity;
    for (let pass = 0; pass < 2 && best < 0; pass++) {
      for (let p = 0; p < prev.length; p++) {
        if (usedPrev[p]) continue;
        const track = prev[p];
        if (pass === 0 && label && track.label && track.label !== label) continue;
        const d = Math.hypot(track.x - cx, track.y - cy);
        if (d > maxMatchDist) continue;
        if (d < bestDist) {
          bestDist = d;
          best = p;
        }
      }
      bestDist = Infinity;
    }

    let key;
    if (best >= 0) {
      usedPrev[best] = true;
      key = prev[best].key;
    } else {
      key = (label || "H") + "_" + handKeySeq++;
      while (nextTracks.some(function (t) { return t.key === key; }) || keys.indexOf(key) !== -1) {
        key = (label || "H") + "_" + handKeySeq++;
      }
    }
    keys.push(key);
    nextTracks.push({ key: key, label: label, x: cx, y: cy });
  }
  state.prevHandTracks = nextTracks;
  return keys;
}

// Draw tracked hands, handle two-hand pinch string creation, and pluck by fingertips.
export function updateHandInteraction(hands, vt, now) {
  if (hands.length > 0 && vt) {
    for (let i = 0; i < hands.length; i++) {
      drawHandSkeleton(hands[i], vt);
    }

    if (hands.length === 2) {
      // Scale- & aspect-ratio-invariant pinch metric normalized by palm size in canvas px
      const r0 = pinchRatio(hands[0], vt);
      const r1 = pinchRatio(hands[1], vt);
      const threshold = state.isPinchingPair ? PINCH_OFF : PINCH_ON;
      const bothPinching = r0 < threshold && r1 < threshold;

      if (bothPinching) {
        state.isPinchingPair = true;
        const p0 = mapLandmarkToCanvas(
          { x: (hands[0][4].x + hands[0][8].x) * 0.5, y: (hands[0][4].y + hands[0][8].y) * 0.5 },
          vt
        );
        const p1 = mapLandmarkToCanvas(
          { x: (hands[1][4].x + hands[1][8].x) * 0.5, y: (hands[1][4].y + hands[1][8].y) * 0.5 },
          vt
        );
        state.activeDraft = { x1: p0.x, y1: p0.y, x2: p1.x, y2: p1.y };
      } else if (state.isPinchingPair && state.activeDraft) {
        const len = Math.hypot(
          state.activeDraft.x2 - state.activeDraft.x1,
          state.activeDraft.y2 - state.activeDraft.y1
        );
        if (len > 45) {
          const idx = getScaleIndexFromLength(len);
          const stringIndex = state.strings.length;
          const note = getStringNote(idx, stringIndex);
          state.strings.push({
            x1: state.activeDraft.x1,
            y1: state.activeDraft.y1,
            x2: state.activeDraft.x2,
            y2: state.activeDraft.y2,
            scaleIdx: idx,
            note: note,
            amp: 14,
            phase: 0,
            lastPluck: now
          });
          triggerStringPluck({
            stringIndex: stringIndex,
            scaleIdx: idx,
            freq: note.freq,
            pitchKey: note.pitchKey,
            velocity: 0.65,
            speed: 0,
            direction: null,
            palmMuteHint: 0,
            now: now
          });
          spawnSparks(
            (state.activeDraft.x1 + state.activeDraft.x2) * 0.5,
            (state.activeDraft.y1 + state.activeDraft.y2) * 0.5,
            14,
            note.color.hex
          );
        }
        state.activeDraft = null;
        state.isPinchingPair = false;
      }
    } else if (state.isPinchingPair && state.activeDraft) {
      state.activeDraft = null;
      state.isPinchingPair = false;
    }

    // Stable hand identity must be updated even while a draft string is active.
    const handKeys = matchHandTracks(hands, vt);
    const nextTips = new Map();
    if (!state.activeDraft) {
      for (let hIdx = 0; hIdx < hands.length; hIdx++) {
        const lm = hands[hIdx];
        const handKey = handKeys[hIdx];
        for (let j = 0; j < FINGERTIPS.length; j++) {
          const tIdx = FINGERTIPS[j];
          const key = handKey + "_" + tIdx;
          const mapped = mapLandmarkToCanvas(lm[tIdx], vt);
          const curr = {
            x: mapped.x,
            y: mapped.y,
            t: now
          };
          const prev = state.prevTips.get(key);
          if (prev) {
            checkPluck(prev, curr, now);
          }
          nextTips.set(key, curr);
        }
      }
    }
    state.prevTips = nextTips;
  } else {
    state.prevHandTracks = [];
    state.prevTips = new Map();
    if (state.isPinchingPair) {
      state.activeDraft = null;
      state.isPinchingPair = false;
    }
  }
}
