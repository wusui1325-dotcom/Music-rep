/* Music-rep Standalone Audio Trimmer */
(function () {
  'use strict';

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let audioCtx = null;

  function ensureCtx() {
    if (!audioCtx) audioCtx = new AudioCtx();
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  const state = {
    name: '',
    buffer: null,
    peaks: null, // downsampled envelope for fast waveform drawing
    duration: 0,
    startSec: 0,
    endSec: 0,
    mode: 'keep', // 'keep' | 'cut'
    loop: false,
    fadeInMs: 0,
    fadeOutMs: 0,
    normalize: false,
    zoom: 1, // 1 = fit container
    isPlaying: false,
    playhead: 0,
    playStartedAt: 0,
    playOffset: 0,
    activeSource: null,
    activeGain: null,
    endTimer: null,
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    btnImportAudio: $('btnImportAudio'),
    btnEmptyImport: $('btnEmptyImport'),
    audioFileInput: $('audioFileInput'),
    btnSendToMain: $('btnSendToMain'),
    btnExportWav: $('btnExportWav'),
    btnTheme: $('btnTheme'),
    iconThemeDark: $('iconThemeDark'),
    iconThemeLight: $('iconThemeLight'),
    btnPlay: $('btnPlay'),
    btnStop: $('btnStop'),
    btnLoop: $('btnLoop'),
    iconPlay: $('iconPlay'),
    iconPause: $('iconPause'),
    playLabel: $('playLabel'),
    timeDisplay: $('timeDisplay'),
    btnAutoTrim: $('btnAutoTrim'),
    btnResetRange: $('btnResetRange'),
    btnZoomOut: $('btnZoomOut'),
    btnZoomIn: $('btnZoomIn'),
    dropZone: $('dropZone'),
    audioTitle: $('audioTitle'),
    outLenPill: $('outLenPill'),
    outLenText: $('outLenText'),
    srPill: $('srPill'),
    srText: $('srText'),
    waveContainer: $('waveContainer'),
    waveCanvas: $('waveCanvas'),
    emptyState: $('emptyState'),
    inputStart: $('inputStart'),
    inputEnd: $('inputEnd'),
    btnStartMinus: $('btnStartMinus'),
    btnStartPlus: $('btnStartPlus'),
    btnEndMinus: $('btnEndMinus'),
    btnEndPlus: $('btnEndPlus'),
    optNormalize: $('optNormalize'),
    fadeInRange: $('fadeInRange'),
    fadeInVal: $('fadeInVal'),
    fadeOutRange: $('fadeOutRange'),
    fadeOutVal: $('fadeOutVal'),
    helpPopover: $('helpPopover'),
    toast: $('toast'),
  };

  let toastTimer = null;
  function showToast(msg) {
    el.toast.textContent = msg;
    el.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => { el.toast.hidden = true; }, 2200);
  }

  function getOutputDuration() {
    if (!state.buffer) return 0;
    const sel = Math.max(0, state.endSec - state.startSec);
    return state.mode === 'keep' ? sel : Math.max(0, state.duration - sel);
  }

  function updateTimeReadouts() {
    el.timeDisplay.textContent = `${state.playhead.toFixed(2)}s / ${state.duration.toFixed(2)}s`;
    el.outLenText.textContent = `輸出 ${getOutputDuration().toFixed(2)}s`;
    el.inputStart.value = state.startSec.toFixed(2);
    el.inputEnd.value = state.endSec.toFixed(2);
  }

  function setControlsEnabled(enabled) {
    [
      el.btnPlay, el.btnStop, el.btnLoop, el.btnAutoTrim, el.btnResetRange,
      el.btnZoomOut, el.btnZoomIn, el.btnExportWav, el.btnSendToMain,
      el.inputStart, el.inputEnd, el.btnStartMinus, el.btnStartPlus,
      el.btnEndMinus, el.btnEndPlus, el.fadeInRange, el.fadeOutRange,
    ].forEach((b) => { b.disabled = !enabled; });
  }

  // Compute stereo-merged min/max peaks for crisp rendering
  function buildPeaks(audioBuffer, numBins = 2400) {
    const ch0 = audioBuffer.getChannelData(0);
    const ch1 = audioBuffer.numberOfChannels > 1 ? audioBuffer.getChannelData(1) : null;
    const len = audioBuffer.length;
    const step = Math.max(1, Math.floor(len / numBins));
    const bins = Math.ceil(len / step);
    const peaks = new Float32Array(bins);

    for (let b = 0; b < bins; b++) {
      const start = b * step;
      const end = Math.min(len, start + step);
      let maxAbs = 0;
      for (let i = start; i < end; i++) {
        const v = ch1 ? (Math.abs(ch0[i]) + Math.abs(ch1[i])) * 0.5 : Math.abs(ch0[i]);
        if (v > maxAbs) maxAbs = v;
      }
      peaks[b] = maxAbs;
    }
    return peaks;
  }

  // Build trimmed/cut AudioBuffer with optional fade-in, fade-out, and normalize
  function buildProcessedBuffer() {
    if (!state.buffer) return null;
    const ctx = ensureCtx();
    const src = state.buffer;
    const sr = src.sampleRate;
    const numCh = src.numberOfChannels;

    const sIdx = Math.max(0, Math.min(src.length, Math.floor(state.startSec * sr)));
    const eIdx = Math.max(sIdx + 1, Math.min(src.length, Math.floor(state.endSec * sr)));

    let outLen = 0;
    if (state.mode === 'keep') {
      outLen = Math.max(1, eIdx - sIdx);
    } else {
      outLen = Math.max(1, sIdx + (src.length - eIdx));
    }

    const out = ctx.createBuffer(numCh, outLen, sr);
    const fadeInSamples = Math.min(Math.floor((state.fadeInMs / 1000) * sr), Math.floor(outLen / 2));
    const fadeOutSamples = Math.min(Math.floor((state.fadeOutMs / 1000) * sr), Math.floor(outLen / 2));
    const spliceFade = Math.min(Math.floor(sr * 0.008), sIdx, src.length - eIdx);

    let peak = 0;

    for (let ch = 0; ch < numCh; ch++) {
      const inData = src.getChannelData(ch);
      const outData = out.getChannelData(ch);

      if (state.mode === 'keep') {
        for (let i = 0; i < outLen; i++) {
          outData[i] = inData[sIdx + i] || 0;
        }
      } else {
        for (let i = 0; i < sIdx; i++) outData[i] = inData[i];
        const tailLen = src.length - eIdx;
        for (let i = 0; i < tailLen; i++) outData[sIdx + i] = inData[eIdx + i];
        // Tiny cross-smooth around splice point to prevent click
        if (spliceFade > 2) {
          for (let i = 0; i < spliceFade; i++) {
            const g = i / spliceFade;
            outData[sIdx - 1 - i] *= 0.35 + 0.65 * g;
            outData[sIdx + i] *= 0.35 + 0.65 * g;
          }
        }
      }

      // Fade in / out
      for (let i = 0; i < fadeInSamples; i++) {
        outData[i] *= i / fadeInSamples;
      }
      for (let i = 0; i < fadeOutSamples; i++) {
        outData[outLen - 1 - i] *= i / fadeOutSamples;
      }

      for (let i = 0; i < outLen; i++) {
        const a = Math.abs(outData[i]);
        if (a > peak) peak = a;
      }
    }

    if (state.normalize && peak > 1e-5) {
      const scale = 0.96 / peak;
      for (let ch = 0; ch < numCh; ch++) {
        const outData = out.getChannelData(ch);
        for (let i = 0; i < outLen; i++) {
          outData[i] = Math.max(-1, Math.min(1, outData[i] * scale));
        }
      }
    }

    return out;
  }

  function audioBufferToWavBlob(buffer) {
    const numCh = buffer.numberOfChannels;
    const length = buffer.length * numCh * 2;
    const ab = new ArrayBuffer(44 + length);
    const view = new DataView(ab);
    const writeStr = (off, s) => { for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i)); };

    writeStr(0, 'RIFF');
    view.setUint32(4, 36 + length, true);
    writeStr(8, 'WAVE');
    writeStr(12, 'fmt ');
    view.setUint32(16, 16, true);
    view.setUint16(20, 1, true);
    view.setUint16(22, numCh, true);
    view.setUint32(24, buffer.sampleRate, true);
    view.setUint32(28, buffer.sampleRate * numCh * 2, true);
    view.setUint16(32, numCh * 2, true);
    view.setUint16(34, 16, true);
    writeStr(36, 'data');
    view.setUint32(40, length, true);

    const channels = [];
    for (let ch = 0; ch < numCh; ch++) channels.push(buffer.getChannelData(ch));
    let pos = 44;
    for (let i = 0; i < buffer.length; i++) {
      for (let ch = 0; ch < numCh; ch++) {
        const s = Math.max(-1, Math.min(1, channels[ch][i]));
        view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        pos += 2;
      }
    }
    return new Blob([ab], { type: 'audio/wav' });
  }

  // Waveform Canvas Drawing & Interaction
  const ctx2d = el.waveCanvas.getContext('2d');
  const RULER_H = 26;
  const PAD_X = 18;
  let canvasW = 800;
  let canvasH = 260;

  function getPalette() {
    const dark = document.documentElement.getAttribute('data-theme') === 'dark';
    return dark
      ? {
          bg: '#0B0B0C',
          rulerBg: '#141416',
          line: '#232326',
          ink: '#FFFFFF',
          inv: '#0B0B0C',
          mute: '#7C7C84',
          dimMask: 'rgba(11,11,12,0.72)',
          selBg: 'rgba(255,255,255,0.06)',
        }
      : {
          bg: '#FFFFFF',
          rulerBg: '#FAFAFC',
          line: '#E6E6EA',
          ink: '#0B0B0C',
          inv: '#FFFFFF',
          mute: '#9A9AA2',
          dimMask: 'rgba(255,255,255,0.72)',
          selBg: 'rgba(11,11,12,0.045)',
        };
  }

  function timeToX(sec) {
    if (!state.duration) return PAD_X;
    const usable = canvasW - PAD_X * 2;
    return PAD_X + (sec / state.duration) * usable;
  }

  function xToTime(x) {
    if (!state.duration) return 0;
    const usable = canvasW - PAD_X * 2;
    return Math.max(0, Math.min(state.duration, ((x - PAD_X) / usable) * state.duration));
  }

  function resizeAndDraw() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const viewW = el.waveContainer.clientWidth || 800;
    const viewH = el.waveContainer.clientHeight || 260;
    canvasW = Math.min(7500, Math.max(viewW, Math.round(viewW * state.zoom)));
    canvasH = viewH;

    el.waveCanvas.style.width = `${canvasW}px`;
    el.waveCanvas.style.height = `${canvasH}px`;
    el.waveCanvas.width = Math.floor(canvasW * dpr);
    el.waveCanvas.height = Math.floor(canvasH * dpr);
    ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
    drawWave();
  }

  function drawWave() {
    const p = getPalette();
    ctx2d.fillStyle = p.bg;
    ctx2d.fillRect(0, 0, canvasW, canvasH);

    // Ruler
    ctx2d.fillStyle = p.rulerBg;
    ctx2d.fillRect(0, 0, canvasW, RULER_H);
    ctx2d.strokeStyle = p.line;
    ctx2d.lineWidth = 1;
    ctx2d.beginPath();
    ctx2d.moveTo(0, RULER_H - 0.5);
    ctx2d.lineTo(canvasW, RULER_H - 0.5);
    ctx2d.stroke();

    if (!state.buffer || !state.peaks) return;

    const waveTop = RULER_H;
    const waveH = canvasH - RULER_H;
    const midY = waveTop + waveH / 2;
    const usableW = canvasW - PAD_X * 2;

    // Time ticks
    const targetTicks = Math.max(4, Math.floor(usableW / 90));
    const rawStep = state.duration / targetTicks;
    const niceSteps = [0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60];
    const step = niceSteps.find((s) => s >= rawStep) || 60;

    ctx2d.font = '500 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx2d.textBaseline = 'middle';
    for (let t = 0; t <= state.duration + 0.0001; t += step) {
      const x = Math.round(timeToX(t)) + 0.5;
      ctx2d.strokeStyle = p.line;
      ctx2d.beginPath();
      ctx2d.moveTo(x, RULER_H);
      ctx2d.lineTo(x, canvasH);
      ctx2d.stroke();

      ctx2d.fillStyle = p.mute;
      ctx2d.fillText(`${t.toFixed(step < 1 ? 1 : 0)}s`, x + 4, RULER_H / 2);
    }

    // Center hairline
    ctx2d.strokeStyle = p.line;
    ctx2d.beginPath();
    ctx2d.moveTo(PAD_X, Math.round(midY) + 0.5);
    ctx2d.lineTo(canvasW - PAD_X, Math.round(midY) + 0.5);
    ctx2d.stroke();

    const sx = timeToX(state.startSec);
    const ex = timeToX(state.endSec);

    // Selection highlight background
    if (state.mode === 'keep') {
      ctx2d.fillStyle = p.selBg;
      ctx2d.fillRect(sx, waveTop, ex - sx, waveH);
    } else {
      ctx2d.fillStyle = p.selBg;
      ctx2d.fillRect(PAD_X, waveTop, sx - PAD_X, waveH);
      ctx2d.fillRect(ex, waveTop, canvasW - PAD_X - ex, waveH);
    }

    // Waveform bars
    const barGap = 3;
    const barW = 2;
    const numBars = Math.max(20, Math.floor(usableW / barGap));
    const peaks = state.peaks;
    const maxAmpH = waveH * 0.42;

    for (let i = 0; i < numBars; i++) {
      const x = PAD_X + i * barGap;
      const t = xToTime(x);
      const binStart = Math.floor((i / numBars) * peaks.length);
      const binEnd = Math.max(binStart + 1, Math.floor(((i + 1) / numBars) * peaks.length));
      let amp = 0;
      for (let b = binStart; b < binEnd && b < peaks.length; b++) {
        if (peaks[b] > amp) amp = peaks[b];
      }
      const h = Math.max(2, amp * maxAmpH);

      const inSel = t >= state.startSec && t <= state.endSec;
      const active = state.mode === 'keep' ? inSel : !inSel;

      ctx2d.fillStyle = active ? p.ink : p.mute;
      ctx2d.globalAlpha = active ? 0.92 : 0.28;
      ctx2d.beginPath();
      ctx2d.roundRect(x, midY - h, barW, h * 2, 1);
      ctx2d.fill();
    }
    ctx2d.globalAlpha = 1;

    // Fade curves preview (in keep mode)
    if (state.mode === 'keep') {
      if (state.fadeInMs > 0) {
        const fx = Math.min(ex, timeToX(state.startSec + state.fadeInMs / 1000));
        ctx2d.strokeStyle = p.ink;
        ctx2d.setLineDash([3, 3]);
        ctx2d.lineWidth = 1.2;
        ctx2d.beginPath();
        ctx2d.moveTo(sx, waveTop + waveH - 12);
        ctx2d.lineTo(fx, waveTop + 12);
        ctx2d.stroke();
        ctx2d.setLineDash([]);
      }
      if (state.fadeOutMs > 0) {
        const fx = Math.max(sx, timeToX(state.endSec - state.fadeOutMs / 1000));
        ctx2d.strokeStyle = p.ink;
        ctx2d.setLineDash([3, 3]);
        ctx2d.lineWidth = 1.2;
        ctx2d.beginPath();
        ctx2d.moveTo(fx, waveTop + 12);
        ctx2d.lineTo(ex, waveTop + waveH - 12);
        ctx2d.stroke();
        ctx2d.setLineDash([]);
      }
    }

    // Start & End Handles
    [
      { x: sx, label: 'IN' },
      { x: ex, label: 'OUT' },
    ].forEach(({ x }) => {
      ctx2d.strokeStyle = p.ink;
      ctx2d.lineWidth = 2;
      ctx2d.beginPath();
      ctx2d.moveTo(x, waveTop);
      ctx2d.lineTo(x, canvasH);
      ctx2d.stroke();

      // Circular grabber pill on top of waveform
      ctx2d.fillStyle = p.ink;
      ctx2d.beginPath();
      ctx2d.arc(x, waveTop + 14, 7, 0, Math.PI * 2);
      ctx2d.fill();
      ctx2d.fillStyle = p.inv;
      ctx2d.beginPath();
      ctx2d.arc(x, waveTop + 14, 2.2, 0, Math.PI * 2);
      ctx2d.fill();
    });

    // Playhead
    const px = timeToX(state.playhead);
    ctx2d.strokeStyle = p.ink;
    ctx2d.lineWidth = 1.5;
    ctx2d.beginPath();
    ctx2d.moveTo(px, 0);
    ctx2d.lineTo(px, canvasH);
    ctx2d.stroke();

    ctx2d.fillStyle = p.ink;
    ctx2d.beginPath();
    ctx2d.arc(px, RULER_H / 2, 4, 0, Math.PI * 2);
    ctx2d.fill();
  }

  // Pointer Dragging for Handles & Range Selection
  let dragMode = null; // 'start' | 'end' | 'range'
  let dragAnchorSec = 0;

  function getCanvasX(e) {
    const rect = el.waveCanvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    return clientX - rect.left;
  }

  function getCanvasY(e) {
    const rect = el.waveCanvas.getBoundingClientRect();
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return clientY - rect.top;
  }

  function onPointerDown(e) {
    if (!state.buffer) return;
    const x = getCanvasX(e);
    const y = getCanvasY(e);

    if (y <= RULER_H) {
      state.playhead = xToTime(x);
      updateTimeReadouts();
      drawWave();
      if (state.isPlaying) startPlayback();
      return;
    }

    const sx = timeToX(state.startSec);
    const ex = timeToX(state.endSec);
    if (Math.abs(x - sx) <= 14) {
      dragMode = 'start';
    } else if (Math.abs(x - ex) <= 14) {
      dragMode = 'end';
    } else {
      dragMode = 'range';
      dragAnchorSec = xToTime(x);
      state.startSec = dragAnchorSec;
      state.endSec = Math.min(state.duration, dragAnchorSec + 0.02);
      updateTimeReadouts();
      drawWave();
    }
  }

  function onPointerMove(e) {
    if (!state.buffer) return;
    const x = getCanvasX(e);

    if (!dragMode) {
      const sx = timeToX(state.startSec);
      const ex = timeToX(state.endSec);
      el.waveCanvas.style.cursor = (Math.abs(x - sx) <= 14 || Math.abs(x - ex) <= 14) ? 'ew-resize' : 'crosshair';
      return;
    }

    if (e.cancelable) e.preventDefault();
    const t = xToTime(x);
    const minGap = 0.02;

    if (dragMode === 'start') {
      state.startSec = Math.max(0, Math.min(state.endSec - minGap, t));
    } else if (dragMode === 'end') {
      state.endSec = Math.min(state.duration, Math.max(state.startSec + minGap, t));
    } else if (dragMode === 'range') {
      state.startSec = Math.min(dragAnchorSec, t);
      state.endSec = Math.max(dragAnchorSec, t);
      if (state.endSec - state.startSec < minGap) {
        state.endSec = Math.min(state.duration, state.startSec + minGap);
      }
    }
    updateTimeReadouts();
    drawWave();
  }

  function onPointerUp() {
    if (!dragMode) return;
    dragMode = null;
    if (state.isPlaying) startPlayback();
  }

  el.waveCanvas.addEventListener('mousedown', onPointerDown);
  window.addEventListener('mousemove', onPointerMove);
  window.addEventListener('mouseup', onPointerUp);
  el.waveCanvas.addEventListener('touchstart', onPointerDown, { passive: false });
  window.addEventListener('touchmove', onPointerMove, { passive: false });
  window.addEventListener('touchend', onPointerUp);

  // Playback
  let rafId = null;
  function stopPlayback() {
    if (state.activeSource) {
      try { state.activeSource.stop(); } catch (_) {}
      try { state.activeSource.disconnect(); } catch (_) {}
      state.activeSource = null;
    }
    if (state.endTimer) {
      clearTimeout(state.endTimer);
      state.endTimer = null;
    }
    cancelAnimationFrame(rafId);
    state.isPlaying = false;
    el.iconPlay.hidden = false;
    el.iconPause.hidden = true;
    el.playLabel.textContent = '試聽';
  }

  function startPlayback() {
    if (!state.buffer) return;
    stopPlayback();
    const ctx = ensureCtx();
    const processed = buildProcessedBuffer();
    if (!processed) return;

    const src = ctx.createBufferSource();
    src.buffer = processed;
    src.loop = state.loop;
    src.connect(ctx.destination);

    const now = ctx.currentTime + 0.015;
    src.start(now);

    state.activeSource = src;
    state.isPlaying = true;
    state.playStartedAt = now;
    el.iconPlay.hidden = true;
    el.iconPause.hidden = false;
    el.playLabel.textContent = '暫停';

    const outDur = processed.duration;
    if (!state.loop) {
      state.endTimer = setTimeout(() => {
        stopPlayback();
        state.playhead = state.mode === 'keep' ? state.startSec : 0;
        updateTimeReadouts();
        drawWave();
      }, outDur * 1000 + 60);
    }

    function tick() {
      if (!state.isPlaying) return;
      let elapsed = ctx.currentTime - state.playStartedAt;
      if (state.loop && outDur > 0) elapsed = elapsed % outDur;
      elapsed = Math.max(0, Math.min(outDur, elapsed));

      if (state.mode === 'keep') {
        state.playhead = state.startSec + elapsed;
      } else {
        state.playhead = elapsed < state.startSec ? elapsed : state.endSec + (elapsed - state.startSec);
      }
      updateTimeReadouts();
      drawWave();
      rafId = requestAnimationFrame(tick);
    }
    rafId = requestAnimationFrame(tick);
  }

  // Load Audio File
  async function loadAudioFile(file) {
    if (!file) return;
    stopPlayback();
    const ctx = ensureCtx();
    try {
      const ab = await file.arrayBuffer();
      const decoded = await ctx.decodeAudioData(ab.slice(0));
      state.name = file.name;
      state.buffer = decoded;
      state.duration = decoded.duration;
      state.startSec = 0;
      state.endSec = decoded.duration;
      state.playhead = 0;
      state.zoom = 1;
      state.peaks = buildPeaks(decoded, 2800);

      el.emptyState.hidden = true;
      el.audioTitle.textContent = file.name;
      el.outLenPill.hidden = false;
      el.srPill.hidden = false;
      el.srText.textContent = `${(decoded.sampleRate / 1000).toFixed(1)} kHz`;
      setControlsEnabled(true);
      updateTimeReadouts();
      resizeAndDraw();
      showToast('已載入音頻');
    } catch (err) {
      console.error(err);
      showToast('無法解碼此音檔格式');
    }
  }

  // Auto-Trim Leading & Trailing Silence
  function autoTrimSilence() {
    if (!state.buffer) return;
    const ch0 = state.buffer.getChannelData(0);
    const sr = state.buffer.sampleRate;
    let peak = 0;
    for (let i = 0; i < ch0.length; i++) {
      const a = Math.abs(ch0[i]);
      if (a > peak) peak = a;
    }
    if (peak < 1e-5) {
      showToast('音頻全為靜音');
      return;
    }
    const thresh = peak * 0.025;
    let first = 0;
    let last = ch0.length - 1;
    for (let i = 0; i < ch0.length; i++) {
      if (Math.abs(ch0[i]) >= thresh) { first = Math.max(0, i - Math.floor(sr * 0.01)); break; }
    }
    for (let i = ch0.length - 1; i >= 0; i--) {
      if (Math.abs(ch0[i]) >= thresh) { last = Math.min(ch0.length - 1, i + Math.floor(sr * 0.02)); break; }
    }
    state.startSec = first / sr;
    state.endSec = Math.max(state.startSec + 0.03, last / sr);
    state.playhead = state.startSec;
    updateTimeReadouts();
    drawWave();
    showToast('已自動裁去前後靜音');
  }

  // IndexedDB handoff to Main Music-rep Sample Library
  function saveClipToInbox(name, wavBlob) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('music-rep-inbox', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('clips')) {
          db.createObjectStore('clips', { keyPath: 'id', autoIncrement: true });
        }
      };
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('clips', 'readwrite');
        tx.objectStore('clips').add({ name, blob: wavBlob, createdAt: Date.now() });
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onerror = () => reject(tx.error);
      };
      req.onerror = () => reject(req.error);
    });
  }

  // Export WAV
  el.btnExportWav.addEventListener('click', () => {
    const processed = buildProcessedBuffer();
    if (!processed) return;
    const blob = audioBufferToWavBlob(processed);
    const base = (state.name || 'audio').replace(/\.[^.]+$/, '');
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${base}-trim.wav`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast('已匯出 WAV');
  });

  // Send directly to Music-rep main page sample library
  el.btnSendToMain.addEventListener('click', async () => {
    const processed = buildProcessedBuffer();
    if (!processed) return;
    try {
      const blob = audioBufferToWavBlob(processed);
      const base = (state.name || 'clip').replace(/\.[^.]+$/, '');
      await saveClipToInbox(`${base}-trim.wav`, blob);
      window.location.href = './?from=trim';
    } catch (err) {
      console.error(err);
      showToast('傳送失敗，請改用匯出 WAV');
    }
  });

  // Bind UI Controls
  el.btnImportAudio.addEventListener('click', () => el.audioFileInput.click());
  el.btnEmptyImport.addEventListener('click', () => el.audioFileInput.click());
  el.audioFileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) loadAudioFile(e.target.files[0]);
    e.target.value = '';
  });

  el.dropZone.addEventListener('dragover', (e) => { e.preventDefault(); el.dropZone.classList.add('dragover'); });
  el.dropZone.addEventListener('dragleave', () => el.dropZone.classList.remove('dragover'));
  el.dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropZone.classList.remove('dragover');
    if (e.dataTransfer.files[0]) loadAudioFile(e.dataTransfer.files[0]);
  });

  el.btnPlay.addEventListener('click', () => {
    if (state.isPlaying) stopPlayback();
    else startPlayback();
  });
  el.btnStop.addEventListener('click', () => {
    stopPlayback();
    state.playhead = state.mode === 'keep' ? state.startSec : 0;
    updateTimeReadouts();
    drawWave();
  });
  el.btnLoop.addEventListener('click', () => {
    state.loop = !state.loop;
    el.btnLoop.classList.toggle('primary-circle', state.loop);
    if (state.isPlaying) startPlayback();
  });

  document.querySelectorAll('#trimModeGroup .capsule-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.mode = btn.dataset.trimMode;
      document.querySelectorAll('#trimModeGroup .capsule-item').forEach((b) => b.classList.toggle('active', b === btn));
      updateTimeReadouts();
      drawWave();
      if (state.isPlaying) startPlayback();
    });
  });

  el.btnAutoTrim.addEventListener('click', autoTrimSilence);
  el.btnResetRange.addEventListener('click', () => {
    if (!state.buffer) return;
    state.startSec = 0;
    state.endSec = state.duration;
    state.playhead = 0;
    updateTimeReadouts();
    drawWave();
  });

  el.btnZoomIn.addEventListener('click', () => { state.zoom = Math.min(12, state.zoom * 1.5); resizeAndDraw(); });
  el.btnZoomOut.addEventListener('click', () => { state.zoom = Math.max(1, state.zoom / 1.5); resizeAndDraw(); });

  function clampStart(val) {
    state.startSec = Math.max(0, Math.min(state.endSec - 0.02, val));
    updateTimeReadouts();
    drawWave();
  }
  function clampEnd(val) {
    state.endSec = Math.min(state.duration, Math.max(state.startSec + 0.02, val));
    updateTimeReadouts();
    drawWave();
  }

  el.inputStart.addEventListener('change', () => clampStart(parseFloat(el.inputStart.value) || 0));
  el.inputEnd.addEventListener('change', () => clampEnd(parseFloat(el.inputEnd.value) || state.duration));
  el.btnStartMinus.addEventListener('click', () => clampStart(state.startSec - 0.05));
  el.btnStartPlus.addEventListener('click', () => clampStart(state.startSec + 0.05));
  el.btnEndMinus.addEventListener('click', () => clampEnd(state.endSec - 0.05));
  el.btnEndPlus.addEventListener('click', () => clampEnd(state.endSec + 0.05));

  el.fadeInRange.addEventListener('input', () => {
    state.fadeInMs = Number(el.fadeInRange.value) || 0;
    el.fadeInVal.textContent = `${state.fadeInMs}ms`;
    drawWave();
  });
  el.fadeOutRange.addEventListener('input', () => {
    state.fadeOutMs = Number(el.fadeOutRange.value) || 0;
    el.fadeOutVal.textContent = `${state.fadeOutMs}ms`;
    drawWave();
  });
  el.optNormalize.addEventListener('change', () => {
    state.normalize = el.optNormalize.checked;
  });

  // Theme Toggle (shared with index.html)
  function applyTheme(dark) {
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    el.iconThemeDark.hidden = dark;
    el.iconThemeLight.hidden = !dark;
    localStorage.setItem('music-rep-theme', dark ? 'dark' : 'light');
    drawWave();
  }
  if (localStorage.getItem('music-rep-theme') === 'dark') applyTheme(true);
  el.btnTheme.addEventListener('click', () => applyTheme(document.documentElement.getAttribute('data-theme') !== 'dark'));

  // Circular ? Help Popover
  let activeHelpBtn = null;
  function closeHelp() {
    el.helpPopover.hidden = true;
    if (activeHelpBtn) { activeHelpBtn.classList.remove('open'); activeHelpBtn = null; }
  }
  document.addEventListener('click', (e) => {
    const dot = e.target.closest('.help-dot');
    if (dot) {
      e.preventDefault();
      e.stopPropagation();
      if (activeHelpBtn === dot) { closeHelp(); return; }
      closeHelp();
      activeHelpBtn = dot;
      dot.classList.add('open');
      el.helpPopover.textContent = dot.dataset.help || '';
      el.helpPopover.hidden = false;
      const r = dot.getBoundingClientRect();
      const pw = el.helpPopover.offsetWidth;
      const ph = el.helpPopover.offsetHeight;
      const left = Math.max(12, Math.min(window.innerWidth - pw - 12, r.left + r.width / 2 - pw / 2));
      let top = r.bottom + 8;
      if (top + ph > window.innerHeight - 12) top = r.top - ph - 8;
      el.helpPopover.style.left = `${left}px`;
      el.helpPopover.style.top = `${top}px`;
      return;
    }
    if (!e.target.closest('#helpPopover')) closeHelp();
  });

  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeHelp();
    if (e.code === 'Space' && e.target.tagName !== 'INPUT' && e.target.tagName !== 'BUTTON') {
      e.preventDefault();
      if (!state.buffer) return;
      if (state.isPlaying) stopPlayback();
      else startPlayback();
    }
  });

  window.addEventListener('resize', resizeAndDraw);
  resizeAndDraw();
})();
