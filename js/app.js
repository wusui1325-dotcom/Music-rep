/* Music-rep Main Application Controller v2 */
(function () {
  'use strict';

  const AudioCtx = window.AudioContext || window.webkitAudioContext;
  let audioCtx = null;
  let player = null;

  function ensureAudioCtx() {
    if (!audioCtx) {
      audioCtx = new AudioCtx();
      player = new window.MusicEngine.MusicPlayer(audioCtx);
      player.onEnded = () => {
        updatePlayButton(false);
        updateTimeDisplay(0);
        roll.setPlayhead(0);
      };
    }
    if (audioCtx.state === 'suspended') audioCtx.resume();
    return audioCtx;
  }

  const state = {
    songName: '',
    keyName: '',
    bpm: 120,
    originalBuffer: null,
    duration: 0,
    notes: [],
    playMode: 'replaced',
    synthWave: 'triangle',
    vocalFocus: true,
    range: 'standard',
    quantize: 0,
    monoCut: true,
    scope: 'pitch',
    selectedPitch: null,
    selectedNoteId: null,
    samples: new Map(),
    nextSampleId: 1,
    allRule: null,
    pitchRules: new Map(),
    noteRules: new Map(),
    shiftPitch: true,
    fitDuration: false,
    semitoneOffset: 0,
  };

  const $ = (id) => document.getElementById(id);
  const el = {
    btnImportSong: $('btnImportSong'),
    btnEmptyImport: $('btnEmptyImport'),
    songFileInput: $('songFileInput'),
    btnChristmas: $('btnChristmas'),
    btnEmptyChristmas: $('btnEmptyChristmas'),
    btnDemo: $('btnDemo'),
    btnEmptyDemo: $('btnEmptyDemo'),
    btnExportWav: $('btnExportWav'),
    btnExportMidi: $('btnExportMidi'),
    btnTheme: $('btnTheme'),
    iconThemeDark: $('iconThemeDark'),
    iconThemeLight: $('iconThemeLight'),
    btnPlay: $('btnPlay'),
    btnStop: $('btnStop'),
    iconPlay: $('iconPlay'),
    iconPause: $('iconPause'),
    playLabel: $('playLabel'),
    timeDisplay: $('timeDisplay'),
    btnParams: $('btnParams'),
    paramsDrawer: $('paramsDrawer'),
    minNoteRange: $('minNoteRange'),
    minNoteVal: $('minNoteVal'),
    thresholdRange: $('thresholdRange'),
    thresholdVal: $('thresholdVal'),
    btnReanalyze: $('btnReanalyze'),
    btnZoomOut: $('btnZoomOut'),
    btnZoomIn: $('btnZoomIn'),
    dropZone: $('dropZone'),
    songTitle: $('songTitle'),
    keyBpmPill: $('keyBpmPill'),
    keyBpmText: $('keyBpmText'),
    noteCountPill: $('noteCountPill'),
    noteCountText: $('noteCountText'),
    replacedCountPill: $('replacedCountPill'),
    replacedCountText: $('replacedCountText'),
    rollContainer: $('rollContainer'),
    pianoRollCanvas: $('pianoRollCanvas'),
    emptyState: $('emptyState'),
    loadingOverlay: $('loadingOverlay'),
    loadingText: $('loadingText'),
    pitchChips: $('pitchChips'),
    targetBar: $('targetBar'),
    targetBadge: $('targetBadge'),
    targetRuleText: $('targetRuleText'),
    btnNoteUp: $('btnNoteUp'),
    btnNoteDown: $('btnNoteDown'),
    btnNoteDelete: $('btnNoteDelete'),
    btnAuditionTarget: $('btnAuditionTarget'),
    btnClearTarget: $('btnClearTarget'),
    btnAddSample: $('btnAddSample'),
    sampleFileInput: $('sampleFileInput'),
    optShiftPitch: $('optShiftPitch'),
    optFitDuration: $('optFitDuration'),
    optMonoCut: $('optMonoCut'),
    btnSemiDown: $('btnSemiDown'),
    btnSemiUp: $('btnSemiUp'),
    semiVal: $('semiVal'),
    sampleList: $('sampleList'),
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

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec || 0));
    return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  }

  function updateTimeDisplay(cur) {
    el.timeDisplay.textContent = `${formatTime(cur)} / ${formatTime(state.duration)}`;
  }

  function getRuleForNote(note) {
    if (state.noteRules.has(note.id)) return state.noteRules.get(note.id);
    if (state.pitchRules.has(note.midi)) return state.pitchRules.get(note.midi);
    if (state.allRule) return state.allRule;
    return null;
  }

  function getActiveTargetRule() {
    if (state.scope === 'all') return state.allRule;
    if (state.scope === 'note' && state.selectedNoteId != null) return state.noteRules.get(state.selectedNoteId) || null;
    if (state.scope === 'pitch' && state.selectedPitch != null) return state.pitchRules.get(state.selectedPitch) || null;
    return null;
  }

  const roll = new window.PianoRoll(el.pianoRollCanvas, el.rollContainer, {
    onSeek: (timeSec) => {
      if (!state.notes.length) return;
      ensureAudioCtx();
      const wasPlaying = player.isPlaying;
      player.seek(timeSec);
      roll.setPlayhead(timeSec);
      updateTimeDisplay(timeSec);
      if (wasPlaying) startPlayback(timeSec);
    },
    onSelectPitch: (midi) => {
      setScope('pitch');
      state.selectedPitch = midi;
      syncSelectionUI();
      auditionCurrentTarget();
    },
    onSelectNote: (note) => {
      setScope('note');
      state.selectedNoteId = note.id;
      state.selectedPitch = note.midi;
      syncSelectionUI();
      auditionCurrentTarget();
    },
  });
  roll.getRuleForNote = getRuleForNote;

  let rafId = null;
  function tickPlayhead() {
    if (player && player.isPlaying) {
      const cur = player.getCurrentTime();
      roll.setPlayhead(cur, true);
      updateTimeDisplay(cur);
      rafId = requestAnimationFrame(tickPlayhead);
    }
  }

  function updatePlayButton(playing) {
    el.iconPlay.hidden = playing;
    el.iconPause.hidden = !playing;
    el.playLabel.textContent = playing ? '暫停' : '播放';
  }

  function startPlayback(fromTime) {
    if (!state.notes.length) return;
    ensureAudioCtx();
    player.play({
      mode: state.playMode,
      originalBuffer: state.originalBuffer,
      notes: state.notes,
      duration: state.duration,
      getRuleForNote,
      sampleMap: state.samples,
      synthWave: state.synthWave,
      fromTime,
      monoCut: state.monoCut,
    });
    updatePlayButton(true);
    cancelAnimationFrame(rafId);
    rafId = requestAnimationFrame(tickPlayhead);
  }

  function pausePlayback() {
    if (!player) return;
    player.pause();
    cancelAnimationFrame(rafId);
    updatePlayButton(false);
  }

  function stopPlayback() {
    if (!player) return;
    player.stop();
    cancelAnimationFrame(rafId);
    updatePlayButton(false);
    roll.setPlayhead(0);
    updateTimeDisplay(0);
  }

  function auditionCurrentTarget() {
    if (!state.notes.length) return;
    ensureAudioCtx();
    let sampleNote = null;
    if (state.scope === 'note' && state.selectedNoteId != null) {
      sampleNote = state.notes.find((n) => n.id === state.selectedNoteId);
    } else if (state.scope === 'pitch' && state.selectedPitch != null) {
      sampleNote = state.notes.find((n) => n.midi === state.selectedPitch) || {
        id: -1,
        midi: state.selectedPitch,
        freq: window.MusicEngine.midiToFreq(state.selectedPitch),
        duration: 0.4,
        velocity: 0.85,
      };
    } else if (state.scope === 'all') {
      sampleNote = state.notes[0];
    }
    if (!sampleNote) return;
    player.auditionNote(sampleNote, getRuleForNote(sampleNote), state.samples, state.synthWave);
  }

  // Single-note micro-editing (shift pitch up/down or delete)
  function nudgeSelectedNote(delta) {
    if (state.scope !== 'note' || state.selectedNoteId == null) return;
    const note = state.notes.find((n) => n.id === state.selectedNoteId);
    if (!note) return;
    const nextMidi = Math.max(36, Math.min(96, note.midi + delta));
    note.midi = nextMidi;
    note.noteName = window.MusicEngine.midiToNoteName(nextMidi);
    note.freq = window.MusicEngine.midiToFreq(nextMidi);
    state.selectedPitch = nextMidi;
    roll.setData(state.notes, state.duration);
    syncSelectionUI();
    auditionCurrentTarget();
  }

  function deleteSelectedNote() {
    if (state.scope !== 'note' || state.selectedNoteId == null) return;
    const idx = state.notes.findIndex((n) => n.id === state.selectedNoteId);
    if (idx === -1) return;
    state.noteRules.delete(state.selectedNoteId);
    state.notes.splice(idx, 1);
    const nextNote = state.notes[idx] || state.notes[idx - 1] || null;
    state.selectedNoteId = nextNote ? nextNote.id : null;
    state.selectedPitch = nextNote ? nextNote.midi : null;
    el.noteCountText.textContent = `${state.notes.length} 音符`;
    roll.setData(state.notes, state.duration);
    syncSelectionUI();
    updateReplacedCounter();
    showToast('已刪除音符');
  }

  async function loadSongFile(file) {
    if (!file) return;
    ensureAudioCtx();
    stopPlayback();

    el.emptyState.hidden = true;
    el.loadingOverlay.hidden = false;
    el.loadingText.textContent = '解碼音檔中…';

    try {
      const arrayBuf = await file.arrayBuffer();
      const lower = file.name.toLowerCase();

      if (lower.endsWith('.mid') || lower.endsWith('.midi')) {
        const parsed = window.MusicEngine.parseMidiFile(arrayBuf);
        state.songName = file.name;
        state.originalBuffer = null;
        state.duration = parsed.duration;
        state.notes = parsed.notes;
        state.keyName = parsed.keyName || 'MIDI';
        state.bpm = parsed.bpm || 120;
        finalizeSongLoad();
        showToast(`已載入 MIDI（${state.notes.length} 個單音）`);
        return;
      }

      const decoded = await audioCtx.decodeAudioData(arrayBuf.slice(0));
      state.songName = file.name;
      state.originalBuffer = decoded;
      state.duration = decoded.duration;
      await runExtraction();
      showToast(`已轉換為單音（${state.notes.length} 個音符）`);
    } catch (err) {
      console.error(err);
      el.loadingOverlay.hidden = true;
      if (!state.notes.length) el.emptyState.hidden = false;
      showToast('無法讀取此音檔格式');
    }
  }

  async function runExtraction() {
    if (!state.originalBuffer) return;
    el.loadingOverlay.hidden = false;
    el.loadingText.textContent = '分析單音中 0%';

    const minNoteMs = Number(el.minNoteRange.value) || 100;
    const threshold = Number(el.thresholdRange.value) || 5;

    const res = await window.MusicEngine.extractMonophonicNotes(
      state.originalBuffer,
      {
        minNoteMs,
        threshold,
        vocalFocus: state.vocalFocus,
        range: state.range,
        quantize: state.quantize,
      },
      (pct) => {
        el.loadingText.textContent = `分析單音中 ${Math.round(pct * 100)}%`;
      }
    );

    state.notes = res.notes || [];
    state.keyName = res.keyName || '';
    state.bpm = res.bpm || 120;
    finalizeSongLoad();
  }

  function finalizeSongLoad() {
    el.loadingOverlay.hidden = true;
    el.emptyState.hidden = true;
    state.noteRules.clear();

    el.songTitle.textContent = state.songName || '範例旋律';
    el.noteCountPill.hidden = false;
    el.noteCountText.textContent = `${state.notes.length} 音符`;

    if (state.keyName) {
      el.keyBpmPill.hidden = false;
      el.keyBpmText.textContent = `${state.keyName} · ${state.bpm} BPM`;
    } else {
      el.keyBpmPill.hidden = true;
    }

    const hasNotes = state.notes.length > 0;
    el.btnPlay.disabled = !hasNotes;
    el.btnStop.disabled = !hasNotes;
    el.btnExportWav.disabled = !hasNotes;
    el.btnExportMidi.disabled = !hasNotes;
    el.btnReanalyze.disabled = !state.originalBuffer;

    if (hasNotes) {
      const counts = new Map();
      for (const n of state.notes) counts.set(n.midi, (counts.get(n.midi) || 0) + 1);
      const topPitch = [...counts.entries()].sort((a, b) => b[1] - a[1])[0][0];
      state.selectedPitch = topPitch;
      state.selectedNoteId = state.notes[0].id;
    } else {
      state.selectedPitch = null;
      state.selectedNoteId = null;
    }

    roll.setData(state.notes, state.duration);
    updateTimeDisplay(0);
    renderPitchChips();
    syncSelectionUI();
    updateReplacedCounter();
  }

  function ensureDefaultSample(ctx) {
    if (state.samples.size > 0) return;
    const sr = ctx.sampleRate;
    const len = Math.floor(sr * 0.45);
    const sBuf = ctx.createBuffer(1, len, sr);
    const ch = sBuf.getChannelData(0);
    const f0 = window.MusicEngine.midiToFreq(60);
    for (let i = 0; i < len; i++) {
      const t = i / sr;
      const env = Math.min(1, t / 0.005) * Math.exp(-t * 8.5);
      ch[i] = env * 0.65 * (Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(2 * Math.PI * f0 * 2.01 * t));
    }
    const id = state.nextSampleId++;
    state.samples.set(id, {
      id,
      name: '示範鐘聲',
      buffer: sBuf,
      duration: sBuf.duration,
      trimStart: 0,
      baseMidi: 60,
      baseNoteName: 'C4',
    });
    renderSampleList();
  }

  function loadChristmasSong() {
    const ctx = ensureAudioCtx();
    stopPlayback();
    const preset = window.MusicEngine.createChristmasPreset(ctx);
    state.songName = preset.title;
    state.originalBuffer = preset.buffer;
    state.duration = preset.duration;
    state.notes = preset.notes;
    state.keyName = preset.keyName;
    state.bpm = preset.bpm;
    ensureDefaultSample(ctx);
    finalizeSongLoad();
    showToast(`已載入聖誕歌單音版（${state.notes.length} 個音符）`);
  }

  async function loadDemoSong() {
    const ctx = ensureAudioCtx();
    stopPlayback();
    el.emptyState.hidden = true;
    el.loadingOverlay.hidden = false;
    el.loadingText.textContent = '產生範例中…';

    const demoBuf = window.MusicEngine.createDemoAudio(ctx);
    state.songName = 'Demo — Ode to Joy';
    state.originalBuffer = demoBuf;
    state.duration = demoBuf.duration;

    if (state.samples.size === 0) {
      const sr = ctx.sampleRate;
      const len = Math.floor(sr * 0.45);
      const sBuf = ctx.createBuffer(1, len, sr);
      const ch = sBuf.getChannelData(0);
      const f0 = window.MusicEngine.midiToFreq(60);
      for (let i = 0; i < len; i++) {
        const t = i / sr;
        const env = Math.min(1, t / 0.005) * Math.exp(-t * 8.5);
        ch[i] = env * 0.65 * (Math.sin(2 * Math.PI * f0 * t) + 0.4 * Math.sin(2 * Math.PI * f0 * 2.01 * t));
      }
      const id = state.nextSampleId++;
      state.samples.set(id, {
        id,
        name: '示範鐘聲',
        buffer: sBuf,
        duration: sBuf.duration,
        trimStart: 0,
        baseMidi: 60,
        baseNoteName: 'C4',
      });
      renderSampleList();
    }

    await runExtraction();
    showToast('範例已載入');
  }

  function renderPitchChips() {
    el.pitchChips.innerHTML = '';
    if (!state.notes.length) {
      el.pitchChips.innerHTML = '<div class="muted-placeholder">匯入歌曲後顯示偵測到的單音</div>';
      return;
    }

    const counts = new Map();
    for (const n of state.notes) counts.set(n.midi, (counts.get(n.midi) || 0) + 1);
    const pitches = [...counts.keys()].sort((a, b) => a - b);

    for (const midi of pitches) {
      const name = window.MusicEngine.midiToNoteName(midi);
      const count = counts.get(midi);
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'pitch-chip';
      if (state.scope === 'pitch' && state.selectedPitch === midi) btn.classList.add('selected');
      if (state.pitchRules.has(midi) || state.allRule) btn.classList.add('replaced');

      btn.innerHTML = `
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>
        <span>${name}</span>
        <span class="chip-count">${count}</span>
      `;
      btn.addEventListener('click', () => {
        setScope('pitch');
        state.selectedPitch = midi;
        syncSelectionUI();
        auditionCurrentTarget();
      });
      el.pitchChips.appendChild(btn);
    }
  }

  function setScope(scope) {
    state.scope = scope;
    document.querySelectorAll('#scopeGroup .capsule-item').forEach((btn) => {
      btn.classList.toggle('active', btn.dataset.scope === scope);
    });
  }

  function syncSelectionUI() {
    roll.setSelection({
      scope: state.scope,
      selectedPitch: state.selectedPitch,
      selectedNoteId: state.selectedNoteId,
    });
    renderPitchChips();

    if (!state.notes.length) {
      el.targetBar.hidden = true;
      return;
    }

    el.targetBar.hidden = false;
    const isSingleNote = state.scope === 'note' && state.selectedNoteId != null;
    el.btnNoteUp.hidden = !isSingleNote;
    el.btnNoteDown.hidden = !isSingleNote;
    el.btnNoteDelete.hidden = !isSingleNote;

    let badgeText = '—';
    if (state.scope === 'all') {
      badgeText = `全部 (${state.notes.length})`;
    } else if (isSingleNote) {
      const note = state.notes.find((n) => n.id === state.selectedNoteId);
      badgeText = note ? `#${note.id} ${note.noteName}` : '未選取';
    } else if (state.scope === 'pitch' && state.selectedPitch != null) {
      badgeText = window.MusicEngine.midiToNoteName(state.selectedPitch);
    }
    el.targetBadge.textContent = badgeText;

    const rule = getActiveTargetRule();
    if (rule && state.samples.has(rule.sampleId)) {
      const smp = state.samples.get(rule.sampleId);
      const pitchTag = rule.shiftPitch ? '變調' : '原調';
      const semiTag = rule.semitoneOffset ? ` ${rule.semitoneOffset > 0 ? '+' : ''}${rule.semitoneOffset}st` : '';
      el.targetRuleText.textContent = `${smp.name} · ${pitchTag}${semiTag}`;
      el.btnClearTarget.hidden = false;

      state.shiftPitch = rule.shiftPitch;
      state.fitDuration = rule.fitDuration;
      state.semitoneOffset = rule.semitoneOffset || 0;
      el.optShiftPitch.checked = state.shiftPitch;
      el.optFitDuration.checked = state.fitDuration;
      el.semiVal.textContent = `${state.semitoneOffset > 0 ? '+' : ''}${state.semitoneOffset} st`;
    } else {
      el.targetRuleText.textContent = '原單音';
      el.btnClearTarget.hidden = true;
    }

    renderSampleList();
  }

  function updateReplacedCounter() {
    if (!state.notes.length) {
      el.replacedCountPill.hidden = true;
      return;
    }
    let replaced = 0;
    for (const n of state.notes) {
      if (getRuleForNote(n)) replaced++;
    }
    el.replacedCountPill.hidden = replaced === 0;
    el.replacedCountText.textContent = `${replaced} 已替換`;
  }

  // Persistent Replacement Sample Library (IndexedDB)
  function openLibraryDB() {
    return new Promise((resolve, reject) => {
      if (!window.indexedDB) { resolve(null); return; }
      const req = indexedDB.open('music-rep-library', 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains('samples')) {
          db.createObjectStore('samples', { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
  }

  async function persistSampleToDB(sample) {
    if (!sample || !sample.audioBlob) return;
    try {
      const db = await openLibraryDB();
      if (!db) return;
      await new Promise((resolve, reject) => {
        const tx = db.transaction('samples', 'readwrite');
        tx.objectStore('samples').put({
          id: sample.id,
          name: sample.name,
          audioBlob: sample.audioBlob,
          duration: sample.duration,
          trimStart: sample.trimStart,
          baseMidi: sample.baseMidi,
          baseNoteName: sample.baseNoteName,
          createdAt: sample.createdAt || Date.now(),
        });
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch (err) {
      console.warn('Persist sample failed:', err);
    }
  }

  async function removeSampleFromDB(sampleId) {
    try {
      const db = await openLibraryDB();
      if (!db) return;
      await new Promise((resolve, reject) => {
        const tx = db.transaction('samples', 'readwrite');
        tx.objectStore('samples').delete(sampleId);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    } catch (err) {
      console.warn('Remove sample failed:', err);
    }
  }

  async function restoreSavedSamples() {
    try {
      const db = await openLibraryDB();
      if (!db) return;
      const items = await new Promise((resolve, reject) => {
        const tx = db.transaction('samples', 'readonly');
        const req = tx.objectStore('samples').getAll();
        req.onsuccess = () => resolve(req.result || []);
        req.onerror = () => reject(req.error);
      });
      db.close();
      if (!items.length) return;

      items.sort((a, b) => (a.createdAt || a.id) - (b.createdAt || b.id));
      const ctx = ensureAudioCtx();
      let maxId = state.nextSampleId - 1;
      for (const it of items) {
        if (!it || !it.audioBlob) continue;
        try {
          const ab = await it.audioBlob.arrayBuffer();
          const decoded = await ctx.decodeAudioData(ab.slice(0));
          const id = Number(it.id) || state.nextSampleId++;
          if (id > maxId) maxId = id;
          state.samples.set(id, {
            id,
            name: it.name || '已儲存音頻',
            buffer: decoded,
            audioBlob: it.audioBlob,
            duration: decoded.duration,
            trimStart: typeof it.trimStart === 'number' ? it.trimStart : 0,
            baseMidi: typeof it.baseMidi === 'number' ? it.baseMidi : 60,
            baseNoteName: it.baseNoteName || window.MusicEngine.midiToNoteName(it.baseMidi || 60),
            createdAt: it.createdAt || Date.now(),
          });
        } catch (err) {
          console.warn('Decode saved sample failed:', it.name, err);
        }
      }
      state.nextSampleId = Math.max(state.nextSampleId, maxId + 1);
      renderSampleList();
    } catch (err) {
      console.warn('Restore sample library failed:', err);
    }
  }

  async function loadSampleFiles(files) {
    if (!files || !files.length) return;
    const ctx = ensureAudioCtx();
    let added = 0;

    for (const file of files) {
      try {
        const ab = await file.arrayBuffer();
        const decoded = await ctx.decodeAudioData(ab.slice(0));
        const info = window.MusicEngine.analyzeSample(decoded);
        const id = state.nextSampleId++;
        const cleanName = file.name.replace(/\.[^.]+$/, '');
        const audioBlob = new Blob([ab], { type: file.type || 'audio/wav' });
        const sampleObj = {
          id,
          name: cleanName,
          buffer: decoded,
          audioBlob,
          duration: decoded.duration,
          trimStart: info.trimStart,
          baseMidi: info.baseMidi,
          baseNoteName: info.baseNoteName,
          createdAt: Date.now(),
        };
        state.samples.set(id, sampleObj);
        await persistSampleToDB(sampleObj);
        added++;
      } catch (err) {
        console.error('Sample decode error:', err);
      }
    }

    if (added > 0) {
      renderSampleList();
      showToast(`已匯入 ${added} 個替換音頻`);
    } else {
      showToast('無法解碼選擇的音頻');
    }
  }

  function applySampleToTarget(sampleId) {
    if (!state.notes.length) {
      showToast('請先匯入歌曲');
      return;
    }
    const sample = state.samples.get(sampleId);
    if (!sample) return;

    const rule = {
      sampleId,
      shiftPitch: state.shiftPitch,
      fitDuration: state.fitDuration,
      semitoneOffset: state.semitoneOffset,
      baseMidi: sample.baseMidi,
    };

    if (state.scope === 'all') state.allRule = rule;
    else if (state.scope === 'note' && state.selectedNoteId != null) state.noteRules.set(state.selectedNoteId, rule);
    else if (state.scope === 'pitch' && state.selectedPitch != null) state.pitchRules.set(state.selectedPitch, rule);

    syncSelectionUI();
    updateReplacedCounter();
    roll.draw();
    auditionCurrentTarget();

    if (player && player.isPlaying && state.playMode === 'replaced') {
      startPlayback(player.getCurrentTime());
    }
  }

  function updateActiveRuleOptions() {
    const rule = getActiveTargetRule();
    if (!rule) return;
    rule.shiftPitch = state.shiftPitch;
    rule.fitDuration = state.fitDuration;
    rule.semitoneOffset = state.semitoneOffset;
    syncSelectionUI();
    roll.draw();
    auditionCurrentTarget();
    if (player && player.isPlaying && state.playMode === 'replaced') {
      startPlayback(player.getCurrentTime());
    }
  }

  function clearActiveTargetRule() {
    if (state.scope === 'all') state.allRule = null;
    else if (state.scope === 'note' && state.selectedNoteId != null) state.noteRules.delete(state.selectedNoteId);
    else if (state.scope === 'pitch' && state.selectedPitch != null) state.pitchRules.delete(state.selectedPitch);
    syncSelectionUI();
    updateReplacedCounter();
    roll.draw();
    if (player && player.isPlaying && state.playMode === 'replaced') {
      startPlayback(player.getCurrentTime());
    }
  }

  function deleteSample(sampleId) {
    state.samples.delete(sampleId);
    removeSampleFromDB(sampleId);
    if (state.allRule && state.allRule.sampleId === sampleId) state.allRule = null;
    for (const [k, r] of state.pitchRules.entries()) if (r.sampleId === sampleId) state.pitchRules.delete(k);
    for (const [k, r] of state.noteRules.entries()) if (r.sampleId === sampleId) state.noteRules.delete(k);
    syncSelectionUI();
    updateReplacedCounter();
    roll.draw();
  }

  function renderSampleList() {
    el.sampleList.innerHTML = '';
    if (state.samples.size === 0) {
      el.sampleList.innerHTML = '<div class="muted-placeholder">尚未匯入替換音頻</div>';
      return;
    }

    const activeRule = getActiveTargetRule();
    for (const sample of state.samples.values()) {
      const isApplied = activeRule && activeRule.sampleId === sample.id;
      const row = document.createElement('div');
      row.className = `sample-row${isApplied ? ' active-rule' : ''}`;

      row.innerHTML = `
        <div class="sample-left">
          <button class="circle-btn sm btn-preview" type="button" title="試聽" aria-label="試聽">
            <svg viewBox="0 0 24 24" fill="currentColor"><polygon points="7 5 19 12 7 19 7 5"/></svg>
          </button>
          <div class="sample-meta">
            <span class="sample-name"></span>
            <span class="sample-sub">
              <span>${sample.duration.toFixed(2)}s</span>
              <span class="base-pitch-ctrl">
                <button class="mini-step btn-base-down" type="button" title="降基準音">−</button>
                <span class="base-note-label">${sample.baseNoteName}</span>
                <button class="mini-step btn-base-up" type="button" title="升基準音">+</button>
              </span>
            </span>
          </div>
        </div>
        <div class="sample-actions">
          <button class="pill-btn sm ${isApplied ? 'primary' : ''} btn-apply" type="button">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg>
            <span>${isApplied ? '已套用' : '套用'}</span>
          </button>
          <button class="circle-btn sm btn-del" type="button" title="刪除" aria-label="刪除">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/></svg>
          </button>
        </div>
      `;
      row.querySelector('.sample-name').textContent = sample.name;

      row.querySelector('.btn-preview').addEventListener('click', () => {
        ensureAudioCtx();
        player.previewSample(sample);
      });
      row.querySelector('.btn-base-down').addEventListener('click', () => {
        sample.baseMidi = Math.max(36, sample.baseMidi - 1);
        sample.baseNoteName = window.MusicEngine.midiToNoteName(sample.baseMidi);
        persistSampleToDB(sample);
        renderSampleList();
        if (isApplied) auditionCurrentTarget();
      });
      row.querySelector('.btn-base-up').addEventListener('click', () => {
        sample.baseMidi = Math.min(96, sample.baseMidi + 1);
        sample.baseNoteName = window.MusicEngine.midiToNoteName(sample.baseMidi);
        persistSampleToDB(sample);
        renderSampleList();
        if (isApplied) auditionCurrentTarget();
      });
      row.querySelector('.btn-apply').addEventListener('click', () => applySampleToTarget(sample.id));
      row.querySelector('.btn-del').addEventListener('click', () => deleteSample(sample.id));

      el.sampleList.appendChild(row);
    }
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function handleExportWav() {
    if (!state.notes.length) return;
    el.btnExportWav.disabled = true;
    showToast('正在渲染 WAV…');
    try {
      const blob = await window.MusicEngine.renderToWavBlob(
        state.notes,
        state.duration,
        getRuleForNote,
        state.samples,
        state.synthWave,
        state.monoCut
      );
      const base = (state.songName || 'music-rep').replace(/\.[^.]+$/, '');
      triggerDownload(blob, `${base}-rep.wav`);
      showToast('已匯出 WAV');
    } catch (err) {
      console.error(err);
      showToast('匯出失敗');
    } finally {
      el.btnExportWav.disabled = false;
    }
  }

  function handleExportMidi() {
    if (!state.notes.length) return;
    const blob = window.MusicEngine.exportMidiBlob(state.notes, state.bpm);
    const base = (state.songName || 'music-rep').replace(/\.[^.]+$/, '');
    triggerDownload(blob, `${base}-mono.mid`);
    showToast('已匯出 MIDI');
  }

  // Help Popover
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
    if (e.target.tagName === 'INPUT' || e.target.tagName === 'BUTTON') return;
    if (e.code === 'Space') {
      e.preventDefault();
      if (!state.notes.length) return;
      if (player && player.isPlaying) pausePlayback();
      else startPlayback();
    } else if (e.key === 'ArrowUp' && state.scope === 'note') {
      e.preventDefault();
      nudgeSelectedNote(1);
    } else if (e.key === 'ArrowDown' && state.scope === 'note') {
      e.preventDefault();
      nudgeSelectedNote(-1);
    } else if ((e.key === 'Delete' || e.key === 'Backspace') && state.scope === 'note') {
      e.preventDefault();
      deleteSelectedNote();
    }
  });

  // Theme Toggle
  function applyTheme(dark) {
    document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
    el.iconThemeDark.hidden = dark;
    el.iconThemeLight.hidden = !dark;
    localStorage.setItem('music-rep-theme', dark ? 'dark' : 'light');
    roll.draw();
  }
  if (localStorage.getItem('music-rep-theme') === 'dark') applyTheme(true);
  el.btnTheme.addEventListener('click', () => applyTheme(document.documentElement.getAttribute('data-theme') !== 'dark'));

  // Bindings
  el.btnImportSong.addEventListener('click', () => el.songFileInput.click());
  el.btnEmptyImport.addEventListener('click', () => el.songFileInput.click());
  el.songFileInput.addEventListener('change', (e) => {
    if (e.target.files[0]) loadSongFile(e.target.files[0]);
    e.target.value = '';
  });

  if (el.btnChristmas) el.btnChristmas.addEventListener('click', loadChristmasSong);
  if (el.btnEmptyChristmas) el.btnEmptyChristmas.addEventListener('click', loadChristmasSong);
  el.btnDemo.addEventListener('click', loadDemoSong);
  el.btnEmptyDemo.addEventListener('click', loadDemoSong);

  el.btnAddSample.addEventListener('click', () => el.sampleFileInput.click());
  el.sampleFileInput.addEventListener('change', (e) => {
    loadSampleFiles(e.target.files);
    e.target.value = '';
  });

  el.dropZone.addEventListener('dragover', (e) => { e.preventDefault(); el.dropZone.classList.add('dragover'); });
  el.dropZone.addEventListener('dragleave', () => el.dropZone.classList.remove('dragover'));
  el.dropZone.addEventListener('drop', (e) => {
    e.preventDefault();
    el.dropZone.classList.remove('dragover');
    if (e.dataTransfer.files[0]) loadSongFile(e.dataTransfer.files[0]);
  });

  el.btnPlay.addEventListener('click', () => {
    if (player && player.isPlaying) pausePlayback();
    else startPlayback();
  });
  el.btnStop.addEventListener('click', stopPlayback);

  document.querySelectorAll('[data-play-mode]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.playMode = btn.dataset.playMode;
      document.querySelectorAll('[data-play-mode]').forEach((b) => b.classList.toggle('active', b === btn));
      if (player && player.isPlaying) startPlayback(player.getCurrentTime());
    });
  });

  // Params Drawer Bindings
  el.btnParams.addEventListener('click', () => { el.paramsDrawer.hidden = !el.paramsDrawer.hidden; });

  document.querySelectorAll('#vocalFocusGroup .capsule-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.vocalFocus = btn.dataset.vocal === '1';
      document.querySelectorAll('#vocalFocusGroup .capsule-item').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  document.querySelectorAll('#rangeGroup .capsule-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.range = btn.dataset.range;
      document.querySelectorAll('#rangeGroup .capsule-item').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  document.querySelectorAll('#quantizeGroup .capsule-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.quantize = Number(btn.dataset.quantize) || 0;
      document.querySelectorAll('#quantizeGroup .capsule-item').forEach((b) => b.classList.toggle('active', b === btn));
    });
  });

  document.querySelectorAll('#synthWaveGroup .capsule-item').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.synthWave = btn.dataset.wave;
      document.querySelectorAll('#synthWaveGroup .capsule-item').forEach((b) => b.classList.toggle('active', b === btn));
      if (player && player.isPlaying && state.playMode !== 'original') startPlayback(player.getCurrentTime());
    });
  });

  el.minNoteRange.addEventListener('input', () => { el.minNoteVal.textContent = `${el.minNoteRange.value}ms`; });
  el.thresholdRange.addEventListener('input', () => { el.thresholdVal.textContent = el.thresholdRange.value; });
  el.btnReanalyze.addEventListener('click', async () => {
    stopPlayback();
    await runExtraction();
    showToast(`重新轉換完成（${state.notes.length} 個音符）`);
  });

  el.btnZoomIn.addEventListener('click', () => roll.setZoom(roll.pxPerSec * 1.25));
  el.btnZoomOut.addEventListener('click', () => roll.setZoom(roll.pxPerSec / 1.25));

  document.querySelectorAll('#scopeGroup .capsule-item').forEach((btn) => {
    btn.addEventListener('click', () => { setScope(btn.dataset.scope); syncSelectionUI(); });
  });

  el.btnNoteUp.addEventListener('click', () => nudgeSelectedNote(1));
  el.btnNoteDown.addEventListener('click', () => nudgeSelectedNote(-1));
  el.btnNoteDelete.addEventListener('click', deleteSelectedNote);
  el.btnAuditionTarget.addEventListener('click', auditionCurrentTarget);
  el.btnClearTarget.addEventListener('click', clearActiveTargetRule);

  el.optShiftPitch.addEventListener('change', () => { state.shiftPitch = el.optShiftPitch.checked; updateActiveRuleOptions(); });
  el.optFitDuration.addEventListener('change', () => { state.fitDuration = el.optFitDuration.checked; updateActiveRuleOptions(); });
  el.optMonoCut.addEventListener('change', () => {
    state.monoCut = el.optMonoCut.checked;
    if (player && player.isPlaying && state.playMode === 'replaced') startPlayback(player.getCurrentTime());
  });
  el.btnSemiDown.addEventListener('click', () => {
    state.semitoneOffset = Math.max(-12, state.semitoneOffset - 1);
    el.semiVal.textContent = `${state.semitoneOffset > 0 ? '+' : ''}${state.semitoneOffset} st`;
    updateActiveRuleOptions();
  });
  el.btnSemiUp.addEventListener('click', () => {
    state.semitoneOffset = Math.min(12, state.semitoneOffset + 1);
    el.semiVal.textContent = `${state.semitoneOffset > 0 ? '+' : ''}${state.semitoneOffset} st`;
    updateActiveRuleOptions();
  });

  el.btnExportWav.addEventListener('click', handleExportWav);
  el.btnExportMidi.addEventListener('click', handleExportMidi);

  function loadTrimInboxClips() {
    if (!window.indexedDB) return;
    const req = indexedDB.open('music-rep-inbox', 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains('clips')) db.createObjectStore('clips', { keyPath: 'id', autoIncrement: true });
    };
    req.onsuccess = async () => {
      const db = req.result;
      const tx = db.transaction('clips', 'readwrite');
      const store = tx.objectStore('clips');
      const getAll = store.getAll();
      getAll.onsuccess = async () => {
        const items = getAll.result || [];
        if (!items.length) { db.close(); return; }
        store.clear();
        db.close();
        const files = items.map((it) => new File([it.blob], it.name, { type: 'audio/wav' }));
        await loadSampleFiles(files);
        if (window.location.search.includes('from=trim')) {
          history.replaceState(null, '', window.location.pathname);
        }
      };
    };
  }
  restoreSavedSamples().then(() => loadTrimInboxClips());

  roll.resizeAndDraw();
})();
