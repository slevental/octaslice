/**
 * OctaSlice Studio — Main Application Controller
 * Manages multi-track accumulation, auto-slicing, interactive editing,
 * live quantized slice performance, and batch Octatrack .wav + .ot export.
 */
(function (global) {
  'use strict';

  const OctaSlice = global.OctaSlice;
  const $ = (id) => document.getElementById(id);

  const state = {
    tracks: [],
    activeTrackId: null,
    selectedSliceIndex: 0,
    busy: false,
  };

  const engine = new OctaSlice.audio.SliceAudioEngine();
  let waveView = null;
  let pixelOled = null;
  let toastTimer = null;
  let rafId = null;

  // === INITIALIZATION ===
  function init() {
    populateQuantizeSelect();

    waveView = new OctaSlice.waveform.WaveformView($('mainCanvas'), $('overviewCanvas'), {
      onSelectSlice: (idx, autoPlay) => {
        state.selectedSliceIndex = idx;
        renderPads();
        renderInspector();
        waveView.setSelectedSlice(idx);
        if (autoPlay) {
          const track = getActiveTrack();
          if (track) engine.triggerSlice(track, idx);
        }
      },
      onSliceMutated: (idx, isFinal) => {
        const track = getActiveTrack();
        if (!track || !track.slices[idx]) return;
        const s = track.slices[idx];
        recomputeSliceMetadata(track, s);
        if (engine.state.playing && engine.state.sliceIndex === idx) {
          engine.updateActiveLoopBounds(s, track);
        }
        renderInspector();
        if (isFinal) {
          renderPads();
          renderTrackList();
        }
      },
      onRulerClick: (frame) => {
        const track = getActiveTrack();
        if (track) engine.seekToFrame(track, frame, state.selectedSliceIndex);
      },
      onAddSliceAtFrame: (frame) => {
        addSliceAtFrame(frame);
      },
    });

    engine.onStateChange = (st) => {
      // Automatically follow selection when a natural loop breakout advances to the next slice!
      if (st && st.playing && st.mode === 'slice' && st.sliceIndex >= 0 && st.sliceIndex !== state.selectedSliceIndex) {
        state.selectedSliceIndex = st.sliceIndex;
        if (waveView) waveView.setSelectedSlice(st.sliceIndex);
        renderInspector();
      }
      updateTransportUi();
      renderPads();
    };

    // Show "Export to Folder" button if browser supports File System Access API (Chrome/Edge)
    if (typeof global.showDirectoryPicker === 'function') {
      $('btnExportFolder').classList.remove('hidden');
    }

    if (OctaSlice.pixelAnim) {
      pixelOled = new OctaSlice.pixelAnim.PixelOledController({
        heroCanvas: $('heroOledCanvas'),
        miniCanvas: $('pixelOledMini'),
        sliceCanvas: $('sliceOledCanvas'),
        dropCanvas: $('dropOledCanvas'),
      });
    }

    bindUiEvents();
    startAnimationLoop();
  }

  function populateQuantizeSelect() {
    const sel = $('otQuantize');
    sel.innerHTML = '';
    for (const opt of OctaSlice.ot.TRIG_QUANTIZE_TABLE) {
      const el = document.createElement('option');
      el.value = String(opt.byte);
      el.textContent = opt.label;
      if (opt.byte === 0x08) el.selected = true; // Default: 16 steps (1 Bar)
      sel.appendChild(el);
    }
  }

  function getActiveTrack() {
    return state.tracks.find((t) => t.id === state.activeTrackId) || null;
  }

  function getSelectedSlice() {
    const track = getActiveTrack();
    if (!track) return null;
    return track.slices[state.selectedSliceIndex] || null;
  }

  // === FILE LOADING & ANALYSIS ===
  async function handleFiles(fileList) {
    const files = Array.from(fileList || []).filter((f) =>
      /\.(wav|wave|aif|aiff|flac|mp3|ogg|m4a)$/i.test(f.name) || (f.type && f.type.startsWith('audio/'))
    );
    if (!files.length) {
      showToast('Please drop WAV or audio files.');
      return;
    }

    setBusy(true, `Analyzing ${files.length} track${files.length > 1 ? 's' : ''}...`);
    let lastAdded = null;

    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      setBusy(true, `[${i + 1}/${files.length}] Decoding & analyzing ${f.name}...`);
      try {
        // Yield briefly so UI updates status text smoothly
        await nextTick();
        const audio = await OctaSlice.wav.loadAudioForOctatrack(f);
        const track = buildAnalyzedTrack(f.name, audio);
        state.tracks.push(track);
        lastAdded = track;
        renderTrackList();
      } catch (err) {
        console.error('Failed to load track:', f.name, err);
        showToast(`Error loading ${f.name}: ${err.message}`);
      }
    }

    setBusy(false);
    if (lastAdded) {
      selectTrack(lastAdded.id);
      showToast(`Added ${files.length} track${files.length > 1 ? 's' : ''} — ${lastAdded.slices.length} slices ready @ ${lastAdded.bpm} BPM`);
    }
  }

  let demoCounter = 0;

  async function handleGenerateDemo() {
    const demoBpms = [130, 134, 128, 138, 126];
    const tempo = demoBpms[demoCounter % demoBpms.length];
    demoCounter++;
    setBusy(true, `Synthesizing ${tempo} BPM 64-bar Berlin Techno demo...`);
    await nextTick();
    try {
      const demo = OctaSlice.dsp.generateDemoTechnoTrack(tempo);
      const audio = {
        sampleRate: demo.sampleRate,
        channels: demo.channels,
        totalFrames: demo.totalFrames,
        duration: demo.totalFrames / demo.sampleRate,
        channelData: demo.channelData,
        originalWavInfo: {
          sampleRate: 44100,
          bitDepth: 16,
          channels: 2,
          isPCM: true,
          isOctatrackNative: true,
        },
        canKeepOriginalWav: true,
        originalFile: demo.file,
      };
      const track = buildAnalyzedTrack(demo.file.name, audio);
      state.tracks.push(track);
      selectTrack(track.id);
      showToast(`Demo techno track analyzed: ${track.bpm} BPM · ${track.slices.length} seamless slices!`);
    } catch (err) {
      console.error(err);
      showToast('Failed to generate demo: ' + err.message);
    } finally {
      setBusy(false);
    }
  }

  function parseBpmFromFilename(filename) {
    const m = String(filename || '').match(/(?:^|[\s_\-\[(])(\d{2,3}(?:\.\d)?)\s*bpm\b/i);
    if (!m) return null;
    const v = parseFloat(m[1]);
    return (v >= 60 && v <= 220) ? v : null;
  }

  function buildAnalyzedTrack(rawFilename, audio) {
    const mono = OctaSlice.wav.mixToMono(audio.channelData);
    const filenameBpmHint = parseBpmFromFilename(rawFilename);
    const analysisOptions = {
      strategy: 'progression',
      minLoopBars: 4,
      loopSpanMode: 'auto',
      sensitivity: 50,
      distinctMode: 'adjacent',
      targetSlices: 0,
      zeroCross: true,
      filenameBpmHint,
    };
    const analysis = OctaSlice.dsp.analyzeTrack(mono, audio.sampleRate, analysisOptions);

    return {
      id: 'trk_' + Math.random().toString(36).slice(2, 9),
      originalFilename: rawFilename,
      exportName: OctaSlice.wav.sanitizeOctatrackName(rawFilename),
      sampleRate: audio.sampleRate,
      channels: audio.channels,
      totalFrames: audio.totalFrames,
      duration: audio.duration,
      channelData: audio.channelData,
      mono,
      originalWavInfo: audio.originalWavInfo,
      canKeepOriginalWav: audio.canKeepOriginalWav,
      originalFile: audio.originalFile,
      bpm: analysis.bpm,
      bpmConfidence: analysis.bpmConfidence,
      grid: analysis.grid,
      features: analysis.features,
      barData: analysis.barData,
      slices: analysis.slices,
      analysisOptions,
      ot: {
        stretch: OctaSlice.ot.STRETCH_MODE.OFF,
        loop: OctaSlice.ot.LOOP_MODE.NORMAL,
        gainDb: 0,
        quantize: 0x08, // 16 steps = 1 Bar (matches Octatrack performance templates!)
      },
    };
  }

  function selectTrack(trackId) {
    engine.stop();
    state.activeTrackId = trackId;
    state.selectedSliceIndex = 0;
    const track = getActiveTrack();

    if (!track) {
      $('emptyStage').classList.remove('hidden');
      $('editorWorkspace').classList.add('hidden');
      waveView.setTrack(null, 0);
      renderTrackList();
      updateExportButtons();
      return;
    }

    $('emptyStage').classList.add('hidden');
    $('editorWorkspace').classList.remove('hidden');

    // Sync toolbar inputs
    $('inputTrackName').value = track.exportName;
    $('inputBpm').value = track.bpm;
    $('selectStrategy').value = track.analysisOptions.strategy;
    $('selectMinLoopBars').value = String(track.analysisOptions.minLoopBars || 4);
    $('selectLoopSpan').value = track.analysisOptions.loopSpanMode || 'auto';
    $('inputSensitivity').value = String(track.analysisOptions.sensitivity != null ? track.analysisOptions.sensitivity : 50);
    $('valSensitivity').textContent = `${$('inputSensitivity').value}%`;
    $('selectDistinctMode').value = track.analysisOptions.distinctMode || 'adjacent';
    $('selectTargetSlices').value = String(track.analysisOptions.targetSlices || 0);

    $('otStretch').value = String(track.ot.stretch);
    $('otLoop').value = String(track.ot.loop);
    $('otGain').value = String(track.ot.gainDb);
    $('otQuantize').value = String(track.ot.quantize);
    syncEngineQuantizeFromTrack(track);

    waveView.setTrack(track, 0);
    renderTrackList();
    renderPads();
    renderInspector();
    updateTransportUi();
    updateExportButtons();
  }

  function syncEngineQuantizeFromTrack(track) {
    if (!track) return;
    const steps = OctaSlice.ot.quantizeByteToSteps(track.ot.quantize);
    engine.quantizeSteps = steps;
    engine.quantize1Bar = steps > 0;
  }

  function applyOtQueuePreset(preset) {
    const track = getActiveTrack();
    if (!track) return;

    let needReslice = false;
    let label = '';

    if (preset === '4b_exact') {
      track.ot.quantize = 0x0C; // 64 Steps (4 Bars)
      $('selectMinLoopBars').value = '4';
      $('selectLoopSpan').value = 'exact';
      needReslice = true;
      label = '4B LOOP preset: Exact 4-bar loops + 64-step (4B) Trig Quantize';
    } else if (preset === '8b_exact') {
      track.ot.quantize = 0x0E; // 128 Steps (8 Bars)
      $('selectMinLoopBars').value = '8';
      $('selectLoopSpan').value = 'exact';
      needReslice = true;
      label = '8B LOOP preset: Exact 8-bar loops + 128-step (8B) Trig Quantize';
    } else if (preset === '4b_auto') {
      track.ot.quantize = 0x0C; // 64 Steps (4 Bars)
      $('selectMinLoopBars').value = '4';
      $('selectLoopSpan').value = 'auto';
      needReslice = true;
      label = '4B AUTO preset: 4B–8B loops + 64-step (4B) Trig Quantize';
    } else if (preset === '1b_dj') {
      track.ot.quantize = 0x08; // 16 Steps (1 Bar)
      label = '1B DJ preset: 16-step (1B) Trig Quantize';
    }

    $('otQuantize').value = String(track.ot.quantize);
    syncEngineQuantizeFromTrack(track);

    if (needReslice) {
      resliceActiveTrack(false);
    } else {
      renderInspector();
      updateTransportUi();
    }
    showToast(label);
  }

  function removeTrack(trackId) {
    const idx = state.tracks.findIndex((t) => t.id === trackId);
    if (idx < 0) return;
    if (state.activeTrackId === trackId) {
      engine.stop();
    }
    state.tracks.splice(idx, 1);
    if (state.activeTrackId === trackId) {
      const next = state.tracks[Math.min(idx, state.tracks.length - 1)];
      selectTrack(next ? next.id : null);
    } else {
      renderTrackList();
      updateExportButtons();
    }
  }

  function resliceActiveTrack(preserveGridOffset, silent) {
    const track = getActiveTrack();
    if (!track) return;
    engine.stop();

    const bpm = Math.max(60, Math.min(220, parseFloat($('inputBpm').value) || track.bpm));
    track.bpm = Math.round(bpm * 10) / 10;
    const minLoopBars = parseInt($('selectMinLoopBars').value, 10) || 4;
    const loopSpanMode = $('selectLoopSpan').value || 'auto';
    const sensitivity = parseInt($('inputSensitivity').value, 10) || 50;
    const distinctMode = $('selectDistinctMode').value || 'adjacent';

    track.analysisOptions = {
      strategy: $('selectStrategy').value,
      minLoopBars,
      loopSpanMode,
      sensitivity,
      distinctMode,
      targetSlices: parseInt($('selectTargetSlices').value, 10) || 0,
      zeroCross: true,
      manualBpm: track.bpm,
      gridOffsetFrames: preserveGridOffset ? track.grid.gridOffsetFrames : undefined,
    };

    const res = OctaSlice.dsp.resliceTrack(track.mono, track.sampleRate, track.features, track.analysisOptions);
    track.grid = res.grid;
    track.barData = res.barData;
    track.slices = res.slices;
    state.selectedSliceIndex = 0;

    waveView.setTrack(track, 0);
    renderTrackList();
    renderPads();
    renderInspector();
    if (!silent) {
      showToast(`Re-sliced: ${track.slices.length} slices (min ${minLoopBars}B · sens ${sensitivity}%)`);
    }
  }

  // === SLICE EDITING ===
  function recomputeSliceMetadata(track, s) {
    const g = track.grid;
    if (!g) return;
    s.startBar = Math.max(0, Math.round((s.start - g.gridOffsetFrames) / g.barFrames));
    s.loopBar = Math.max(s.startBar, Math.round((s.loop - g.gridOffsetFrames) / g.barFrames));
    s.endBar = Math.max(s.loopBar + 1, Math.round((s.end - g.gridOffsetFrames) / g.barFrames));

    if (track.barData && track.barData.bars.length) {
      const lb = Math.min(track.barData.bars.length - 1, s.loopBar);
      const lenB = Math.max(1, Math.min(track.barData.bars.length - lb, s.endBar - lb));
      s.quality = OctaSlice.dsp.scoreLoopCandidate(track.barData.bars, track.barData.stats, lb, lenB);
    }
  }

  function nudgeSelectedSlice(action) {
    const track = getActiveTrack();
    const s = getSelectedSlice();
    if (!track || !s) return;

    const [target, deltaStr] = action.split(':');
    const deltaBars = parseFloat(deltaStr);
    const barFrames = track.grid.barFrames;
    const deltaFrames = Math.round(deltaBars * barFrames);
    const total = track.totalFrames;

    const snap = (f) => OctaSlice.dsp.snapZeroCrossing(track.mono, Math.max(0, Math.min(total, f)), 120);

    if (target === 'start') {
      const maxS = s.loopEnabled ? s.loop : s.end - Math.round(barFrames * 0.5);
      s.start = snap(Math.min(maxS, Math.max(0, s.start + deltaFrames)));
    } else if (target === 'loop') {
      const nextL = Math.max(s.start, Math.min(s.end - Math.round(barFrames * 0.5), s.loop + deltaFrames));
      s.loop = snap(nextL);
      s.loopEnabled = true;
    } else if (target === 'shift') {
      // Shift entire loop window (Loop & End together, pulling Start if needed)
      const loopLen = s.end - s.loop;
      const newLoop = Math.max(0, Math.min(total - loopLen, s.loop + deltaFrames));
      const newEnd = newLoop + loopLen;
      s.loop = snap(newLoop);
      s.end = OctaSlice.dsp.snapZeroCrossing(track.mono, Math.min(total, s.loop + loopLen), 64);
      if (s.start > s.loop) s.start = s.loop;
    }

    recomputeSliceMetadata(track, s);
    if (engine.state.playing && engine.state.sliceIndex === state.selectedSliceIndex) {
      engine.updateActiveLoopBounds(s, track);
    }
    waveView.render();
    renderPads();
    renderInspector();
    renderTrackList();
  }

  function setSelectedLoopLength(mode) {
    const track = getActiveTrack();
    const s = getSelectedSlice();
    if (!track || !s) return;

    const barFrames = track.grid.barFrames;
    const currentBars = Math.max(0.5, (s.end - s.loop) / barFrames);
    let targetBars = currentBars;

    if (mode === 'half') targetBars = Math.max(0.5, currentBars * 0.5);
    else if (mode === 'double') targetBars = Math.min(32, currentBars * 2);
    else targetBars = parseFloat(mode);

    const exactEnd = Math.min(track.totalFrames, Math.round(s.loop + targetBars * barFrames));
    s.end = OctaSlice.dsp.snapZeroCrossing(track.mono, exactEnd, 64);
    if (s.end <= s.loop + 64) s.end = Math.min(track.totalFrames, exactEnd);

    recomputeSliceMetadata(track, s);
    if (engine.state.playing && engine.state.sliceIndex === state.selectedSliceIndex) {
      engine.updateActiveLoopBounds(s, track);
    }
    waveView.render();
    renderPads();
    renderInspector();
    renderTrackList();
  }

  function addSliceAtFrame(rawFrame) {
    const track = getActiveTrack();
    if (!track) return;
    if (track.slices.length >= OctaSlice.ot.MAX_SLICES) {
      showToast('Octatrack maximum is 64 slices per sample.');
      return;
    }

    const barFrames = track.grid.barFrames;
    const baseFrame = rawFrame != null
      ? rawFrame
      : track.slices.length
      ? Math.min(track.totalFrames - Math.round(barFrames * 2), track.slices[track.slices.length - 1].end)
      : track.grid.gridOffsetFrames;

    const start = waveView.snapFrame(baseFrame, false);
    const loop = start;
    const end = OctaSlice.dsp.snapZeroCrossing(
      track.mono,
      Math.min(track.totalFrames, Math.round(loop + barFrames * 4)),
      64
    );

    const newSlice = {
      id: 'sl_' + Math.random().toString(36).slice(2, 9),
      label: `CUSTOM ${track.slices.length + 1}`,
      start,
      loop,
      end: Math.max(loop + 1024, end),
      loopEnabled: true,
      quality: 85,
      startBar: 0,
      loopBar: 0,
      endBar: 4,
    };
    recomputeSliceMetadata(track, newSlice);

    track.slices.push(newSlice);
    track.slices.sort((a, b) => a.start - b.start);
    state.selectedSliceIndex = track.slices.indexOf(newSlice);

    waveView.setSelectedSlice(state.selectedSliceIndex);
    renderPads();
    renderInspector();
    renderTrackList();
    showToast(`Added Slice ${state.selectedSliceIndex + 1} (4-bar loop)`);
  }

  function deleteSelectedSlice() {
    const track = getActiveTrack();
    if (!track || track.slices.length <= 1) {
      showToast('Track needs at least 1 slice.');
      return;
    }
    engine.stop();
    track.slices.splice(state.selectedSliceIndex, 1);
    state.selectedSliceIndex = Math.max(0, Math.min(track.slices.length - 1, state.selectedSliceIndex));
    waveView.setSelectedSlice(state.selectedSliceIndex);
    renderPads();
    renderInspector();
    renderTrackList();
  }

  // === OCTATRACK BINARY BUILD & EXPORT ===
  function buildTrackOt(track) {
    return OctaSlice.ot.buildOtFile({
      totalFrames: track.totalFrames,
      sampleRate: track.sampleRate,
      bpm: track.bpm,
      stretch: track.ot.stretch,
      loop: track.ot.loop,
      gainDb: track.ot.gainDb,
      quantize: track.ot.quantize,
      trimStart: 0,
      trimEnd: track.totalFrames,
      loopPoint: 0,
      slices: track.slices,
    });
  }

  function getExportWavBlob(track, wavMode) {
    if (wavMode === 'auto' && track.canKeepOriginalWav && track.originalFile) {
      return track.originalFile;
    }
    const bitDepth = wavMode === 'pcm24' ? 24 : 16;
    return OctaSlice.wav.encodePcmWav(track.channelData, OctaSlice.wav.OT_SAMPLE_RATE, bitDepth);
  }

  function buildSetlistCheatSheet(tracks, prefixSlots) {
    const lines = [
      '================================================================================',
      'OCTASLICE STUDIO — OCTATRACK PRE-SLICED TRACK PACK',
      '================================================================================',
      `Generated: ${new Date().toISOString()}`,
      `Tracks: ${tracks.length} | Format: 44.1 kHz PCM WAV + 832-byte DPS1 SMPA .ot`,
      '',
      'OCTATRACK SETUP & 1-TAP QUANTIZED SLICE KEYBOARD RECIPE:',
      '  1. Copy all .wav and matching .ot files into your Octatrack AUDIO folder.',
      '  2. Load a track into a Static Slot (SRC -> Slot List).',
      '  3. Track setup: PLAYS FREE = OFF · SRC Setup -> SLIC = ON, LEN = SLICE, LOOP = AUTO.',
      '  4. Auto-start trig: Place a One-Shot Trig on Step 1 (FUNC + TRIG 1, Slice 1) and',
      '     nudge its microtiming slightly forward (+1/384: hold Trig 1 + tap RIGHT ARROW once)',
      '     so Step 1 does not collide with the quantized slice boundary!',
      '  5. Match Pattern Scale (FUNC + PAGE) to Q-Trig (e.g. 16/16 <-> 16, 64/64 <-> 64 or PLEN).',
      '  6. Exit REC, press PLAY, enter SLICE Trig Mode (FUNC + DOWN -> SLICE), and tap',
      '     Trigs 2..16 to queue switches hands-free. Looped slices trap in Loop -> End;',
      '     1-SHOT slices (0xFFFFFFFF) play Start -> End once (ideal for buildups/outros).',
      '--------------------------------------------------------------------------------',
      '',
    ];

    tracks.forEach((t, ti) => {
      const baseName = formatExportBaseName(t, ti, prefixSlots);
      const ot = buildTrackOt(t);
      const qTxt = OctaSlice.ot.quantizeLabel(t.ot.quantize);
      lines.push(`[SLOT ${String(ti + 1).padStart(2, '0')}] ${baseName}.wav (+ .ot, CHK ${ot.checksumHex})`);
      lines.push(`  BPM: ${t.bpm} | Duration: ${formatTime(t.duration)} | Slices: ${t.slices.length} | Stretch: ${stretchLabel(t.ot.stretch)} | Loop: ${loopLabel(t.ot.loop)} | Q-Trig: ${qTxt}`);
      t.slices.forEach((s, si) => {
        const barF = t.grid.barFrames;
        const leadB = Math.round(((s.loop - s.start) / barF) * 10) / 10;
        const loopB = Math.round(((s.end - s.loop) / barF) * 10) / 10;
        const modeTxt = s.loopEnabled ? `Lead ${leadB}B -> Loop ${loopB}B (${s.quality}%)` : `One-Shot ${Math.round(((s.end - s.start) / barF) * 10) / 10}B`;
        lines.push(`    S${String(si + 1).padStart(2, '0')}  ${s.label.padEnd(16)}  B${String(s.startBar + 1).padStart(3)} -> B${String(s.endBar + 1).padStart(3)}  | ${modeTxt}`);
      });
      lines.push('');
    });

    return lines.join('\n');
  }

  function formatExportBaseName(track, index, prefixSlots) {
    const clean = OctaSlice.wav.sanitizeOctatrackName(track.exportName || track.originalFilename);
    return prefixSlots ? `${String(index + 1).padStart(2, '0')}_${clean}` : clean;
  }

  function downloadSingleOt() {
    const track = getActiveTrack();
    if (!track) return;
    const ot = buildTrackOt(track);
    const blob = new Blob([ot.bytes], { type: 'application/octet-stream' });
    const clean = OctaSlice.wav.sanitizeOctatrackName(track.exportName);
    triggerDownload(blob, `${clean}.ot`);
    showToast(`Downloaded ${clean}.ot (832 B · CHK ${ot.checksumHex})`);
  }

  async function exportAllZip() {
    if (!state.tracks.length) return;
    const wavMode = $('exportWavMode').value;
    const prefixSlots = $('exportPrefixSlots').checked;
    const includeNotes = $('exportIncludeNotes').checked;

    setBusy(true, 'Building Octatrack pack...');
    await nextTick();

    try {
      const entries = [];
      const usedNames = new Set();

      for (let i = 0; i < state.tracks.length; i++) {
        const track = state.tracks[i];
        let base = formatExportBaseName(track, i, prefixSlots);
        let dedup = 2;
        while (usedNames.has(base.toLowerCase())) {
          base = `${formatExportBaseName(track, i, prefixSlots)}_${dedup++}`;
        }
        usedNames.add(base.toLowerCase());

        const ot = buildTrackOt(track);
        entries.push({ name: `${base}.ot`, data: ot.bytes });

        if (wavMode !== 'ot_only') {
          setBusy(true, `Preparing WAV [${i + 1}/${state.tracks.length}] ${base}.wav...`);
          await nextTick();
          const wavBlob = getExportWavBlob(track, wavMode);
          entries.push({ name: `${base}.wav`, data: wavBlob });
        }
      }

      if (includeNotes) {
        entries.push({
          name: 'SETLIST_SLICES.txt',
          data: buildSetlistCheatSheet(state.tracks, prefixSlots),
        });
      }

      const zipBlob = await OctaSlice.zip.createZipBlob(entries, (frac, txt) => {
        setBusy(true, `${Math.round(frac * 100)}% — ${txt}`);
      });

      const stamp = new Date().toISOString().slice(0, 10);
      const zipName = `OctaSlice_Pack_${state.tracks.length}tracks_${stamp}.zip`;
      triggerDownload(zipBlob, zipName);
      showToast(`Exported ${zipName} (${formatBytes(zipBlob.size)})`);
    } catch (err) {
      console.error('Export ZIP error:', err);
      showToast('Export failed: ' + err.message);
    } finally {
      setBusy(false);
    }
  }

  async function exportAllToFolder() {
    if (!state.tracks.length || typeof global.showDirectoryPicker !== 'function') return;
    const wavMode = $('exportWavMode').value;
    const prefixSlots = $('exportPrefixSlots').checked;
    const includeNotes = $('exportIncludeNotes').checked;

    let dirHandle;
    try {
      dirHandle = await global.showDirectoryPicker({ mode: 'readwrite' });
    } catch (_) {
      return; // User cancelled picker
    }

    setBusy(true, 'Writing files directly to folder...');
    try {
      const usedNames = new Set();
      for (let i = 0; i < state.tracks.length; i++) {
        const track = state.tracks[i];
        let base = formatExportBaseName(track, i, prefixSlots);
        let dedup = 2;
        while (usedNames.has(base.toLowerCase())) {
          base = `${formatExportBaseName(track, i, prefixSlots)}_${dedup++}`;
        }
        usedNames.add(base.toLowerCase());

        setBusy(true, `Writing [${i + 1}/${state.tracks.length}] ${base}.ot & .wav...`);
        const ot = buildTrackOt(track);
        const otHandle = await dirHandle.getFileHandle(`${base}.ot`, { create: true });
        const otStream = await otHandle.createWritable();
        await otStream.write(ot.bytes);
        await otStream.close();

        if (wavMode !== 'ot_only') {
          const wavBlob = getExportWavBlob(track, wavMode);
          const wavHandle = await dirHandle.getFileHandle(`${base}.wav`, { create: true });
          const wavStream = await wavHandle.createWritable();
          await wavStream.write(wavBlob);
          await wavStream.close();
        }
      }

      if (includeNotes) {
        const txtHandle = await dirHandle.getFileHandle('SETLIST_SLICES.txt', { create: true });
        const txtStream = await txtHandle.createWritable();
        await txtStream.write(buildSetlistCheatSheet(state.tracks, prefixSlots));
        await txtStream.close();
      }

      showToast(`Wrote ${state.tracks.length} Octatrack tracks directly to folder!`);
    } catch (err) {
      console.error('Folder export error:', err);
      showToast('Folder export failed: ' + err.message);
    } finally {
      setBusy(false);
    }
  }

  // === RENDERING UI ===
  function renderTrackList() {
    const container = $('trackList');
    $('crateCount').innerHTML = `Track crate <span class="pixel-count">/ ${String(state.tracks.length).padStart(2, '0')}</span>`;

    if (!state.tracks.length) {
      container.innerHTML =
        '<div class="track-list-empty">No tracks queued yet.<br/>Drop techno WAV files above to auto-slice into seamless Octatrack loops.</div>';
      return;
    }

    container.innerHTML = '';
    state.tracks.forEach((t, idx) => {
      const loopedSlices = t.slices.filter((s) => s.loopEnabled !== false);
      const avgQ = loopedSlices.length
        ? Math.round(loopedSlices.reduce((a, s) => a + (s.quality || 80), 0) / loopedSlices.length)
        : 0;
      const card = document.createElement('div');
      card.className = 'track-card' + (t.id === state.activeTrackId ? ' active' : '');
      card.innerHTML = `
        <div class="track-card-top">
          <span class="track-slot">${String(idx + 1).padStart(2, '0')}</span>
          <span class="track-name" title="${escapeHtml(t.originalFilename)}">${escapeHtml(t.exportName)}</span>
          <button class="track-remove" title="Remove track">×</button>
        </div>
        <div class="track-meta">
          <span class="pill">${t.bpm} BPM</span>
          <span class="pill cyan">${t.slices.length} slices · ${loopedSlices.length}L</span>
          <span class="pill ${avgQ >= 78 ? 'ok' : 'warn'}">${loopedSlices.length ? `${avgQ}% loop` : '1-shot'}</span>
          <span class="pill ${t.canKeepOriginalWav ? 'ok' : 'warn'}" title="${t.canKeepOriginalWav ? 'Octatrack native 44.1kHz PCM' : 'Will export as 44.1kHz PCM for Octatrack'}">${t.canKeepOriginalWav ? '44.1k ✓' : '→44.1k'}</span>
        </div>
      `;

      card.addEventListener('click', (e) => {
        if (e.target.closest('.track-remove')) {
          removeTrack(t.id);
          return;
        }
        if (t.id !== state.activeTrackId) {
          selectTrack(t.id);
        }
        // On mobile/tablet, auto-close crate drawer after choosing a track so waveform is immediately visible
        if (global.innerWidth <= 900) {
          $('sidebarCrate').classList.remove('mobile-open');
          const mobBtn = $('btnMobileCrateToggle');
          if (mobBtn) mobBtn.classList.remove('active');
          updateExportButtons();
        }
      });

      container.appendChild(card);
    });
  }

  function renderPads() {
    const track = getActiveTrack();
    const grid = $('padsGrid');
    if (!track) {
      grid.innerHTML = '';
      return;
    }

    $('padsHeaderTitle').innerHTML = `Slice triggers <span class="pixel-count">/ ${String(track.slices.length).padStart(2, '0')} OF 64</span>`;
    const covPct = computeCoveragePercent(track);
    const oledLeft = $('oledHeaderLeft');
    if (oledLeft) {
      oledLeft.textContent = `AED / SLICE MATRIX · ${covPct}% COVERED`;
    }
    grid.innerHTML = '';

    const playState = engine.getPlayheadInfo();
    const barF = track.grid ? track.grid.barFrames : 81415;

    track.slices.forEach((s, i) => {
      const isSel = i === state.selectedSliceIndex;
      const isPlaying = playState.playing && playState.sliceIndex === i;
      const isQueued = playState.queuedSliceIndex === i;
      const loopBars = ((s.end - (s.loopEnabled ? s.loop : s.start)) / barF).toFixed(1).replace(/\.0$/, '');
      const leadBars = s.loopEnabled ? Math.round(((s.loop - s.start) / barF) * 10) / 10 : 0;
      const qClass = s.quality >= 80 ? '' : s.quality >= 62 ? 'mid' : 'low';
      const keyHint = i < 9 ? String(i + 1) : i === 9 ? '0' : '';

      const pad = document.createElement('button');
      pad.className = 'slice-pad' +
        (isSel ? ' selected' : '') +
        (isPlaying ? (playState.inLoop ? ' playing-loop' : ' playing') : '') +
        (isQueued ? ' queued' : '');

      pad.innerHTML = `
        <div class="pad-top">
          <span class="pad-num">/ ${String(i + 1).padStart(2, '0')}</span>
          ${keyHint ? `<span class="pad-key">${keyHint}</span>` : `<span style="color:#666669">B${s.startBar + 1}</span>`}
        </div>
        <div class="pad-label">${escapeHtml(toTitleCase(s.label))}</div>
        <div class="pad-foot">
          <span>${s.loopEnabled ? (leadBars > 0 ? `${leadBars}B + ${loopBars}B` : `LOOP ${loopBars}B`) : `1-SHOT ${loopBars}B`}</span>
          <span class="q-dot ${s.loopEnabled ? qClass : 'mid'}">${s.loopEnabled ? `${s.quality}%` : 'S→E'}</span>
        </div>
      `;

      pad.addEventListener('click', () => {
        state.selectedSliceIndex = i;
        waveView.setSelectedSlice(i);
        renderInspector();
        engine.triggerSlice(track, i);
        renderPads();
      });

      grid.appendChild(pad);
    });
  }

  function renderInspector() {
    const track = getActiveTrack();
    const s = getSelectedSlice();
    if (!track || !s) return;

    const sr = track.sampleRate;
    const barF = track.grid.barFrames;
    const leadBars = Math.round(((s.loop - s.start) / barF) * 10) / 10;
    const loopBars = Math.round(((s.end - s.loop) / barF) * 10) / 10;

    $('inspHeaderTitle').innerHTML = `Slice inspector <span class="pixel-count">/ ${String(state.selectedSliceIndex + 1).padStart(2, '0')} · ${s.loopEnabled ? `${leadBars}B + ${loopBars}B` : '1-SHOT'}</span>`;
    $('inputSliceLabel').value = s.label;

    const qBadge = $('sliceQualityBadge');
    if (s.loopEnabled) {
      qBadge.textContent = `${s.quality}% LOOP`;
      qBadge.className = 'quality-badge' + (s.quality >= 80 ? '' : s.quality >= 62 ? ' mid' : ' low');
    } else {
      qBadge.textContent = '1-SHOT · S→E';
      qBadge.className = 'quality-badge mid';
    }
    const testSeamBtn = $('btnInspectorAudition');
    if (testSeamBtn) {
      testSeamBtn.disabled = !s.loopEnabled;
      testSeamBtn.title = s.loopEnabled
        ? 'Jump 1.6s before End to hear the End -> Loop wraparound (L)'
        : 'Disabled on 1-SHOT slice (enable Loop ON to add a loop point)';
    }

    $('valStartBar').textContent = `B${s.startBar + 1}`;
    $('valStartTime').textContent = formatTimePrecise(s.start / sr);
    $('valStartFrame').textContent = `${s.start.toLocaleString()} frm`;

    $('valLoopBar').textContent = s.loopEnabled ? `B${s.loopBar + 1}` : 'OFF';
    $('valLoopTime').textContent = s.loopEnabled ? formatTimePrecise(s.loop / sr) : 'DISABLED';
    $('valLoopFrame').textContent = s.loopEnabled ? `${s.loop.toLocaleString()} frm` : '0xFFFFFFFF';

    $('valEndBar').textContent = `B${s.endBar + 1}`;
    $('valEndTime').textContent = formatTimePrecise(s.end / sr);
    $('valEndFrame').textContent = `${s.end.toLocaleString()} frm`;

    const loopBtn = $('btnSliceLoopToggle');
    loopBtn.textContent = s.loopEnabled ? 'Loop ON' : 'Loop OFF';
    loopBtn.classList.toggle('active', s.loopEnabled);

    // WAV compatibility badge
    const compat = $('otWavCompatBadge');
    if (track.canKeepOriginalWav) {
      compat.textContent = `44.1kHz ${track.originalWavInfo.bitDepth}-bit PCM ✓`;
      compat.className = 'pill ok';
    } else {
      const origSr = track.originalWavInfo ? `${(track.originalWavInfo.sampleRate / 1000).toFixed(1)}kHz` : 'Non-PCM';
      compat.textContent = `${origSr} → 44.1kHz PCM`;
      compat.className = 'pill warn';
    }

    // Highlight matching Octatrack Queue preset button
    const minB = Number(track.analysisOptions.minLoopBars || 4);
    const spanMode = track.analysisOptions.loopSpanMode || 'auto';
    const qByte = track.ot.quantize;
    const activePreset =
      qByte === 0x0C && minB === 4 && spanMode === 'exact' ? '4b_exact' :
      qByte === 0x0E && minB === 8 && spanMode === 'exact' ? '8b_exact' :
      qByte === 0x0C && minB === 4 && spanMode === 'auto' ? '4b_auto' :
      qByte === 0x08 ? '1b_dj' : '';
    document.querySelectorAll('[data-ot-queue]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-ot-queue') === activePreset);
    });

    // Live 832-byte .ot verification readout (including exact OT tempo & bar length metadata!)
    const ot = buildTrackOt(track);
    const otBpm = (ot.tempoField / 24).toFixed(1).replace(/\.0$/, '');
    const otBars = (ot.trimLenField / 100).toFixed(2).replace(/\.00$/, '');
    $('otMetaSummary').textContent = `832B · ${ot.sliceCount} SL · ${otBpm} BPM · ${otBars}B`;
    $('otChecksumBadge').textContent = `CHK ${ot.checksumHex} ✓`;
  }

  function updateTransportUi() {
    const track = getActiveTrack();
    const hasTrack = !!track;
    const playing = engine.state.playing;
    const exiting = !!engine.state.exitingLoop;
    const nextIdx = engine.state.queuedSliceIndex;

    $('btnPlayToggle').disabled = !hasTrack;
    $('btnPrevSlice').disabled = !hasTrack;
    $('btnNextSlice').disabled = !hasTrack;
    $('btnExitLoop').disabled = !hasTrack;

    $('btnPlayToggle').textContent = playing ? '■ STOP' : '▶ PLAY';
    $('btnPlayToggle').classList.toggle('btn-solid', playing);
    $('btnPlayToggle').classList.toggle('btn-outline', !playing);

    $('btnExitLoop').classList.toggle('active', exiting);
    $('btnExitLoop').textContent = exiting
      ? (nextIdx >= 0 ? `EXIT → S${String(nextIdx + 1).padStart(2, '0')}` : 'EXIT → END')
      : 'EXIT LOOP ▶';

    const qShort = track ? OctaSlice.ot.quantizeShortLabel(track.ot.quantize) : '1B';
    const quantActive = engine.quantize1Bar && engine.quantizeSteps > 0;
    $('btnQuantLaunch').classList.toggle('active', quantActive);
    $('btnQuantLaunch').textContent = quantActive
      ? (qShort === 'DIRECT' ? 'QUANT 1B' : `QUANT ${qShort}`)
      : 'DIRECT';
  }

  function updateExportButtons() {
    const n = state.tracks.length;
    $('btnExportZip').disabled = n === 0 || state.busy;
    $('btnExportZip').textContent = n > 0 ? `Export Pack (${n})` : 'Export Pack (0)';
    $('btnExportFolder').disabled = n === 0 || state.busy;
    $('btnApplyAttrsAll').disabled = n < 2 || state.busy;
    const mobBtn = $('btnMobileCrateToggle');
    if (mobBtn) {
      const open = $('sidebarCrate').classList.contains('mobile-open');
      mobBtn.textContent = `CRATE (${n}) ${open ? '▴' : '▾'}`;
    }
  }

  function startAnimationLoop() {
    let lastPadPhase = '';

    function tick(nowMs) {
      const track = getActiveTrack();
      const info = engine.getPlayheadInfo();

      if (pixelOled) {
        pixelOled.render(nowMs || performance.now(), {
          track,
          slice: track ? track.slices[state.selectedSliceIndex] : null,
          playhead: info,
          busy: state.busy,
        });
      }

      if (waveView && track) {
        waveView.setPlayhead(info);
        if (info.playing) {
          waveView.render();
        }
      }

      // Update LCD readout
      const led = $('lcdLed');
      const txt = $('lcdText');
      if (!track) {
        led.className = 'lcd-led';
        txt.textContent = 'READY — DROP WAV TRACKS';
      } else if (info.playing) {
        const barNum = Math.max(1, Math.floor((info.frame - track.grid.gridOffsetFrames) / track.grid.barFrames) + 1);
        const beatNum = Math.max(1, Math.floor(((info.frame - track.grid.gridOffsetFrames) % track.grid.barFrames) / track.grid.beatFrames) + 1);
        const phaseTag = info.exitingLoop
          ? (info.queuedSliceIndex >= 0 ? `EXIT → S${String(info.queuedSliceIndex + 1).padStart(2, '0')}` : 'EXIT → END')
          : info.queuedSliceIndex >= 0
          ? `NEXT S${String(info.queuedSliceIndex + 1).padStart(2, '0')}`
          : info.inLoop
          ? `LOOP ×${info.loopCount}`
          : engine.state.loopEnabled
          ? 'LEAD-IN'
          : '1-SHOT';

        led.className = 'lcd-led ' + (info.exitingLoop || info.queuedSliceIndex >= 0 ? 'queued' : info.inLoop ? 'looping' : 'leadin');
        const slTxt = info.sliceIndex >= 0 ? `S${String(info.sliceIndex + 1).padStart(2, '0')}` : 'FREE';
        txt.innerHTML = `<strong>${slTxt}</strong> · BAR ${String(barNum).padStart(3, '0')}.${beatNum} · <strong>${phaseTag}</strong>`;

        // Refresh pad border color cleanly when crossing from LEAD-IN into LOOPING
        const key = `${info.sliceIndex}:${info.inLoop}:${info.queuedSliceIndex}`;
        if (key !== lastPadPhase) {
          lastPadPhase = key;
          renderPads();
        }
      } else {
        led.className = 'lcd-led';
        txt.innerHTML = `<strong>${track.bpm} BPM</strong> · ${track.slices.length} SLICES · ${formatTime(track.duration)}`;
        if (lastPadPhase !== 'stopped') {
          lastPadPhase = 'stopped';
          renderPads();
        }
      }

      rafId = requestAnimationFrame(tick);
    }

    rafId = requestAnimationFrame(tick);
  }

  // === EVENT BINDING ===
  function bindUiEvents() {
    const fileInput = $('fileInput');
    const dropzone = $('dropzone');
    const overlay = $('globalDropOverlay');

    dropzone.addEventListener('click', () => fileInput.click());
    $('btnHeroBrowse').addEventListener('click', () => fileInput.click());
    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files.length) {
        handleFiles(e.target.files);
        e.target.value = '';
      }
    });

    $('btnHeroDemo').addEventListener('click', handleGenerateDemo);
    $('btnAddDemoSidebar').addEventListener('click', handleGenerateDemo);

    // Drag and drop anywhere on window
    let dragCounter = 0;
    window.addEventListener('dragenter', (e) => {
      e.preventDefault();
      dragCounter++;
      overlay.classList.add('visible');
      if (pixelOled) pixelOled.isDropHover = true;
    });
    window.addEventListener('dragover', (e) => {
      e.preventDefault();
    });
    window.addEventListener('dragleave', (e) => {
      e.preventDefault();
      dragCounter = Math.max(0, dragCounter - 1);
      if (dragCounter === 0) {
        overlay.classList.remove('visible');
        if (pixelOled) pixelOled.isDropHover = false;
      }
    });
    window.addEventListener('drop', (e) => {
      e.preventDefault();
      dragCounter = 0;
      overlay.classList.remove('visible');
      if (pixelOled) pixelOled.isDropHover = false;
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files.length) {
        handleFiles(e.dataTransfer.files);
      }
    });

    // Transport buttons
    $('btnPlayToggle').addEventListener('click', () => {
      const track = getActiveTrack();
      if (!track) return;
      if (engine.state.playing) engine.stop();
      else engine.triggerSlice(track, state.selectedSliceIndex, { immediate: true });
    });

    $('btnPrevSlice').addEventListener('click', () => stepSlice(-1));
    $('btnNextSlice').addEventListener('click', () => stepSlice(1));

    const doExitLoop = () => {
      const track = getActiveTrack();
      if (!track) return;
      if (!engine.state.playing || engine.state.mode !== 'slice') {
        // If stopped, start playing selected slice and immediately arm natural breakout at End!
        engine.triggerSlice(track, state.selectedSliceIndex, { immediate: true });
      }
      engine.exitLoopNaturally(track);
      updateTransportUi();
      renderPads();
    };
    $('btnExitLoop').addEventListener('click', doExitLoop);

    const doAuditionSeam = () => {
      const track = getActiveTrack();
      if (!track) return;
      engine.triggerSlice(track, state.selectedSliceIndex, { immediate: true, auditionSeam: true });
    };
    $('btnInspectorAudition').addEventListener('click', doAuditionSeam);

    $('btnQuantLaunch').addEventListener('click', () => {
      const track = getActiveTrack();
      if (engine.quantize1Bar && engine.quantizeSteps > 0) {
        engine.quantize1Bar = false;
      } else {
        engine.quantize1Bar = true;
        if (engine.quantizeSteps <= 0) engine.quantizeSteps = 16;
      }
      updateTransportUi();
      const qShort = track && engine.quantizeSteps === OctaSlice.ot.quantizeByteToSteps(track.ot.quantize)
        ? OctaSlice.ot.quantizeLabel(track.ot.quantize)
        : '16 Steps (1 Bar)';
      showToast(engine.quantize1Bar ? `Live trigger quantized: ${qShort}` : 'Direct instant slice triggering');
    });

    // Track toolbar controls
    $('inputTrackName').addEventListener('input', (e) => {
      const track = getActiveTrack();
      if (!track) return;
      track.exportName = e.target.value;
      renderTrackList();
    });

    $('inputBpm').addEventListener('change', () => resliceActiveTrack(false));
    $('btnBpmHalf').addEventListener('click', () => {
      const v = parseFloat($('inputBpm').value);
      if (v >= 120) {
        $('inputBpm').value = (v / 2).toFixed(1).replace(/\.0$/, '');
        resliceActiveTrack(false);
      }
    });
    $('btnBpmDouble').addEventListener('click', () => {
      const v = parseFloat($('inputBpm').value);
      if (v <= 110) {
        $('inputBpm').value = (v * 2).toFixed(1).replace(/\.0$/, '');
        resliceActiveTrack(false);
      }
    });
    $('btnGridBack').addEventListener('click', () => nudgeBeatGrid(-1));
    $('btnGridFwd').addEventListener('click', () => nudgeBeatGrid(1));

    $('btnReanalyze').addEventListener('click', () => resliceActiveTrack(false));
    $('selectStrategy').addEventListener('change', () => resliceActiveTrack(true));
    $('selectMinLoopBars').addEventListener('change', () => resliceActiveTrack(true));
    $('selectLoopSpan').addEventListener('change', () => resliceActiveTrack(true));
    $('selectDistinctMode').addEventListener('change', () => resliceActiveTrack(true));
    $('selectTargetSlices').addEventListener('change', () => resliceActiveTrack(true));
    $('inputSensitivity').addEventListener('input', (e) => {
      $('valSensitivity').textContent = `${e.target.value}%`;
      resliceActiveTrack(true, true);
    });
    $('btnDownloadSingleOt').addEventListener('click', downloadSingleOt);

    // Waveform controls
    $('btnZoomIn').addEventListener('click', () => waveView.zoomIn());
    $('btnZoomOut').addEventListener('click', () => waveView.zoomOut());
    $('btnZoomFit').addEventListener('click', () => waveView.zoomFit());
    $('btnZoomSlice').addEventListener('click', () => waveView.zoomToSlice(state.selectedSliceIndex));
    $('selectSnap').addEventListener('change', (e) => {
      waveView.snapMode = e.target.value;
    });
    $('btnAddSlice').addEventListener('click', () => addSliceAtFrame(null));

    // Slice inspector controls
    $('inputSliceLabel').addEventListener('input', (e) => {
      const s = getSelectedSlice();
      if (!s) return;
      s.label = e.target.value;
      renderPads();
    });

    $('btnDeleteSlice').addEventListener('click', deleteSelectedSlice);

    $('btnStartEqLoop').addEventListener('click', () => {
      const track = getActiveTrack();
      const s = getSelectedSlice();
      if (!track || !s) return;
      s.start = s.loop;
      recomputeSliceMetadata(track, s);
      waveView.render();
      renderPads();
      renderInspector();
    });

    $('btnSliceLoopToggle').addEventListener('click', () => {
      const track = getActiveTrack();
      const s = getSelectedSlice();
      if (!track || !s) return;
      s.loopEnabled = !s.loopEnabled;
      if (s.loopEnabled && s.loop <= s.start && track.grid) {
        const minB = parseInt($('selectMinLoopBars').value, 10) || 4;
        const targetL = s.end - Math.round(minB * track.grid.barFrames);
        if (targetL > s.start + 64) {
          s.loop = OctaSlice.dsp.snapZeroCrossing(track.mono, targetL, 64);
        }
      }
      recomputeSliceMetadata(track, s);
      if (engine.state.playing && engine.state.sliceIndex === state.selectedSliceIndex) {
        engine.updateActiveLoopBounds(s, track);
      }
      waveView.render();
      renderPads();
      renderInspector();
      renderTrackList();
    });

    document.querySelectorAll('[data-nudge]').forEach((btn) => {
      btn.addEventListener('click', () => nudgeSelectedSlice(btn.getAttribute('data-nudge')));
    });

    document.querySelectorAll('[data-looplen]').forEach((btn) => {
      btn.addEventListener('click', () => setSelectedLoopLength(btn.getAttribute('data-looplen')));
    });

    // .ot attributes
    $('otStretch').addEventListener('change', (e) => {
      const track = getActiveTrack();
      if (track) { track.ot.stretch = parseInt(e.target.value, 10); renderInspector(); }
    });
    $('otLoop').addEventListener('change', (e) => {
      const track = getActiveTrack();
      if (track) {
        track.ot.loop = parseInt(e.target.value, 10);
        if (engine.state.playing && engine.state.sliceIndex >= 0 && track.slices[engine.state.sliceIndex]) {
          engine.updateActiveLoopBounds(track.slices[engine.state.sliceIndex], track);
        }
        renderInspector();
      }
    });
    $('otGain').addEventListener('change', (e) => {
      const track = getActiveTrack();
      if (track) { track.ot.gainDb = parseFloat(e.target.value); renderInspector(); }
    });
    $('otQuantize').addEventListener('change', (e) => {
      const track = getActiveTrack();
      if (track) {
        track.ot.quantize = parseInt(e.target.value, 10);
        syncEngineQuantizeFromTrack(track);
        renderInspector();
        updateTransportUi();
      }
    });

    document.querySelectorAll('[data-ot-queue]').forEach((btn) => {
      btn.addEventListener('click', () => applyOtQueuePreset(btn.getAttribute('data-ot-queue')));
    });

    $('btnApplyAttrsAll').addEventListener('click', () => {
      const active = getActiveTrack();
      if (!active) return;
      state.tracks.forEach((t) => {
        t.ot = { ...active.ot };
      });
      showToast(`Applied .ot attributes to all ${state.tracks.length} tracks`);
    });

    // Mobile / iPad collapsible Track Crate toggle
    const mobCrateBtn = $('btnMobileCrateToggle');
    if (mobCrateBtn) {
      mobCrateBtn.addEventListener('click', () => {
        const sb = $('sidebarCrate');
        const isOpen = sb.classList.toggle('mobile-open');
        mobCrateBtn.classList.toggle('active', isOpen);
        updateExportButtons();
      });
    }

    // Export actions
    $('btnExportZip').addEventListener('click', exportAllZip);
    $('btnExportFolder').addEventListener('click', exportAllToFolder);

    // Keyboard shortcuts (Hardware-feel live triggering!)
    window.addEventListener('keydown', (e) => {
      const tag = e.target && e.target.tagName;
      if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

      const track = getActiveTrack();
      if (!track) return;

      if (e.code === 'Space') {
        e.preventDefault();
        if (engine.state.playing) engine.stop();
        else engine.triggerSlice(track, state.selectedSliceIndex, { immediate: true });
      } else if (e.key === '[') {
        e.preventDefault();
        stepSlice(-1);
      } else if (e.key === ']') {
        e.preventDefault();
        stepSlice(1);
      } else if (e.key === 'l' || e.key === 'L') {
        e.preventDefault();
        engine.triggerSlice(track, state.selectedSliceIndex, { immediate: true, auditionSeam: true });
      } else if (e.key === 'Enter' || e.key === 'n' || e.key === 'N') {
        e.preventDefault();
        doExitLoop();
      } else if (/^[0-9]$/.test(e.key)) {
        const idx = e.key === '0' ? 9 : parseInt(e.key, 10) - 1;
        if (idx < track.slices.length) {
          state.selectedSliceIndex = idx;
          waveView.setSelectedSlice(idx);
          renderInspector();
          engine.triggerSlice(track, idx);
          renderPads();
        }
      }
    });
  }

  function stepSlice(dir) {
    const track = getActiveTrack();
    if (!track || !track.slices.length) return;
    const next = Math.max(0, Math.min(track.slices.length - 1, state.selectedSliceIndex + dir));
    state.selectedSliceIndex = next;
    waveView.setSelectedSlice(next);
    renderInspector();
    if (engine.state.playing) {
      engine.triggerSlice(track, next);
    }
    renderPads();
  }

  function nudgeBeatGrid(beats) {
    const track = getActiveTrack();
    if (!track || !track.grid) return;
    const nextOff = Math.max(0, Math.round(track.grid.gridOffsetFrames + beats * track.grid.beatFrames));
    track.grid.gridOffsetFrames = nextOff;
    resliceActiveTrack(true);
  }

  // === UTILITIES ===
  function setBusy(isBusy, msg) {
    state.busy = isBusy;
    if (isBusy && msg) {
      $('lcdLed').className = 'lcd-led queued';
      $('lcdText').textContent = msg;
    }
    updateExportButtons();
  }

  function showToast(msg) {
    const el = $('toast');
    el.textContent = msg;
    el.classList.add('show');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), 3200);
  }

  function triggerDownload(blob, filename) {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => {
      a.remove();
      URL.revokeObjectURL(url);
    }, 1500);
  }

  function formatTime(sec) {
    const s = Math.max(0, Math.floor(sec));
    const m = Math.floor(s / 60);
    const r = s % 60;
    return `${String(m).padStart(2, '0')}:${String(r).padStart(2, '0')}`;
  }

  function formatTimePrecise(sec) {
    const s = Math.max(0, sec);
    const m = Math.floor(s / 60);
    const r = (s % 60).toFixed(2).padStart(5, '0');
    return `${String(m).padStart(2, '0')}:${r}`;
  }

  function formatBytes(b) {
    if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
    if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
    return b + ' B';
  }

  function stretchLabel(v) {
    return v === 0 ? 'OFF' : v === 2 ? 'NORMAL' : 'BEAT';
  }

  function loopLabel(v) {
    return v === 0 ? 'OFF' : v === 1 ? 'NORMAL' : 'PING-PONG';
  }

  function computeCoveragePercent(track) {
    if (!track || !track.slices.length || !track.totalFrames) return 0;
    const intervals = track.slices
      .map((s) => [Math.max(0, s.start), Math.min(track.totalFrames, s.end)])
      .sort((a, b) => a[0] - b[0]);
    let covered = 0;
    let curStart = intervals[0][0];
    let curEnd = intervals[0][1];
    for (let i = 1; i < intervals.length; i++) {
      const [a, b] = intervals[i];
      if (a <= curEnd) {
        if (b > curEnd) curEnd = b;
      } else {
        covered += Math.max(0, curEnd - curStart);
        curStart = a;
        curEnd = b;
      }
    }
    covered += Math.max(0, curEnd - curStart);
    return Math.min(100, Math.round((covered / track.totalFrames) * 100));
  }

  function toTitleCase(str) {
    return String(str)
      .toLowerCase()
      .replace(/(^|\s|\/|-)([a-z])/g, (_, sep, ch) => sep + ch.toUpperCase());
  }

  function escapeHtml(str) {
    return String(str).replace(/[&<>"']/g, (ch) => ({
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    }[ch]));
  }

  function nextTick() {
    return new Promise((resolve) => setTimeout(resolve, 20));
  }

  // Expose minimal debug/test hook
  OctaSlice.app = { state, engine, handleGenerateDemo, exportAllZip, buildTrackOt };

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', init);
  } else {
    init();
  }
})(window);
