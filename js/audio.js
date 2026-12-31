import { AUDIO_MODES, CAB_IR_URL, IR_FETCH_TIMEOUT_MS, RIFF_PRESETS } from "./config.js";
import { state } from "./state.js";
import {
  ARTICULATIONS,
  MAX_VOICES,
  clamp,
  computeRiffStep,
  makeShaperCurve,
  palmMuteParams,
  powerChordVoices,
  renderKarplusStrong,
  shiftFrequency
} from "./audioMath.js";

// Web Audio engine v2: single notes, power chords and riff sequencer with
// articulations. All graph/curve/IR buffers are prepared once; per-pluck work
// only allocates lightweight Web Audio nodes and respects a hard voice cap.

let audioCtx = null;
let masterGain = null;
let mixer = null;
let chain = null;
let audioUnlockInstalled = false;
let userUnlockedAudio = false;
let shaperCurves = null;
let noiseBuffers = null;
let irLoadStarted = false;

const activeVoices = [];
let voiceIdSeq = 0;

// Rendered Karplus-Strong buffers keyed by quantized synthesis parameters.
// Keeps repeated plucks / power chords allocation-free apart from the source
// nodes themselves. Bounded LRU so memory stays modest on iOS Safari.
const ksBufferCache = new Map();
const MAX_KS_CACHE = 32;
let ksCacheOwner = null;
const ksCacheStats = { hits: 0, misses: 0 };

function resumeAudioIfNeeded() {
  if (!audioCtx) return;
  if (audioCtx.state !== "running" && typeof audioCtx.resume === "function") {
    audioCtx.resume().catch(function () {});
  }
}

function getShaperCurve(profile) {
  if (!shaperCurves) {
    shaperCurves = {
      clean: makeShaperCurve("clean"),
      distorted: makeShaperCurve("distorted")
    };
  }
  return shaperCurves[profile === "distorted" ? "distorted" : "clean"];
}

function makeNoiseBuffer(ctx, seconds, smoothing) {
  const len = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(1, len, ctx.sampleRate);
  const d = buf.getChannelData(0);
  let last = 0;
  const k = smoothing || 0;
  for (let i = 0; i < len; i++) {
    const white = Math.random() * 2 - 1;
    last = last + k * (white - last);
    d[i] = last * (1 - k * 0.4);
  }
  return buf;
}

// Downmix the IR to mono so the whole chain stays mono-compatible (L == R
// after any stereo output stage; summing L+R never causes phase cancellation).
function downmixToMono(ctx, buffer) {
  if (!buffer || buffer.numberOfChannels <= 1) return buffer;
  const len = buffer.length;
  const out = ctx.createBuffer(1, len, buffer.sampleRate);
  const dst = out.getChannelData(0);
  const channels = buffer.numberOfChannels;
  for (let ch = 0; ch < channels; ch++) {
    const src = buffer.getChannelData(ch);
    const gain = 1 / channels;
    for (let i = 0; i < len; i++) dst[i] += src[i] * gain;
  }
  return out;
}

// Exactly one cab stage is audible at a time: the convolution IR when loaded,
// or the EQ cab-sim fallback. The other branch is muted at gain 0 so it cannot
// add coloration on top of the cabinet.
function applyCabRouting() {
  if (!chain) return;
  const loaded = state.irStatus === "loaded";
  chain.cabWet.gain.value = loaded ? 1 : 0;
  chain.cabEqGain.gain.value = loaded ? 0 : 1;
}

