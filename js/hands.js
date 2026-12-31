import { FINGERTIPS, HAND_CONNECTIONS, PINCH_ON } from "./config.js";
import { ctx } from "./dom.js";
import { state } from "./state.js";
import { dist2D, mapLandmarkToCanvas } from "./utils.js";
import { playKarplusStrong } from "./audio.js";
import { checkPluck, getScaleIndexFromLength, spawnSparks } from "./strings.js";

// 21-point hand skeleton with square joints and pinch ring
export function drawHandSkeleton(lm, vt) {
  const pts = lm.map(function (p) {
    return mapLandmarkToCanvas(p, vt);
  });

  ctx.save();
  ctx.strokeStyle = "rgba(124, 231, 255, 0.9)";
  ctx.lineWidth = 2.4;
  ctx.lineCap = "round";
  ctx.beginPath();
  for (let i = 0; i < HAND_CONNECTIONS.length; i++) {
    const a = HAND_CONNECTIONS[i][0];
    const b = HAND_CONNECTIONS[i][1];
    ctx.moveTo(pts[a].x, pts[a].y);
    ctx.lineTo(pts[b].x, pts[b].y);
  }
  ctx.stroke();

  if (dist2D(lm[4], lm[8]) < PINCH_ON) {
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

  for (let i = 0; i < pts.length; i++) {
    const isTip = FINGERTIPS.indexOf(i) !== -1;
    const size = isTip ? 10 : 8;
    const half = size * 0.5;
    ctx.fillStyle = isTip ? "#38e8ff" : "#ffffff";
    ctx.strokeStyle = isTip ? "#ffffff" : "#7ce7ff";
    ctx.lineWidth = 1.6;
    ctx.shadowColor = isTip ? "#38e8ff" : "transparent";
    ctx.shadowBlur = isTip ? 10 : 0;
    ctx.fillRect(pts[i].x - half, pts[i].y - half, size, size);
    ctx.strokeRect(pts[i].x - half, pts[i].y - half, size, size);
  }
  ctx.restore();
}

// Draw tracked hands, handle two-hand pinch string creation, and pluck by fingertips.
export function updateHandInteraction(hands, vt, now) {
  if (hands.length > 0 && vt) {
    for (let i = 0; i < hands.length; i++) {
      drawHandSkeleton(hands[i], vt);
    }

    if (hands.length === 2) {
      // Scale- & aspect-ratio-invariant pinch metric normalized by palm size in canvas px
      const pinchRatio = function (lm) {
        const thumb = mapLandmarkToCanvas(lm[4], vt);
        const index = mapLandmarkToCanvas(lm[8], vt);
        const wrist = mapLandmarkToCanvas(lm[0], vt);
        const midMcp = mapLandmarkToCanvas(lm[9], vt);
        const palm = Math.max(1, dist2D(wrist, midMcp));
        return dist2D(thumb, index) / palm;
      };
      const r0 = pinchRatio(hands[0]);
      const r1 = pinchRatio(hands[1]);
      const threshold = state.isPinchingPair ? 0.56 : 0.38;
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
          const note = state.currentScale[idx];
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
          playKarplusStrong(note.freq, 0.65);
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

    const nextTips = new Map();
    if (!state.activeDraft) {
      for (let hIdx = 0; hIdx < hands.length; hIdx++) {
        const lm = hands[hIdx];
        for (let j = 0; j < FINGERTIPS.length; j++) {
          const tIdx = FINGERTIPS[j];
          const key = hIdx + "_" + tIdx;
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
  } else if (state.isPinchingPair) {
    state.activeDraft = null;
    state.isPinchingPair = false;
  }
}
