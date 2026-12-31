// Node test runner for the v2 audio engine and tuning math.
// Run with: node tests/v2-audio.test.mjs
import assert from "node:assert/strict";

// ---------------------------------------------------------------------------
// Minimal browser + Web Audio mocks so audio.js can be exercised in Node.
// ---------------------------------------------------------------------------
class MockParam {
  constructor(value) {
    this.value = value;
    this.events = [];
  }
  setValueAtTime(v, t) { this.value = v; this.events.push(["set", v, t]); return this; }
  exponentialRampToValueAtTime(v, t) { this.value = v; this.events.push(["exp", v, t]); return this; }
  linearRampToValueAtTime(v, t) { this.value = v; this.events.push(["lin", v, t]); return this; }
  setTargetAtTime(v, t, c) { this.target = v; this.events.push(["target", v, t, c]); return this; }
  cancelScheduledValues(t) { this.events.push(["cancel", t]); return this; }
}

class MockNode {
  constructor(kind, ctx) {
    this.kind = kind;
    this.ctx = ctx;
    this.connected = [];
  }
  connect(dest) { this.connected.push(dest); return dest; }
  disconnect() { this.connected.length = 0; }
}

class MockAudioContext {
  constructor() {
    this.sampleRate = 48000;
    this.currentTime = 0;
    this.state = "running";
    this.destination = new MockNode("destination", this);
    this.created = [];
  }
  resume() { this.state = "running"; return Promise.resolve(); }
  createGain() {
    const n = new MockNode("gain", this);
    n.gain = new MockParam(1);
    this.created.push(n);
    return n;
  }
  createBiquadFilter() {
    const n = new MockNode("biquad", this);
    n.type = "lowpass";
    n.frequency = new MockParam(350);
    n.Q = new MockParam(1);
    n.gain = new MockParam(0);
    this.created.push(n);
    return n;
  }
  createWaveShaper() {
    const n = new MockNode("shaper", this);
    n.curve = null;
    n.oversample = "none";
    this.created.push(n);
    return n;
  }
  createConvolver() {
    const n = new MockNode("convolver", this);
    n.buffer = null;
    n.normalize = true;
    this.created.push(n);
    return n;
  }
  createDynamicsCompressor() {
    const n = new MockNode("compressor", this);
    for (const k of ["threshold", "knee", "ratio", "attack", "release"]) n[k] = new MockParam(0);
    this.created.push(n);
    return n;
  }
  createBuffer(channels, length, sampleRate) {
    const data = [];
    for (let c = 0; c < channels; c++) data.push(new Float32Array(length));
    return {
      numberOfChannels: channels,
      length: length,
      sampleRate: sampleRate,
      duration: length / sampleRate,
      getChannelData: (c) => data[c],
      copyToChannel: (src, c) => { data[c].set(src); }
    };
  }
  decodeAudioData() {
    return Promise.resolve({
      numberOfChannels: 1,
      length: 16,
      sampleRate: this.sampleRate,
      getChannelData: () => new Float32Array(16)
    });
  }
  createBufferSource() {
    const n = new MockNode("source", this);
    n.buffer = null;
    n.playbackRate = new MockParam(1);
    n.startCalls = [];
    n.stopCalls = [];
    n.start = (t) => { n.startCalls.push(t == null ? 0 : t); };
    n.stop = (t) => { n.stopCalls.push(t == null ? 0 : t); };
    this.created.push(n);
    return n;
  }
}

globalThis.window = {
  innerWidth: 1280,
  innerHeight: 720,
  devicePixelRatio: 1,
  AudioContext: MockAudioContext
};
globalThis.fetch = () => Promise.reject(new Error("offline test"));

const { state } = await import("../js/state.js");
const config = await import("../js/config.js");
const math = await import("../js/audioMath.js");
const audio = await import("../js/audio.js");
const strings = await import("../js/strings.js");

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed++;
    console.log("ok - " + name);
  } catch (err) {
    console.error("FAIL - " + name);
    throw err;
  }
}

function centsOff(actual, expected) {
  return 1200 * Math.log2(actual / expected);
}

// ---------------------------------------------------------------------------
// 1. Config / tunings / scale mapping
// ---------------------------------------------------------------------------
test("buildScale applies tuning base offsets", () => {
  const standard = config.buildScale("C", "standard");
  const dropD = config.buildScale("C", "drop-d");
  const dropC = config.buildScale("C", "drop-c");
  const dStd = config.buildScale("C", "d-standard");
  assert.equal(standard.length, 24);
  assert.equal(standard[0].midi, 48);
  assert.equal(dropD[0].midi, 46);
  assert.equal(dropC[0].midi, 44);
  assert.equal(dStd[0].midi, 46);
  assert.ok(Math.abs(standard[0].freq - 130.8128) < 0.01);
});