function tryLoadIR() {
  if (irLoadStarted) return;
  irLoadStarted = true;
  if (!CAB_IR_URL || typeof fetch !== "function" || !audioCtx) {
    state.irStatus = "fallback-eq";
    applyCabRouting();
    return;
  }
  // Mobile networks can leave a request hanging; abort it after a short
  // timeout so the fallback cab-EQ path is confirmed instead of pending.
  const controller = typeof AbortController === "function" ? new AbortController() : null;
  let irTimer = null;
  const clearIrTimer = function () {
    if (irTimer != null) {
      clearTimeout(irTimer);
      irTimer = null;
    }
  };
  if (controller) {
    irTimer = setTimeout(function () {
      irTimer = null;
      try {
        controller.abort();
      } catch (_) {}
    }, IR_FETCH_TIMEOUT_MS);
  }
  const fetchOpts = controller ? { signal: controller.signal } : undefined;
  fetch(CAB_IR_URL, fetchOpts)
    .then(function (res) {
      if (!res.ok) throw new Error("IR HTTP " + res.status);
      return res.arrayBuffer();
    })
    .then(function (buf) {
      clearIrTimer();
      return audioCtx.decodeAudioData(buf);
    })
    .then(function (decoded) {
      if (!audioCtx || !chain) return;
      chain.convolver.buffer = downmixToMono(audioCtx, decoded);
      state.irStatus = "loaded";
      applyCabRouting();
    })
    .catch(function () {
      // Missing/unavailable/timed-out IR: stay on explicit EQ cab-sim fallback.
      state.irStatus = "fallback-eq";
      applyCabRouting();
    })
    .finally(clearIrTimer);
}

function buildAudioChain() {
  const ctx = audioCtx;
  mixer = ctx.createGain();
  mixer.gain.value = 1;

  const hpf = ctx.createBiquadFilter();
  hpf.type = "highpass";
  hpf.frequency.value = 80;
  hpf.Q.value = 0.707;

  const preEq = ctx.createBiquadFilter();
  preEq.type = "peaking";
  preEq.frequency.value = 750;
  preEq.Q.value = 0.9;
  preEq.gain.value = 1.5;

  const shaper = ctx.createWaveShaper();
  shaper.oversample = "2x";
  shaper.curve = getShaperCurve("clean");

  const dcBlock = ctx.createBiquadFilter();
  dcBlock.type = "highpass";
  dcBlock.frequency.value = 20;
  dcBlock.Q.value = 0.707;

  const convolver = ctx.createConvolver();
  convolver.normalize = true;

  const cabWet = ctx.createGain();
  cabWet.gain.value = 0;

  const cabHp = ctx.createBiquadFilter();
  cabHp.type = "highpass";
  cabHp.frequency.value = 90;
  cabHp.Q.value = 0.707;

  const cabLp = ctx.createBiquadFilter();
  cabLp.type = "lowpass";
  cabLp.frequency.value = 4800;
  cabLp.Q.value = 0.7;

  const cabPeak = ctx.createBiquadFilter();
  cabPeak.type = "peaking";
  cabPeak.frequency.value = 1600;
  cabPeak.Q.value = 0.9;
  cabPeak.gain.value = 4.5;

  const cabEqGain = ctx.createGain();
  cabEqGain.gain.value = 1;

  const compressor = ctx.createDynamicsCompressor();
  compressor.threshold.value = -12;
  compressor.knee.value = 14;
  compressor.ratio.value = 4;
  compressor.attack.value = 0.003;
  compressor.release.value = 0.25;

  masterGain = ctx.createGain();
  masterGain.gain.value = 0.7;

  mixer.connect(hpf);
  hpf.connect(preEq);
  preEq.connect(shaper);
  shaper.connect(dcBlock);
  dcBlock.connect(convolver);
  convolver.connect(cabWet);
  cabWet.connect(compressor);
  dcBlock.connect(cabHp);
  cabHp.connect(cabLp);
  cabLp.connect(cabPeak);
  cabPeak.connect(cabEqGain);
  cabEqGain.connect(compressor);
  compressor.connect(masterGain);
  masterGain.connect(ctx.destination);

  chain = {
    hpf: hpf,
    preEq: preEq,
    shaper: shaper,
    dcBlock: dcBlock,
    convolver: convolver,
    cabWet: cabWet,
    cabHp: cabHp,
    cabLp: cabLp,
    cabPeak: cabPeak,
    cabEqGain: cabEqGain,
    compressor: compressor,
    profile: null
  };

  if (!noiseBuffers) {
    noiseBuffers = {
      pick: makeNoiseBuffer(ctx, 0.09, 0.12),
      pull: makeNoiseBuffer(ctx, 0.06, 0.72)
    };
  }

  updateAudioChain();
  applyCabRouting();
  tryLoadIR();
}

