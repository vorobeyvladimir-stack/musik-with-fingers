import { FACE_HOLD_MS } from "./config.js";

// 3D face pose extraction and filtering for the future 3D head renderer.
// MediaPipe FaceLandmarker returns a 4x4 pose matrix in column-major order
// (metric 3D camera space, Y-up). We mirror X so the pose matches the
// selfie-mirrored canvas / Three.js scene, then filter translation, scale and
// rotation independently. No blendshapes or expression data are touched.

function clamp(value, min, max) {
  return value < min ? min : value > max ? max : value;
}

function normalizeQuat(q) {
  const len = Math.hypot(q.x, q.y, q.z, q.w);
  if (!len || !Number.isFinite(len)) return { x: 0, y: 0, z: 0, w: 1 };
  const inv = 1 / len;
  return { x: q.x * inv, y: q.y * inv, z: q.z * inv, w: q.w * inv };
}

export function slerpQuat(a, b, t) {
  const qa = normalizeQuat(a);
  let qb = normalizeQuat(b);
  let cos = qa.x * qb.x + qa.y * qb.y + qa.z * qb.z + qa.w * qb.w;
  if (cos < 0) {
    qb = { x: -qb.x, y: -qb.y, z: -qb.z, w: -qb.w };
    cos = -cos;
  }
  if (cos > 0.9995) {
    return normalizeQuat({
      x: qa.x + (qb.x - qa.x) * t,
      y: qa.y + (qb.y - qa.y) * t,
      z: qa.z + (qb.z - qa.z) * t,
      w: qa.w + (qb.w - qa.w) * t
    });
  }
  const theta = Math.acos(clamp(cos, -1, 1));
  const sinTheta = Math.sin(theta);
  const wa = Math.sin((1 - t) * theta) / sinTheta;
  const wb = Math.sin(t * theta) / sinTheta;
  return normalizeQuat({
    x: qa.x * wa + qb.x * wb,
    y: qa.y * wa + qb.y * wb,
    z: qa.z * wa + qb.z * wb,
    w: qa.w * wa + qb.w * wb
  });
}

function quatFromRotation(r00, r01, r02, r10, r11, r12, r20, r21, r22) {
  const trace = r00 + r11 + r22;
  let x, y, z, w;
  if (trace > 0) {
    const s = Math.sqrt(trace + 1.0) * 2;
    w = 0.25 * s;
    x = (r21 - r12) / s;
    y = (r02 - r20) / s;
    z = (r10 - r01) / s;
  } else if (r00 > r11 && r00 > r22) {
    const s = Math.sqrt(1.0 + r00 - r11 - r22) * 2;
    w = (r21 - r12) / s;
    x = 0.25 * s;
    y = (r01 + r10) / s;
    z = (r02 + r20) / s;
  } else if (r11 > r22) {
    const s = Math.sqrt(1.0 + r11 - r00 - r22) * 2;
    w = (r02 - r20) / s;
    x = (r01 + r10) / s;
    y = 0.25 * s;
    z = (r12 + r21) / s;
  } else {
    const s = Math.sqrt(1.0 + r22 - r00 - r11) * 2;
    w = (r10 - r01) / s;
    x = (r02 + r20) / s;
    y = (r12 + r21) / s;
    z = 0.25 * s;
  }
  return normalizeQuat({ x, y, z, w });
}

// Convert a MediaPipe column-major facial transformation matrix into a
// mirrored (selfie) renderer pose. Returns null for malformed matrices.
export function matrixToRendererPose(matrixOrArray) {
  const data = matrixOrArray && matrixOrArray.data ? matrixOrArray.data : matrixOrArray;
  if (!data || data.length < 16) return null;
  for (let i = 0; i < 16; i++) {
    if (!Number.isFinite(data[i])) return null;
  }

  // Columns of the upper-left 3x3 block (column-major storage).
  let c0x = data[0], c0y = data[1], c0z = data[2];
  let c1x = data[4], c1y = data[5], c1z = data[6];
  let c2x = data[8], c2y = data[9], c2z = data[10];
  const sx = Math.hypot(c0x, c0y, c0z);
  const sy = Math.hypot(c1x, c1y, c1z);
  const sz = Math.hypot(c2x, c2y, c2z);
  const scale = (sx + sy + sz) / 3;
  if (!(sx > 1e-6 && sy > 1e-6 && sz > 1e-6 && scale > 1e-6)) return null;

  // Remove scale to obtain a pure rotation matrix.
  c0x /= sx; c0y /= sx; c0z /= sx;
  c1x /= sy; c1y /= sy; c1z /= sy;
  c2x /= sz; c2y /= sz; c2z /= sz;
  const r00 = c0x, r10 = c0y, r20 = c0z;
  const r01 = c1x, r11 = c1y, r21 = c1z;
  const r02 = c2x, r12 = c2y, r22 = c2z;

  const q = quatFromRotation(r00, r01, r02, r10, r11, r12, r20, r21, r22);
  // Mirror X (world and model) for the selfie renderer:
  // position.x flips sign; rotation quaternion (x,y,z,w) -> (x,-y,-z,w).
  const position = {
    x: -Number(data[12] || 0),
    y: Number(data[13] || 0),
    z: Number(data[14] || 0)
  };
  const quaternion = normalizeQuat({ x: q.x, y: -q.y, z: -q.z, w: q.w });

  return {
    position,
    quaternion,
    scale,
    rawPosition: { x: Number(data[12] || 0), y: Number(data[13] || 0), z: Number(data[14] || 0) },
    rawQuaternion: q,
    rawScale: scale,
    columns: { sx, sy, sz }
  };
}

