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

// Build 24-note scale for a selected root tonality
export function buildScale(rootKey) {
  const rootMidi = KEY_ROOT_MIDI[rootKey] || 48;
  const scale = [];
  for (let i = 0; i < 24; i++) {
    const octOffset = Math.floor(i / 5);
    const deg = i % 5;
    const midi = rootMidi + octOffset * 12 + PENTATONIC_SEMITONES[deg];
    const freq = 440 * Math.pow(2, (midi - 69) / 12);
    const octave = 3 + octOffset;
    const pitchKey = DEGREE_KEYS[deg];
    scale.push({
      name: DEGREE_LABELS[deg] + octave,
      pitchKey: pitchKey,
      freq: freq,
      color: PITCH_COLORS[pitchKey] || PITCH_COLORS["C"]
    });
  }
  return scale;
}