export function updateAudioChain() {
  if (!audioCtx || !chain) return;
  const profile = state.ampProfile === "distorted" ? "distorted" : "clean";
  if (chain.profile === profile) return;
  chain.profile = profile;
  chain.shaper.curve = getShaperCurve(profile);
  chain.shaper.oversample = profile === "distorted" ? "4x" : "2x";
  chain.preEq.gain.value = profile === "distorted" ? 3 : 1.5;
}

export function ensureAudio() {
  try {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return false;
      audioCtx = new AudioContextClass();
      buildAudioChain();
    }
    resumeAudioIfNeeded();
    return true;
  } catch (_) {
    return false;
  }
}

// Resume a previously created context on any user gesture / foreground return.
export function installAudioUnlock() {
  if (audioUnlockInstalled) return;
  audioUnlockInstalled = true;

  const unlock = function () {
    userUnlockedAudio = true;
    if (!audioCtx) {
      ensureAudio();
    } else {
      resumeAudioIfNeeded();
    }
  };

  document.addEventListener("pointerdown", unlock, { capture: true, passive: true });
  document.addEventListener("pointerup", unlock, { capture: true, passive: true });
  document.addEventListener("touchend", unlock, { capture: true, passive: true });
  document.addEventListener("click", unlock, { capture: true, passive: true });
  document.addEventListener("visibilitychange", function () {
    if (document.visibilityState === "visible" && userUnlockedAudio) {
      resumeAudioIfNeeded();
    }
  });
  window.addEventListener("focus", function () {
    if (userUnlockedAudio) resumeAudioIfNeeded();
  });
  window.addEventListener("pageshow", function () {
    if (userUnlockedAudio) resumeAudioIfNeeded();
  });
}

// ---------------------------------------------------------------------------
// Voice registry / lifecycle
// ---------------------------------------------------------------------------

function getRegistry() {
  if (!(state.voiceRegistry instanceof Map)) state.voiceRegistry = new Map();
  return state.voiceRegistry;
}

function registryKey(stringIndex) {
  return Number.isInteger(stringIndex) ? stringIndex : -1;
}

function getEntry(stringIndex) {
  const reg = getRegistry();
  const key = registryKey(stringIndex);
  let entry = reg.get(key);
  if (!entry) {
    entry = {
      key: key,
      lastNote: null,
      activeNodes: [],
      stepIndex: 0,
      lastTriggerAt: 0
    };
    reg.set(key, entry);
  }
  return entry;
}

function removeVoiceFromEntry(voice) {
  if (!voice || !voice.entry) return;
  const arr = voice.entry.activeNodes;
  const idx = arr.indexOf(voice);
  if (idx >= 0) arr.splice(idx, 1);
}

function disconnectVoiceNodes(voice) {
  if (!voice || !voice.nodes) return;
  const nodes = voice.nodes.slice();
  for (let i = 0; i < nodes.length; i++) {
    try {
      nodes[i].disconnect();
    } catch (_) {}
  }
  voice.nodes.length = 0;
}

function stopVoice(voice, now, fast) {
  if (!voice || voice.stopped) return;
  voice.stopped = true;
  const idx = activeVoices.indexOf(voice);
  if (idx >= 0) activeVoices.splice(idx, 1);
  removeVoiceFromEntry(voice);
  try {
    voice.gainNode.gain.cancelScheduledValues(now);
    voice.gainNode.gain.setTargetAtTime(0.00005, now, 0.006);
  } catch (_) {}
  if (fast && voice.source) {
    try {
      voice.source.stop(now + 0.05);
    } catch (_) {}
  }
  setTimeout(function () {
    disconnectVoiceNodes(voice);
  }, 90);
}

