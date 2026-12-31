// Web Audio API initialization with DynamicsCompressor
let audioCtx = null;
let masterGain = null;

export function ensureAudio() {
  try {
    if (!audioCtx) {
      const AudioContextClass = window.AudioContext || window.webkitAudioContext;
      if (!AudioContextClass) return false;
      audioCtx = new AudioContextClass();
      const compressor = audioCtx.createDynamicsCompressor();
      compressor.threshold.value = -14;
      compressor.knee.value = 18;
      compressor.ratio.value = 6;
      masterGain = audioCtx.createGain();
      masterGain.gain.value = 0.7;
      masterGain.connect(compressor);
      compressor.connect(audioCtx.destination);
    }
    if (audioCtx.state === "suspended") {
      audioCtx.resume().catch(function () {});
    }
    return true;
  } catch (_) {
    return false;
  }
}

// Karplus-Strong plucked string synthesis
export function playKarplusStrong(freq, velocity) {
  if (!ensureAudio() || !audioCtx) return;
  try {
    const sampleRate = audioCtx.sampleRate;
    const duration = 2.0;
    const totalSamples = Math.floor(sampleRate * duration);
    const buffer = audioCtx.createBuffer(1, totalSamples, sampleRate);
    const data = buffer.getChannelData(0);

    const period = Math.max(2, Math.floor(sampleRate / freq));
    const delayLine = new Float32Array(period);
    for (let i = 0; i < period; i++) {
      delayLine[i] = Math.random() * 2 - 1;
    }

    const vel = Math.min(1, Math.max(0.15, velocity || 0.7));
    const damping = 0.992 + vel * 0.004;
    const brightness = 0.35 + vel * 0.3;

    let idx = 0;
    for (let i = 0; i < totalSamples; i++) {
      const curr = delayLine[idx];
      const next = delayLine[(idx + 1) % period];
      data[i] = curr;
      delayLine[idx] = (curr * brightness + next * (1 - brightness)) * damping;
      idx = (idx + 1) % period;
    }

    const src = audioCtx.createBufferSource();
    src.buffer = buffer;

    const gain = audioCtx.createGain();
    const peak = Math.min(0.88, 0.25 + vel * 0.6);
    gain.gain.setValueAtTime(peak, audioCtx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, audioCtx.currentTime + duration);

    src.connect(gain);
    gain.connect(masterGain);
    src.start();
  } catch (_) {
    // Ignore transient audio errors on restricted iframes
  }
}
