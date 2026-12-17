/* Music-rep Audio Engine
 * Pure client-side Web Audio monophonic melody extraction (YIN),
 * sample base-pitch detection, real-time playback, WAV & MIDI export.
 */
(function (global) {
  'use strict';

  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  function midiToNoteName(midi) {
    const m = Math.round(midi);
    const octave = Math.floor(m / 12) - 1;
    const name = NOTE_NAMES[((m % 12) + 12) % 12];
    return `${name}${octave}`;
  }

  function midiToFreq(midi) {
    return 440 * Math.pow(2, (midi - 69) / 12);
  }

  function freqToMidi(freq) {
    if (!freq || freq <= 0) return 0;
    return 69 + 12 * Math.log2(freq / 440);
  }

  /**
   * Downmix AudioBuffer to mono Float32Array and resample to targetSR (simple linear).
   */
  function toMonoResampled(audioBuffer, targetSR = 22050) {
    const srcSR = audioBuffer.sampleRate;
    const numCh = audioBuffer.numberOfChannels;
    const srcLen = audioBuffer.length;
    const mono = new Float32Array(srcLen);

    for (let ch = 0; ch < numCh; ch++) {
      const data = audioBuffer.getChannelData(ch);
      for (let i = 0; i < srcLen; i++) {
        mono[i] += data[i] / numCh;
      }
    }

    if (Math.abs(srcSR - targetSR) < 100) {
      return { samples: mono, sampleRate: srcSR };
    }

    const ratio = srcSR / targetSR;
    const outLen = Math.floor(srcLen / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = mono[idx] || 0;
      const s1 = mono[idx + 1] !== undefined ? mono[idx + 1] : s0;
      out[i] = s0 + (s1 - s0) * frac;
    }
    return { samples: out, sampleRate: targetSR };
  }

  /**
   * Simple 1st-order high-pass + low-pass filter to focus on melody band (~95 Hz – 1800 Hz).
   */
  function melodyBandFilter(samples, sampleRate) {
    const out = new Float32Array(samples.length);
    const rcHP = 1 / (2 * Math.PI * 95);
    const dt = 1 / sampleRate;
    const alphaHP = rcHP / (rcHP + dt);

    const rcLP = 1 / (2 * Math.PI * 1900);
    const alphaLP = dt / (rcLP + dt);

    let prevIn = 0;
    let prevHP = 0;
    let prevLP = 0;

    for (let i = 0; i < samples.length; i++) {
      const x = samples[i];
      const hp = alphaHP * (prevHP + x - prevIn);
      prevIn = x;
      prevHP = hp;
      const lp = prevLP + alphaLP * (hp - prevLP);
      prevLP = lp;
      out[i] = lp;
    }
    return out;
  }

  /**
   * YIN fundamental frequency estimator on a single frame.
   * Returns { freq, confidence } or null if unvoiced.
   */
  function detectPitchYIN(buffer, sampleRate, yinThreshold = 0.18, minFreq = 82, maxFreq = 1600) {
    const halfSize = Math.floor(buffer.length / 2);
    const minLag = Math.max(2, Math.floor(sampleRate / maxFreq));
    const maxLag = Math.min(halfSize - 1, Math.floor(sampleRate / minFreq));
    if (maxLag <= minLag) return null;

    const diff = new Float32Array(maxLag + 1);
    for (let tau = minLag; tau <= maxLag; tau++) {
      let sum = 0;
      for (let i = 0; i < halfSize; i++) {
        const delta = buffer[i] - buffer[i + tau];
        sum += delta * delta;
      }
      diff[tau] = sum;
    }

    // Cumulative mean normalized difference function
    const cmnd = new Float32Array(maxLag + 1);
    cmnd[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= maxLag; tau++) {
      runningSum += diff[tau];
      cmnd[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1;
    }

    // Absolute threshold search
    let tauEstimate = -1;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmnd[tau] < yinThreshold) {
        while (tau + 1 <= maxLag && cmnd[tau + 1] < cmnd[tau]) {
          tau++;
        }
        tauEstimate = tau;
        break;
      }
    }

    if (tauEstimate === -1) return null;

    // Parabolic interpolation around tauEstimate
    let betterTau = tauEstimate;
    if (tauEstimate > minLag && tauEstimate < maxLag) {
      const s0 = cmnd[tauEstimate - 1];
      const s1 = cmnd[tauEstimate];
      const s2 = cmnd[tauEstimate + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-9) {
        betterTau = tauEstimate + (s2 - s0) / denom;
      }
    }

    const freq = sampleRate / betterTau;
    const confidence = Math.max(0, Math.min(1, 1 - cmnd[tauEstimate]));
    return { freq, confidence };
  }

  function medianOf(arr) {
    const sorted = arr.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  /**
   * Extract discrete monophonic notes from an AudioBuffer asynchronously (chunked to keep UI responsive).
   */
  async function extractMonophonicNotes(audioBuffer, options = {}, onProgress) {
    const minNoteMs = options.minNoteMs ?? 75;
    const thresholdLevel = options.threshold ?? 5; // 1 (sensitive) to 10 (strict)

    const { samples: rawMono, sampleRate } = toMonoResampled(audioBuffer, 22050);
    const samples = melodyBandFilter(rawMono, sampleRate);

    const frameSize = 2048;
    const hopSize = 512; // ~23.2 ms
    const totalFrames = Math.max(0, Math.floor((samples.length - frameSize) / hopSize));

    // Estimate global peak RMS for adaptive gate
    let maxRms = 0;
    const frameRms = new Float32Array(totalFrames);
    for (let f = 0; f < totalFrames; f++) {
      const start = f * hopSize;
      let sumSq = 0;
      for (let i = 0; i < frameSize; i++) {
        const v = samples[start + i];
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / frameSize);
      frameRms[f] = rms;
      if (rms > maxRms) maxRms = rms;
    }

    const rmsGate = maxRms * (0.04 + thresholdLevel * 0.018);
    const yinThreshold = 0.28 - thresholdLevel * 0.017; // 0.263 (lenient) -> 0.11 (strict)

    const rawMidi = new Int16Array(totalFrames); // 0 = unvoiced
    const frameVel = new Float32Array(totalFrames);
    const frameBuf = new Float32Array(frameSize);

    const chunkFrames = 120;
    for (let f = 0; f < totalFrames; f++) {
      if (frameRms[f] >= rmsGate) {
        const offset = f * hopSize;
        frameBuf.set(samples.subarray(offset, offset + frameSize));
        const res = detectPitchYIN(frameBuf, sampleRate, yinThreshold, 85, 1600);
        if (res && res.freq > 0) {
          const midi = Math.round(freqToMidi(res.freq));
          if (midi >= 36 && midi <= 96) {
            rawMidi[f] = midi;
            frameVel[f] = Math.min(1, Math.max(0.25, frameRms[f] / (maxRms || 1)));
          }
        }
      }
      if (f % chunkFrames === 0) {
        if (onProgress) onProgress(f / Math.max(1, totalFrames));
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    // 5-frame median filter on voiced regions to eliminate single-frame octave jumps
    const smoothMidi = new Int16Array(totalFrames);
    for (let f = 0; f < totalFrames; f++) {
      if (rawMidi[f] === 0) {
        smoothMidi[f] = 0;
        continue;
      }
      const win = [];
      for (let k = Math.max(0, f - 2); k <= Math.min(totalFrames - 1, f + 2); k++) {
        if (rawMidi[k] > 0) win.push(rawMidi[k]);
      }
      smoothMidi[f] = win.length >= 2 ? medianOf(win) : rawMidi[f];
    }

    // Segment into notes
    const hopSec = hopSize / sampleRate;
    const rawNotes = [];
    let activeMidi = 0;
    let activeStart = 0;
    let velSum = 0;
    let velCount = 0;

    for (let f = 0; f <= totalFrames; f++) {
      const m = f < totalFrames ? smoothMidi[f] : 0;
      if (m !== activeMidi) {
        if (activeMidi > 0) {
          const endSec = f * hopSec;
          const dur = endSec - activeStart;
          rawNotes.push({
            midi: activeMidi,
            start: activeStart,
            duration: dur,
            velocity: velCount > 0 ? velSum / velCount : 0.7,
          });
        }
        activeMidi = m;
        activeStart = f * hopSec;
        velSum = m > 0 ? frameVel[f] : 0;
        velCount = m > 0 ? 1 : 0;
      } else if (m > 0) {
        velSum += frameVel[f];
        velCount++;
      }
    }

    // Merge tiny gaps (< 45 ms) between identical pitches
    const merged = [];
    for (const n of rawNotes) {
      const prev = merged[merged.length - 1];
      if (prev && prev.midi === n.midi && n.start - (prev.start + prev.duration) < 0.045) {
        prev.duration = n.start + n.duration - prev.start;
        prev.velocity = Math.max(prev.velocity, n.velocity);
      } else {
        merged.push({ ...n });
      }
    }

    // Filter out ultra-short notes
    const minSec = minNoteMs / 1000;
    const notes = merged
      .filter((n) => n.duration >= minSec)
      .map((n, idx) => ({
        id: idx + 1,
        midi: n.midi,
        noteName: midiToNoteName(n.midi),
        freq: midiToFreq(n.midi),
        start: n.start,
        duration: n.duration,
        velocity: n.velocity,
      }));

    if (onProgress) onProgress(1);
    return notes;
  }

  /**
   * Analyze a replacement audio sample:
   * - Find leading silence offset (trimStart) so attacks trigger tightly on beat
   * - Estimate base MIDI pitch (falls back to C4 = 60 if percussive / unpitched)
   */
  function analyzeSample(audioBuffer) {
    const ch0 = audioBuffer.getChannelData(0);
    const sr = audioBuffer.sampleRate;
    let peak = 0;
    for (let i = 0; i < ch0.length; i++) {
      const a = Math.abs(ch0[i]);
      if (a > peak) peak = a;
    }

    let trimIdx = 0;
    const thresh = peak * 0.03;
    for (let i = 0; i < ch0.length; i++) {
      if (Math.abs(ch0[i]) >= thresh) {
        trimIdx = Math.max(0, i - Math.floor(sr * 0.004));
        break;
      }
    }
    const trimStart = trimIdx / sr;

    // Estimate base pitch from the loudest voiced region
    const { samples, sampleRate } = toMonoResampled(audioBuffer, 22050);
    const frameSize = Math.min(2048, samples.length);
    let baseMidi = 60; // Default C4
    let detected = false;

    if (frameSize >= 512) {
      const estimates = [];
      const startSample = Math.floor(trimStart * sampleRate);
      const maxSearch = Math.min(samples.length - frameSize, startSample + sampleRate * 1.5);
      const step = 512;
      for (let pos = startSample; pos <= maxSearch; pos += step) {
        const res = detectPitchYIN(samples.subarray(pos, pos + frameSize), sampleRate, 0.2, 70, 1800);
        if (res && res.freq > 0) {
          const m = Math.round(freqToMidi(res.freq));
          if (m >= 36 && m <= 96) estimates.push(m);
        }
      }
      if (estimates.length > 0) {
        baseMidi = medianOf(estimates);
        detected = true;
      }
    }

    return {
      trimStart,
      baseMidi,
      baseNoteName: midiToNoteName(baseMidi),
      pitchDetected: detected,
    };
  }

  /**
   * Minimal Standard MIDI File parser (extracts monophonic top-line melody).
   */
  function parseMidiFile(arrayBuffer) {
    const dv = new DataView(arrayBuffer);
    if (dv.getUint32(0) !== 0x4d546864) throw new Error('無效的 MIDI 檔案');
    const numTracks = dv.getUint16(10);
    const division = dv.getUint16(12);
    const ticksPerBeat = division & 0x7fff;

    let offset = 14;
    let tempo = 500000; // 120 BPM
    const rawEvents = [];

    function readVarLen(pos) {
      let val = 0;
      let b;
      do {
        b = dv.getUint8(pos++);
        val = (val << 7) | (b & 0x7f);
      } while (b & 0x80);
      return { val, pos };
    }

    for (let t = 0; t < numTracks && offset < dv.byteLength; t++) {
      const chunkId = dv.getUint32(offset);
      const chunkLen = dv.getUint32(offset + 4);
      offset += 8;
      const trackEnd = offset + chunkLen;
      if (chunkId !== 0x4d54726b) {
        offset = trackEnd;
        continue;
      }

      let tick = 0;
      let runningStatus = 0;
      while (offset < trackEnd) {
        const vl = readVarLen(offset);
        tick += vl.val;
        offset = vl.pos;
        let status = dv.getUint8(offset);
        if (status < 0x80) {
          status = runningStatus;
        } else {
          offset++;
          if (status < 0xf0) runningStatus = status;
        }

        if (status === 0xff) {
          const metaType = dv.getUint8(offset++);
          const ml = readVarLen(offset);
          offset = ml.pos;
          if (metaType === 0x51 && ml.val === 3) {
            tempo = (dv.getUint8(offset) << 16) | (dv.getUint8(offset + 1) << 8) | dv.getUint8(offset + 2);
          }
          offset += ml.val;
        } else if (status === 0xf0 || status === 0xf7) {
          const sl = readVarLen(offset);
          offset = sl.pos + sl.val;
        } else {
          const type = status & 0xf0;
          const d1 = dv.getUint8(offset++);
          const d2 = (type === 0xc0 || type === 0xd0) ? 0 : dv.getUint8(offset++);
          if (type === 0x90 && d2 > 0) {
            rawEvents.push({ tick, on: true, midi: d1, vel: d2 / 127 });
          } else if (type === 0x80 || (type === 0x90 && d2 === 0)) {
            rawEvents.push({ tick, on: false, midi: d1, vel: 0 });
          }
        }
      }
      offset = trackEnd;
    }

    rawEvents.sort((a, b) => a.tick - b.tick);
    const secPerTick = tempo / 1e6 / ticksPerBeat;
    const active = new Map();
    const notes = [];

    for (const ev of rawEvents) {
      const tSec = ev.tick * secPerTick;
      if (ev.on) {
        active.set(ev.midi, { start: tSec, vel: ev.vel });
      } else if (active.has(ev.midi)) {
        const st = active.get(ev.midi);
        active.delete(ev.midi);
        const dur = Math.max(0.05, tSec - st.start);
        notes.push({ midi: ev.midi, start: st.start, duration: dur, velocity: st.vel });
      }
    }

    // Force monophonic: keep highest pitch when overlapping
    notes.sort((a, b) => a.start - b.start || b.midi - a.midi);
    const mono = [];
    for (const n of notes) {
      const prev = mono[mono.length - 1];
      if (prev && n.start < prev.start + prev.duration) {
        if (n.start - prev.start < 0.03) {
          if (n.midi > prev.midi) mono[mono.length - 1] = n;
          continue;
        }
        prev.duration = Math.max(0.04, n.start - prev.start);
      }
      mono.push(n);
    }

    const totalDuration = mono.reduce((acc, n) => Math.max(acc, n.start + n.duration), 0) + 0.5;
    return {
      duration: totalDuration,
      notes: mono.map((n, idx) => ({
        id: idx + 1,
        midi: n.midi,
        noteName: midiToNoteName(n.midi),
        freq: midiToFreq(n.midi),
        start: n.start,
        duration: n.duration,
        velocity: n.velocity,
      })),
    };
  }

  /**
   * Schedule a single note (either synth tone or replacement sample) onto a Web Audio context.
   */
  function scheduleNoteEvent(ctx, dest, note, rule, sampleMap, startTime, synthWave) {
    if (rule && sampleMap.has(rule.sampleId)) {
      const sample = sampleMap.get(rule.sampleId);
      const src = ctx.createBufferSource();
      src.buffer = sample.buffer;

      let semitoneShift = rule.semitoneOffset || 0;
      if (rule.shiftPitch) {
        const baseMidi = rule.baseMidi ?? sample.baseMidi ?? 60;
        semitoneShift += (note.midi - baseMidi);
      }
      const rate = Math.pow(2, semitoneShift / 12);
      src.playbackRate.setValueAtTime(Math.max(0.15, Math.min(6, rate)), startTime);

      const gain = ctx.createGain();
      const peakGain = Math.min(1.2, (note.velocity || 0.8) * 1.05);
      gain.gain.setValueAtTime(0.001, startTime);
      gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.006);

      src.connect(gain);
      gain.connect(dest);

      const trimOffset = sample.trimStart || 0;
      const availableDur = Math.max(0.03, (sample.buffer.duration - trimOffset) / rate);

      if (rule.fitDuration) {
        const playDur = Math.min(availableDur, Math.max(0.05, note.duration));
        const fadeStart = startTime + Math.max(0.01, playDur - 0.025);
        gain.gain.setValueAtTime(peakGain, fadeStart);
        gain.gain.linearRampToValueAtTime(0.0001, startTime + playDur);
        src.start(startTime, trimOffset, (playDur + 0.02) * rate);
      } else {
        src.start(startTime, trimOffset);
      }
      return src;
    }

    // Default clean monophonic synth tone
    const osc = ctx.createOscillator();
    osc.type = synthWave || 'triangle';
    osc.frequency.setValueAtTime(note.freq, startTime);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(6000, note.freq * 5), startTime);

    const gain = ctx.createGain();
    const vol = Math.min(0.45, (note.velocity || 0.75) * 0.42);
    const dur = Math.max(0.04, note.duration);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(vol, startTime + 0.012);
    gain.gain.setValueAtTime(vol * 0.82, startTime + Math.max(0.015, dur - 0.025));
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + dur + 0.015);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    osc.start(startTime);
    osc.stop(startTime + dur + 0.02);
    return osc;
  }

  /**
   * Render entire song (monophonic + replacement audio) to a stereo 44.1 kHz WAV Blob.
   */
  async function renderToWavBlob(notes, duration, getRuleForNote, sampleMap, synthWave) {
    const sampleRate = 44100;
    const totalSec = Math.max(1, duration + 1.2);
    const offline = new OfflineAudioContext(2, Math.ceil(totalSec * sampleRate), sampleRate);

    const master = offline.createGain();
    master.gain.value = 0.9;
    master.connect(offline.destination);

    for (const note of notes) {
      const rule = getRuleForNote(note);
      scheduleNoteEvent(offline, master, note, rule, sampleMap, note.start, synthWave);
    }

    const rendered = await offline.startRendering();
    return audioBufferToWavBlob(rendered);
  }

  function audioBufferToWavBlob(buffer) {
    const numCh = buffer.numberOfChannels;
    const length = buffer.length * numCh * 2;
    const arrayBuffer = new ArrayBuffer(44 + length);
    const view = new DataView(arrayBuffer);

    function writeStr(off, s) {
      for (let i = 0; i < s.length; i++) view.setUint8(off + i, s.charCodeAt(i));
    }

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
        let s = Math.max(-1, Math.min(1, channels[ch][i]));
        view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        pos += 2;
      }
    }
    return new Blob([arrayBuffer], { type: 'audio/wav' });
  }

  /**
   * Export monophonic notes to a standard Type 0 MIDI Blob.
   */
  function exportMidiBlob(notes) {
    const tpq = 480;
    const tempo = 500000; // 120 BPM => 1 sec = 960 ticks
    const ticksPerSec = (1e6 / tempo) * tpq;

    const events = [];
    for (const n of notes) {
      const startTick = Math.max(0, Math.round(n.start * ticksPerSec));
      const endTick = Math.max(startTick + 10, Math.round((n.start + n.duration) * ticksPerSec));
      const vel = Math.max(20, Math.min(127, Math.round((n.velocity || 0.8) * 115)));
      events.push({ tick: startTick, bytes: [0x90, n.midi, vel] });
      events.push({ tick: endTick, bytes: [0x80, n.midi, 0] });
    }
    events.sort((a, b) => a.tick - b.tick);

    const trackBytes = [];
    function pushVar(v) {
      const buf = [v & 0x7f];
      v >>= 7;
      while (v > 0) {
        buf.unshift((v & 0x7f) | 0x80);
        v >>= 7;
      }
      trackBytes.push(...buf);
    }

    // Tempo meta event
    trackBytes.push(0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20);

    let lastTick = 0;
    for (const ev of events) {
      pushVar(ev.tick - lastTick);
      trackBytes.push(...ev.bytes);
      lastTick = ev.tick;
    }
    // End of track
    trackBytes.push(0x00, 0xff, 0x2f, 0x00);

    const header = [
      0x4d, 0x54, 0x68, 0x64,
      0x00, 0x00, 0x00, 0x06,
      0x00, 0x00,
      0x00, 0x01,
      (tpq >> 8) & 0xff, tpq & 0xff,
      0x4d, 0x54, 0x72, 0x6b,
      (trackBytes.length >> 24) & 0xff,
      (trackBytes.length >> 16) & 0xff,
      (trackBytes.length >> 8) & 0xff,
      trackBytes.length & 0xff,
    ];
    return new Blob([new Uint8Array([...header, ...trackBytes])], { type: 'audio/midi' });
  }

  /**
   * Generate a clean demo melody AudioBuffer + a built-in synth-bell replacement sample.
   */
  function createDemoAudio(ctx) {
    const sr = ctx.sampleRate;
    // Ode to Joy motif (E4 E4 F4 G4 G4 F4 E4 D4 C4 C4 D4 E4 E4 D4 D4)
    const seq = [
      [64, 0.38], [64, 0.38], [65, 0.38], [67, 0.38],
      [67, 0.38], [65, 0.38], [64, 0.38], [62, 0.38],
      [60, 0.38], [60, 0.38], [62, 0.38], [64, 0.38],
      [64, 0.56], [62, 0.20], [62, 0.76],
      [64, 0.38], [64, 0.38], [65, 0.38], [67, 0.38],
      [67, 0.38], [65, 0.38], [64, 0.38], [62, 0.38],
      [60, 0.38], [60, 0.38], [62, 0.38], [64, 0.38],
      [62, 0.56], [60, 0.20], [60, 0.78],
    ];
    const totalSec = seq.reduce((a, x) => a + x[1] + 0.04, 0) + 0.3;
    const buf = ctx.createBuffer(1, Math.ceil(totalSec * sr), sr);
    const data = buf.getChannelData(0);

    let t = 0.12;
    for (const [midi, dur] of seq) {
      const freq = midiToFreq(midi);
      const start = Math.floor(t * sr);
      const len = Math.floor(dur * sr);
      for (let i = 0; i < len && start + i < data.length; i++) {
        const sec = i / sr;
        const env = Math.min(1, sec / 0.015) * Math.exp(-sec * 2.2) * Math.min(1, (dur - sec) / 0.02);
        data[start + i] += env * 0.55 * (
          Math.sin(2 * Math.PI * freq * sec) +
          0.25 * Math.sin(4 * Math.PI * freq * sec)
        );
      }
      t += dur + 0.04;
    }
    return buf;
  }

  /**
   * Real-time Web Audio Player
   */
  class MusicPlayer {
    constructor(audioCtx) {
      this.ctx = audioCtx;
      this.isPlaying = false;
      this.startContextTime = 0;
      this.offsetTime = 0;
      this.duration = 0;
      this.activeNodes = [];
      this.onEnded = null;
      this._endTimer = null;
    }

    stopNodes() {
      for (const node of this.activeNodes) {
        try { node.stop(); } catch (_) {}
        try { node.disconnect(); } catch (_) {}
      }
      this.activeNodes = [];
      if (this._endTimer) {
        clearTimeout(this._endTimer);
        this._endTimer = null;
      }
    }

    getCurrentTime() {
      if (!this.isPlaying) return this.offsetTime;
      const elapsed = this.ctx.currentTime - this.startContextTime;
      return Math.min(this.duration, this.offsetTime + elapsed);
    }

    play({ mode, originalBuffer, notes, duration, getRuleForNote, sampleMap, synthWave, fromTime }) {
      this.stopNodes();
      if (this.ctx.state === 'suspended') this.ctx.resume();

      this.duration = duration;
      this.offsetTime = Math.max(0, Math.min(duration, fromTime ?? this.offsetTime));
      if (this.offsetTime >= duration - 0.05) this.offsetTime = 0;

      const now = this.ctx.currentTime + 0.03;
      this.startContextTime = now;
      this.isPlaying = true;

      if (mode === 'original' && originalBuffer) {
        const src = this.ctx.createBufferSource();
        src.buffer = originalBuffer;
        src.connect(this.ctx.destination);
        src.start(now, this.offsetTime);
        this.activeNodes.push(src);
      } else {
        for (const note of notes) {
          if (note.start + note.duration <= this.offsetTime) continue;
          const relStart = Math.max(0, note.start - this.offsetTime);
          const rule = mode === 'replaced' ? getRuleForNote(note) : null;
          const node = scheduleNoteEvent(
            this.ctx,
            this.ctx.destination,
            note,
            rule,
            sampleMap,
            now + relStart,
            synthWave
          );
          if (node) this.activeNodes.push(node);
        }
      }

      const remainingMs = Math.max(50, (this.duration - this.offsetTime) * 1000 + 80);
      this._endTimer = setTimeout(() => {
        this.stop();
        if (this.onEnded) this.onEnded();
      }, remainingMs);
    }

    pause() {
      if (!this.isPlaying) return;
      this.offsetTime = this.getCurrentTime();
      this.isPlaying = false;
      this.stopNodes();
    }

    stop() {
      this.isPlaying = false;
      this.offsetTime = 0;
      this.stopNodes();
    }

    seek(timeSec) {
      this.offsetTime = Math.max(0, Math.min(this.duration, timeSec));
    }

    auditionNote(note, rule, sampleMap, synthWave) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      scheduleNoteEvent(this.ctx, this.ctx.destination, note, rule, sampleMap, this.ctx.currentTime + 0.01, synthWave);
    }

    previewSample(sample) {
      if (this.ctx.state === 'suspended') this.ctx.resume();
      const src = this.ctx.createBufferSource();
      src.buffer = sample.buffer;
      src.connect(this.ctx.destination);
      src.start(this.ctx.currentTime + 0.01, sample.trimStart || 0);
    }
  }

  global.MusicEngine = {
    midiToNoteName,
    midiToFreq,
    freqToMidi,
    extractMonophonicNotes,
    analyzeSample,
    parseMidiFile,
    renderToWavBlob,
    exportMidiBlob,
    createDemoAudio,
    MusicPlayer,
  };
})(window);