function dropSilentVoice(voice) {
  voice.stopped = true;
  const idx = activeVoices.indexOf(voice);
  if (idx >= 0) activeVoices.splice(idx, 1);
  removeVoiceFromEntry(voice);
  if (voice.source) {
    try {
      voice.source.stop(0);
    } catch (_) {}
  }
  disconnectVoiceNodes(voice);
}

function cleanupExpired() {
  if (!audioCtx) return;
  const now = audioCtx.currentTime;
  for (let i = activeVoices.length - 1; i >= 0; i--) {
    const v = activeVoices[i];
    if (now > v.releaseAt + Math.max(0.35, v.releaseTau * 4)) {
      dropSilentVoice(v);
    }
  }
}

function ensureVoiceCapacity(needed) {
  cleanupExpired();
  let guard = 0;
  while (activeVoices.length + needed > MAX_VOICES && activeVoices.length > 0 && guard++ < MAX_VOICES + 4) {
    const oldest = activeVoices[0];
    stopVoice(oldest, audioCtx.currentTime, true);
  }
}

// ---------------------------------------------------------------------------
// Voice building blocks
// ---------------------------------------------------------------------------

function getKsBuffer(freq, params, opts) {
  const ctx = audioCtx;
  if (ksCacheOwner !== ctx) {
    ksBufferCache.clear();
    ksCacheOwner = ctx;
    ksCacheStats.hits = 0;
    ksCacheStats.misses = 0;
  }
  const o = opts || {};
  const rawDuration = clamp(
    o.durationSec == null ? params.gateMs / 1000 + 0.4 : o.durationSec,
    0.25,
    2.0
  );
  // Quantize to musically imperceptible buckets so continuous sliders
  // (palm mute) and tiny frequency jitter still hit the cache instead of
  // re-rendering a buffer on every pluck. Velocity is not part of the key —
  // it only drives the gain envelope.
  const qFreq = Math.round(clamp(freq, 30, 8000) * 20) / 20; // 0.05 Hz
  const qDecayTau = Math.round(params.decayTau * 40) / 40; // 25 ms
  const qCutoff = Math.round(params.dampingCutoff / 50) * 50; // 50 Hz
  const qDecayMul = Math.round((o.decayMul == null ? 1 : o.decayMul) * 50) / 50;
  const qBrightness = Math.round((o.brightnessMul == null ? 1 : o.brightnessMul) * 50) / 50;
  const qDuration = Math.round(rawDuration * 20) / 20; // 50 ms
  const key = [
    qFreq,
    qDecayTau,
    qCutoff,
    qDecayMul,
    qBrightness,
    qDuration,
    ctx.sampleRate
  ].join("|");
  let buffer = ksBufferCache.get(key);
  if (buffer) {
    ksCacheStats.hits++;
    // Refresh LRU position.
    ksBufferCache.delete(key);
    ksBufferCache.set(key, buffer);
    return buffer;
  }
  ksCacheStats.misses++;
  const samples = renderKarplusStrong(
    ctx.sampleRate,
    qFreq,
    { decayTau: qDecayTau, dampingCutoff: qCutoff },
    { durationSec: qDuration, decayMul: qDecayMul, brightnessMul: qBrightness }
  );
  buffer = ctx.createBuffer(1, samples.length, ctx.sampleRate);
  if (typeof buffer.copyToChannel === "function") buffer.copyToChannel(samples, 0);
  else buffer.getChannelData(0).set(samples);
  if (ksBufferCache.size >= MAX_KS_CACHE) {
    ksBufferCache.delete(ksBufferCache.keys().next().value);
  }
  ksBufferCache.set(key, buffer);
  return buffer;
}