test("tuning offsets wrap for arbitrary dynamic string counts", () => {
  assert.equal(config.getTuningStringOffset("standard", 0), 0);
  assert.equal(config.getTuningStringOffset("standard", 7), 0);
  assert.equal(config.getTuningStringOffset("drop-d", 0), -2);
  assert.equal(config.getTuningStringOffset("drop-d", 1), 0);
  assert.equal(config.getTuningStringOffset("drop-d", 5), -2);
  assert.equal(config.getTuningStringOffset("drop-d", 6), -2);
  assert.equal(config.getTuningStringOffset("drop-d", 7), 0);
  assert.equal(config.getTuningStringOffset("drop-c", 1), -2);
  assert.equal(config.getTuningStringOffset("d-standard", 3), -2);
  // Custom tuning uses the caller's offset array.
  assert.equal(config.getTuningStringOffset("custom", 1, [-3, 1]), 1);
});

test("retune strings applies per-string tuning and preserves audio state", () => {
  state.activeTuningId = "drop-d";
  state.activeRiffId = "gallop";
  state.sequenceMode = "per-string";
  state.ampProfile = "distorted";
  state.strings = [];
  for (let i = 0; i < 6; i++) {
    state.strings.push({ scaleIdx: [5, 7, 8, 5, 7, 8][i], note: null, lastPluck: 99 });
  }
  strings.retuneStringsToCurrentKey();
  assert.equal(state.activeRiffId, "gallop");
  assert.equal(state.activeTuningId, "drop-d");
  assert.equal(state.sequenceMode, "per-string");
  assert.equal(state.ampProfile, "distorted");
  assert.equal(state.strings[0].note.midi, 58); // C4 - 2 (low string dropped)
  assert.equal(state.strings[1].note.midi, 63); // Eb4 standard (base +2 compensation)
  assert.equal(state.strings[2].note.midi, 67); // G4 standard
  assert.equal(state.strings[5].note.midi, 65); // high string (G4) also dropped
  assert.equal(state.strings[0].lastPluck, 0);

  state.activeTuningId = "drop-c";
  strings.retuneStringsToCurrentKey();
  assert.equal(state.strings[0].note.midi, 56); // C4 - 4
  assert.equal(state.strings[1].note.midi, 61); // Eb4 - 2
  state.activeTuningId = "d-standard";
  strings.retuneStringsToCurrentKey();
  assert.equal(state.strings[0].note.midi, 58);
  assert.equal(state.strings[1].note.midi, 61);
  state.activeRiffId = config.RIFF_PRESETS[0].id;
  state.sequenceMode = "global";
  state.ampProfile = "clean";
  state.activeTuningId = "standard";
  state.strings = [];
});

// ---------------------------------------------------------------------------
// 2. Karplus-Strong buffer tuning accuracy
// ---------------------------------------------------------------------------
// Hann-windowed DFT scan around the expected note (2-cent grid) so the test
// is not confused by harmonics or noise content.
function detectFrequency(samples, sampleRate, expected) {
  const start = Math.floor(sampleRate * 0.08);
  const end = Math.min(samples.length, Math.floor(sampleRate * 0.5));
  const n = end - start;
  let bestF = expected;
  let best = -1;
  for (let cents = -120; cents <= 120; cents += 2) {
    const f = expected * Math.pow(2, cents / 1200);
    const w = 2 * Math.PI * f / sampleRate;
    let re = 0;
    let im = 0;
    for (let i = 0; i < n; i++) {
      const win = 0.5 - 0.5 * Math.cos(2 * Math.PI * i / (n - 1));
      const v = samples[start + i] * win;
      re += v * Math.cos(w * i);
      im -= v * Math.sin(w * i);
    }
    const mag = Math.hypot(re, im);
    if (mag > best) { best = mag; bestF = f; }
  }
  return bestF;
}

test("Karplus-Strong buffer pitch is accurate including high notes", () => {
  const params = math.palmMuteParams(0, { gateMs: 1500, cutoff: 5200, tone: 4800, decayTau: 0.55 });
  for (const freq of [130.81, 261.63, 392.0, 880.0, 1318.5]) {
    const samples = math.renderKarplusStrong(48000, freq, params, { durationSec: 1.2 });
    const detected = detectFrequency(samples, 48000, freq);
    const cents = Math.abs(centsOff(detected, freq));
    assert.ok(cents < 10, "freq " + freq + " detected " + detected.toFixed(2) + " (" + cents.toFixed(1) + " cents)");
  }
});

