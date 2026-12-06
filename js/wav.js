/**
 * OctaSlice Studio — Exact WAV Parser & 44.1kHz PCM Encoder
 * Handles raw RIFF/WAVE inspection without AudioContext resampling ambiguity,
 * plus sample-accurate conversion to Octatrack-native 44.1kHz 16-bit / 24-bit PCM WAV.
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  const OT_SAMPLE_RATE = 44100;

  /**
   * Parse RIFF/WAV header metadata directly from an ArrayBuffer.
   * Returns null if not a valid RIFF WAVE file.
   */
  function parseWavHeader(arrayBuffer) {
    if (!arrayBuffer || arrayBuffer.byteLength < 44) return null;
    const view = new DataView(arrayBuffer);

    const riff = readFourCC(view, 0);
    const wave = readFourCC(view, 8);
    if (riff !== 'RIFF' || wave !== 'WAVE') return null;

    let offset = 12;
    let fmt = null;
    let dataOffset = -1;
    let dataSize = 0;

    while (offset + 8 <= arrayBuffer.byteLength) {
      const id = readFourCC(view, offset);
      const size = view.getUint32(offset + 4, true);
      const chunkStart = offset + 8;

      if (id === 'fmt ' && chunkStart + 16 <= arrayBuffer.byteLength) {
        const audioFormat = view.getUint16(chunkStart, true);
        const channels = view.getUint16(chunkStart + 2, true);
        const sampleRate = view.getUint32(chunkStart + 4, true);
        const byteRate = view.getUint32(chunkStart + 8, true);
        const blockAlign = view.getUint16(chunkStart + 12, true);
        const bitDepth = view.getUint16(chunkStart + 14, true);

        let effectiveFormat = audioFormat;
        // WAVE_FORMAT_EXTENSIBLE (0xFFFE)
        if (audioFormat === 0xFFFE && size >= 40 && chunkStart + 40 <= arrayBuffer.byteLength) {
          effectiveFormat = view.getUint16(chunkStart + 24, true);
        }

        fmt = {
          audioFormat,
          effectiveFormat,
          isPCM: effectiveFormat === 1,
          isFloat: effectiveFormat === 3,
          channels,
          sampleRate,
          byteRate,
          blockAlign,
          bitDepth,
        };
      } else if (id === 'data') {
        dataOffset = chunkStart;
        dataSize = Math.min(size, arrayBuffer.byteLength - chunkStart);
      }

      // Chunks are word-aligned (padded to even byte boundary)
      offset = chunkStart + size + (size & 1);
      if (fmt && dataOffset >= 0) break;
    }

    if (!fmt || dataOffset < 0 || fmt.blockAlign === 0) return null;

    const totalFrames = Math.floor(dataSize / fmt.blockAlign);
    const duration = totalFrames / fmt.sampleRate;
    const isOctatrackNative =
      fmt.isPCM &&
      fmt.sampleRate === OT_SAMPLE_RATE &&
      (fmt.bitDepth === 16 || fmt.bitDepth === 24) &&
      (fmt.channels === 1 || fmt.channels === 2);

    return {
      ...fmt,
      dataOffset,
      dataSize,
      totalFrames,
      duration,
      isOctatrackNative,
    };
  }

  /**
   * Fast synchronous PCM decode directly from WAV ArrayBuffer into Float32Array channels.
   * Preserves exact native sample rate & frame count (zero AudioContext resampling!).
   * Supports 16-bit PCM, 24-bit PCM, 32-bit PCM, and 32-bit IEEE Float.
   */
  function decodePcmWavDirect(arrayBuffer, wavInfo) {
    const info = wavInfo || parseWavHeader(arrayBuffer);
    if (!info) return null;
    if (!info.isPCM && !info.isFloat) return null;
    if (![16, 24, 32].includes(info.bitDepth)) return null;

    const { channels, totalFrames, dataOffset, bitDepth, isFloat } = info;
    const bytesPerSample = bitDepth >> 3;
    const view = new DataView(arrayBuffer, dataOffset, info.dataSize);
    const bytes = new Uint8Array(arrayBuffer, dataOffset, info.dataSize);

    const outChannels = [];
    for (let c = 0; c < channels; c++) {
      outChannels.push(new Float32Array(totalFrames));
    }

    if (info.isPCM && bitDepth === 16) {
      const scale = 1 / 32768;
      let ptr = 0;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < channels; c++) {
          outChannels[c][i] = view.getInt16(ptr, true) * scale;
          ptr += 2;
        }
      }
    } else if (info.isPCM && bitDepth === 24) {
      const scale = 1 / 8388608;
      let ptr = 0;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < channels; c++) {
          const b0 = bytes[ptr];
          const b1 = bytes[ptr + 1];
          const b2 = bytes[ptr + 2];
          let val = b0 | (b1 << 8) | (b2 << 16);
          if (val & 0x800000) val |= 0xFF000000;
          outChannels[c][i] = val * scale;
          ptr += 3;
        }
      }
    } else if (info.isPCM && bitDepth === 32) {
      const scale = 1 / 2147483648;
      let ptr = 0;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < channels; c++) {
          outChannels[c][i] = view.getInt32(ptr, true) * scale;
          ptr += 4;
        }
      }
    } else if (isFloat && bitDepth === 32) {
      let ptr = 0;
      for (let i = 0; i < totalFrames; i++) {
        for (let c = 0; c < channels; c++) {
          outChannels[c][i] = view.getFloat32(ptr, true);
          ptr += 4;
        }
      }
    } else {
      return null;
    }

    return {
      sampleRate: info.sampleRate,
      channels,
      totalFrames,
      duration: totalFrames / info.sampleRate,
      channelData: outChannels,
    };
  }

  /**
   * Resample channelData to targetRate (44100 Hz) using OfflineAudioContext for high-quality anti-aliased resampling.
   */
  async function resampleChannels(channelData, srcRate, targetRate) {
    if (srcRate === targetRate) {
      return {
        sampleRate: srcRate,
        channels: channelData.length,
        totalFrames: channelData[0].length,
        channelData,
      };
    }

    const numChannels = Math.min(2, channelData.length);
    const srcFrames = channelData[0].length;
    const targetFrames = Math.round((srcFrames * targetRate) / srcRate);

    const OfflineCtx = global.OfflineAudioContext || global.webkitOfflineAudioContext;
    const offline = new OfflineCtx(numChannels, targetFrames, targetRate);
    const srcBuf = offline.createBuffer(numChannels, srcFrames, srcRate);
    for (let c = 0; c < numChannels; c++) {
      srcBuf.copyToChannel(channelData[c], c);
    }

    const source = offline.createBufferSource();
    source.buffer = srcBuf;
    source.connect(offline.destination);
    source.start(0);

    const rendered = await offline.startRendering();
    const out = [];
    for (let c = 0; c < numChannels; c++) {
      out.push(rendered.getChannelData(c));
    }

    return {
      sampleRate: targetRate,
      channels: numChannels,
      totalFrames: rendered.length,
      channelData: out,
    };
  }

  /**
   * Decode any uploaded WAV (or Web Audio supported file) into Octatrack-aligned 44.1kHz Float32 channels.
   * If the file is already a valid 44.1kHz 16/24-bit PCM WAV, preserves the exact original File/ArrayBuffer
   * so export can be zero-reencode & 100% bit-exact!
   */
  async function loadAudioForOctatrack(file) {
    const arrayBuffer = await file.arrayBuffer();
    const wavInfo = parseWavHeader(arrayBuffer);

    // Fast path: directly parse PCM WAV at native rate
    if (wavInfo) {
      const direct = decodePcmWavDirect(arrayBuffer, wavInfo);
      if (direct) {
        if (wavInfo.sampleRate === OT_SAMPLE_RATE) {
          return {
            sampleRate: OT_SAMPLE_RATE,
            channels: Math.min(2, direct.channels),
            totalFrames: direct.totalFrames,
            duration: direct.duration,
            channelData: direct.channelData.slice(0, 2),
            originalWavInfo: wavInfo,
            canKeepOriginalWav: wavInfo.isOctatrackNative,
            originalFile: file,
          };
        }
        // Resample to 44.1kHz so all slice frame indices match Octatrack-native 44.1kHz WAV!
        const resampled = await resampleChannels(direct.channelData, direct.sampleRate, OT_SAMPLE_RATE);
        return {
          sampleRate: OT_SAMPLE_RATE,
          channels: resampled.channels,
          totalFrames: resampled.totalFrames,
          duration: resampled.totalFrames / OT_SAMPLE_RATE,
          channelData: resampled.channelData,
          originalWavInfo: wavInfo,
          canKeepOriginalWav: false,
          originalFile: file,
        };
      }
    }

    // Fallback: decode via Web Audio API (handles compressed WAV / AIFF / FLAC / MP3 etc.)
    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    const ctx = new AudioCtx({ sampleRate: OT_SAMPLE_RATE });
    try {
      const decoded = await ctx.decodeAudioData(arrayBuffer.slice(0));
      const numChannels = Math.min(2, decoded.numberOfChannels);
      const raw = [];
      for (let c = 0; c < numChannels; c++) {
        raw.push(decoded.getChannelData(c).slice());
      }
      const resampled = await resampleChannels(raw, decoded.sampleRate, OT_SAMPLE_RATE);
      return {
        sampleRate: OT_SAMPLE_RATE,
        channels: resampled.channels,
        totalFrames: resampled.totalFrames,
        duration: resampled.totalFrames / OT_SAMPLE_RATE,
        channelData: resampled.channelData,
        originalWavInfo: wavInfo || {
          sampleRate: decoded.sampleRate,
          bitDepth: 0,
          channels: decoded.numberOfChannels,
          isPCM: false,
          isOctatrackNative: false,
        },
        canKeepOriginalWav: false,
        originalFile: file,
      };
    } finally {
      if (ctx.close) await ctx.close().catch(() => {});
    }
  }

  /**
   * Encode Float32Array[] channelData into a strict Octatrack-compatible PCM WAV Blob (16-bit or 24-bit).
   */
  function encodePcmWav(channelData, sampleRate, bitDepth) {
    const bits = bitDepth === 24 ? 24 : 16;
    const bytesPerSample = bits >> 3;
    const numChannels = Math.min(2, channelData.length);
    const numFrames = channelData[0].length;
    const blockAlign = numChannels * bytesPerSample;
    const byteRate = sampleRate * blockAlign;
    const dataSize = numFrames * blockAlign;

    const buffer = new ArrayBuffer(44 + dataSize);
    const view = new DataView(buffer);
    const bytes = new Uint8Array(buffer);

    writeFourCC(view, 0, 'RIFF');
    view.setUint32(4, 36 + dataSize, true);
    writeFourCC(view, 8, 'WAVE');
    writeFourCC(view, 12, 'fmt ');
    view.setUint32(16, 16, true); // PCM fmt chunk size
    view.setUint16(20, 1, true); // PCM format
    view.setUint16(22, numChannels, true);
    view.setUint32(24, sampleRate, true);
    view.setUint32(28, byteRate, true);
    view.setUint16(32, blockAlign, true);
    view.setUint16(34, bits, true);
    writeFourCC(view, 36, 'data');
    view.setUint32(40, dataSize, true);

    let ptr = 44;
    if (bits === 16) {
      for (let i = 0; i < numFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          let s = channelData[c][i];
          if (s > 1) s = 1;
          else if (s < -1) s = -1;
          const v = s < 0 ? Math.round(s * 32768) : Math.round(s * 32767);
          view.setInt16(ptr, v, true);
          ptr += 2;
        }
      }
    } else {
      // 24-bit signed little-endian PCM
      for (let i = 0; i < numFrames; i++) {
        for (let c = 0; c < numChannels; c++) {
          let s = channelData[c][i];
          if (s > 1) s = 1;
          else if (s < -1) s = -1;
          let v = s < 0 ? Math.round(s * 8388608) : Math.round(s * 8388607);
          if (v > 8388607) v = 8388607;
          if (v < -8388608) v = -8388608;
          bytes[ptr] = v & 0xFF;
          bytes[ptr + 1] = (v >> 8) & 0xFF;
          bytes[ptr + 2] = (v >> 16) & 0xFF;
          ptr += 3;
        }
      }
    }

    return new Blob([buffer], { type: 'audio/wav' });
  }

  /**
   * Build a clean mono mix from stereo/mono channelData.
   */
  function mixToMono(channelData) {
    if (channelData.length === 1) return channelData[0];
    const n = channelData[0].length;
    const mono = new Float32Array(n);
    const L = channelData[0];
    const R = channelData[1];
    for (let i = 0; i < n; i++) {
      mono[i] = 0.5 * (L[i] + R[i]);
    }
    return mono;
  }

  /**
   * Sanitize filename for Elektron Octatrack FAT32 / CF card compatibility.
   */
  function sanitizeOctatrackName(filename) {
    const base = filename.replace(/\.[^.]+$/, '');
    const cleaned = base
      .normalize('NFKD')
      .replace(/[^\x20-\x7E]/g, '')
      .replace(/[<>:"/\\|?*]+/g, '_')
      .replace(/\s+/g, '_')
      .replace(/_+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48);
    return cleaned || 'OT_TRACK';
  }

  function readFourCC(view, offset) {
    return String.fromCharCode(
      view.getUint8(offset),
      view.getUint8(offset + 1),
      view.getUint8(offset + 2),
      view.getUint8(offset + 3)
    );
  }

  function writeFourCC(view, offset, str) {
    for (let i = 0; i < 4; i++) {
      view.setUint8(offset + i, str.charCodeAt(i));
    }
  }

  OctaSlice.wav = {
    OT_SAMPLE_RATE,
    parseWavHeader,
    decodePcmWavDirect,
    resampleChannels,
    loadAudioForOctatrack,
    encodePcmWav,
    mixToMono,
    sanitizeOctatrackName,
  };
})(typeof window !== 'undefined' ? window : globalThis);
