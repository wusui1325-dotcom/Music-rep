/* Music-rep Audio Engine
 * Pure client-side Web Audio monophonic melody extraction:
 * 4096-pt FFT + Fundamental-Gated Harmonic Salience + Krumhansl Key Profile + Viterbi DP Path
 * + Sample base-pitch detection, lookahead playback, WAV & MIDI export.
 */
(function (global) {
  'use strict';

  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  // Krumhansl-Schmuckler key profiles (Major & Minor)
  const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const MAJOR_SCALE = new Set([0, 2, 4, 5, 7, 9, 11]);
  const MINOR_SCALE = new Set([0, 2, 3, 5, 7, 8, 10]);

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
   * Downmix AudioBuffer to center-weighted mono (enhances center-panned lead melody/vocals)
   * and resample to targetSR.
   */
  function toMonoResampled(audioBuffer, targetSR = 22050) {
    const srcSR = audioBuffer.sampleRate;
    const numCh = audioBuffer.numberOfChannels;
    const srcLen = audioBuffer.length;
    const mono = new Float32Array(srcLen);

    if (numCh >= 2) {
      const L = audioBuffer.getChannelData(0);
      const R = audioBuffer.getChannelData(1);
      for (let i = 0; i < srcLen; i++) {
        mono[i] = (L[i] + R[i]) * 0.5;
      }
    } else {
      mono.set(audioBuffer.getChannelData(0));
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
   * In-place Radix-2 Cooley-Tukey FFT (N must be power of 2).
   */
  function createFFT(N) {
    const bitRev = new Uint32Array(N);
    const bits = Math.round(Math.log2(N));
    for (let i = 0; i < N; i++) {
      let x = i;
      let r = 0;
      for (let b = 0; b < bits; b++) {
        r = (r << 1) | (x & 1);
        x >>= 1;
      }
      bitRev[i] = r;
    }
    const cosTable = new Float32Array(N / 2);
    const sinTable = new Float32Array(N / 2);
    for (let i = 0; i < N / 2; i++) {
      const angle = (-2 * Math.PI * i) / N;
      cosTable[i] = Math.cos(angle);
      sinTable[i] = Math.sin(angle);
    }
    const hann = new Float32Array(N);
    for (let i = 0; i < N; i++) {
      hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (N - 1)));
    }

    const re = new Float32Array(N);
    const im = new Float32Array(N);
    const mag = new Float32Array(N / 2);

    return function computeMagnitude(samples, offset) {
      for (let i = 0; i < N; i++) {
        const rev = bitRev[i];
        re[rev] = (samples[offset + i] || 0) * hann[i];
        im[rev] = 0;
      }
      for (let size = 2; size <= N; size <<= 1) {
        const half = size >> 1;
        const step = N / size;
        for (let i = 0; i < N; i += size) {
          for (let j = 0; j < half; j++) {
            const k = j * step;
            const c = cosTable[k];
            const s = sinTable[k];
            const uRe = re[i + j];
            const uIm = im[i + j];
            const vRe = re[i + j + half] * c - im[i + j + half] * s;
            const vIm = re[i + j + half] * s + im[i + j + half] * c;
            re[i + j] = uRe + vRe;
            im[i + j] = uIm + vIm;
            re[i + j + half] = uRe - vRe;
            im[i + j + half] = uIm - vIm;
          }
        }
      }
      for (let i = 0; i < N / 2; i++) {
        mag[i] = Math.hypot(re[i], im[i]);
      }
      return mag;
    };
  }

  /**
   * Estimate global musical key (root 0..11 + major/minor scale set) from 12-bin chroma histogram.
   */
  function estimateMusicalScale(chroma) {
    let bestCorr = -Infinity;
    let bestRoot = 0;
    let bestIsMajor = true;

    const meanC = chroma.reduce((a, b) => a + b, 0) / 12;
    for (let root = 0; root < 12; root++) {
      for (let mode = 0; mode < 2; mode++) {
        const prof = mode === 0 ? MAJOR_PROFILE : MINOR_PROFILE;
        const meanP = prof.reduce((a, b) => a + b, 0) / 12;
        let num = 0;
        let denC = 0;
        let denP = 0;
        for (let i = 0; i < 12; i++) {
          const dc = chroma[(root + i) % 12] - meanC;
          const dp = prof[i] - meanP;
          num += dc * dp;
          denC += dc * dc;
          denP += dp * dp;
        }
        const corr = num / (Math.sqrt(denC * denP) + 1e-9);
        if (corr > bestCorr) {
          bestCorr = corr;
          bestRoot = root;
          bestIsMajor = mode === 0;
        }
      }
    }

    const baseSet = bestIsMajor ? MAJOR_SCALE : MINOR_SCALE;
    const inScale = new Set();
    for (const step of baseSet) inScale.add((bestRoot + step) % 12);
    return { root: bestRoot, isMajor: bestIsMajor, inScale };
  }

  /**
   * YIN fundamental frequency estimator (for clean single-sample base pitch detection).
   */
  function detectPitchYIN(buffer, sampleRate, yinThreshold = 0.22, minFreq = 75, maxFreq = 1800) {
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

    const cmnd = new Float32Array(maxLag + 1);
    cmnd[0] = 1;
    let runningSum = 0;
    for (let tau = 1; tau <= maxLag; tau++) {
      runningSum += diff[tau];
      cmnd[tau] = runningSum > 0 ? (diff[tau] * tau) / runningSum : 1;
    }

    let tauEstimate = -1;
    for (let tau = minLag; tau <= maxLag; tau++) {
      if (cmnd[tau] < yinThreshold) {
        while (tau + 1 <= maxLag && cmnd[tau + 1] < cmnd[tau]) tau++;
        tauEstimate = tau;
        break;
      }
    }
    if (tauEstimate === -1) return null;

    let betterTau = tauEstimate;
    if (tauEstimate > minLag && tauEstimate < maxLag) {
      const s0 = cmnd[tauEstimate - 1];
      const s1 = cmnd[tauEstimate];
      const s2 = cmnd[tauEstimate + 1];
      const denom = 2 * (2 * s1 - s2 - s0);
      if (Math.abs(denom) > 1e-9) betterTau = tauEstimate + (s2 - s0) / denom;
    }
    return { freq: sampleRate / betterTau, confidence: Math.max(0, Math.min(1, 1 - cmnd[tauEstimate])) };
  }

  function medianOf(arr) {
    const sorted = arr.slice().sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
  }

  /**
   * Extract clean, musically coherent monophonic melody notes from any song.
   * Pipeline:
   * 1. 4096-pt FFT @ 22050 Hz (5.38 Hz/bin — resolves every semitone cleanly)
   * 2. Local spectral peak enhancement (suppresses drums / broadband noise)
   * 3. Fundamental-gated harmonic salience over melody register (E3=52 .. C6=84)
   *    — eliminates sub-harmonic octave-down errors!
   * 4. Global Krumhansl key estimation -> boosts in-key diatonic notes
   * 5. Viterbi Dynamic Programming -> smooth, connected melody path with zero random jumping
   * 6. Rhythmic segmentation with minNoteMs filter
   */
  async function extractMonophonicNotes(audioBuffer, options = {}, onProgress) {
    const minNoteMs = options.minNoteMs ?? 100;
    const thresholdLevel = options.threshold ?? 5; // 1 (most sensitive) to 10 (strictest)

    const { samples, sampleRate } = toMonoResampled(audioBuffer, 22050);
    const frameSize = 4096;
    const hopSize = 512; // ~23.2 ms per frame (captures fast melody runs cleanly)
    const totalFrames = Math.max(0, Math.floor((samples.length - frameSize) / hopSize));
    if (totalFrames === 0) return [];

    const computeMag = createFFT(frameSize);
    const halfBins = frameSize / 2;
    const binHz = sampleRate / frameSize; // ~5.383 Hz

    // Melody register: E3 (52) to C6 (84) -> 33 pitch states (+ state 0 = silence)
    const MIN_MIDI = 52;
    const MAX_MIDI = 84;
    const P = MAX_MIDI - MIN_MIDI + 1; // 33
    const S = P + 1; // 34 states: 0 = unvoiced/silence, 1..P = MIDI (MIN_MIDI + s - 1)

    const candBins = [];
    const candRegWeight = new Float32Array(P);
    const harmonicWeights = [1.0, 0.58, 0.34, 0.20];

    for (let idx = 0; idx < P; idx++) {
      const midi = MIN_MIDI + idx;
      const f0 = midiToFreq(midi);
      // Favor vocal/lead melody center (~F4 = 65 .. C5 = 72)
      const dist = (midi - 70) / 11;
      candRegWeight[idx] = 0.45 + 0.55 * Math.exp(-0.5 * dist * dist);

      const hBins = [];
      for (let h = 1; h <= harmonicWeights.length; h++) {
        const b = Math.round((f0 * h) / binHz);
        if (b >= 3 && b < halfBins - 3) {
          hBins.push({ b, w: harmonicWeights[h - 1] });
        }
      }
      candBins.push(hBins);
    }

    // Pass 1: Compute per-frame fundamental-gated harmonic salience & chroma histogram
    const salience = new Float32Array(totalFrames * P);
    const frameEnergy = new Float32Array(totalFrames);
    const framePeakSal = new Float32Array(totalFrames);
    const chroma = new Float64Array(12);
    const localPeak = new Float32Array(halfBins);

    const maxBin = Math.min(halfBins - 4, Math.ceil(4600 / binHz));
    const minBin = Math.max(4, Math.floor(150 / binHz));
    const chunkFrames = 80;

    for (let f = 0; f < totalFrames; f++) {
      const mag = computeMag(samples, f * hopSize);

      // Compute melody-band spectral energy & local peak prominence
      let bandSum = 0;
      for (let b = minBin; b <= maxBin; b++) {
        bandSum += mag[b];
        const bg = (mag[b - 4] + mag[b - 3] + mag[b + 3] + mag[b + 4]) * 0.25;
        localPeak[b] = Math.max(0, mag[b] - bg * 0.9);
      }
      const bandMean = bandSum / (maxBin - minBin + 1) + 1e-6;
      frameEnergy[f] = bandMean;

      let maxS = 0;
      const baseOff = f * P;
      for (let idx = 0; idx < P; idx++) {
        const hBins = candBins[idx];
        const f0Bin = hBins[0].b;
        const f0Peak = Math.max(localPeak[f0Bin - 1], localPeak[f0Bin], localPeak[f0Bin + 1]);
        if (f0Peak <= 0) continue;

        let hSum = 0;
        for (let j = 0; j < hBins.length; j++) {
          const { b, w } = hBins[j];
          const v = Math.max(localPeak[b - 1], localPeak[b], localPeak[b + 1]);
          hSum += v * w;
        }
        // Fundamental-gated score: prevents sub-harmonics (1 octave too low) from winning
        const score = Math.pow(f0Peak, 0.65) * Math.pow(hSum, 0.35) * candRegWeight[idx];
        salience[baseOff + idx] = score;
        if (score > maxS) maxS = score;
      }

      framePeakSal[f] = maxS;
      if (maxS > 0) {
        for (let idx = 0; idx < P; idx++) {
          const sc = salience[baseOff + idx];
          if (sc > maxS * 0.55) {
            chroma[(MIN_MIDI + idx) % 12] += sc / maxS;
          }
        }
      }

      if (f % chunkFrames === 0) {
        if (onProgress) onProgress((f / totalFrames) * 0.72);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    // Pass 2: Global musical key estimation & adaptive energy gate
    const { inScale } = estimateMusicalScale(chroma);

    const sortedE = Array.from(frameEnergy).sort((a, b) => a - b);
    const p15E = sortedE[Math.floor(totalFrames * 0.15)] || 0;
    const p85E = sortedE[Math.floor(totalFrames * 0.85)] || 1;
    const energyGate = Math.max(p15E * 1.15, p85E * (0.06 + thresholdLevel * 0.025));

    const sortedSal = Array.from(framePeakSal).sort((a, b) => a - b);
    const p80Sal = sortedSal[Math.floor(totalFrames * 0.80)] || 1;
    // Silence baseline score in Viterbi (higher threshold -> more silence, fewer noisy notes)
    const silenceBias = 0.24 + thresholdLevel * 0.042;

    // Pass 3: Viterbi Dynamic Programming for globally smooth, musical melody path
    const backptr = new Uint8Array(totalFrames * S);
    let dpPrev = new Float32Array(S);
    let dpCurr = new Float32Array(S);

    // Precompute transition penalty matrix trans[prevState * S + currState]
    const trans = new Float32Array(S * S);
    for (let a = 0; a < S; a++) {
      for (let b = 0; b < S; b++) {
        if (a === b) {
          trans[a * S + b] = 0; // Staying on same note or silence is free
        } else if (a === 0 || b === 0) {
          trans[a * S + b] = -0.32; // Moderate cost to start/stop voicing
        } else {
          const diff = Math.abs(a - b);
          if (diff <= 2) trans[a * S + b] = -0.10;      // Stepwise melody (1-2 semitones)
          else if (diff <= 5) trans[a * S + b] = -0.16; // Third/Fourth interval
          else if (diff <= 7) trans[a * S + b] = -0.22; // Fifth
          else if (diff <= 12) trans[a * S + b] = -0.38;// Octave leap
          else trans[a * S + b] = -0.85 - (diff - 12) * 0.06; // Heavy penalty for chaotic jumps
        }
      }
    }

    for (let f = 0; f < totalFrames; f++) {
      const baseOff = f * P;
      const maxS = framePeakSal[f];
      const voicedAllowed = frameEnergy[f] >= energyGate && maxS >= p80Sal * (0.10 + thresholdLevel * 0.018);

      // Compute emission scores for this frame
      const emit = new Float32Array(S);
      emit[0] = voicedAllowed ? silenceBias : 1.5;

      if (voicedAllowed && maxS > 0) {
        for (let idx = 0; idx < P; idx++) {
          const raw = salience[baseOff + idx] / maxS; // 0..1
          const midi = MIN_MIDI + idx;
          const scaleMult = inScale.has(midi % 12) ? 1.18 : 0.78;
          emit[idx + 1] = raw * scaleMult;
        }
      } else {
        for (let s = 1; s < S; s++) emit[s] = -1.0;
      }

      const bpOff = f * S;
      if (f === 0) {
        for (let s = 0; s < S; s++) {
          dpCurr[s] = emit[s];
          backptr[bpOff + s] = 0;
        }
      } else {
        for (let curr = 0; curr < S; curr++) {
          let bestVal = -1e18;
          let bestPrev = 0;
          const eVal = emit[curr];
          for (let prev = 0; prev < S; prev++) {
            const v = dpPrev[prev] + trans[prev * S + curr] + eVal;
            if (v > bestVal) {
              bestVal = v;
              bestPrev = prev;
            }
          }
          dpCurr[curr] = bestVal;
          backptr[bpOff + curr] = bestPrev;
        }
      }

      const tmp = dpPrev;
      dpPrev = dpCurr;
      dpCurr = tmp;

      if (f % 200 === 0) {
        if (onProgress) onProgress(0.72 + (f / totalFrames) * 0.24);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    // Backtrack best path
    const path = new Int16Array(totalFrames);
    let bestLast = 0;
    let bestLastVal = -1e18;
    for (let s = 0; s < S; s++) {
      if (dpPrev[s] > bestLastVal) {
        bestLastVal = dpPrev[s];
        bestLast = s;
      }
    }
    let cur = bestLast;
    for (let f = totalFrames - 1; f >= 0; f--) {
      path[f] = cur === 0 ? 0 : MIN_MIDI + cur - 1;
      cur = backptr[f * S + cur];
    }

    // Pass 4: Segment Viterbi path into clean monophonic notes
    const hopSec = hopSize / sampleRate;
    const minSec = Math.max(0.05, minNoteMs / 1000);
    const rawNotes = [];

    let activeMidi = 0;
    let activeStart = 0;
    let velSum = 0;
    let velCount = 0;
    let localMinSal = Infinity;

    for (let f = 0; f <= totalFrames; f++) {
      const m = f < totalFrames ? path[f] : 0;
      const tSec = f * hopSec;

      // Detect clear vocal/melody re-articulation on same pitch (dip then strong rise in salience)
      let isRetrigger = false;
      if (f < totalFrames && m > 0 && m === activeMidi) {
        const sVal = salience[f * P + (m - MIN_MIDI)];
        if (sVal < localMinSal) localMinSal = sVal;
        if (tSec - activeStart >= Math.max(0.18, minSec * 1.4) && localMinSal > 0 && sVal > localMinSal * 2.1 && sVal > p80Sal * 0.4) {
          isRetrigger = true;
        }
      }

      if (m !== activeMidi || isRetrigger) {
        if (activeMidi > 0) {
          rawNotes.push({
            midi: activeMidi,
            start: activeStart,
            duration: tSec - activeStart,
            velocity: velCount > 0 ? Math.min(1, Math.max(0.35, velSum / velCount)) : 0.75,
          });
        }
        activeMidi = m;
        activeStart = tSec;
        const curSal = (f < totalFrames && m > 0) ? salience[f * P + (m - MIN_MIDI)] : 0;
        localMinSal = curSal > 0 ? curSal : Infinity;
        velSum = (f < totalFrames && m > 0) ? frameEnergy[f] / (p85E || 1) : 0;
        velCount = m > 0 ? 1 : 0;
      } else if (m > 0) {
        velSum += frameEnergy[f] / (p85E || 1);
        velCount++;
      }
    }

    const notes = rawNotes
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
   * Analyze a replacement audio sample (leading silence trim + base MIDI pitch).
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

    const { samples, sampleRate } = toMonoResampled(audioBuffer, 22050);
    const frameSize = Math.min(2048, samples.length);
    let baseMidi = 60;
    let detected = false;

    if (frameSize >= 512) {
      const estimates = [];
      const startSample = Math.floor(trimStart * sampleRate);
      const maxSearch = Math.min(samples.length - frameSize, startSample + sampleRate * 1.5);
      for (let pos = startSample; pos <= maxSearch; pos += 512) {
        const res = detectPitchYIN(samples.subarray(pos, pos + frameSize), sampleRate, 0.22, 70, 1800);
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
    let tempo = 500000;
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
        notes.push({ midi: ev.midi, start: st.start, duration: Math.max(0.05, tSec - st.start), velocity: st.vel });
      }
    }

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

    // Musical soft-envelope monophonic synth
    const osc = ctx.createOscillator();
    osc.type = synthWave || 'triangle';
    osc.frequency.setValueAtTime(note.freq, startTime);

    const filter = ctx.createBiquadFilter();
    filter.type = 'lowpass';
    filter.frequency.setValueAtTime(Math.min(4200, note.freq * 4.5), startTime);

    const gain = ctx.createGain();
    const vol = Math.min(0.42, (note.velocity || 0.78) * 0.38);
    const dur = Math.max(0.05, note.duration);
    gain.gain.setValueAtTime(0.0001, startTime);
    gain.gain.linearRampToValueAtTime(vol, startTime + 0.014);
    gain.gain.exponentialRampToValueAtTime(Math.max(0.001, vol * 0.65), startTime + Math.min(dur, 0.22));
    gain.gain.setValueAtTime(Math.max(0.001, vol * 0.6), startTime + Math.max(0.02, dur - 0.03));
    gain.gain.exponentialRampToValueAtTime(0.0001, startTime + dur + 0.02);

    osc.connect(filter);
    filter.connect(gain);
    gain.connect(dest);

    osc.start(startTime);
    osc.stop(startTime + dur + 0.025);
    return osc;
  }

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
        const s = Math.max(-1, Math.min(1, channels[ch][i]));
        view.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7fff, true);
        pos += 2;
      }
    }
    return new Blob([arrayBuffer], { type: 'audio/wav' });
  }

  function exportMidiBlob(notes) {
    const tpq = 480;
    const tempo = 500000;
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

    trackBytes.push(0x00, 0xff, 0x51, 0x03, 0x07, 0xa1, 0x20);
    let lastTick = 0;
    for (const ev of events) {
      pushVar(ev.tick - lastTick);
      trackBytes.push(...ev.bytes);
      lastTick = ev.tick;
    }
    trackBytes.push(0x00, 0xff, 0x2f, 0x00);

    const header = [
      0x4d, 0x54, 0x68, 0x64, 0x00, 0x00, 0x00, 0x06,
      0x00, 0x00, 0x00, 0x01, (tpq >> 8) & 0xff, tpq & 0xff,
      0x4d, 0x54, 0x72, 0x6b,
      (trackBytes.length >> 24) & 0xff,
      (trackBytes.length >> 16) & 0xff,
      (trackBytes.length >> 8) & 0xff,
      trackBytes.length & 0xff,
    ];
    return new Blob([new Uint8Array([...header, ...trackBytes])], { type: 'audio/midi' });
  }

  function createDemoAudio(ctx) {
    const sr = ctx.sampleRate;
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
      this._schedTimer = null;
      this._nextNoteIdx = 0;
      this._playParams = null;
    }

    stopNodes() {
      if (this._schedTimer) {
        clearInterval(this._schedTimer);
        this._schedTimer = null;
      }
      if (this._endTimer) {
        clearTimeout(this._endTimer);
        this._endTimer = null;
      }
      for (const node of this.activeNodes) {
        try { node.stop(); } catch (_) {}
        try { node.disconnect(); } catch (_) {}
      }
      this.activeNodes = [];
    }

    getCurrentTime() {
      if (!this.isPlaying) return this.offsetTime;
      const elapsed = this.ctx.currentTime - this.startContextTime;
      return Math.max(0, Math.min(this.duration, this.offsetTime + elapsed));
    }

    _scheduleChunk() {
      if (!this.isPlaying || !this._playParams) return;
      const { mode, notes, getRuleForNote, sampleMap, synthWave } = this._playParams;
      const now = this.ctx.currentTime;
      const horizonSongTime = this.offsetTime + (now - this.startContextTime) + 0.65;

      while (this._nextNoteIdx < notes.length) {
        const note = notes[this._nextNoteIdx];
        if (note.start > horizonSongTime) break;
        this._nextNoteIdx++;
        if (note.start + note.duration <= this.offsetTime) continue;

        const relStart = note.start - this.offsetTime;
        const when = Math.max(now + 0.005, this.startContextTime + relStart);
        const rule = mode === 'replaced' ? getRuleForNote(note) : null;
        const node = scheduleNoteEvent(
          this.ctx,
          this.ctx.destination,
          note,
          rule,
          sampleMap,
          when,
          synthWave
        );
        if (node) {
          this.activeNodes.push(node);
          node.onended = () => {
            const idx = this.activeNodes.indexOf(node);
            if (idx !== -1) this.activeNodes.splice(idx, 1);
          };
        }
      }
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
      this._playParams = { mode, originalBuffer, notes, duration, getRuleForNote, sampleMap, synthWave };

      if (mode === 'original' && originalBuffer) {
        const src = this.ctx.createBufferSource();
        src.buffer = originalBuffer;
        src.connect(this.ctx.destination);
        src.start(now, this.offsetTime);
        this.activeNodes.push(src);
      } else {
        this._nextNoteIdx = 0;
        while (this._nextNoteIdx < notes.length && notes[this._nextNoteIdx].start + notes[this._nextNoteIdx].duration <= this.offsetTime) {
          this._nextNoteIdx++;
        }
        this._scheduleChunk();
        this._schedTimer = setInterval(() => this._scheduleChunk(), 120);
      }

      const remainingMs = Math.max(50, (this.duration - this.offsetTime) * 1000 + 120);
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