function spawnVoice(freq, level, params, opts) {
  const ctx = audioCtx;
  const o = opts || {};
  const now = ctx.currentTime + 0.002;
  const t0 = now + Math.max(0, o.startDelaySec || 0);
  const f = clamp(freq, 30, 8000);
  const brightness = o.brightnessMul == null ? 1 : o.brightnessMul;
  const decayMul = o.decayMul == null ? 1 : o.decayMul;

  const source = ctx.createBufferSource();
  source.buffer = getKsBuffer(f, params, {
    decayMul: decayMul,
    brightnessMul: brightness,
    durationSec: o.durationSec
  });

  // Per-voice filter shapes the rendered string (palm mute / articulation).
  const damping = ctx.createBiquadFilter();
  damping.type = "lowpass";
  damping.frequency.value = clamp(params.toneCutoff * brightness, 300, 12000);
  damping.Q.value = 0.6;

  const voiceGain = ctx.createGain();
  source.connect(damping);
  damping.connect(voiceGain);
  voiceGain.connect(mixer);

  const attack = Math.max(0.002, o.attackSec == null ? 0.003 : o.attackSec);
  const releaseAt = t0 + Math.max(0.03, params.gateMs / 1000);
  const safeLevel = Math.max(0.0002, level);
  voiceGain.gain.setValueAtTime(0.0001, t0);
  voiceGain.gain.exponentialRampToValueAtTime(safeLevel, t0 + attack);
  voiceGain.gain.setTargetAtTime(0.0001, releaseAt, Math.max(0.01, params.releaseTau));

  try {
    source.start(t0);
  } catch (_) {}

  const voice = {
    id: ++voiceIdSeq,
    entry: o.entry || null,
    nodes: [source, damping, voiceGain],
    source: source,
    exciter: source,
    dampingNode: damping,
    toneNode: damping,
    gainNode: voiceGain,
    baseFreq: f,
    currentFreq: f,
    startedAt: t0,
    releaseAt: releaseAt,
    releaseTau: Math.max(0.01, params.releaseTau),
    decayMul: decayMul,
    brightnessMul: brightness,
    articulation: o.articulation || "open",
    stopped: false
  };
  activeVoices.push(voice);
  if (voice.entry) voice.entry.activeNodes.push(voice);
  return voice;
}

function triggerExciterPulse(voice, now, level, seconds) {
  const ctx = audioCtx;
  if (!ctx || !voice || !noiseBuffers) return;
  const src = ctx.createBufferSource();
  src.buffer = noiseBuffers.pull;
  const g = ctx.createGain();
  const sec = Math.max(0.015, seconds || 0.03);
  g.gain.setValueAtTime(0.0001, now);
  g.gain.exponentialRampToValueAtTime(Math.max(0.001, level), now + 0.0025);
  g.gain.exponentialRampToValueAtTime(0.0001, now + sec);
  src.connect(g);
  g.connect(voice.dampingNode);
  try {
    src.start(now);
    src.stop(now + sec + 0.02);
  } catch (_) {}
  voice.nodes.push(src, g);
  src.onended = function () {
    try {
      src.disconnect();
      g.disconnect();
    } catch (_) {}
    const i = voice.nodes.indexOf(src);
    if (i >= 0) voice.nodes.splice(i, 1);
    const j = voice.nodes.indexOf(g);
    if (j >= 0) voice.nodes.splice(j, 1);
  };
}

function applyVoiceParams(voice, freq, params, brightnessMul, decayMul, now) {
  voice.currentFreq = freq;
  voice.decayMul = decayMul == null ? voice.decayMul : decayMul;
  voice.brightnessMul = brightnessMul == null ? voice.brightnessMul : brightnessMul;
  const brightness = voice.brightnessMul;
  voice.dampingNode.frequency.setTargetAtTime(
    clamp(params.toneCutoff * brightness, 300, 12000),
    now,
    0.02
  );
}

function recentVoiceForEntry(entry, now) {
  if (!entry || !entry.activeNodes) return null;
  for (let i = entry.activeNodes.length - 1; i >= 0; i--) {
    const v = entry.activeNodes[i];
    if (v && !v.stopped && now <= v.releaseAt + 0.12) return v;
  }
  return null;
}