test("powerChordVoices layout, detune, attack spread and gain compensation", () => {
  const voices = math.powerChordVoices(220, 0.8);
  assert.equal(voices.length, 3);
  const ratios = [1, Math.pow(2, 7 / 12), 2];
  let gainSum = 0;
  for (let i = 0; i < 3; i++) {
    const cents = centsOff(voices[i].freq, 220 * ratios[i]);
    assert.ok(Math.abs(cents) >= 3 && Math.abs(cents) <= 6.01, "voice " + i + " detune " + cents);
    assert.ok(voices[i].attackMs >= 0 && voices[i].attackMs <= 8);
    gainSum += voices[i].gain;
  }
  assert.ok(voices[0].attackMs < voices[1].attackMs && voices[1].attackMs < voices[2].attackMs);
  assert.ok(gainSum < 0.8, "summed gain should be compensated, got " + gainSum);
  assert.ok(gainSum > 0.3);
});

// ---------------------------------------------------------------------------
// 3. Audio engine: single / power / riff / articulations / voice cap / IR
// ---------------------------------------------------------------------------
function payload(overrides) {
  return Object.assign({
    stringIndex: 0,
    scaleIdx: 5,
    freq: 261.63,
    pitchKey: "C",
    velocity: 0.8,
    speed: 900,
    direction: { dx: 1, dy: 0 },
    palmMuteHint: 0,
    now: performance.now()
  }, overrides || {});
}

test("single mode backward compatibility and playKarplusStrong delegation", () => {
  state.audioMode = "single";
  const res = audio.playKarplusStrong(261.63, 0.7);
  assert.equal(res.mode, "single");
  assert.equal(res.voices.length, 1);
  assert.ok(Math.abs(res.freq - 261.63) < 0.001);
  assert.ok(audio.ensureAudio() === true);
});

test("power mode spawns root/+7/+12 with detune and delayed attacks", () => {
  state.audioMode = "power";
  const res = audio.triggerStringPluck(payload({ freq: 220 }));
  assert.equal(res.mode, "power");
  assert.equal(res.voices.length, 3);
  assert.ok(Math.abs(centsOff(res.chord[0], 220)) >= 3);
  assert.ok(Math.abs(centsOff(res.chord[1], 220 * Math.pow(2, 7 / 12))) >= 3);
  assert.ok(Math.abs(centsOff(res.chord[2], 440)) >= 3);
  const starts = res.voices.map((v) => v.source.startCalls[0]).sort((a, b) => a - b);
  assert.ok(starts[1] - starts[0] > 0.001 && starts[2] - starts[1] > 0.001);
  let sumPeak = 0;
  for (const v of res.voices) {
    const ramp = v.gainNode.gain.events.find((e) => e[0] === "exp");
    assert.ok(ramp && ramp[1] > 0);
    sumPeak += ramp[1];
  }
  assert.ok(sumPeak < 0.8, "power chord summed peak " + sumPeak);
});

test("voice cap steals oldest voices and never exceeds MAX_VOICES", () => {
  state.audioMode = "power";
  for (let i = 0; i < 8; i++) audio.triggerStringPluck(payload({ freq: 150 + i * 10 }));
  const diag = audio.getAudioDiagnostics();
  assert.ok(diag.voices <= math.MAX_VOICES, "voices " + diag.voices);
  assert.ok(diag.voices >= 12);
});

test("riff global sequencer advances across strings", () => {
  state.audioMode = "riff";
  state.activeRiffId = "chug";
  state.sequenceMode = "global";
  state.globalRiffStep = 0;
  state.perStringSteps.clear();
  state.voiceRegistry.clear();
  const pattern = config.RIFF_PRESETS.find((p) => p.id === "chug").steps;
  for (let i = 0; i < 4; i++) {
    const res = audio.triggerStringPluck(payload({ stringIndex: i % 3, freq: 196 }));
    assert.equal(res.stepIndex, i);
    assert.equal(state.globalRiffStep, (i + 1) % pattern.length);
  }
});

