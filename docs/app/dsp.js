// Self-contained signal-processing core for the web version: FFT-based
// spectrogram, baseline median, normalized distance, adaptive percentile
// threshold. Mirrors the Python core's logic so behavior stays consistent
// between the desktop app and the web app.
(() => {
  "use strict";

  const NPERSEG = 512;
  const NOVERLAP = 256;
  const HOP = NPERSEG - NOVERLAP;
  const MIN_HISTORY_FOR_THRESHOLD = 10;

  // Iterative radix-2 Cooley-Tukey FFT, in place, on parallel re/im arrays
  // whose length is a power of two (NPERSEG = 512 satisfies this).
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        [re[i], re[j]] = [re[j], re[i]];
        [im[i], im[j]] = [im[j], im[i]];
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = (-2 * Math.PI) / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let curWr = 1, curWi = 0;
        for (let k = 0; k < len / 2; k++) {
          const uRe = re[i + k], uIm = im[i + k];
          const vRe = re[i + k + len / 2] * curWr - im[i + k + len / 2] * curWi;
          const vIm = re[i + k + len / 2] * curWi + im[i + k + len / 2] * curWr;
          re[i + k] = uRe + vRe;
          im[i + k] = uIm + vIm;
          re[i + k + len / 2] = uRe - vRe;
          im[i + k + len / 2] = uIm - vIm;
          const nextWr = curWr * wr - curWi * wi;
          curWi = curWr * wi + curWi * wr;
          curWr = nextWr;
        }
      }
    }
  }

  const HANN = new Float32Array(NPERSEG);
  for (let i = 0; i < NPERSEG; i++) {
    HANN[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / (NPERSEG - 1));
  }

  // Returns { db, numBins, numFrames, freqStep } — db is a Float32Array of
  // length numBins*numFrames, column-major by frame (bin varies fastest).
  function computeSpectrogram(samples, sampleRate, maxFreqHz) {
    const numFrames = Math.max(1, Math.floor((samples.length - NPERSEG) / HOP) + 1);
    const freqStep = sampleRate / NPERSEG;
    const numBins = Math.min(NPERSEG / 2, Math.floor(maxFreqHz / freqStep) + 1);
    const db = new Float32Array(numBins * numFrames);

    const re = new Float32Array(NPERSEG);
    const im = new Float32Array(NPERSEG);

    for (let f = 0; f < numFrames; f++) {
      const start = f * HOP;
      for (let i = 0; i < NPERSEG; i++) {
        const s = start + i < samples.length ? samples[start + i] : 0;
        re[i] = s * HANN[i];
        im[i] = 0;
      }
      fft(re, im);
      for (let b = 0; b < numBins; b++) {
        const mag2 = re[b] * re[b] + im[b] * im[b];
        db[f * numBins + b] = 10 * Math.log10(mag2 + 1e-10);
      }
    }
    return { db, numBins, numFrames, freqStep };
  }

  function computeBaseline(specList) {
    const { numBins, numFrames } = specList[0];
    const out = new Float32Array(numBins * numFrames);
    const tmp = new Float32Array(specList.length);
    for (let idx = 0; idx < numBins * numFrames; idx++) {
      for (let s = 0; s < specList.length; s++) tmp[s] = specList[s].db[idx];
      tmp.sort();
      const mid = tmp.length >> 1;
      out[idx] = tmp.length % 2 ? tmp[mid] : (tmp[mid - 1] + tmp[mid]) / 2;
    }
    return { db: out, numBins, numFrames };
  }

  function spectrogramDistance(currentDb, baselineDb) {
    const n = Math.min(currentDb.length, baselineDb.length);
    let diffSq = 0, baseSq = 0;
    for (let i = 0; i < n; i++) {
      const d = currentDb[i] - baselineDb[i];
      diffSq += d * d;
      baseSq += baselineDb[i] * baselineDb[i];
    }
    return Math.sqrt(diffSq) / (Math.sqrt(baseSq) + 1e-8);
  }

  function adaptiveThreshold(history, topPercent) {
    if (history.length < MIN_HISTORY_FOR_THRESHOLD) return null;
    const sorted = [...history].sort((a, b) => a - b);
    const rank = (100 - topPercent) / 100 * (sorted.length - 1);
    const lo = Math.floor(rank), hi = Math.ceil(rank);
    if (lo === hi) return sorted[lo];
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (rank - lo);
  }

  window.SnoringDSP = {
    NPERSEG, NOVERLAP, HOP, MIN_HISTORY_FOR_THRESHOLD,
    computeSpectrogram, computeBaseline, spectrogramDistance, adaptiveThreshold,
  };
})();