// Legato transition on an existing string voice (hammer/pull/slide).
// Never creates a new sharp noise burst except an optional light pulse.
function transitionVoice(voice, targetFreq, opts) {
  const o = opts || {};
  const now = o.now == null ? audioCtx.currentTime + 0.002 : o.now;
  const curFreq = clamp(voice.currentFreq || targetFreq, 30, 8000);
  const target = clamp(targetFreq, 30, 8000);
  const base = voice.baseFreq || curFreq;
  const rateParam = voice.source.playbackRate;
  rateParam.cancelScheduledValues(now);
  rateParam.setValueAtTime(clamp(curFreq / base, 0.01, 16), now);
  if (o.glideSec && o.glideSec > 0) {
    rateParam.exponentialRampToValueAtTime(clamp(target / base, 0.01, 16), now + o.glideSec);
  } else {
    rateParam.setTargetAtTime(clamp(target / base, 0.01, 16), now, o.smoothTau || 0.012);
  }

  applyVoiceParams(voice, target, o.params, o.brightnessMul, o.decayMul, now);

  const g = voice.gainNode.gain;
  const softStart = now + (o.attackDelaySec == null ? 0.006 : o.attackDelaySec);
  const level = Math.max(0.0002, o.level == null ? 0.6 : o.level);
  const releaseAt = now + Math.max(0.03, (o.gateMs == null ? 400 : o.gateMs) / 1000);
  g.cancelScheduledValues(now);
  g.setTargetAtTime(level, softStart, o.attackTau || 0.018);
  g.setTargetAtTime(0.0001, releaseAt, Math.max(0.01, o.params.releaseTau));

  voice.releaseAt = releaseAt;
  voice.releaseTau = Math.max(0.01, o.params.releaseTau);
  voice.currentFreq = target;
  voice.articulation = o.articulation || voice.articulation;

  if (o.pulse) {
    triggerExciterPulse(
      voice,
      now + 0.002,
      o.pulseLevel == null ? 0.22 : o.pulseLevel,
      o.pulseSec == null ? 0.035 : o.pulseSec
    );
  }
}

// ---------------------------------------------------------------------------
// Modes: single / power / riff
// ---------------------------------------------------------------------------

function recordLastNote(entry, payload, freq) {
  if (!entry) return;
  const at = typeof payload.now === "number" ? payload.now : performance.now();
  entry.lastNote = {
    freq: freq,
    pitchKey: payload.pitchKey || null,
    scaleIdx: payload.scaleIdx == null ? null : payload.scaleIdx,
    at: at
  };
  entry.lastTriggerAt = at;
}

function triggerSingle(payload, entry, baseMute) {
  const freq = clamp(payload.freq, 30, 8000);
  const vel = clamp(payload.velocity == null ? 0.7 : payload.velocity, 0.15, 1);
  const params = palmMuteParams(baseMute, {
    gateMs: 1500,
    cutoff: 5200,
    tone: 4800,
    decayTau: 0.55
  });
  ensureVoiceCapacity(1);
  const voice = spawnVoice(freq, vel * 0.9, params, {
    entry: entry,
    articulation: "open",
    exciteLevel: 0.9
  });
  recordLastNote(entry, payload, freq);
  return {
    mode: "single",
    articulation: "open",
    accent: false,
    freq: freq,
    pitchKey: payload.pitchKey || null,
    voices: [voice]
  };
}

function triggerPower(payload, entry, baseMute) {
  const freq = clamp(payload.freq, 30, 8000);
  const vel = clamp(payload.velocity == null ? 0.7 : payload.velocity, 0.15, 1);
  const specs = powerChordVoices(freq, vel);
  ensureVoiceCapacity(specs.length);
  const voices = [];
  for (let i = 0; i < specs.length; i++) {
    const spec = specs[i];
    const params = palmMuteParams(baseMute, {
      gateMs: 1500,
      cutoff: 5200,
      tone: 4800,
      decayTau: 0.6
    });
    voices.push(
      spawnVoice(spec.freq, spec.gain, params, {
        entry: entry,
        articulation: "open",
        attackSec: 0.003,
        startDelaySec: spec.attackMs / 1000,
        decayMul: spec.decayMul,
        brightnessMul: spec.brightnessMul,
        exciteLevel: 0.85
      })
    );
  }
  recordLastNote(entry, payload, freq);
  return {
    mode: "power",
    articulation: "open",
    accent: false,
    freq: freq,
    pitchKey: payload.pitchKey || null,
    chord: specs.map(function (s) { return s.freq; }),
    voices: voices
  };
}

