// Pure audio math helpers shared by the Web Audio engine and Node unit tests.
// No DOM/WebAudio references here.

export const ARTICULATIONS = ["open", "palmMute", "slide", "hammer", "pull"];
export const MAX_VOICES = 14;

export function clamp(value, lo, hi) {
  if (!Number.isFinite(value)) return lo;
  return value < lo ? lo : value > hi ? hi : value;
}

export function centsRatio(cents) {
  return Math.pow(2, cents / 1200);
}

export function shiftFrequency(freq, semitones) {
  return freq * Math.pow(2, semitones / 12);
}

// Karplus-Strong style feedback coefficient per loop period so that decay
// time stays roughly constant across the fretboard (high notes do not die
// instantly and low notes do not ring forever).
export function loopFeedback(freq, decayTau, decayMul) {
  const f = clamp(freq, 30, 8000);
  const period = 1 / f;
  const tau = Math.max(0.02, decayTau * (decayMul == null ? 1 : decayMul));
  return clamp(Math.exp(-period / tau), 0.05, 0.9995);
}

// Continuous palm-mute mapping (0 = open ring, 1 = heavily muted).
export function palmMuteParams(mute, opts) {
  const m = clamp(mute == null ? 0 : mute, 0, 1);
  const o = opts || {};
  const baseCutoff = o.cutoff == null ? 5200 : o.cutoff;
  const baseTone = o.tone == null ? 4800 : o.tone;
  const baseGate = o.gateMs == null ? 1500 : o.gateMs;
  const baseDecay = o.decayTau == null ? 0.55 : o.decayTau;
  return {
    mute: m,
    dampingCutoff: Math.max(350, baseCutoff * (1 - 0.78 * m)),
    toneCutoff: Math.max(550, baseTone * (1 - 0.65 * m)),
    gateMs: Math.max(40, baseGate * (1 - 0.86 * m)),
    releaseTau: 0.06 + 0.18 * (1 - m),
    decayTau: Math.max(0.05, baseDecay * (1 - 0.72 * m))
  };
}

// Power-chord voice layout: root, fifth (+7), octave (+12).
// Detune stays within +/-3..6 cents, attacks are spread over 0..8 ms, each
// voice gets its own decay/brightness character and 1/sqrt(3) gain staging.
const POWER_VOICES = [
  { ratio: 1, detuneCents: -5, attackMs: 0, decayMul: 1.0, brightnessMul: 1.0, weight: 0.95 },
  { ratio: Math.pow(2, 7 / 12), detuneCents: 4, attackMs: 2.6, decayMul: 0.9, brightnessMul: 0.88, weight: 0.75 },
  { ratio: 2, detuneCents: 6, attackMs: 5.8, decayMul: 0.82, brightnessMul: 1.1, weight: 0.6 }
];
export const POWER_CHORD_GAIN_COMP = 0.68;

export function powerChordVoices(freq, velocity) {
  const comp = (1 / Math.sqrt(POWER_VOICES.length)) * POWER_CHORD_GAIN_COMP;
  const vel = clamp(velocity == null ? 0.7 : velocity, 0, 1);
  return POWER_VOICES.map(function (v) {
    return {
      freq: freq * v.ratio * centsRatio(v.detuneCents),
      ratio: v.ratio,
      detuneCents: v.detuneCents,
      attackMs: v.attackMs,
      decayMul: v.decayMul,
      brightnessMul: v.brightnessMul,
      weight: v.weight,
      gain: vel * v.weight * comp
    };
  });
}

// Cached waveshaper curves (computed once per profile, never per pluck).
export function makeShaperCurve(profile, samples) {
  const n = samples || 2048;
  const curve = new Float32Array(n);
  const distorted = profile === "distorted";
  const drive = distorted ? 4.2 : 1.25;
  const norm = Math.tanh(drive);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    curve[i] = Math.tanh(drive * x) / norm;
  }
  return curve;
}

