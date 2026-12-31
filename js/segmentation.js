import {
  personCanvas,
  personCtx,
  segCanvas,
  segCtx,
  video
} from "./dom.js";
import { state } from "./state.js";
import { mapLandmarkToCanvas } from "./utils.js";
import { recordModel, startTiming } from "./diagnostics.js";

// Segmentation pipeline for selfie_multiclass_256x256.
//
// The model's 6 classes are (verified via ImageSegmenter.getLabels()):
//   0 background, 1 hair, 2 body-skin, 3 face-skin, 4 clothes, 5 others
//
// Limitations documented honestly:
//  - Ears and neck pixels belong to "body-skin" together with arms/hands, so
//    skin removal is spatially gated around the face/neck region. Hands away
//    from the head are preserved; skin far from the head is not removed.
//  - Hair class may include long hair over shoulders (desired for full-head
//    replacement, but it can eat shoulder-length hair edges).
//  - "others" includes accessories/hats; they are not treated as head skin, so
//    hats may remain in the person cutout.
//  - The model is 256x256; fine hair strands are soft and need temporal
//    smoothing + edge feathering below.

const alphaLut = new Uint8Array(256);
const ALPHA_LO = 0.35;
const ALPHA_HI = 0.68;
for (let i = 0; i < 256; i++) {
  const p = i / 255;
  const t = Math.max(0, Math.min(1, (p - ALPHA_LO) / (ALPHA_HI - ALPHA_LO)));
  alphaLut[i] = Math.round((t * t * (3 - 2 * t)) * 255);
}

let buf = null;
let lastSegTime = 0;

export function resetSegmentationState() {
  buf = null;
  lastSegTime = 0;
}

function ensureBuffers(mw, mh) {
  const n = mw * mh;
  if (buf && buf.mw === mw && buf.mh === mh && buf.n === n) return buf;
  buf = {
    mw,
    mh,
    n,
    raw: new Float32Array(n),
    person: new Float32Array(n),
    blurA: new Float32Array(n),
    blurB: new Float32Array(n),
    tmp: new Float32Array(n),
    closed: new Float32Array(n),
    prev: new Float32Array(n),
    histX: new Float32Array(mw),
    histY: new Float32Array(mh),
    gateX: new Float32Array(mw),
    gateY: new Float32Array(mh),
    initialized: false
  };
  return buf;
}

function normalizeLabel(label) {
  return String(label || "").trim().toLowerCase();
}

// Resolve class indices from the runtime labels, with safe defaults matching
// the published selfie_multiclass_256x256 label order.
export function resolveSegmenterLabels(labels) {
  const list = Array.isArray(labels) ? labels : [];
  const find = function (names) {
    for (let i = 0; i < list.length; i++) {
      const l = normalizeLabel(list[i]);
      if (names.indexOf(l) !== -1) return i;
    }
    return -1;
  };
  const defaults = list.length > 0 ? null : true;
  const idx = {
    background: find(["background"]) >= 0 ? find(["background"]) : 0,
    hair: find(["hair"]) >= 0 ? find(["hair"]) : 1,
    bodySkin: find(["body-skin", "body skin", "skin"]) >= 0 ? find(["body-skin", "body skin", "skin"]) : 2,
    faceSkin: find(["face-skin", "face skin"]) >= 0 ? find(["face-skin", "face skin"]) : 3,
    clothes: find(["clothes"]) >= 0 ? find(["clothes"]) : 4,
    others: find(["others", "other"]) >= 0 ? find(["others", "other"]) : 5
  };
  return { indices: idx, defaults, labels: list.slice() };
}

function smoothstep01(v) {
  if (v <= 0) return 0;
  if (v >= 1) return 1;
  return v * v * (3 - 2 * v);
}

// Separable 3x3 box blur (kernel [1,2,1]/4) for noise reduction.
function boxBlur3(src, dst, tmp, mw, mh) {
  // Horizontal
  for (let y = 0; y < mh; y++) {
    const row = y * mw;
    for (let x = 0; x < mw; x++) {
      const l = x > 0 ? src[row + x - 1] : src[row + x];
      const c = src[row + x];
      const r = x < mw - 1 ? src[row + x + 1] : c;
      tmp[row + x] = (l + c * 2 + r) * 0.25;
    }
  }
  // Vertical
  for (let y = 0; y < mh; y++) {
    const row = y * mw;
    const up = (y > 0 ? y - 1 : y) * mw;
    const dn = (y < mh - 1 ? y + 1 : y) * mw;
    for (let x = 0; x < mw; x++) {
      dst[row + x] = (tmp[up + x] + tmp[row + x] * 2 + tmp[dn + x]) * 0.25;
    }
  }
}