function getRiffPreset(id) {
  for (let i = 0; i < RIFF_PRESETS.length; i++) {
    if (RIFF_PRESETS[i].id === id) return RIFF_PRESETS[i];
  }
  return RIFF_PRESETS[0];
}

function triggerRiff(payload, entry, baseMute) {
  const preset = getRiffPreset(state.activeRiffId);
  const steps = preset.steps;
  const sequenceMode = state.sequenceMode === "per-string" ? "per-string" : "global";
  const entryStep = sequenceMode === "per-string" ? (state.perStringSteps.get(entry.key) || 0) : 0;
  const seq = computeRiffStep(sequenceMode, state.globalRiffStep, entryStep, steps.length);
  const step = steps[seq.index] || steps[0];
  const stepIdx = seq.index;

  if (sequenceMode === "per-string") {
    entry.stepIndex = seq.nextEntry;
    state.perStringSteps.set(entry.key, seq.nextEntry);
  } else {
    state.globalRiffStep = seq.nextGlobal;
  }

  const articulation = ARTICULATIONS.indexOf(step.articulation) !== -1 ? step.articulation : "open";
  const preferredMatch =
    step.preferredStringIdx != null &&
    payload.stringIndex != null &&
    payload.stringIndex === step.preferredStringIdx;
  const accent = Boolean(step.accent) || preferredMatch;
  const baseVel = clamp(payload.velocity == null ? 0.7 : payload.velocity, 0.15, 1);
  const vel = clamp(
    baseVel * (step.accent ? 1.18 : 1) * (preferredMatch && !step.accent ? 1.08 : 1),
    0.15,
    1
  );
  const targetFreq = clamp(
    shiftFrequency(clamp(payload.freq, 30, 8000), step.semitoneOffset || 0),
    30,
    8000
  );
  const effectiveMute = clamp(
    baseMute + (articulation === "palmMute" ? 0.45 : 0),
    0,
    1
  );
  const gateBase = step.gateMs > 0 ? step.gateMs : 520;
  const params = palmMuteParams(effectiveMute, {
    gateMs: gateBase,
    cutoff: accent ? 5600 : 5000,
    tone: accent ? 5200 : 4600,
    decayTau: 0.5
  });
  const level = vel * (accent ? 1.0 : 0.86) * 0.9;
  const now = audioCtx.currentTime + 0.002;
  const recent = recentVoiceForEntry(entry, now);

  let voice = null;
  let reused = false;
  let playedFreq = targetFreq;

  if (articulation === "hammer" && recent) {
    transitionVoice(recent, targetFreq, {
      now: now,
      level: level,
      params: params,
      gateMs: params.gateMs,
      articulation: articulation,
      attackTau: 0.02
    });
    voice = recent;
    reused = true;
  } else if (articulation === "pull" && recent && targetFreq <= recent.currentFreq * 1.02) {
    transitionVoice(recent, targetFreq, {
      now: now,
      level: level * 0.92,
      params: params,
      gateMs: params.gateMs,
      articulation: articulation,
      pulse: true,
      pulseLevel: 0.28 * vel,
      pulseSec: 0.035,
      attackTau: 0.02
    });
    voice = recent;
    reused = true;
  } else if (articulation === "slide") {
    const glideSec = 0.12;
    if (recent) {
      transitionVoice(recent, targetFreq, {
        now: now,
        level: level,
        params: params,
        gateMs: params.gateMs,
        articulation: articulation,
        glideSec: glideSec,
        smoothTau: 0.02
      });
      voice = recent;
      reused = true;
    } else {
      const prev = entry.lastNote;
      const fallbackStart = clamp(
        shiftFrequency(targetFreq, -(Math.abs(step.slideSemitones) || 2)),
        30,
        8000
      );
      const startFreq = prev && Number.isFinite(prev.freq) ? clamp(prev.freq, 30, 8000) : fallbackStart;
      ensureVoiceCapacity(1);
      voice = spawnVoice(startFreq, level, params, {
        entry: entry,
        articulation: articulation,
        exciteLevel: 0.85
      });
      transitionVoice(voice, targetFreq, {
        now: now + 0.01,
        level: level,
        params: params,
        gateMs: params.gateMs,
        articulation: articulation,
        glideSec: glideSec,
        smoothTau: 0.02
      });
      playedFreq = startFreq;
    }
  }

  if (!voice) {
    ensureVoiceCapacity(1);
    voice = spawnVoice(targetFreq, level, params, {
      entry: entry,
      articulation: articulation,
      exciteLevel: articulation === "palmMute" ? 0.7 : 0.9
    });
  }

  recordLastNote(entry, payload, targetFreq);
  return {
    mode: "riff",
    presetId: preset.id,
    stepIndex: stepIdx,
    articulation: articulation,
    accent: accent,
    freq: targetFreq,
    playedFromFreq: playedFreq,
    reusedVoice: reused,
    pitchKey: payload.pitchKey || null,
    voices: [voice]
  };
}