test("riff per-string sequencer keeps independent step counters", () => {
  state.activeRiffId = "chug";
  state.sequenceMode = "per-string";
  state.globalRiffStep = 0;
  state.perStringSteps.clear();
  state.voiceRegistry.clear();
  const a0 = audio.triggerStringPluck(payload({ stringIndex: 0 }));
  const b0 = audio.triggerStringPluck(payload({ stringIndex: 1 }));
  const a1 = audio.triggerStringPluck(payload({ stringIndex: 0 }));
  const a2 = audio.triggerStringPluck(payload({ stringIndex: 0 }));
  assert.equal(a0.stepIndex, 0);
  assert.equal(b0.stepIndex, 0);
  assert.equal(a1.stepIndex, 1);
  assert.equal(a2.stepIndex, 2);
  assert.equal(state.perStringSteps.get(0), 3);
  assert.equal(state.perStringSteps.get(1), 1);
  assert.equal(state.globalRiffStep, 0);
  state.sequenceMode = "global";
});

test("hammer reuses voice without a new noise burst; pull reuses with pulse", () => {
  state.activeRiffId = "hammer-run";
  state.sequenceMode = "global";
  state.globalRiffStep = 0;
  state.voiceRegistry.clear();
  const open = audio.triggerStringPluck(payload({ stringIndex: 0, freq: 220 }));
  const hammer = audio.triggerStringPluck(payload({ stringIndex: 0, freq: 220 }));
  assert.equal(hammer.stepIndex, 1);
  assert.equal(hammer.reusedVoice, true);
  assert.equal(hammer.voices[0].id, open.voices[0].id);
  assert.ok(Math.abs(hammer.freq - 220 * Math.pow(2, 2 / 12)) < 0.01);
  const rateEvents = hammer.voices[0].source.playbackRate.events;
  assert.ok(rateEvents.some((e) => e[0] === "target"));
  assert.equal(hammer.voices[0].nodes.length, open.voices[0].nodes.length);

  // Advance to step 3 (pull +5 from step 2 +3) and then step 4 (pull +3).
  state.globalRiffStep = 2;
  const h2 = audio.triggerStringPluck(payload({ stringIndex: 0, freq: 220 }));
  assert.equal(h2.stepIndex, 2);
  assert.equal(h2.reusedVoice, true);
  const pullHi = audio.triggerStringPluck(payload({ stringIndex: 0, freq: 220 }));
  assert.equal(pullHi.stepIndex, 3);
  // Step 3 is a pull to a higher note: falls back to a fresh voice.
  assert.equal(pullHi.reusedVoice, false);
  const pullLo = audio.triggerStringPluck(payload({ stringIndex: 0, freq: 220 }));
  assert.equal(pullLo.stepIndex, 4);
  assert.equal(pullLo.reusedVoice, true);
  // Exciter pulse adds temporary nodes to the reused voice.
  assert.ok(pullLo.voices[0].nodes.length > open.voices[0].nodes.length);
});

test("slide glides playbackRate exponentially and reuses recent voice", () => {
  state.activeRiffId = "slide-ride";
  state.sequenceMode = "global";
  state.globalRiffStep = 0;
  state.voiceRegistry.clear();
  const first = audio.triggerStringPluck(payload({ stringIndex: 2, freq: 330 }));
  assert.equal(first.stepIndex, 0);
  assert.equal(first.reusedVoice, false);
  assert.ok(first.playedFromFreq < first.freq);
  const events = first.voices[0].source.playbackRate.events;
  assert.ok(events.some((e) => e[0] === "exp" && e[2] > 0));
  const second = audio.triggerStringPluck(payload({ stringIndex: 2, freq: 330 }));
  assert.equal(second.stepIndex, 1);
  assert.equal(second.reusedVoice, true);
  assert.equal(second.voices[0].id, first.voices[0].id);
  const events2 = second.voices[0].source.playbackRate.events;
  assert.ok(events2.some((e) => e[0] === "exp"));
});

test("palm mute parameter engages without errors and shortens gate", () => {
  state.audioMode = "single";
  state.palmMuteAmount = 1;
  const muted = audio.triggerStringPluck(payload({ stringIndex: 3, freq: 196, palmMuteHint: 0.2 }));
  state.palmMuteAmount = 0;
  const open = audio.triggerStringPluck(payload({ stringIndex: 3, freq: 196 }));
  assert.ok(muted.voices[0].releaseAt < open.voices[0].releaseAt);
  assert.ok(muted.voices[0].dampingNode.frequency.value < open.voices[0].dampingNode.frequency.value);
});