// Offline Karplus-Strong rendering used by the Web Audio buffer voices.
// Fractional delay-line interpolation keeps high notes in tune (a Web Audio
// DelayNode feedback cycle is clamped to one 128-sample render quantum, which
// would make everything above ~350 Hz noticeably flat). Rendered buffers are
// cached by the engine, so per-pluck cost is just creating source nodes.
export function renderKarplusStrong(sampleRate, freq, params, opts) {
  const o = opts || {};
  const sr = clamp(sampleRate, 8000, 192000);
  const f = clamp(freq, 30, 8000);
  const durationSec = clamp(o.durationSec == null ? 1.6 : o.durationSec, 0.08, 2.5);
  const len = Math.max(1, Math.floor(sr * durationSec));
  const out = new Float32Array(len);

  const targetPeriod = clamp(sr / f, 2.0001, sr * 0.05);

  const decayTau = params && params.decayTau != null ? params.decayTau : 0.55;
  const feedback = loopFeedback(f, decayTau, o.decayMul);
  const brightness = o.brightnessMul == null ? 1 : o.brightnessMul;
  const cutoff = clamp(
    (params && params.dampingCutoff != null ? params.dampingCutoff : 5200) * brightness,
    250,
    12000
  );
  const lpCoef = 1 - Math.exp(-2 * Math.PI * cutoff / sr);
  // The one-pole damping filter inside the feedback loop adds phase delay at
  // the fundamental; shorten the delay line by that amount so pitch stays true.
  const wFund = 2 * Math.PI * f / sr;
  const bCoef = 1 - lpCoef;
  const filterDelay = wFund > 1e-9
    ? Math.atan2(bCoef * Math.sin(wFund), 1 - bCoef * Math.cos(wFund)) / wFund
    : (1 - lpCoef) / Math.max(lpCoef, 1e-4);
  const period = Math.max(2.0001, targetPeriod - filterDelay);
  const size = Math.ceil(period) + 2;
  const line = new Float32Array(size);
  const smooth = clamp(o.exciteSmooth == null ? 0.35 : o.exciteSmooth, 0, 0.95);
  let prev = 0;
  let lineSum = 0;
  for (let i = 0; i < size; i++) {
    const white = Math.random() * 2 - 1;
    prev = prev + smooth * (white - prev);
    line[i] = prev;
    lineSum += prev;
  }
  // Zero-mean excitation: a DC offset would circulate forever in the feedback
  // loop and swamp/distort high notes.
  const lineMean = lineSum / size;
  for (let i = 0; i < size; i++) line[i] -= lineMean;

  let lp = 0;
  let w = 0;

  for (let i = 0; i < len; i++) {
    let r = w - period;
    if (r < 0) r += size;
    const i0 = Math.floor(r);
    const frac = r - i0;
    const i1 = i0 + 1 >= size ? 0 : i0 + 1;
    const delayed = line[i0] * (1 - frac) + line[i1] * frac;
    out[i] = delayed;
    lp += lpCoef * (delayed - lp);
    line[w] = lp * feedback;
    w++;
    if (w >= size) w = 0;
  }

  // Remove residual DC at the output. High notes have a short ring whose
  // windowed noise excitation can leave a small DC term circulating in the
  // loop; a very low 0.5 Hz highpass strips it with negligible pitch delay.
  const dcR = Math.min(0.99995, 1 - (2 * Math.PI * 0.5) / sr);
  let dcPrevX = 0;
  let dcPrevY = 0;
  for (let i = 0; i < len; i++) {
    const x = out[i];
    const y = x - dcPrevX + dcR * dcPrevY;
    dcPrevX = x;
    dcPrevY = y;
    out[i] = y;
  }

  let peak = 0;
  for (let i = 0; i < len; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  if (peak > 0.0001) {
    const g = 0.92 / peak;
    for (let i = 0; i < len; i++) out[i] *= g;
  }
  return out;
}

// Pure sequencer step selection/advance used by the audio engine and tests.
export function computeRiffStep(sequenceMode, globalStep, entryStep, patternLength) {
  if (!(patternLength > 0)) return { index: 0, nextGlobal: 0, nextEntry: 0 };
  const g = ((Math.trunc(globalStep) || 0) % patternLength + patternLength) % patternLength;
  const e = ((Math.trunc(entryStep) || 0) % patternLength + patternLength) % patternLength;
  if (sequenceMode === "per-string") {
    return { index: e, nextGlobal: g, nextEntry: (e + 1) % patternLength };
  }
  return { index: g, nextGlobal: (g + 1) % patternLength, nextEntry: e };
}