export function quatToEuler(q) {
  // YXZ intrinsic order is convenient for yaw (Y), pitch (X), roll (Z).
  const x = q.x, y = q.y, z = q.z, w = q.w;
  const sinPitch = clamp(2 * (w * x - y * z), -1, 1);
  const pitch = Math.asin(sinPitch);
  const yaw = Math.atan2(2 * (w * y + x * z), 1 - 2 * (x * x + y * y));
  const roll = Math.atan2(2 * (w * z + x * y), 1 - 2 * (x * x + z * z));
  return { yaw, pitch, roll };
}

export function composeMatrixColumnMajor(position, quaternion, scale) {
  const q = normalizeQuat(quaternion);
  const x = q.x, y = q.y, z = q.z, w = q.w;
  const x2 = x + x, y2 = y + y, z2 = z + z;
  const xx = x * x2, xy = x * y2, xz = x * z2;
  const yy = y * y2, yz = y * z2, zz = z * z2;
  const wx = w * x2, wy = w * y2, wz = w * z2;
  const s = scale;
  const out = new Float32Array(16);
  out[0] = (1 - (yy + zz)) * s;
  out[1] = (xy + wz) * s;
  out[2] = (xz - wy) * s;
  out[3] = 0;
  out[4] = (xy - wz) * s;
  out[5] = (1 - (xx + zz)) * s;
  out[6] = (yz + wx) * s;
  out[7] = 0;
  out[8] = (xz + wy) * s;
  out[9] = (yz - wx) * s;
  out[10] = (1 - (xx + yy)) * s;
  out[11] = 0;
  out[12] = position.x;
  out[13] = position.y;
  out[14] = position.z;
  out[15] = 1;
  return out;
}

function createOneEuroScalar(minCutoff, beta, dCutoff) {
  let prevX = null;
  let prevDx = 0;
  const alphaFor = function (cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / Math.max(0.001, dt));
  };
  return {
    reset: function () {
      prevX = null;
      prevDx = 0;
    },
    filter: function (x, dt) {
      if (prevX === null) {
        prevX = x;
        prevDx = 0;
        return x;
      }
      const dx = (x - prevX) / Math.max(0.001, dt);
      const aD = alphaFor(dCutoff, dt);
      prevDx += (dx - prevDx) * aD;
      const cutoff = minCutoff + beta * Math.abs(prevDx);
      const a = alphaFor(cutoff, dt);
      prevX += (x - prevX) * a;
      return prevX;
    }
  };
}

export function createFacePoseTracker() {
  const fx = createOneEuroScalar(1.1, 0.012, 1.0);
  const fy = createOneEuroScalar(1.1, 0.012, 1.0);
  const fz = createOneEuroScalar(1.0, 0.008, 1.0);
  const fs = createOneEuroScalar(0.8, 0.012, 1.0);
  let lastPose = null;
  let lastDetectTime = 0;

  function resetFilters() {
    fx.reset();
    fy.reset();
    fz.reset();
    fs.reset();
  }

  return {
    reset: function () {
      resetFilters();
      lastPose = null;
      lastDetectTime = 0;
    },
    update: function (matrixObj, dtSec, now) {
      const raw = matrixToRendererPose(matrixObj);
      if (!raw) return lastPose;
      const gap = lastPose ? now - lastDetectTime : Infinity;
      const hardResync = !lastPose || gap > FACE_HOLD_MS;
      if (hardResync) resetFilters();

      const dt = clamp(dtSec > 0 ? dtSec : 0.016, 0.001, 0.1);
      const pos = {
        x: fx.filter(raw.position.x, dt),
        y: fy.filter(raw.position.y, dt),
        z: fz.filter(raw.position.z, dt)
      };
      const scale = fs.filter(raw.scale, dt);

      let quaternion;
      if (hardResync) {
        quaternion = raw.quaternion;
      } else {
        // Frame-rate independent slerp smoothing.
        const alpha = 1 - Math.exp(-dt * 14);
        quaternion = slerpQuat(lastPose.quaternion, raw.quaternion, alpha);
      }

      const matrix = composeMatrixColumnMajor(pos, quaternion, scale);
      const euler = quatToEuler(quaternion);
      lastPose = {
        position: pos,
        quaternion,
        scale,
        matrix,
        euler,
        yaw: euler.yaw,
        pitch: euler.pitch,
        roll: euler.roll,
        rawPosition: raw.rawPosition,
        rawScale: raw.rawScale,
        updatedAt: now,
        hardResync
      };
      lastDetectTime = now;
      return lastPose;
    },
    getHeldPose: function (now, holdMs) {
      if (!lastPose) return null;
      const ttl = holdMs == null ? FACE_HOLD_MS : holdMs;
      return now - lastDetectTime <= ttl ? lastPose : null;
    },
    getLast: function () {
      return lastPose;
    }
  };
}
