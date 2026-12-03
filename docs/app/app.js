(() => {
  "use strict";

  const DSP = window.SnoringDSP;
  const SEGMENT_SECONDS = 60;
  const MAX_FREQ_HZ = 4000;

  const THEMES = {
    light: {
      barNormal: "#3355aa", barSaved: "#d62728", thresholdLine: "#8b5a2b",
      plotBg: "#ffffff", plotText: "#1a1a1a", grid: "#bbbbbb",
      cmap: "viridis",
    },
    dark: {
      barNormal: "#6c8ebf", barSaved: "#e05a5a", thresholdLine: "#d9a441",
      plotBg: "#1e1e1e", plotText: "#dddddd", grid: "#555555",
      cmap: "viridis",
    },
    christmas: {
      barNormal: "#2e7d4f", barSaved: "#e23b3b", thresholdLine: "#d9b04a",
      plotBg: "#0c2318", plotText: "#f0e6c8", grid: "#2b5a3f",
      cmap: "warm",
    },
  };

  const VIRIDIS_STOPS = [
    [0.0, [68, 1, 84]], [0.25, [59, 82, 139]], [0.5, [33, 145, 140]],
    [0.75, [94, 201, 98]], [1.0, [253, 231, 37]],
  ];
  const WARM_STOPS = [
    [0.0, [255, 255, 229]], [0.3, [254, 204, 92]], [0.6, [240, 59, 32]],
    [1.0, [122, 1, 20]],
  ];

  function lerpColor(stops, t) {
    t = Math.max(0, Math.min(1, t));
    for (let i = 0; i < stops.length - 1; i++) {
      const [t0, c0] = stops[i], [t1, c1] = stops[i + 1];
      if (t >= t0 && t <= t1) {
        const f = (t - t0) / (t1 - t0 || 1);
        return [0, 1, 2].map((k) => Math.round(c0[k] + (c1[k] - c0[k]) * f));
      }
    }
    return stops[stops.length - 1][1];
  }

  function colormap(name, t) {
    return lerpColor(name === "warm" ? WARM_STOPS : VIRIDIS_STOPS, t);
  }

  // ---------- State ----------

  let theme = "light";
  let running = false;
  let audioCtx = null;
  let mediaStream = null;
  let processorNode = null;
  let sourceNode = null;
  let wakeLock = null;
  let dirHandle = null;

  let pendingChunks = [];
  let pendingLength = 0;
  let segmentIndex = 0;
  let savedCount = 0;
  let baselineMinutes = 5;
  let topPercent = 1.0;
  let baselineSegments = [];
  let baselineSpec = null;
  let distanceHistory = [];
  let savedFlags = [];
  let lastCurrentSpec = null;

  // ---------- DOM ----------

  const el = (id) => document.getElementById(id);
  const startBtn = el("startBtn");
  const stopBtn = el("stopBtn");
  const folderBtn = el("folderBtn");
  const folderLabel = el("folderLabel");
  const baselineSelect = el("baselineSelect");
  const topPercentSelect = el("topPercentSelect");
  const snoringOnlyCheck = el("snoringOnlyCheck");
  const statusLabel = el("statusLabel");
  const segmentLabel = el("segmentLabel");
  const savedLabel = el("savedLabel");
  const thresholdLabel = el("thresholdLabel");
  const distanceLabel = el("distanceLabel");
  const baselineProgress = el("baselineProgress");
  const baselineProgressLabel = el("baselineProgressLabel");
  const currentCanvas = el("currentCanvas");
  const baselineCanvas = el("baselineCanvas");
  const distCanvas = el("distCanvas");
  const logPanel = el("logPanel");

  if (!("showDirectoryPicker" in window)) {
    el("browser-warning").style.display = "block";
    folderBtn.disabled = true;
    folderLabel.textContent = "폴더 지정 불가 — 코골이 구간은 다운로드 폴더에 개별 저장됩니다";
  }

  // ---------- Theme ----------

  document.querySelectorAll(".theme-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      theme = btn.dataset.theme;
      document.documentElement.setAttribute("data-theme", theme);
      document.querySelectorAll(".theme-btn").forEach((b) => b.classList.toggle("active", b === btn));
      drawSpectrogram(currentCanvas, lastCurrentSpec);
      drawSpectrogram(baselineCanvas, baselineSpec);
      drawDistanceHistory();
    });
  });

  // ---------- Logging ----------

  function log(message) {
    const ts = new Date().toLocaleTimeString("ko-KR", { hour12: false });
    logPanel.textContent += `[${ts}]  ${message}\n`;
    logPanel.scrollTop = logPanel.scrollHeight;
  }

  // ---------- Folder selection ----------

  folderBtn.addEventListener("click", async () => {
    try {
      dirHandle = await window.showDirectoryPicker();
      folderLabel.textContent = dirHandle.name;
    } catch (err) {
      if (err.name !== "AbortError") log(`Folder selection failed: ${err.message}`);
    }
  });

  // ---------- WAV encoding ----------

  function encodeWav(float32Samples, sampleRate) {
    const n = float32Samples.length;
    const buffer = new ArrayBuffer(44 + n * 2);
    const view = new DataView(buffer);
    const writeStr = (offset, str) => {
      for (let i = 0; i < str.length; i++) view.setUint8(offset + i, str.charCodeAt(i));
    };
    writeStr(0, "RIFF");
    view.setUint32(4, 36 + n * 2, true);
    writeStr(8, "WAVE");
    writeStr(12, "fmt ");
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, 1, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, sampleRate * 2, true);
    view.setUint16(32, 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, "data");
    view.setUint32(40, n * 2, true);
    let offset = 44;
    for (let i = 0; i < n; i++) {
      const s = Math.max(-1, Math.min(1, float32Samples[i]));
      view.setInt16(offset, s < 0 ? s * 0x8000 : s * 0x7fff, true);
      offset += 2;
    }
    return buffer;
  }

  async function saveSegment(samples, sampleRate, distance) {
    savedCount++;
    savedLabel.textContent = `Saved: ${savedCount}`;
    const now = new Date();
    const pad = (x) => String(x).padStart(2, "0");
    const ts = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}_${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
    const fname = `snoring_${String(segmentIndex).padStart(4, "0")}_${ts}_d${distance.toFixed(4)}.wav`;
    const wavBuffer = encodeWav(samples, sampleRate);

    if (dirHandle) {
      try {
        const fileHandle = await dirHandle.getFileHandle(fname, { create: true });
        const writable = await fileHandle.createWritable();
        await writable.write(wavBuffer);
        await writable.close();
        log(`Saved: ${fname}`);
        return;
      } catch (err) {
        log(`Folder save failed (${err.message}), falling back to download.`);
      }
    }

    // No folder handle (either the browser doesn't support the File System
    // Access API -- e.g. Brave disables it by default -- or the user never
    // picked one): fall back to a normal per-file browser download.
    const blob = new Blob([wavBuffer], { type: "audio/wav" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = fname;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    log(`Downloaded: ${fname}`);
  }

  // ---------- Processing ----------

  function processSegment(samples, sampleRate) {
    segmentIndex++;
    const spec = DSP.computeSpectrogram(samples, sampleRate, MAX_FREQ_HZ);
    lastCurrentSpec = spec;
    segmentLabel.textContent = `Segment: ${segmentIndex}`;

    if (!baselineSpec) {
      baselineSegments.push(spec);
      const done = baselineSegments.length;
      const shown = Math.min(done, baselineMinutes);
      baselineProgress.style.width = `${(shown / baselineMinutes) * 100}%`;
      baselineProgressLabel.textContent = `Baseline ${shown}/${baselineMinutes} min`;
      log(`Analyzing segment ${segmentIndex}... (baseline ${shown}/${baselineMinutes})`);
      if (done >= baselineMinutes) {
        baselineSpec = DSP.computeBaseline(baselineSegments);
        log("Baseline ready.");
        drawSpectrogram(baselineCanvas, baselineSpec);
      }
      drawSpectrogram(currentCanvas, lastCurrentSpec);
      return;
    }

    const distance = DSP.spectrogramDistance(spec.db, baselineSpec.db);
    distanceHistory.push(distance);
    const threshold = DSP.adaptiveThreshold(distanceHistory, topPercent);
    const isSnoring = threshold !== null && distance > threshold;
    savedFlags.push(isSnoring);

    distanceLabel.textContent = `Distance: ${distance.toFixed(4)}`;
    if (threshold !== null) thresholdLabel.textContent = `Threshold: ${threshold.toFixed(4)}`;

    const shouldSave = isSnoring || !snoringOnlyCheck.checked;
    if (shouldSave) saveSegment(samples, sampleRate, distance);

    const thrText = threshold !== null ? threshold.toFixed(4) : "n/a";
    if (isSnoring) {
      log(`  dist=${distance.toFixed(4)}  threshold=${thrText}  -> Strong snoring detected! Saving.`);
    } else {
      log(`  dist=${distance.toFixed(4)}  threshold=${thrText}  (normal)`);
    }

    drawSpectrogram(currentCanvas, lastCurrentSpec);
    drawDistanceHistory();
  }

  // ---------- Audio capture ----------

  function onAudioProcess(e) {
    const input = e.inputBuffer.getChannelData(0);
    pendingChunks.push(new Float32Array(input));
    pendingLength += input.length;

    const segmentLen = Math.floor(audioCtx.sampleRate * SEGMENT_SECONDS);
    if (pendingLength >= segmentLen) {
      const merged = new Float32Array(pendingLength);
      let offset = 0;
      for (const chunk of pendingChunks) {
        merged.set(chunk, offset);
        offset += chunk.length;
      }
      const segment = merged.slice(0, segmentLen);
      const rest = merged.slice(segmentLen);
      pendingChunks = rest.length ? [rest] : [];
      pendingLength = rest.length;
      processSegment(segment, audioCtx.sampleRate);
    }
  }

  async function startRecording() {
    if (running) return;
    segmentIndex = 0;
    savedCount = 0;
    baselineSegments = [];
    baselineSpec = null;
    distanceHistory = [];
    savedFlags = [];
    lastCurrentSpec = null;
    pendingChunks = [];
    pendingLength = 0;

    baselineMinutes = parseInt(baselineSelect.value, 10);
    topPercent = parseFloat(topPercentSelect.value);
    baselineProgress.style.width = "0%";
    baselineProgressLabel.textContent = `Baseline 0/${baselineMinutes} min`;
    segmentLabel.textContent = "Segment: 0";
    savedLabel.textContent = "Saved: 0";
    thresholdLabel.textContent = "Threshold: --";
    distanceLabel.textContent = "Distance: --";
    logPanel.textContent = "";

    try {
      mediaStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      log(`Microphone access failed: ${err.message}`);
      return;
    }

    audioCtx = new (window.AudioContext || window.webkitAudioContext)();
    sourceNode = audioCtx.createMediaStreamSource(mediaStream);
    processorNode = audioCtx.createScriptProcessor(4096, 1, 1);
    processorNode.onaudioprocess = onAudioProcess;
    sourceNode.connect(processorNode);
    processorNode.connect(audioCtx.destination);

    try {
      if ("wakeLock" in navigator) wakeLock = await navigator.wakeLock.request("screen");
    } catch (err) {
      log(`Wake lock unavailable: ${err.message} (keep this tab in the foreground)`);
    }

    running = true;
    startBtn.disabled = true;
    stopBtn.disabled = false;
    statusLabel.textContent = "Monitoring";
    statusLabel.className = "status-active";
    log("Started recording.");
  }

  function stopRecording() {
    if (!running) return;
    if (processorNode) { processorNode.disconnect(); processorNode.onaudioprocess = null; }
    if (sourceNode) sourceNode.disconnect();
    if (mediaStream) mediaStream.getTracks().forEach((t) => t.stop());
    if (audioCtx) audioCtx.close();
    if (wakeLock) { wakeLock.release(); wakeLock = null; }
    running = false;
    startBtn.disabled = false;
    stopBtn.disabled = true;
    statusLabel.textContent = "Idle";
    statusLabel.className = "status-idle";
    log("Stopped.");
  }

  startBtn.addEventListener("click", startRecording);
  stopBtn.addEventListener("click", stopRecording);

  // ---------- Drawing ----------

  function drawSpectrogram(canvas, spec) {
    const ctx = canvas.getContext("2d");
    const t = THEMES[theme];
    ctx.fillStyle = t.plotBg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    if (!spec) return;

    const { db, numBins, numFrames } = spec;
    let min = Infinity, max = -Infinity;
    for (let i = 0; i < db.length; i++) {
      if (db[i] < min) min = db[i];
      if (db[i] > max) max = db[i];
    }
    const range = max - min || 1;

    const cellW = canvas.width / numFrames;
    const cellH = canvas.height / numBins;
    for (let f = 0; f < numFrames; f++) {
      for (let b = 0; b < numBins; b++) {
        const v = (db[f * numBins + b] - min) / range;
        const [r, g, bl] = colormap(t.cmap, v);
        ctx.fillStyle = `rgb(${r},${g},${bl})`;
        ctx.fillRect(f * cellW, canvas.height - (b + 1) * cellH, cellW + 1, cellH + 1);
      }
    }
  }

  function drawDistanceHistory() {
    const canvas = distCanvas;
    const ctx = canvas.getContext("2d");
    const t = THEMES[theme];
    ctx.fillStyle = t.plotBg;
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    if (!distanceHistory.length) return;
    const maxVal = Math.max(...distanceHistory, 0.001) * 1.1;
    const n = distanceHistory.length;
    const barW = canvas.width / n;

    distanceHistory.forEach((d, i) => {
      const h = (d / maxVal) * (canvas.height - 24);
      ctx.fillStyle = savedFlags[i] ? t.barSaved : t.barNormal;
      ctx.fillRect(i * barW, canvas.height - h, Math.max(1, barW - 1), h);
    });

    const threshold = DSP.adaptiveThreshold(distanceHistory, topPercent);
    if (threshold !== null) {
      const y = canvas.height - (threshold / maxVal) * (canvas.height - 24);
      ctx.strokeStyle = t.thresholdLine;
      ctx.setLineDash([6, 4]);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(canvas.width, y);
      ctx.stroke();
      ctx.setLineDash([]);
      ctx.fillStyle = t.plotText;
      ctx.font = "12px sans-serif";
      ctx.fillText(`Threshold ${threshold.toFixed(4)}`, 6, Math.max(14, y - 4));
    }
  }

  drawSpectrogram(currentCanvas, null);
  drawSpectrogram(baselineCanvas, null);
  drawDistanceHistory();
})();