function max3(a, b) {
  return a > b ? a : b;
}
function min3(a, b) {
  return a < b ? a : b;
}

// Separable 3x3 dilation or erosion (morphological closing = dilate -> erode).
function morph3(src, dst, tmp, mw, mh, dilate) {
  const combine = dilate ? max3 : min3;
  for (let y = 0; y < mh; y++) {
    const row = y * mw;
    for (let x = 0; x < mw; x++) {
      const l = x > 0 ? src[row + x - 1] : src[row + x];
      const c = src[row + x];
      const r = x < mw - 1 ? src[row + x + 1] : c;
      tmp[row + x] = combine(combine(l, c), r);
    }
  }
  for (let y = 0; y < mh; y++) {
    const row = y * mw;
    const up = (y > 0 ? y - 1 : y) * mw;
    const dn = (y < mh - 1 ? y + 1 : y) * mw;
    for (let x = 0; x < mw; x++) {
      dst[row + x] = combine(combine(tmp[up + x], tmp[row + x]), tmp[dn + x]);
    }
  }
}

function closeMasks(result) {
  if (!result || !Array.isArray(result.confidenceMasks)) return;
  for (let i = 0; i < result.confidenceMasks.length; i++) {
    const m = result.confidenceMasks[i];
    if (m && typeof m.close === "function") {
      try {
        m.close();
      } catch (_) {
        // Ignore double-close / already released masks
      }
    }
  }
}

function computeFaceGate(faceLm, mw, mh, vt) {
  // Returns normalized pixel-space gate box for body-skin (ears + neck).
  if (faceLm && faceLm.length >= 455) {
    let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
    for (let i = 0; i < faceLm.length; i++) {
      const p = faceLm[i];
      if (p.x < minX) minX = p.x;
      if (p.x > maxX) maxX = p.x;
      if (p.y < minY) minY = p.y;
      if (p.y > maxY) maxY = p.y;
    }
    if (maxX > minX && maxY > minY) {
      const fw = maxX - minX;
      const fh = maxY - minY;
      return {
        cx: ((minX + maxX) * 0.5) * mw,
        xHalf: Math.max(4, fw * mw * 0.74),
        yTop: (minY - fh * 0.16) * mh,
        yBottom: (maxY + fh * 0.58) * mh,
        featherX: Math.max(3, fw * mw * 0.16),
        featherY: Math.max(3, fh * mh * 0.14)
      };
    }
  }
  const box = state.detectedHeadBox;
  if (box && box.w > 8 && box.h > 8 && vt && vt.dw > 0 && vt.dh > 0) {
    // Convert the canvas-space head box back to mirrored normalized camera
    // coordinates using the actual video cover transform (x is mirrored).
    const fwCanvas = box.w * 0.68;
    const fhCanvas = box.h * 0.72;
    const cxN = 1 - (box.cx - vt.dx) / vt.dw;
    const cyN = (box.cy - vt.dy) / vt.dh;
    const fwN = fwCanvas / vt.dw;
    const fhN = fhCanvas / vt.dh;
    return {
      cx: cxN * mw,
      xHalf: Math.max(4, fwN * mw * 0.74),
      yTop: Math.max(0, (cyN - fhN * 0.5 - fhN * 0.16) * mh),
      yBottom: Math.min(mh, (cyN + fhN * 0.5 + fhN * 0.58) * mh),
      featherX: Math.max(3, fwN * mw * 0.16),
      featherY: Math.max(3, fhN * mh * 0.14)
    };
  }
  return null;
}

// Precompute the separable face gate (gx[x] * gy[y]) once per segmentation
// frame instead of calling smoothstep per pixel.
function fillGateAxes(gate, gateX, gateY, mw, mh) {
  const xStart = gate.xHalf - gate.featherX;
  for (let x = 0; x < mw; x++) {
    const dx = Math.abs(x - gate.cx);
    if (dx <= xStart) gateX[x] = 1;
    else if (dx >= gate.xHalf) gateX[x] = 0;
    else gateX[x] = smoothstep01((gate.xHalf - dx) / gate.featherX);
  }
  for (let y = 0; y < mh; y++) {
    if (y < gate.yTop || y > gate.yBottom) gateY[y] = 0;
    else if (y < gate.yTop + gate.featherY) gateY[y] = smoothstep01((y - gate.yTop) / gate.featherY);
    else if (y > gate.yBottom - gate.featherY) gateY[y] = smoothstep01((gate.yBottom - y) / gate.featherY);
    else gateY[y] = 1;
  }
}

