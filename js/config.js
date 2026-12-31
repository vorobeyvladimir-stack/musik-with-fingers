// Static asset paths and gameplay/tracking constants shared by all modules.

// Relative paths keep the app portable across local servers and subpath hosting.
export const DEFAULT_BG_URL = "./bg.jpg";

// Available full-head replacement masks (cached after load)
export const MASK_PRESETS = {
  harley: {
    label: "Harley",
    url: "./harley_head.png"
  },
  blonde: {
    label: "Blonde",
    url: "./blonde_head.png"
  },
  dark: {
    label: "Dark Smile",
    url: "./face_mask.png"
  },
  cyber: {
    label: "Cyber",
    url: "./cyber_mask.png"
  }
};

// Tracking & pluck constants
// Pinch thresholds are normalized by palm size (distance / palm length).
// PINCH_ON is the engagement threshold, PINCH_OFF the release threshold.
export const PINCH_ON = 0.38;
export const PINCH_OFF = 0.56;
export const PLUCK_COOLDOWN_MS = 110;
export const LANDMARK_HOLD_MS = 400;
export const FACE_HOLD_MS = 350;
export const OCCLUDED_HOLD_MS = 2600;
export const FINGERTIPS = [4, 8, 12, 16, 20];

// Independent inference cadence and health/recovery thresholds
export const HAND_INFER_INTERVAL_MS = 33;
export const FACE_INFER_INTERVAL_MS = 40;
export const SEG_INFER_INTERVAL_MS = 72;
export const TRACKING_ERROR_THRESHOLD = 6;
export const MAX_TASK_RECOVERIES = 3;

// MediaPipe 21-point hand skeleton topology
export const HAND_CONNECTIONS = [
  [0, 1], [1, 2], [2, 3], [3, 4],
  [0, 5], [5, 6], [6, 7], [7, 8],
  [5, 9], [9, 10], [10, 11], [11, 12],
  [9, 13], [13, 14], [14, 15], [15, 16],
  [13, 17], [17, 18], [18, 19], [19, 20],
  [0, 17]
];

// Distinct pitch/tonality color palette for C, D, Eb, G, Ab
export const PITCH_COLORS = {
  "C":  { glow: "rgba(56, 232, 255, 0.72)",  hex: "#38e8ff", pillBorder: "rgba(56, 232, 255, 0.55)" },
  "D":  { glow: "rgba(74, 222, 128, 0.72)",  hex: "#4ade80", pillBorder: "rgba(74, 222, 128, 0.55)" },
  "Eb": { glow: "rgba(217, 70, 239, 0.75)",  hex: "#e879f9", pillBorder: "rgba(232, 121, 249, 0.55)" },
  "G":  { glow: "rgba(251, 191, 36, 0.75)",  hex: "#fbbf24", pillBorder: "rgba(251, 191, 36, 0.55)" },
  "Ab": { glow: "rgba(251, 113, 133, 0.75)", hex: "#fb7185", pillBorder: "rgba(251, 113, 133, 0.55)" }
};

export const KEY_ROOT_MIDI = {
  "C": 48,
  "D": 50,
  "Eb": 51,
  "G": 55,
  "Ab": 56
};

export const DEGREE_LABELS = ["C", "D", "E♭", "G", "A♭"];
export const DEGREE_KEYS = ["C", "D", "Eb", "G", "Ab"];
export const PENTATONIC_SEMITONES = [0, 2, 3, 7, 8];

// Audio engine modes / amp profiles (v2)
export const AUDIO_MODES = ["single", "power", "riff"];
export const AMP_PROFILES = ["clean", "distorted"];
export const CAB_IR_URL = "./ir/guitar_cab.wav";
export const IR_FETCH_TIMEOUT_MS = 6000;

// Guitar tunings replace any boolean drop-tuning flag.
// offsets are semitone offsets indexed by string (low to high), applied
// modulo the number of dynamic strings in Air Strings.
export const TUNINGS = {
  standard: { id: "standard", name: "Standard", offsets: [0] },
  "drop-d": { id: "drop-d", name: "Drop D", offsets: [-2, 0, 0, 0, 0, -2] },
  "drop-c": { id: "drop-c", name: "Drop C", offsets: [-4, -2, -2, -2, -2, -4] },
  "d-standard": { id: "d-standard", name: "D Standard", offsets: [-2, -2, -2, -2, -2, -2] },
  custom: { id: "custom", name: "Custom", offsets: [-2, 0, 0, 0, 0, -2] }
};

