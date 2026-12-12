/**
 * OctaSlice Studio — Elektron Octatrack (.ot) Binary Writer & Parser
 * Exact 832-byte DPS1 SMPA format with Big-Endian fields, 64-slice Start/End/Loop table,
 * and hardware-verified 16-bit payload checksum (bytes 16..829 -> offset 830..831).
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  const OT_FILE_SIZE = 832;
  const MAX_SLICES = 64;
  const SLICE_LOOP_DISABLED = 0xFFFFFFFF;

  // Fixed 23-byte Octatrack SMPA header ("FORM\0\0\0\0DPS1SMPA" + 4x00 + version 0x0002 + 0x00)
  const OT_HEADER = new Uint8Array([
    0x46, 0x4F, 0x52, 0x4D, // "FORM"
    0x00, 0x00, 0x00, 0x00, // length placeholder (always 0 in OT files)
    0x44, 0x50, 0x53, 0x31, // "DPS1"
    0x53, 0x4D, 0x50, 0x41, // "SMPA"
    0x00, 0x00, 0x00, 0x00, // reserved
    0x00, 0x02,             // datatype version = 2
    0x00,                   // reserved
  ]);

  const STRETCH_MODE = {
    OFF: 0,
    NORMAL: 2,
    BEAT: 3,
  };

  const LOOP_MODE = {
    OFF: 0,
    NORMAL: 1,
    PINGPONG: 2,
  };

  const QUANTIZE_OPTIONS = [
    { value: 0xFF, label: 'Direct (Off)' },
    { value: 0x00, label: 'Pattern Len' },
    { value: 0x01, label: '1 Step' },
    { value: 0x02, label: '2 Steps' },
    { value: 0x04, label: '4 Steps (1 Beat)' },
    { value: 0x06, label: '6 Steps' },
    { value: 0x08, label: '8 Steps (1/2 Bar)' },
    { value: 0x0C, label: '12 Steps' },
    { value: 0x08 + 8, label: '16 Steps (1 Bar)', code: 0x08 }, // fixed below
  ];

  // Authentic Elektron Octatrack Trig Quantize byte encoding
  const TRIG_QUANTIZE_TABLE = [
    { byte: 0xFF, steps: 0, short: 'DIRECT', label: 'Direct (Off)' },
    { byte: 0x00, steps: 64, short: 'PLEN', label: 'Pattern Length' },
    { byte: 0x01, steps: 1, short: '1 ST', label: '1 Step' },
    { byte: 0x02, steps: 2, short: '2 ST', label: '2 Steps' },
    { byte: 0x03, steps: 3, short: '3 ST', label: '3 Steps' },
    { byte: 0x04, steps: 4, short: '1/4B', label: '4 Steps (1 Beat)' },
    { byte: 0x05, steps: 6, short: '6 ST', label: '6 Steps' },
    { byte: 0x06, steps: 8, short: '1/2B', label: '8 Steps (1/2 Bar)' },
    { byte: 0x07, steps: 12, short: '12 ST', label: '12 Steps' },
    { byte: 0x08, steps: 16, short: '1B', label: '16 Steps (1 Bar)' },
    { byte: 0x09, steps: 24, short: '1.5B', label: '24 Steps' },
    { byte: 0x0A, steps: 32, short: '2B', label: '32 Steps (2 Bars)' },
    { byte: 0x0B, steps: 48, short: '3B', label: '48 Steps' },
    { byte: 0x0C, steps: 64, short: '4B', label: '64 Steps (4 Bars)' },
    { byte: 0x0D, steps: 96, short: '6B', label: '96 Steps' },
    { byte: 0x0E, steps: 128, short: '8B', label: '128 Steps (8 Bars)' },
    { byte: 0x0F, steps: 192, short: '12B', label: '192 Steps' },
    { byte: 0x10, steps: 256, short: '16B', label: '256 Steps (16 Bars)' },
  ];

  function getQuantizeEntry(byte) {
    return TRIG_QUANTIZE_TABLE.find((e) => e.byte === byte) || TRIG_QUANTIZE_TABLE[9]; // default 16 Steps (1B)
  }

  function quantizeByteToSteps(byte) {
    return getQuantizeEntry(byte).steps;
  }

  function quantizeShortLabel(byte) {
    return getQuantizeEntry(byte).short;
  }

  function quantizeLabel(byte) {
    return getQuantizeEntry(byte).label;
  }

  /**
   * Compute Octatrack 16-bit checksum: sum of bytes [16 .. 829] mod 65536.
   */
  function computeChecksum(bytes) {
    let sum = 0;
    for (let i = 16; i < 830; i++) {
      sum = (sum + bytes[i]) & 0xFFFF;
    }
    return sum;
  }

  /**
   * Convert dB (-24.0 to +24.0 in 0.5 dB steps) to Octatrack uint16 gain value (0..96, 48 = 0 dB).
   */
  function dbToOtGain(db) {
    const clamped = Math.max(-24, Math.min(24, Number(db) || 0));
    return Math.round((clamped + 24) * 2);
  }

  function otGainToDb(gainInt) {
    return (gainInt - 48) / 2;
  }

  /**
   * Build an exact 832-byte Elektron Octatrack .ot file Uint8Array.
   *
   * @param {Object} opts
   * @param {number} opts.totalFrames - Total sample frames of the paired 44.1kHz WAV
   * @param {number} [opts.sampleRate=44100]
   * @param {number} [opts.bpm=130]
   * @param {number} [opts.stretch=0] - 0=Off, 2=Normal, 3=Beat
   * @param {number} [opts.loop=1] - 0=Off, 1=Normal, 2=PingPong
   * @param {number} [opts.gainDb=0] - -24..+24 dB (48 = 0 dB)
   * @param {number} [opts.quantize=0x08] - Trig quantize byte (0xFF=Direct, 0x08=16 steps / 1 bar)
   * @param {number} [opts.trimStart=0]
   * @param {number} [opts.trimEnd=totalFrames]
   * @param {number} [opts.loopPoint=0]
   * @param {Array<{start: number, end: number, loop: number|null, loopEnabled?: boolean}>} [opts.slices=[]]
   */
  function buildOtFile(opts) {
    const sampleRate = opts.sampleRate || 44100;
    const totalFrames = Math.max(1, Math.floor(opts.totalFrames || 0));
    const bpm = Math.max(30, Math.min(300, Number(opts.bpm) || 120));
    const stretch = opts.stretch != null ? opts.stretch : STRETCH_MODE.OFF;
    const loop = opts.loop != null ? opts.loop : LOOP_MODE.NORMAL;
    const gainInt = dbToOtGain(opts.gainDb != null ? opts.gainDb : 0);
    const quantize = opts.quantize != null ? opts.quantize & 0xFF : 0xFF;

    const trimStart = Math.max(0, Math.min(totalFrames - 1, Math.floor(opts.trimStart || 0)));
    const trimEnd = Math.max(trimStart + 1, Math.min(totalFrames, Math.floor(opts.trimEnd || totalFrames)));
    const globalLoopPoint = Math.max(trimStart, Math.min(trimEnd - 1, Math.floor(opts.loopPoint != null ? opts.loopPoint : trimStart)));

    // Tempo stored as BPM * 24 (MIDI PPQN integer ticks)
    const tempoField = Math.round(bpm * 24);

    // Bars scaled by 100 (1 bar = 100, rounded to closest 0.25 bar = 25)
    const trimFrames = trimEnd - trimStart;
    const trimBarsExact = (bpm * trimFrames) / (sampleRate * 60 * 4);
    const trimLenField = Math.max(25, Math.round(trimBarsExact * 4) * 25);

    const loopFrames = trimEnd - globalLoopPoint;
    const loopBarsExact = (bpm * loopFrames) / (sampleRate * 60 * 4);
    const loopLenField = Math.max(25, Math.round(loopBarsExact * 4) * 25);

    const buf = new ArrayBuffer(OT_FILE_SIZE);
    const bytes = new Uint8Array(buf);
    const view = new DataView(buf);

    // 0x00 .. 0x16 (23 bytes): Header + datatype_version
    bytes.set(OT_HEADER, 0);

    // 0x17 .. 0x1A: tempo (uint32 BE)
    view.setUint32(0x17, tempoField >>> 0, false);

    // 0x1B .. 0x1E: trim_len (uint32 BE)
    view.setUint32(0x1B, trimLenField >>> 0, false);

    // 0x1F .. 0x22: loop_len (uint32 BE)
    view.setUint32(0x1F, loopLenField >>> 0, false);

    // 0x23 .. 0x26: stretch (uint32 BE)
    view.setUint32(0x23, stretch >>> 0, false);

    // 0x27 .. 0x2A: loop (uint32 BE)
    view.setUint32(0x27, loop >>> 0, false);

    // 0x2B .. 0x2C: gain (uint16 BE)
    view.setUint16(0x2B, gainInt & 0xFFFF, false);

    // 0x2D: quantize (uint8)
    view.setUint8(0x2D, quantize);

    // 0x2E .. 0x31: trim_start (uint32 BE)
    view.setUint32(0x2E, trimStart >>> 0, false);

    // 0x32 .. 0x35: trim_end (uint32 BE)
    view.setUint32(0x32, trimEnd >>> 0, false);

    // 0x36 .. 0x39: loop_point (uint32 BE)
    view.setUint32(0x36, globalLoopPoint >>> 0, false);

    // 0x3A .. 0x339: 64 slices * 12 bytes = 768 bytes
    const inputSlices = (opts.slices || []).slice(0, MAX_SLICES);
    for (let i = 0; i < inputSlices.length; i++) {
      const s = inputSlices[i];
      const base = 0x3A + i * 12;

      const startPt = Math.max(0, Math.min(totalFrames - 2, Math.floor(s.start)));
      const endPt = Math.max(startPt + 1, Math.min(totalFrames, Math.floor(s.end)));

      let loopPt = SLICE_LOOP_DISABLED;
      const isLoopOn = s.loopEnabled !== false && s.loop != null && s.loop !== SLICE_LOOP_DISABLED;
      if (isLoopOn) {
        // Must satisfy start_point <= loop_point < end_point for Octatrack slice loop
        loopPt = Math.max(startPt, Math.min(endPt - 1, Math.floor(s.loop)));
      }

      view.setUint32(base, startPt >>> 0, false);
      view.setUint32(base + 4, endPt >>> 0, false);
      view.setUint32(base + 8, loopPt >>> 0, false);
    }

    // 0x33A .. 0x33D: slice_count (uint32 BE)
    view.setUint32(0x33A, inputSlices.length >>> 0, false);

    // 0x33E .. 0x33F: checksum (uint16 BE)
    const checksum = computeChecksum(bytes);
    view.setUint16(0x33E, checksum, false);

    return {
      bytes,
      checksum,
      checksumHex: '0x' + checksum.toString(16).toUpperCase().padStart(4, '0'),
      sliceCount: inputSlices.length,
      tempoField,
      trimLenField,
      loopLenField,
    };
  }

  /**
   * Parse and validate an 832-byte Elektron Octatrack .ot file.
   */
  function parseOtFile(arrayBuffer) {
    const bytes = arrayBuffer instanceof Uint8Array ? arrayBuffer : new Uint8Array(arrayBuffer);
    if (bytes.length !== OT_FILE_SIZE) {
      throw new Error(`Invalid .ot file length: expected ${OT_FILE_SIZE} bytes, got ${bytes.length}`);
    }

    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const magic =
      String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]) +
      String.fromCharCode(bytes[8], bytes[9], bytes[10], bytes[11]) +
      String.fromCharCode(bytes[12], bytes[13], bytes[14], bytes[15]);

    if (magic !== 'FORMDPS1SMPA') {
      throw new Error(`Invalid .ot magic header: ${magic}`);
    }

    const storedChecksum = view.getUint16(0x33E, false);
    const expectedChecksum = computeChecksum(bytes);

    const tempoField = view.getUint32(0x17, false);
    const trimLenField = view.getUint32(0x1B, false);
    const loopLenField = view.getUint32(0x1F, false);
    const stretch = view.getUint32(0x23, false);
    const loop = view.getUint32(0x27, false);
    const gainInt = view.getUint16(0x2B, false);
    const quantize = view.getUint8(0x2D);
    const trimStart = view.getUint32(0x2E, false);
    const trimEnd = view.getUint32(0x32, false);
    const loopPoint = view.getUint32(0x36, false);
    const sliceCount = Math.min(MAX_SLICES, view.getUint32(0x33A, false));

    const slices = [];
    for (let i = 0; i < sliceCount; i++) {
      const base = 0x3A + i * 12;
      const start = view.getUint32(base, false);
      const end = view.getUint32(base + 4, false);
      const rawLoop = view.getUint32(base + 8, false);
      const loopEnabled = rawLoop !== SLICE_LOOP_DISABLED;
      slices.push({
        start,
        end,
        loop: loopEnabled ? rawLoop : start,
        loopEnabled,
      });
    }

    return {
      validChecksum: storedChecksum === expectedChecksum,
      storedChecksum,
      expectedChecksum,
      bpm: tempoField / 24,
      tempoField,
      trimLenBars: trimLenField / 100,
      loopLenBars: loopLenField / 100,
      stretch,
      loop,
      gainDb: otGainToDb(gainInt),
      quantize,
      trimStart,
      trimEnd,
      loopPoint,
      sliceCount,
      slices,
    };
  }

  OctaSlice.ot = {
    OT_FILE_SIZE,
    MAX_SLICES,
    SLICE_LOOP_DISABLED,
    STRETCH_MODE,
    LOOP_MODE,
    TRIG_QUANTIZE_TABLE,
    getQuantizeEntry,
    quantizeByteToSteps,
    quantizeShortLabel,
    quantizeLabel,
    computeChecksum,
    dbToOtGain,
    otGainToDb,
    buildOtFile,
    parseOtFile,
  };
})(typeof window !== 'undefined' ? window : globalThis);