function updateHeadGeometryFromClosed(b, now, mw, mh, vt) {
  // Robust weighted 2%/98% percentiles (histograms) instead of raw min/max or
  // Gaussian moments — immune to isolated flicker pixels and hand noise.
  const hx = b.histX;
  const hy = b.histY;
  hx.fill(0);
  hy.fill(0);
  const closed = b.closed;
  let total = 0;
  let headCount = 0;
  for (let y = 0; y < mh; y++) {
    const row = y * mw;
    for (let x = 0; x < mw; x++) {
      const w = closed[row + x];
      if (w > 0.05) {
        if (w > 0.55) headCount++;
        hx[x] += w;
        hy[y] += w;
        total += w;
      }
    }
  }
  if (total < 8) return { headCount: headCount, box: null };

  const percentileIndex = function (arr, target) {
    let acc = 0;
    for (let i = 0; i < arr.length; i++) {
      acc += arr[i];
      if (acc >= target) return i;
    }
    return arr.length - 1;
  };
  const xLo = percentileIndex(hx, total * 0.02);
  const xHi = percentileIndex(hx, total * 0.98);
  const yLo = percentileIndex(hy, total * 0.02);
  const yHi = percentileIndex(hy, total * 0.98);
  const cxN = (xLo + xHi + 1) * 0.5 / mw;
  const cyN = (yLo + yHi + 1) * 0.5 / mh;
  const pCenter = mapLandmarkToCanvas({ x: cxN, y: cyN }, vt);
  const pX = mapLandmarkToCanvas({ x: (xLo + 1) / mw, y: cyN }, vt);
  const pY = mapLandmarkToCanvas({ x: cxN, y: (yHi + 1) / mh }, vt);
  const w = Math.abs(pX.x - pCenter.x) * 2;
  const h = Math.abs(pY.y - pCenter.y) * 2;
  if (!(w > 4 && h > 4 && Number.isFinite(w) && Number.isFinite(h))) {
    return { headCount: headCount, box: null };
  }
  return {
    headCount: headCount,
    box: { cx: pCenter.x, cy: pCenter.y, w: w, h: h }
  };
}

