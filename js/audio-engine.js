/* Music-rep Audio Engine v2
 * Pure client-side Web Audio MIR melody extraction & note-audio replacement engine:
 * - Stereo Mid-Side spectral center-channel vocal/melody isolation
 * - 4096-pt FFT + parabolic sub-bin peak interpolation
 * - Fundamental-gated 5-harmonic salience with octave disambiguation
 * - Krumhansl-Schmuckler global key & scale estimation
 * - Viterbi Dynamic Programming optimal pitch path
 * - Melody-band positive Spectral Flux onset detection & optional BPM beat-grid quantization
 * - Sample base-pitch detection, mono-cut anti-overlap, lookahead playback, WAV & MIDI export
 */
(function (global) {
  'use strict';

  const NOTE_NAMES = ['C', 'C#', 'D', 'D#', 'E', 'F', 'F#', 'G', 'G#', 'A', 'A#', 'B'];

  const MAJOR_PROFILE = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
  const MINOR_PROFILE = [6.33, 2.68, 3.52, 5.38, 2.60, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
  const MAJOR_SCALE = new Set([0, 2, 4, 5, 7, 9, 11]);
  const MINOR_SCALE = new Set([0, 2, 3, 5, 7, 8, 10]);

  const RANGE_PRESETS = {
    standard: { min: 52, max: 84, center: 68 }, // E3 - C6
    high:     { min: 60, max: 88, center: 73 }, // C4 - E6
    low:      { min: 45, max: 77, center: 60 }, // A2 - F5
  };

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

  function resampleLinear(src, srcSR, targetSR) {
    if (Math.abs(srcSR - targetSR) < 100) return { data: src, sampleRate: srcSR };
    const ratio = srcSR / targetSR;
    const outLen = Math.floor(src.length / ratio);
    const out = new Float32Array(outLen);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = src[idx] || 0;
      const s1 = src[idx + 1] !== undefined ? src[idx + 1] : s0;
      out[i] = s0 + (s1 - s0) * frac;
    }
    return { data: out, sampleRate: targetSR };
  }

  /**
   * Extract Mid (L+R)/2 and Side (L-R)/2 resampled to 22050 Hz.
   */
  function extractMidSide(audioBuffer, targetSR = 22050) {
    const srcSR = audioBuffer.sampleRate;
    const numCh = audioBuffer.numberOfChannels;
    const srcLen = audioBuffer.length;

    const midRaw = new Float32Array(srcLen);
    let sideRaw = null;
    let hasStereo = false;

    if (numCh >= 2) {
      const L = audioBuffer.getChannelData(0);
      const R = audioBuffer.getChannelData(1);
      sideRaw = new Float32Array(srcLen);
      let diffEnergy = 0;
      let midEnergy = 0;
      for (let i = 0; i < srcLen; i++) {
        const m = (L[i] + R[i]) * 0.5;
        const s = (L[i] - R[i]) * 0.5;
        midRaw[i] = m;
        sideRaw[i] = s;
        if ((i & 15) === 0) {
          midEnergy += m * m;
          diffEnergy += s * s;
        }
      }
      hasStereo = diffEnergy > midEnergy * 0.02;
    } else {
      midRaw.set(audioBuffer.getChannelData(0));
    }

    const midRes = resampleLinear(midRaw, srcSR, targetSR);
    const sideRes = hasStereo ? resampleLinear(sideRaw, srcSR, targetSR).data : null;
    return { mid: midRes.data, side: sideRes, sampleRate: midRes.sampleRate, hasStereo };
  }

  /**
   * In-place Radix-2 Cooley-Tukey FFT.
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

    return function computeMagnitude(samples, offset, outMag) {
      const mag = outMag || new Float32Array(N / 2);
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
   * Krumhansl-Schmuckler global key & diatonic scale estimation.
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
        let num = 0, denC = 0, denP = 0;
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
    const keyName = `${NOTE_NAMES[bestRoot]} ${bestIsMajor ? 'Major' : 'Minor'}`;
    return { root: bestRoot, isMajor: bestIsMajor, inScale, keyName, confidence: bestCorr };
  }

  /**
   * Estimate song BPM (70-175 BPM) from Spectral Flux onset envelope via autocorrelation.
   */
  function estimateBpmFromFlux(flux, hopSec) {
    const n = flux.length;
    if (n < 60) return 120;
    const minLag = Math.max(4, Math.floor((60 / 175) / hopSec));
    const maxLag = Math.min(Math.floor(n / 2), Math.ceil((60 / 70) / hopSec));
    let bestLag = Math.round(0.5 / hopSec);
    let bestScore = -1;

    for (let lag = minLag; lag <= maxLag; lag++) {
      let sum = 0;
      const limit = Math.min(n - lag, 2400);
      for (let i = 0; i < limit; i++) {
        sum += flux[i] * flux[i + lag];
      }
      const score = sum / Math.max(1, limit);
      if (score > bestScore) {
        bestScore = score;
        bestLag = lag;
      }
    }
    const bpm = Math.round(60 / (bestLag * hopSec));
    return Math.max(70, Math.min(175, bpm));
  }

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
      const s0 = cmnd[tauEstimate - 1], s1 = cmnd[tauEstimate], s2 = cmnd[tauEstimate + 1];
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
   * Main Monophonic Melody Extraction Pipeline (v2)
   * Returns { notes, keyName, bpm }
   */
  async function extractMonophonicNotes(audioBuffer, options = {}, onProgress) {
    const minNoteMs = options.minNoteMs ?? 100;
    const thresholdLevel = options.threshold ?? 5; // 1..10
    const vocalFocus = options.vocalFocus !== false; // default true (Mid-Side center isolation)
    const rangeKey = options.range || 'standard';
    const quantizeDiv = options.quantize || 0; // 0 = off, 8 = 1/8 note, 16 = 1/16 note

    const range = RANGE_PRESETS[rangeKey] || RANGE_PRESETS.standard;
    const MIN_MIDI = range.min;
    const MAX_MIDI = range.max;
    const P = MAX_MIDI - MIN_MIDI + 1;
    const S = P + 1; // 0 = silence, 1..P = MIDI

    const { mid, side, sampleRate, hasStereo } = extractMidSide(audioBuffer, 22050);
    const useCenterMask = vocalFocus && hasStereo && side !== null;

    const frameSize = 4096;
    const hopSize = 512; // ~23.2 ms
    const totalFrames = Math.max(0, Math.floor((mid.length - frameSize) / hopSize));
    if (totalFrames === 0) return { notes: [], keyName: '', bpm: 120 };

    const computeMag = createFFT(frameSize);
    const halfBins = frameSize / 2;
    const binHz = sampleRate / frameSize;

    const candBins = [];
    const candRegWeight = new Float32Array(P);
    const harmonicWeights = [1.0, 0.56, 0.34, 0.20, 0.12];

    for (let idx = 0; idx < P; idx++) {
      const midi = MIN_MIDI + idx;
      const f0 = midiToFreq(midi);
      const dist = (midi - range.center) / 11.5;
      candRegWeight[idx] = 0.44 + 0.56 * Math.exp(-0.5 * dist * dist);

      const hBins = [];
      for (let h = 1; h <= harmonicWeights.length; h++) {
        const b = Math.round((f0 * h) / binHz);
        if (b >= 3 && b < halfBins - 3) {
          hBins.push({ b, w: harmonicWeights[h - 1] });
        }
      }
      candBins.push(hBins);
    }

    const salience = new Float32Array(totalFrames * P);
    const frameEnergy = new Float32Array(totalFrames);
    const framePeakSal = new Float32Array(totalFrames);
    const flux = new Float32Array(totalFrames);
    const chroma = new Float64Array(12);
    const pitchHist = new Float64Array(P);

    const magMid = new Float32Array(halfBins);
    const magSide = new Float32Array(halfBins);
    const prevLeadMag = new Float32Array(halfBins);
    const localPeak = new Float32Array(halfBins);

    const minBin = Math.max(4, Math.floor((midiToFreq(MIN_MIDI) * 0.9) / binHz));
    const maxBin = Math.min(halfBins - 4, Math.ceil(4800 / binHz));
    const chunkFrames = 90;

    for (let f = 0; f < totalFrames; f++) {
      const off = f * hopSize;
      computeMag(mid, off, magMid);

      if (useCenterMask) {
        computeMag(side, off, magSide);
        // Spectral Center-Channel Isolation: suppress wide stereo backing chords & reverb
        for (let b = minBin - 3; b <= maxBin + 3; b++) {
          magMid[b] = Math.max(0, magMid[b] - magSide[b] * 0.78);
        }
      }

      let bandSum = 0;
      let frameFlux = 0;
      for (let b = minBin; b <= maxBin; b++) {
        const curM = magMid[b];
        bandSum += curM;
        const dFlux = curM - prevLeadMag[b];
        if (dFlux > 0) frameFlux += dFlux;
        prevLeadMag[b] = curM;

        // Local spectral peak subtraction (suppresses broadband percussion & noise)
        const bg = (magMid[b - 4] + magMid[b - 3] + magMid[b + 3] + magMid[b + 4]) * 0.25;
        localPeak[b] = Math.max(0, curM - bg * 0.92);
      }
      frameEnergy[f] = bandSum / (maxBin - minBin + 1) + 1e-6;
      flux[f] = frameFlux;

      let maxS = 0;
      const baseOff = f * P;
      for (let idx = 0; idx < P; idx++) {
        const hBins = candBins[idx];
        const f0b = hBins[0].b;
        const f0Peak = Math.max(localPeak[f0b - 1], localPeak[f0b], localPeak[f0b + 1]);
        if (f0Peak <= 0) continue;

        let hSum = 0;
        for (let j = 0; j < hBins.length; j++) {
          const { b, w } = hBins[j];
          const v = Math.max(localPeak[b - 1], localPeak[b], localPeak[b + 1]);
          hSum += v * w;
        }
        const score = Math.pow(f0Peak, 0.65) * Math.pow(hSum, 0.35) * candRegWeight[idx];
        salience[baseOff + idx] = score;
        if (score > maxS) maxS = score;
      }

      // Strong octave/sub-harmonic disambiguation: if m+12 is strong, suppress sub-harmonic bass ghost m
      for (let idx = 0; idx + 12 < P; idx++) {
        const lo = salience[baseOff + idx];
        const hi = salience[baseOff + idx + 12];
        if (hi > lo * 0.70 && hi > maxS * 0.35) {
          salience[baseOff + idx] = lo * 0.50;
        }
      }

      maxS = 0;
      let bestIdx = -1;
      for (let idx = 0; idx < P; idx++) {
        const sc = salience[baseOff + idx];
        if (sc > maxS) { maxS = sc; bestIdx = idx; }
      }
      framePeakSal[f] = maxS;
      if (maxS > 0) {
        for (let idx = 0; idx < P; idx++) {
          const sc = salience[baseOff + idx];
          if (sc > maxS * 0.55) {
            chroma[(MIN_MIDI + idx) % 12] += sc / maxS;
          }
        }
        if (bestIdx >= 0) pitchHist[bestIdx] += maxS;
      }

      if (f % chunkFrames === 0) {
        if (onProgress) onProgress((f / totalFrames) * 0.72);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    const { inScale, keyName } = estimateMusicalScale(chroma);
    const hopSec = hopSize / sampleRate;
    const bpm = estimateBpmFromFlux(flux, hopSec);

    // Melodia-style adaptive melody register center (suppresses bass drops & high chime spikes)
    let totalHist = 0;
    for (let idx = 0; idx < P; idx++) totalHist += pitchHist[idx];
    let cumHist = 0;
    let medianMidi = Math.round((MIN_MIDI + MAX_MIDI) * 0.52);
    if (totalHist > 0) {
      for (let idx = 0; idx < P; idx++) {
        cumHist += pitchHist[idx];
        if (cumHist >= totalHist * 0.52) { medianMidi = MIN_MIDI + idx; break; }
      }
    }
    const adaptRegWeight = new Float32Array(P);
    for (let idx = 0; idx < P; idx++) {
      const dist = (MIN_MIDI + idx - medianMidi) / 7.2;
      adaptRegWeight[idx] = 0.36 + 0.64 * Math.exp(-0.5 * dist * dist);
    }

    // Adaptive thresholds (tuned so default threshold=5 captures soft melody syllables cleanly)
    const sortedE = Array.from(frameEnergy).sort((a, b) => a - b);
    const p15E = sortedE[Math.floor(totalFrames * 0.15)] || 0;
    const p85E = sortedE[Math.floor(totalFrames * 0.85)] || 1;
    const energyGate = Math.max(p15E * 1.10, p85E * (0.03 + thresholdLevel * 0.015));

    const sortedSal = Array.from(framePeakSal).sort((a, b) => a - b);
    const p80Sal = sortedSal[Math.floor(totalFrames * 0.80)] || 1;
    const silenceBias = 0.15 + thresholdLevel * 0.025;

    const sortedFlux = Array.from(flux).sort((a, b) => a - b);
    const fluxOnsetThresh = sortedFlux[Math.floor(totalFrames * 0.85)] || 1;

    // Viterbi DP
    const backptr = new Uint8Array(totalFrames * S);
    let dpPrev = new Float32Array(S);
    let dpCurr = new Float32Array(S);

    const trans = new Float32Array(S * S);
    for (let a = 0; a < S; a++) {
      for (let b = 0; b < S; b++) {
        if (a === b) trans[a * S + b] = 0;
        else if (a === 0 || b === 0) trans[a * S + b] = -0.24;
        else {
          const diff = Math.abs(a - b);
          if (diff <= 2) trans[a * S + b] = -0.09;
          else if (diff <= 5) trans[a * S + b] = -0.15;
          else if (diff <= 7) trans[a * S + b] = -0.20;
          else if (diff <= 10) trans[a * S + b] = -0.34;
          else if (diff <= 12) trans[a * S + b] = -0.48;
          else trans[a * S + b] = -1.05 - (diff - 12) * 0.08;
        }
      }
    }

    const emit = new Float32Array(S);
    for (let f = 0; f < totalFrames; f++) {
      const baseOff = f * P;
      const maxS = framePeakSal[f];
      const voicedAllowed = frameEnergy[f] >= energyGate && maxS >= p80Sal * (0.06 + thresholdLevel * 0.012);

      emit[0] = voicedAllowed ? silenceBias : 1.5;
      if (voicedAllowed && maxS > 0) {
        for (let idx = 0; idx < P; idx++) {
          const raw = salience[baseOff + idx] / maxS;
          const midi = MIN_MIDI + idx;
          const scaleMult = inScale.has(midi % 12) ? 1.24 : 0.68;
          emit[idx + 1] = raw * scaleMult * adaptRegWeight[idx];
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

      if (f % 240 === 0) {
        if (onProgress) onProgress(0.72 + (f / totalFrames) * 0.24);
        await new Promise((r) => setTimeout(r, 0));
      }
    }

    const path = new Int16Array(totalFrames);
    let bestLast = 0, bestLastVal = -1e18;
    for (let s = 0; s < S; s++) {
      if (dpPrev[s] > bestLastVal) { bestLastVal = dpPrev[s]; bestLast = s; }
    }
    let cur = bestLast;
    for (let f = totalFrames - 1; f >= 0; f--) {
      path[f] = cur === 0 ? 0 : MIN_MIDI + cur - 1;
      cur = backptr[f * S + cur];
    }

    // Segment into discrete notes using Pitch Change OR Spectral Flux Onset Peak
    const minSec = Math.max(0.05, minNoteMs / 1000);
    const halfWinSec = (frameSize * 0.5) / sampleRate;
    const rawNotes = [];
    let activeMidi = 0;
    let activeStart = 0;
    let velSum = 0;
    let velCount = 0;

    for (let f = 0; f <= totalFrames; f++) {
      const m = f < totalFrames ? path[f] : 0;
      const tSec = f * hopSec + halfWinSec;

      const isFluxPeak =
        f > 1 && f < totalFrames - 1 &&
        flux[f] >= fluxOnsetThresh &&
        flux[f] > flux[f - 1] &&
        flux[f] >= flux[f + 1];

      const isRetrigger =
        f < totalFrames &&
        m > 0 &&
        m === activeMidi &&
        isFluxPeak &&
        (tSec - activeStart) >= Math.max(0.16, minSec * 1.4);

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
        velSum = (f < totalFrames && m > 0) ? frameEnergy[f] / (p85E || 1) : 0;
        velCount = m > 0 ? 1 : 0;
      } else if (m > 0) {
        velSum += frameEnergy[f] / (p85E || 1);
        velCount++;
      }
    }

    let filtered = rawNotes.filter((n) => n.duration >= minSec);

    // Remove isolated short chord/overtone leap glitches (< 140ms jumping >= 6 semitones away & back)
    filtered = filtered.filter((n, i) => {
      if (n.duration >= 0.14) return true;
      const prev = i > 0 ? filtered[i - 1] : null;
      const next = i + 1 < filtered.length ? filtered[i + 1] : null;
      if (prev && next) {
        const d1 = Math.abs(n.midi - prev.midi);
        const d2 = Math.abs(n.midi - next.midi);
        const dSpan = Math.abs(prev.midi - next.midi);
        if (d1 >= 6 && d2 >= 6 && dSpan <= 5) return false;
      }
      return true;
    });

    // Smart legato smoothing: bridge short consonant gaps (<= 220ms) leaving 25ms crisp articulation
    for (let i = 0; i < filtered.length - 1; i++) {
      const gap = filtered[i + 1].start - (filtered[i].start + filtered[i].duration);
      if (gap > 0.025 && gap <= 0.22) {
        filtered[i].duration = filtered[i + 1].start - filtered[i].start - 0.025;
      }
    }

    // Optional Beat-Grid Quantization
    if (quantizeDiv > 0 && bpm > 0) {
      const gridSec = (60 / bpm) / (quantizeDiv / 4);
      filtered = filtered.map((n) => {
        const qStart = Math.round(n.start / gridSec) * gridSec;
        const qDur = Math.max(gridSec, Math.round(n.duration / gridSec) * gridSec);
        return { ...n, start: qStart, duration: qDur };
      });
      // Prevent overlaps after quantization
      for (let i = 0; i < filtered.length - 1; i++) {
        const nextStart = filtered[i + 1].start;
        if (filtered[i].start + filtered[i].duration > nextStart) {
          filtered[i].duration = Math.max(0.05, nextStart - filtered[i].start - 0.005);
        }
      }
      filtered = filtered.filter((n) => n.duration >= 0.05);
    }

    const notes = filtered.map((n, idx) => ({
      id: idx + 1,
      midi: n.midi,
      noteName: midiToNoteName(n.midi),
      freq: midiToFreq(n.midi),
      start: n.start,
      duration: n.duration,
      velocity: n.velocity,
    }));

    if (onProgress) onProgress(1);
    return { notes, keyName, bpm };
  }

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

    const { mid: samples, sampleRate } = extractMidSide(audioBuffer, 22050);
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
        // Fold extreme low/high detections by octaves into natural melody center (A#3–A#4)
        while (baseMidi < 58) baseMidi += 12;
        while (baseMidi > 70) baseMidi -= 12;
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
      let val = 0, b;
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
      if (chunkId !== 0x4d54726b) { offset = trackEnd; continue; }

      let tick = 0, runningStatus = 0;
      while (offset < trackEnd) {
        const vl = readVarLen(offset);
        tick += vl.val;
        offset = vl.pos;
        let status = dv.getUint8(offset);
        if (status < 0x80) status = runningStatus;
        else { offset++; if (status < 0xf0) runningStatus = status; }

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
          if (type === 0x90 && d2 > 0) rawEvents.push({ tick, on: true, midi: d1, vel: d2 / 127 });
          else if (type === 0x80 || (type === 0x90 && d2 === 0)) rawEvents.push({ tick, on: false, midi: d1, vel: 0 });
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
      if (ev.on) active.set(ev.midi, { start: tSec, vel: ev.vel });
      else if (active.has(ev.midi)) {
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
      bpm: Math.round(60e6 / tempo),
      keyName: 'MIDI',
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

  // WSOLA Time-Preserving Pitch Shifter (changes pitch WITHOUT chipmunk speedup or demon slow-mo)
  function wsolaPitchShiftChannel(input, sr, semitones) {
    if (Math.abs(semitones) < 0.01 || input.length < 256) return input.slice();
    const pitchRatio = Math.pow(2, semitones / 12);
    const winLen = Math.max(256, Math.round(sr * 0.032) & ~3);
    const synHop = winLen >> 2;
    const anaHop = synHop / pitchRatio;
    const searchRad = Math.min(synHop, Math.round(sr * 0.006));
    const stretchedLen = Math.max(winLen, Math.round(input.length * pitchRatio));
    const out = new Float32Array(stretchedLen + winLen);
    const norm = new Float32Array(stretchedLen + winLen);

    const hann = new Float32Array(winLen);
    for (let i = 0; i < winLen; i++) {
      hann[i] = 0.5 * (1 - Math.cos((2 * Math.PI * i) / (winLen - 1)));
    }

    let prevNaturalPos = 0;
    let outPos = 0;
    let frameIdx = 0;

    while (outPos + winLen <= stretchedLen + synHop) {
      const nominalAna = Math.round(frameIdx * anaHop);
      if (nominalAna >= input.length) break;

      let bestAna = nominalAna;
      if (frameIdx > 0 && prevNaturalPos + synHop < input.length) {
        let bestCorr = -1e18;
        const cmpLen = Math.min(synHop, input.length - prevNaturalPos);
        const lo = Math.max(0, nominalAna - searchRad);
        const hi = Math.min(input.length - cmpLen - 1, nominalAna + searchRad);
        for (let cand = lo; cand <= hi; cand += 2) {
          let dot = 0, e1 = 1e-9, e2 = 1e-9;
          for (let k = 0; k < cmpLen; k += 2) {
            const a = input[prevNaturalPos + k];
            const b = input[cand + k];
            dot += a * b;
            e1 += a * a;
            e2 += b * b;
          }
          const corr = dot / Math.sqrt(e1 * e2);
          if (corr > bestCorr) { bestCorr = corr; bestAna = cand; }
        }
      }

      const avail = Math.min(winLen, input.length - bestAna);
      for (let i = 0; i < avail; i++) {
        const w = hann[i];
        out[outPos + i] += input[bestAna + i] * w;
        norm[outPos + i] += w;
      }

      prevNaturalPos = bestAna + synHop;
      outPos += synHop;
      frameIdx++;
    }

    for (let i = 0; i < stretchedLen; i++) {
      if (norm[i] > 1e-4) out[i] /= norm[i];
    }

    const finalOut = new Float32Array(input.length);
    for (let i = 0; i < input.length; i++) {
      const pos = i * pitchRatio;
      const idx = Math.floor(pos);
      const frac = pos - idx;
      const s0 = idx < stretchedLen ? out[idx] : 0;
      const s1 = idx + 1 < stretchedLen ? out[idx + 1] : s0;
      finalOut[i] = s0 + (s1 - s0) * frac;
    }
    return finalOut;
  }

  // Phase-compensated Harmonic Pitch-Lock Resonator (locks ANY audio clip onto exact targetFreq)
  function applyPitchLockResonator(input, sr, targetFreq, mix = 0.78, feedback = 0.89) {
    const len = input.length;
    const lpAlpha = 0.20;
    const lpDelay = lpAlpha / (1 - lpAlpha);
    const delaySamples = (sr / targetFreq) - lpDelay;
    if (delaySamples < 4 || delaySamples >= len) return input.slice();

    const bufSize = Math.ceil(delaySamples) + 8;
    const ring = new Float32Array(bufSize);
    let writeIdx = 0;
    let lpState = 0;
    let dcPrevX = 0;
    let dcPrevY = 0;

    let inSq = 1e-9;
    let resSq = 1e-9;
    const res = new Float32Array(len);

    for (let i = 0; i < len; i++) {
      const x = input[i];
      inSq += x * x;

      let readPos = writeIdx - delaySamples;
      while (readPos < 0) readPos += bufSize;
      const i0 = Math.floor(readPos) % bufSize;
      const i1 = (i0 + 1) % bufSize;
      const frac = readPos - Math.floor(readPos);
      const delayed = ring[i0] + (ring[i1] - ring[i0]) * frac;

      lpState = (1 - lpAlpha) * delayed + lpAlpha * lpState;
      const dcOut = lpState - dcPrevX + 0.996 * dcPrevY;
      dcPrevX = lpState;
      dcPrevY = dcOut;

      const y = x + feedback * dcOut;
      ring[writeIdx] = y;
      writeIdx = (writeIdx + 1) % bufSize;

      res[i] = y;
      resSq += y * y;
    }

    const gainMatch = Math.sqrt(inSq / resSq);
    const out = new Float32Array(len);
    for (let i = 0; i < len; i++) {
      out[i] = input[i] * (1 - mix) + (res[i] * gainMatch) * mix;
    }
    return out;
  }

  function getPitchShiftedSampleBuffer(ctx, sample, semitones, lockTargetMidi = null) {
    const rounded = Math.round(semitones);
    if (rounded === 0 && lockTargetMidi === null) {
      return { buffer: sample.buffer, trimOffset: sample.trimStart || 0 };
    }

    if (!sample._pitchCache) sample._pitchCache = new Map();
    const key = `${lockTargetMidi === null ? 'free' : lockTargetMidi}_${rounded}_${ctx.sampleRate}`;
    if (sample._pitchCache.has(key)) {
      return { buffer: sample._pitchCache.get(key), trimOffset: 0 };
    }

    const srcBuf = sample.buffer;
    const sr = srcBuf.sampleRate;
    const startIdx = Math.min(srcBuf.length - 1, Math.max(0, Math.floor((sample.trimStart || 0) * sr)));
    const maxLen = Math.min(srcBuf.length - startIdx, Math.floor(sr * 3.0));
    if (maxLen < 256) return { buffer: srcBuf, trimOffset: sample.trimStart || 0 };

    const targetFreq = lockTargetMidi !== null ? midiToFreq(lockTargetMidi) : null;
    const numCh = Math.min(2, srcBuf.numberOfChannels);
    const shiftedBuf = ctx.createBuffer(numCh, maxLen, sr);
    for (let ch = 0; ch < numCh; ch++) {
      let data = srcBuf.getChannelData(ch).subarray(startIdx, startIdx + maxLen);
      if (rounded !== 0) {
        data = wsolaPitchShiftChannel(data, sr, rounded);
      }
      if (targetFreq !== null) {
        data = applyPitchLockResonator(data, sr, targetFreq, 0.78, 0.89);
      }
      shiftedBuf.getChannelData(ch).set(data);
    }
    sample._pitchCache.set(key, shiftedBuf);
    return { buffer: shiftedBuf, trimOffset: 0 };
  }

  function scheduleNoteEvent(ctx, dest, note, rule, sampleMap, startTime, synthWave, maxEndTime) {
    if (rule && sampleMap.has(rule.sampleId)) {
      const sample = sampleMap.get(rule.sampleId);
      const manualOffset = rule.semitoneOffset || 0;
      let semitoneShift = manualOffset;
      let lockTargetMidi = null;

      if (rule.shiftPitch) {
        lockTargetMidi = Math.max(36, Math.min(96, Math.round(note.midi + manualOffset)));
        const baseMidi = sample.baseMidi ?? rule.baseMidi ?? 60;
        let diff = lockTargetMidi - baseMidi;
        while (diff > 12) diff -= 12;
        while (diff < -12) diff += 12;
        semitoneShift = diff;
      }
      semitoneShift = Math.max(-12, Math.min(12, Math.round(semitoneShift)));

      const { buffer: useBuffer, trimOffset } = getPitchShiftedSampleBuffer(ctx, sample, semitoneShift, lockTargetMidi);
      const src = ctx.createBufferSource();
      src.buffer = useBuffer;
      src.playbackRate.setValueAtTime(1.0, startTime);

      const gain = ctx.createGain();
      const peakGain = Math.min(1.2, (note.velocity || 0.82) * 1.05);
      gain.gain.setValueAtTime(0.001, startTime);
      gain.gain.linearRampToValueAtTime(peakGain, startTime + 0.006);

      src.connect(gain);
      gain.connect(dest);

      const availableDur = Math.max(0.03, useBuffer.duration - trimOffset);

      let playDur = availableDur;
      if (rule.fitDuration) {
        playDur = Math.min(playDur, Math.max(0.05, note.duration));
      }
      if (maxEndTime != null && startTime + playDur > maxEndTime) {
        playDur = Math.max(0.04, maxEndTime - startTime);
      }

      if (playDur < availableDur - 0.01) {
        const fadeStart = startTime + Math.max(0.01, playDur - 0.02);
        gain.gain.setValueAtTime(peakGain, fadeStart);
        gain.gain.linearRampToValueAtTime(0.0001, startTime + playDur);
        src.start(startTime, trimOffset, playDur + 0.015);
      } else {
        src.start(startTime, trimOffset);
      }
      return src;
    }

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

  async function renderToWavBlob(notes, duration, getRuleForNote, sampleMap, synthWave, monoCut = true) {
    const sampleRate = 44100;
    const totalSec = Math.max(1, duration + 1.2);
    const offline = new OfflineAudioContext(2, Math.ceil(totalSec * sampleRate), sampleRate);

    const master = offline.createGain();
    master.gain.value = 0.9;
    master.connect(offline.destination);

    for (let i = 0; i < notes.length; i++) {
      const note = notes[i];
      const rule = getRuleForNote(note);
      const maxEnd = monoCut && i + 1 < notes.length ? notes[i + 1].start + 0.015 : null;
      scheduleNoteEvent(offline, master, note, rule, sampleMap, note.start, synthWave, maxEnd);
    }

    const rendered = await offline.startRendering();
    return audioBufferToWavBlob(rendered);
  }

  function audioBufferToWavBlob(buffer) {
    const numCh = buffer.numberOfChannels;
    const length = buffer.length * numCh * 2;
    const arrayBuffer = new ArrayBuffer(44 + length);
    const view = new DataView(arrayBuffer);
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
    return new Blob([arrayBuffer], { type: 'audio/wav' });
  }

  function exportMidiBlob(notes, bpm = 120) {
    const tpq = 480;
    const tempo = Math.round(60e6 / Math.max(40, Math.min(240, bpm || 120)));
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
      while (v > 0) { buf.unshift((v & 0x7f) | 0x80); v >>= 7; }
      trackBytes.push(...buf);
    }

    trackBytes.push(0x00, 0xff, 0x51, 0x03, (tempo >> 16) & 0xff, (tempo >> 8) & 0xff, tempo & 0xff);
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

  function createChristmasPreset(ctx) {
    const bpm = 138;
    const beatSec = 60 / bpm;
    // Complete "We Wish You a Merry Christmas" in G Major (3/4 waltz time)
    // [midi, beats]
    const chorus = [
      // We wish you a Merry Christmas
      [62, 1], [67, 1], [67, 0.5], [69, 0.5], [67, 0.5], [66, 0.5], [64, 1], [64, 1],
      // We wish you a Merry Christmas
      [64, 1], [69, 1], [69, 0.5], [71, 0.5], [69, 0.5], [67, 0.5], [66, 1], [62, 1],
      // We wish you a Merry Christmas
      [62, 1], [71, 1], [71, 0.5], [72, 0.5], [71, 0.5], [69, 0.5], [67, 1], [64, 1],
      // and a Happy New Year!
      [62, 0.5], [62, 0.5], [64, 1], [69, 1], [66, 1], [67, 2],
    ];
    const bridge = [
      // Good tidings we bring to you and your kin
      [62, 1], [67, 1], [67, 1], [67, 1], [66, 2],
      [66, 1], [67, 1], [66, 1], [64, 1], [62, 2],
      // Good tidings for Christmas and a Happy New Year!
      [69, 1], [71, 1], [69, 1], [67, 1], [74, 1], [62, 1],
      [62, 0.5], [62, 0.5], [64, 1], [69, 1], [66, 1], [67, 2],
    ];
    const seq = [...chorus, ...bridge, ...chorus];

    const notes = [];
    let t = 0.15;
    let id = 1;
    for (const [midi, beats] of seq) {
      const slot = beats * beatSec;
      const dur = Math.max(0.08, slot - 0.032);
      notes.push({
        id: id++,
        midi,
        noteName: midiToNoteName(midi),
        freq: midiToFreq(midi),
        start: t,
        duration: dur,
        velocity: 0.86,
      });
      t += slot;
    }
    const totalSec = t + 0.4;

    const sr = ctx.sampleRate;
    const buf = ctx.createBuffer(1, Math.ceil(totalSec * sr), sr);
    const data = buf.getChannelData(0);
    for (const n of notes) {
      const freq = n.freq;
      const startIdx = Math.floor(n.start * sr);
      const len = Math.floor(n.duration * sr);
      for (let i = 0; i < len && startIdx + i < data.length; i++) {
        const sec = i / sr;
        const env =
          Math.min(1, sec / 0.012) *
          Math.exp(-sec * 1.9) *
          Math.min(1, (n.duration - sec) / 0.02);
        data[startIdx + i] += env * 0.52 * (
          Math.sin(2 * Math.PI * freq * sec) +
          0.28 * Math.sin(4 * Math.PI * freq * sec) +
          0.10 * Math.sin(6 * Math.PI * freq * sec)
        );
      }
    }

    return {
      title: 'We Wish You a Merry Christmas（內建單音版）',
      buffer: buf,
      notes,
      duration: totalSec,
      keyName: 'G Major',
      bpm,
    };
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
      if (this._schedTimer) { clearInterval(this._schedTimer); this._schedTimer = null; }
      if (this._endTimer) { clearTimeout(this._endTimer); this._endTimer = null; }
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
      const { mode, notes, getRuleForNote, sampleMap, synthWave, monoCut } = this._playParams;
      const now = this.ctx.currentTime;
      const horizonSongTime = this.offsetTime + (now - this.startContextTime) + 0.65;

      while (this._nextNoteIdx < notes.length) {
        const i = this._nextNoteIdx;
        const note = notes[i];
        if (note.start > horizonSongTime) break;
        this._nextNoteIdx++;
        if (note.start + note.duration <= this.offsetTime) continue;

        const relStart = note.start - this.offsetTime;
        const when = Math.max(now + 0.005, this.startContextTime + relStart);
        const rule = mode === 'replaced' ? getRuleForNote(note) : null;
        const maxEnd = (monoCut && i + 1 < notes.length)
          ? this.startContextTime + (notes[i + 1].start - this.offsetTime) + 0.015
          : null;

        const node = scheduleNoteEvent(
          this.ctx,
          this.ctx.destination,
          note,
          rule,
          sampleMap,
          when,
          synthWave,
          maxEnd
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

    play({ mode, originalBuffer, notes, duration, getRuleForNote, sampleMap, synthWave, fromTime, monoCut = true }) {
      this.stopNodes();
      if (this.ctx.state === 'suspended') this.ctx.resume();

      this.duration = duration;
      this.offsetTime = Math.max(0, Math.min(duration, fromTime ?? this.offsetTime));
      if (this.offsetTime >= duration - 0.05) this.offsetTime = 0;

      const now = this.ctx.currentTime + 0.03;
      this.startContextTime = now;
      this.isPlaying = true;
      this._playParams = { mode, originalBuffer, notes, duration, getRuleForNote, sampleMap, synthWave, monoCut };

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
      scheduleNoteEvent(this.ctx, this.ctx.destination, note, rule, sampleMap, this.ctx.currentTime + 0.01, synthWave, null);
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
    createChristmasPreset,
    MusicPlayer,
  };
})(window);