// Unified pluck entry point used by string swipes and two-hand string creation.
export function triggerStringPluck(payload) {
  if (!payload || !Number.isFinite(payload.freq) || payload.freq <= 0) return null;
  const mode = AUDIO_MODES.indexOf(payload.mode) !== -1
    ? payload.mode
    : (AUDIO_MODES.indexOf(state.audioMode) !== -1 ? state.audioMode : "single");
  if (!ensureAudio() || !audioCtx || !mixer) return null;
  updateAudioChain();
  cleanupExpired();

  const entry = getEntry(payload.stringIndex);
  // 5% buckets keep the rendered-buffer cache stable while dragging the slider.
  const baseMute = Math.round(clamp((state.palmMuteAmount || 0) + (payload.palmMuteHint || 0), 0, 1) * 20) / 20;

  if (mode === "power") return triggerPower(payload, entry, baseMute);
  if (mode === "riff") return triggerRiff(payload, entry, baseMute);
  return triggerSingle(payload, entry, baseMute);
}

// Backwards-compatible API: always delegates to the new engine in single mode.
export function playKarplusStrong(freq, velocity) {
  return triggerStringPluck({
    mode: "single",
    stringIndex: null,
    scaleIdx: null,
    freq: freq,
    pitchKey: null,
    velocity: velocity == null ? 0.7 : velocity,
    speed: 0,
    direction: null,
    palmMuteHint: 0,
    now: typeof performance !== "undefined" ? performance.now() : 0
  });
}

export function resetAudioVoiceState() {
  const now = audioCtx ? audioCtx.currentTime : 0;
  const list = activeVoices.slice();
  for (let i = 0; i < list.length; i++) {
    stopVoice(list[i], now, true);
  }
  activeVoices.length = 0;
  state.voiceRegistry = new Map();
  state.globalRiffStep = 0;
  state.perStringSteps = new Map();
}

export function resetSequenceSteps() {
  state.globalRiffStep = 0;
  if (state.perStringSteps instanceof Map) {
    state.perStringSteps.clear();
  } else {
    state.perStringSteps = new Map();
  }
  const reg = getRegistry();
  reg.forEach(function (entry) {
    entry.stepIndex = 0;
  });
}

export function getAudioDiagnostics() {
  return {
    mode: state.audioMode,
    ampProfile: state.ampProfile,
    tuning: state.activeTuningId,
    riff: state.activeRiffId,
    sequenceMode: state.sequenceMode,
    globalStep: state.globalRiffStep,
    voices: activeVoices.length,
    irStatus: state.irStatus,
    contextState: audioCtx ? audioCtx.state : "none",
    cabWet: chain ? chain.cabWet.gain.value : 0,
    cabEqGain: chain ? chain.cabEqGain.gain.value : 0,
    ksCache: {
      hits: ksCacheStats.hits,
      misses: ksCacheStats.misses,
      size: ksBufferCache.size
    }
  };
}