export const RIFF_PRESETS = [
  {
    id: "chug",
    name: "Chug",
    steps: [
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: true, gateMs: 130, preferredStringIdx: 0 },
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: false, gateMs: 105, preferredStringIdx: 0 },
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: true, gateMs: 125, preferredStringIdx: 0 },
      { semitoneOffset: 3, articulation: "palmMute", slideSemitones: 0, accent: false, gateMs: 110, preferredStringIdx: 0 },
      { semitoneOffset: 5, articulation: "open", slideSemitones: 0, accent: true, gateMs: 520, preferredStringIdx: 0 },
      { semitoneOffset: 3, articulation: "pull", slideSemitones: 0, accent: false, gateMs: 280, preferredStringIdx: 1 },
      { semitoneOffset: 0, articulation: "hammer", slideSemitones: 0, accent: true, gateMs: 170, preferredStringIdx: 0 },
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: false, gateMs: 105, preferredStringIdx: 0 }
    ]
  },
  {
    id: "gallop",
    name: "Gallop",
    steps: [
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: true, gateMs: 120, preferredStringIdx: 0 },
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: false, gateMs: 80, preferredStringIdx: 0 },
      { semitoneOffset: 0, articulation: "open", slideSemitones: 0, accent: false, gateMs: 240, preferredStringIdx: 0 },
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: true, gateMs: 120, preferredStringIdx: 0 },
      { semitoneOffset: 0, articulation: "palmMute", slideSemitones: 0, accent: false, gateMs: 80, preferredStringIdx: 0 },
      { semitoneOffset: 2, articulation: "open", slideSemitones: 0, accent: true, gateMs: 320, preferredStringIdx: 1 }
    ]
  },
  {
    id: "slide-ride",
    name: "Slide Ride",
    steps: [
      { semitoneOffset: 0, articulation: "slide", slideSemitones: 5, accent: true, gateMs: 420, preferredStringIdx: 0 },
      { semitoneOffset: 3, articulation: "slide", slideSemitones: 7, accent: false, gateMs: 380, preferredStringIdx: 0 },
      { semitoneOffset: 5, articulation: "open", slideSemitones: 0, accent: true, gateMs: 480, preferredStringIdx: 1 },
      { semitoneOffset: 7, articulation: "hammer", slideSemitones: 0, accent: false, gateMs: 240, preferredStringIdx: 1 }
    ]
  },
  {
    id: "hammer-run",
    name: "Hammer Run",
    steps: [
      { semitoneOffset: 0, articulation: "open", slideSemitones: 0, accent: true, gateMs: 420, preferredStringIdx: 0 },
      { semitoneOffset: 2, articulation: "hammer", slideSemitones: 0, accent: false, gateMs: 260, preferredStringIdx: 0 },
      { semitoneOffset: 3, articulation: "hammer", slideSemitones: 0, accent: false, gateMs: 240, preferredStringIdx: 0 },
      { semitoneOffset: 5, articulation: "pull", slideSemitones: 0, accent: true, gateMs: 260, preferredStringIdx: 0 },
      { semitoneOffset: 3, articulation: "pull", slideSemitones: 0, accent: false, gateMs: 220, preferredStringIdx: 0 }
    ]
  }
];

export const NOTE_NAMES = ["C", "Db", "D", "E♭", "E", "F", "G♭", "G", "A♭", "A", "B♭", "B"];

export function midiToNoteName(midi) {
  const m = Math.round(midi);
  const pc = ((m % 12) + 12) % 12;
  const octave = Math.floor(m / 12) - 1;
  return NOTE_NAMES[pc] + octave;
}

export function midiToFrequency(midi) {
  return 440 * Math.pow(2, (midi - 69) / 12);
}

export function normalizeTuningOffsets(offsets) {
  if (!Array.isArray(offsets) || offsets.length === 0) return [0];
  return offsets.map(function (v) {
    if (!Number.isFinite(v)) return 0;
    return Math.max(-24, Math.min(24, Math.round(v)));
  });
}

// Resolve a tuning id (or inline { offsets } object) into a concrete tuning.
export function getTuning(tuningId, customOffsets) {
  if (tuningId && typeof tuningId === "object" && Array.isArray(tuningId.offsets)) {
    return {
      id: tuningId.id || "custom",
      name: tuningId.name || "Custom",
      offsets: normalizeTuningOffsets(tuningId.offsets)
    };
  }
  const id = typeof tuningId === "string" ? tuningId : "standard";
  if (id === "custom") {
    return {
      id: "custom",
      name: TUNINGS.custom.name,
      offsets: normalizeTuningOffsets(customOffsets == null ? TUNINGS.custom.offsets : customOffsets)
    };
  }
  const tuning = TUNINGS[id] || TUNINGS.standard;
  return { id: tuning.id, name: tuning.name, offsets: tuning.offsets.slice() };
}

export function getTuningBaseOffset(tuningId, customOffsets) {
  const tuning = getTuning(tuningId, customOffsets);
  return tuning.offsets[0] || 0;
}

export function getTuningStringOffset(tuningId, stringIndex, customOffsets) {
  const tuning = getTuning(tuningId, customOffsets);
  const len = tuning.offsets.length;
  const idx = ((Math.trunc(Number(stringIndex) || 0) % len) + len) % len;
  return tuning.offsets[idx] || 0;
}

// Shift a scale note by semitones, recomputing frequency and label.
export function shiftScaleNote(note, semitones) {
  if (!note) return note;
  const shift = Number(semitones) || 0;
  if (!shift) return note;
  const midi = (note.midi != null ? note.midi : 48) + shift;
  return {
    name: midiToNoteName(midi),
    pitchKey: note.pitchKey,
    freq: midiToFrequency(midi),
    midi: midi,
    color: note.color
  };
}

// Build 24-note pentatonic scale for a root tonality and tuning.
// The tuning's base offset (offsets[0]) shifts the root MIDI; per-string
// offsets are applied on top by getTunedStringNote when resolving a string.
export function buildScale(rootKey, tuning, customOffsets) {
  const baseOffset = getTuningBaseOffset(tuning, customOffsets);
  const rootMidi = (KEY_ROOT_MIDI[rootKey] || 48) + baseOffset;
  const scale = [];
  for (let i = 0; i < 24; i++) {
    const octOffset = Math.floor(i / 5);
    const deg = i % 5;
    const midi = rootMidi + octOffset * 12 + PENTATONIC_SEMITONES[deg];
    const pitchKey = DEGREE_KEYS[deg];
    scale.push({
      name: midiToNoteName(midi),
      pitchKey: pitchKey,
      freq: midiToFrequency(midi),
      midi: midi,
      color: PITCH_COLORS[pitchKey] || PITCH_COLORS["C"]
    });
  }
  return scale;
}