// Process one ImageSegmenter result, update offscreen person cutout + head box.
// Always releases all confidence masks, even on exceptions.
export function processSegmentation(segResult, vt, now, handsOccluding, faceLm) {
  const t0 = startTiming();
  try {
    if (!segResult || !Array.isArray(segResult.confidenceMasks) || segResult.confidenceMasks.length === 0) {
      return;
    }
    const masks = segResult.confidenceMasks;
    const mw = masks[0].width;
    const mh = masks[0].height;
    if (!mw || !mh) return;

    if (segCanvas.width !== mw || segCanvas.height !== mh || !state.segImageData) {
      segCanvas.width = mw;
      segCanvas.height = mh;
      state.segImageData = segCtx.createImageData(mw, mh);
    }
    const b = ensureBuffers(mw, mh);
    const data = state.segImageData.data;
    const multiclass = masks.length >= 6;
    state.segIsMulticlass = multiclass;
    const prevHeadCount = state.emaHeadCount;
    let isOccluded = Boolean(handsOccluding);
    let boxComputed = null;
    let headCountNow = 0;

    if (multiclass) {
      const labels = resolveSegmenterLabels(state.segLabels).indices;
      const bg = masks[labels.background] || masks[0];
      const hair = masks[labels.hair] || masks[1];
      const bodySkin = masks[labels.bodySkin] || masks[2];
      const faceSkin = masks[labels.faceSkin] || masks[3];
      const bgArr = bg.getAsFloat32Array();
      const hairArr = hair.getAsFloat32Array();
      const faceArr = faceSkin.getAsFloat32Array();
      const bodyArr = bodySkin.getAsFloat32Array();

      const gate = handsOccluding ? null : computeFaceGate(faceLm, mw, mh, vt);
      const gateX = b.gateX;
      const gateY = b.gateY;
      const useGate = Boolean(gate);
      if (useGate) fillGateAxes(gate, gateX, gateY, mw, mh);
      const raw = b.raw;
      const person = b.person;
      for (let y = 0; y < mh; y++) {
        const row = y * mw;
        const gy = useGate ? gateY[y] : 0;
        for (let x = 0; x < mw; x++) {
          const i = row + x;
          const personProb = 1.0 - bgArr[i];
          const faceHair = hairArr[i] + faceArr[i];
          const gatedSkin = useGate ? bodyArr[i] * gateX[x] * gy : 0;
          let headProb = faceHair + gatedSkin;
          if (headProb > 1) headProb = 1;
          if (headProb < 0) headProb = 0;
          raw[i] = headProb;
          person[i] = personProb;
        }
      }

      // Denoise then morphological closing (fills small holes/notches on edges).
      boxBlur3(raw, b.blurA, b.tmp, mw, mh);
      morph3(b.blurA, b.blurB, b.tmp, mw, mh, true);   // dilate
      morph3(b.blurB, b.closed, b.tmp, mw, mh, false); // erode
      boxBlur3(b.closed, b.blurB, b.tmp, mw, mh);      // feather edge

      if (state.maskEnabled) {
        // Temporal stabilization of removal probability (first frame snaps).
        const dt = lastSegTime > 0 ? Math.min(0.25, Math.max(0.001, (now - lastSegTime) / 1000)) : 0;
        const temporalAlpha = b.initialized ? 1 - Math.exp(-dt * 10) : 1;
        const prev = b.prev;
        const closed = b.closed;
        for (let i = 0; i < b.n; i++) {
          prev[i] += (b.blurB[i] - prev[i]) * temporalAlpha;
          closed[i] = prev[i];
        }
        b.initialized = true;
      } else {
        // No head removal needed; still keep closed head probs for geometry.
        const closed = b.closed;
        for (let i = 0; i < b.n; i++) closed[i] = b.blurB[i];
      }

      const lastHeadCount = state.emaHeadCount;
      const geom = updateHeadGeometryFromClosed(b, now, mw, mh, vt);
      headCountNow = geom.headCount;
      boxComputed = geom.box;
      isOccluded = isOccluded ||
        Boolean(prevHeadCount > 120 && headCountNow < prevHeadCount * 0.72);

      if (headCountNow > 80) {
        state.emaHeadCount = lastHeadCount > 0
          ? lastHeadCount * 0.90 + headCountNow * 0.10
          : headCountNow;
      }

      // Compose person alpha: erase removed head probability when mask active.
      const closed = b.closed;
      const personArr = b.person;
      const maskEnabled = state.maskEnabled;
      for (let i = 0; i < b.n; i++) {
        let keepProb = personArr[i];
        if (maskEnabled) {
          keepProb -= closed[i] * 1.15;
          if (keepProb < 0) keepProb = 0;
        }
        if (keepProb > 1) keepProb = 1;
        const idx = (keepProb * 255) | 0;
        const a = alphaLut[idx < 0 ? 0 : idx > 255 ? 255 : idx];
        const p = i * 4;
        data[p] = 255;
        data[p + 1] = 255;
        data[p + 2] = 255;
        data[p + 3] = a;
      }
      lastSegTime = now;
    } else {
      // Fallback single-class selfie segmenter: no head removal possible.
      state.segIsMulticlass = false;
      const conf = masks[0].getAsFloat32Array();
      for (let i = 0; i < b.n && i < conf.length; i++) {
        let p = conf[i];
        if (p < 0) p = 0;
        else if (p > 1) p = 1;
        const idx = (p * 255) | 0;
        const a = alphaLut[idx];
        const q = i * 4;
        data[q] = 255;
        data[q + 1] = 255;
        data[q + 2] = 255;
        data[q + 3] = a;
      }
      lastSegTime = now;
    }

    state.lastHeadOccluded = isOccluded;
    if (!isOccluded && boxComputed) {
      // Only segmentation-space boxes belong in segHeadBox. During occlusion
      // keep the last one untouched (and let its timestamp age out); copying
      // canvas-space detectedHeadBox here would feed it back into fuseBoxes.
      state.segHeadBox = boxComputed;
      state.segHeadBoxTime = now;
    }

    segCtx.putImageData(state.segImageData, 0, 0);

    personCtx.clearRect(0, 0, personCanvas.width, personCanvas.height);
    personCtx.save();
    personCtx.translate(state.viewWidth, 0);
    personCtx.scale(-1, 1);
    personCtx.drawImage(video, state.viewWidth - vt.dx - vt.dw, vt.dy, vt.dw, vt.dh);
    personCtx.globalCompositeOperation = "destination-in";
    personCtx.drawImage(segCanvas, state.viewWidth - vt.dx - vt.dw, vt.dy, vt.dw, vt.dh);
    personCtx.restore();
    state.personReady = true;
  } finally {
    closeMasks(segResult);
    recordModel("post", t0);
  }
}