test("clearInteraction resets per-string voice state and global riff step", () => {
  state.strings = [{ x1: 0, y1: 0, x2: 1, y2: 1, scaleIdx: 0, note: state.currentScale[0], amp: 0, phase: 0, lastPluck: 0 }];
  state.particles = [{ x: 0, y: 0, vx: 0, vy: 0, life: 1, decay: 0.1, color: "#fff" }];
  state.globalRiffStep = 5;
  state.perStringSteps.set(0, 4);
  strings.clearInteraction();
  assert.equal(state.strings.length, 0);
  assert.equal(state.particles.length, 0);
  assert.equal(state.globalRiffStep, 0);
  assert.equal(state.perStringSteps.size, 0);
  assert.equal(state.voiceRegistry.size, 0);
  assert.equal(audio.getAudioDiagnostics().voices, 0);
});

test("audio diagnostics exposes context state and active mode", () => {
  const diag = audio.getAudioDiagnostics();
  assert.equal(diag.contextState, "running");
  assert.equal(diag.mode, state.audioMode);
});

test("KS buffer cache quantizes frequency and palm-mute buckets", () => {
  state.audioMode = "single";
  const before = audio.getAudioDiagnostics().ksCache;
  state.palmMuteAmount = 0.501;
  audio.triggerStringPluck(payload({ stringIndex: 4, freq: 233.331 }));
  state.palmMuteAmount = 0.504;
  audio.triggerStringPluck(payload({ stringIndex: 4, freq: 233.333 }));
  state.palmMuteAmount = 0;
  const after = audio.getAudioDiagnostics().ksCache;
  assert.equal(after.misses - before.misses, 1, "only one render should be needed");
  assert.equal(after.hits - before.hits, 1, "second pluck should hit the cache");
  assert.ok(after.size <= 32, "cache stays bounded");
});

// Let the rejected IR fetch settle, then verify the explicit fallback status.
await new Promise((r) => setTimeout(r, 0));
test("missing IR settles to explicit fallback-eq without breaking the graph", () => {
  assert.equal(state.irStatus, "fallback-eq");
  const diag = audio.getAudioDiagnostics();
  assert.equal(diag.cabWet, 0, "convolver branch muted in fallback");
  assert.equal(diag.cabEqGain, 1, "EQ cab-sim branch audible in fallback");
  const res = audio.triggerStringPluck(payload({ stringIndex: 0, freq: 174.61 }));
  assert.ok(res && res.voices.length === 1);
});

globalThis.fetch = () => Promise.resolve({
  ok: true,
  arrayBuffer: () => Promise.resolve(new ArrayBuffer(16))
});
const audioLoaded = await import("../js/audio.js?ir-loaded=1");
assert.equal(audioLoaded.ensureAudio(), true);
await new Promise((r) => setTimeout(r, 10));
test("loaded IR routes exclusively through the convolver branch", () => {
  assert.equal(state.irStatus, "loaded");
  const diag = audioLoaded.getAudioDiagnostics();
  assert.equal(diag.cabWet, 1, "convolver branch audible when IR loaded");
  assert.equal(diag.cabEqGain, 0, "EQ fallback branch fully muted when IR loaded");
  const res = audioLoaded.triggerStringPluck(payload({ stringIndex: 0, freq: 196 }));
  assert.ok(res && res.voices.length === 1);
});

// A hanging IR request must be aborted by the timeout and fall back cleanly.
globalThis.fetch = (url, opts) => new Promise((resolve, reject) => {
  const signal = opts && opts.signal;
  if (signal && signal.aborted) { reject(new Error("aborted")); return; }
  if (signal) signal.addEventListener("abort", () => reject(new Error("aborted")));
});
state.irStatus = "loaded";
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = function (fn, ms, ...args) {
  if (ms === config.IR_FETCH_TIMEOUT_MS) { fn(...args); return 0; }
  return realSetTimeout(fn, ms, ...args);
};
const audioTimeout = await import("../js/audio.js?ir-timeout=1");
audioTimeout.ensureAudio();
globalThis.setTimeout = realSetTimeout;
await new Promise((r) => realSetTimeout(r, 0));
test("hanging IR fetch is aborted after timeout and falls back to fallback-eq", () => {
  assert.equal(state.irStatus, "fallback-eq");
  const diag = audioTimeout.getAudioDiagnostics();
  assert.equal(diag.cabWet, 0);
  assert.equal(diag.cabEqGain, 1);
  assert.ok(audioTimeout.triggerStringPluck(payload({ stringIndex: 0, freq: 220 })));
});

console.log("\n" + passed + " tests passed");
