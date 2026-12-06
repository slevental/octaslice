/**
 * OctaSlice Studio — Real-Time Web Audio Octatrack Slice Simulator
 *
 * Reproduces authentic Elektron Octatrack Start -> Loop -> End playback:
 * - Plays linearly from Start through Loop to End, then repeats [Loop, End) sample-accurately.
 * - Supports 1-Bar Quantized live slice triggering (like Octatrack QPL = 16) so users can
 *   perform and progress through the track live in the browser!
 * - Supports "Audition Loop Seam" (starts 1.6s before End to verify zero-click wraparound).
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  class SliceAudioEngine {
    constructor() {
      this.ctx = null;
      this.masterGain = null;
      this.currentBuffer = null;
      this.currentTrackId = null;

      this.activeSource = null;
      this.activeGain = null;
      this.queuedSource = null;
      this.queuedGain = null;
      this.queuedTimer = null;

      this.state = {
        playing: false,
        mode: 'stopped', // 'stopped' | 'slice' | 'free'
        sliceIndex: -1,
        queuedSliceIndex: -1,
        startCtxTime: 0,
        startFrame: 0,
        loopFrame: 0,
        endFrame: 0,
        loopEnabled: false,
        sampleRate: 44100,
        barFrames: 81415,
        gridOffsetFrames: 0,
      };

      this.quantize1Bar = true;
      this.volume = 0.9;
      this.onStateChange = null;
    }

    ensureContext() {
      if (!this.ctx) {
        const AudioCtx = global.AudioContext || global.webkitAudioContext;
        this.ctx = new AudioCtx();
        this.masterGain = this.ctx.createGain();
        this.masterGain.gain.value = this.volume;
        this.masterGain.connect(this.ctx.destination);
      }
      if (this.ctx.state === 'suspended') {
        this.ctx.resume().catch(() => {});
      }
      return this.ctx;
    }

    setVolume(v) {
      this.volume = Math.max(0, Math.min(1, v));
      if (this.masterGain && this.ctx) {
        this.masterGain.gain.setTargetAtTime(this.volume, this.ctx.currentTime, 0.015);
      }
    }

    /**
     * Prepare an AudioBuffer for the active track (cached by track.id).
     */
    loadTrackBuffer(track) {
      if (!track) return null;
      if (this.currentTrackId === track.id && this.currentBuffer) {
        return this.currentBuffer;
      }
      const ctx = this.ensureContext();
      const channels = track.channelData.length;
      const frames = track.totalFrames;
      const buf = ctx.createBuffer(channels, frames, track.sampleRate);
      for (let c = 0; c < channels; c++) {
        buf.copyToChannel(track.channelData[c], c);
      }
      this.currentBuffer = buf;
      this.currentTrackId = track.id;
      return buf;
    }

    /**
     * Cancel any queued slice switch.
     */
    clearQueued() {
      if (this.queuedTimer) {
        clearTimeout(this.queuedTimer);
        this.queuedTimer = null;
      }
      if (this.queuedSource) {
        try { this.queuedSource.stop(); } catch (_) {}
        try { this.queuedSource.disconnect(); } catch (_) {}
        this.queuedSource = null;
      }
      if (this.queuedGain) {
        try { this.queuedGain.disconnect(); } catch (_) {}
        this.queuedGain = null;
      }
      this.state.queuedSliceIndex = -1;
    }

    stop() {
      this.clearQueued();
      if (this.activeSource) {
        try {
          if (this.activeGain && this.ctx) {
            const now = this.ctx.currentTime;
            this.activeGain.gain.cancelScheduledValues(now);
            this.activeGain.gain.setValueAtTime(this.activeGain.gain.value, now);
            this.activeGain.gain.linearRampToValueAtTime(0, now + 0.008);
            this.activeSource.stop(now + 0.01);
          } else {
            this.activeSource.stop();
          }
        } catch (_) {}
        this.activeSource = null;
        this.activeGain = null;
      }
      this.state.playing = false;
      this.state.mode = 'stopped';
      this.state.queuedSliceIndex = -1;
      this._emit();
    }

    /**
     * Trigger a slice (immediately, or quantized to the next bar boundary if already playing).
     */
    triggerSlice(track, sliceIndex, opts) {
      const options = opts || {};
      if (!track || !track.slices[sliceIndex]) return;
      const slice = track.slices[sliceIndex];
      const ctx = this.ensureContext();
      const buffer = this.loadTrackBuffer(track);
      const sr = track.sampleRate;

      const forceImmediate = !!options.immediate || !this.quantize1Bar || !this.state.playing || this.state.mode !== 'slice';
      const loopEnabled = track.ot.loop !== 0 && slice.loopEnabled !== false && slice.loop < slice.end;

      const offsetFrame = options.auditionSeam
        ? Math.max(slice.start, slice.end - Math.round(sr * 1.65))
        : slice.start;

      if (forceImmediate || options.auditionSeam) {
        this._startSliceNow(track, buffer, sliceIndex, slice, offsetFrame, loopEnabled, ctx.currentTime + 0.012);
        return;
      }

      // Quantized 1-Bar launch: compute exact remaining time until next bar boundary!
      const pos = this.getPlayheadInfo();
      const barFrames = track.grid ? track.grid.barFrames : (60 * 4 * sr) / track.bpm;
      const loopLen = Math.max(1, this.state.endFrame - this.state.loopFrame);
      const currentFrame = pos.frame;

      // Distance inside current bar relative to slice's loop/start anchor
      const anchor = pos.inLoop ? this.state.loopFrame : this.state.startFrame;
      const elapsedInAnchor = Math.max(0, currentFrame - anchor);
      const fracInBar = (elapsedInAnchor % barFrames) / barFrames;
      let framesUntilBar = (1 - fracInBar) * barFrames;
      // If we are within 20ms of the boundary, jump to the boundary after that to prevent jitter
      if (framesUntilBar < sr * 0.025) {
        framesUntilBar += barFrames;
      }
      // Also cap at loop end if closer
      if (this.state.loopEnabled && this.state.endFrame > currentFrame) {
        const framesToLoopEnd = this.state.endFrame - currentFrame;
        if (framesToLoopEnd < framesUntilBar && framesToLoopEnd >= sr * 0.025 && framesToLoopEnd <= barFrames * 1.05) {
          framesUntilBar = framesToLoopEnd;
        }
      }

      const waitSec = framesUntilBar / sr;
      const launchCtxTime = ctx.currentTime + waitSec;

      this.clearQueued();
      this.state.queuedSliceIndex = sliceIndex;

      // Schedule cross-transition sample-accurately on Web Audio timeline!
      const nextGain = ctx.createGain();
      nextGain.gain.setValueAtTime(0.0001, Math.max(ctx.currentTime, launchCtxTime - 0.001));
      nextGain.gain.linearRampToValueAtTime(1.0, launchCtxTime + 0.004);
      nextGain.connect(this.masterGain);

      const nextSrc = ctx.createBufferSource();
      nextSrc.buffer = buffer;
      if (loopEnabled) {
        nextSrc.loop = true;
        nextSrc.loopStart = slice.loop / sr;
        nextSrc.loopEnd = slice.end / sr;
        nextSrc.start(launchCtxTime, slice.start / sr);
      } else {
        nextSrc.loop = false;
        const dur = Math.max(0.02, (slice.end - slice.start) / sr);
        nextSrc.start(launchCtxTime, slice.start / sr, dur);
      }
      nextSrc.connect(nextGain);

      // Schedule clean fade-out on currently playing source right at launchCtxTime
      const oldSrc = this.activeSource;
      const oldGain = this.activeGain;
      if (oldGain) {
        oldGain.gain.cancelScheduledValues(Math.max(ctx.currentTime, launchCtxTime - 0.005));
        oldGain.gain.setValueAtTime(1.0, Math.max(ctx.currentTime, launchCtxTime - 0.004));
        oldGain.gain.linearRampToValueAtTime(0.0, launchCtxTime + 0.003);
      }
      if (oldSrc) {
        try { oldSrc.stop(launchCtxTime + 0.006); } catch (_) {}
      }

      this.queuedSource = nextSrc;
      this.queuedGain = nextGain;
      this._emit();

      const msWait = Math.max(5, Math.round(waitSec * 1000));
      this.queuedTimer = setTimeout(() => {
        this.queuedTimer = null;
        if (this.queuedSource !== nextSrc) return;

        this.activeSource = nextSrc;
        this.activeGain = nextGain;
        this.queuedSource = null;
        this.queuedGain = null;

        this.state = {
          playing: true,
          mode: 'slice',
          sliceIndex,
          queuedSliceIndex: -1,
          startCtxTime: launchCtxTime,
          startFrame: slice.start,
          loopFrame: slice.loop,
          endFrame: slice.end,
          loopEnabled,
          sampleRate: sr,
          barFrames,
          gridOffsetFrames: track.grid ? track.grid.gridOffsetFrames : 0,
        };

        if (!loopEnabled) {
          nextSrc.onended = () => {
            if (this.activeSource === nextSrc) {
              this.state.playing = false;
              this.state.mode = 'stopped';
              this._emit();
            }
          };
        }
        this._emit();
      }, msWait);
    }

    _startSliceNow(track, buffer, sliceIndex, slice, offsetFrame, loopEnabled, startWhen) {
      this.clearQueued();
      const ctx = this.ctx;
      const sr = track.sampleRate;

      // Fade out previous cleanly
      if (this.activeSource) {
        try {
          if (this.activeGain) {
            this.activeGain.gain.cancelScheduledValues(ctx.currentTime);
            this.activeGain.gain.setValueAtTime(this.activeGain.gain.value, ctx.currentTime);
            this.activeGain.gain.linearRampToValueAtTime(0, startWhen + 0.004);
          }
          this.activeSource.stop(startWhen + 0.006);
        } catch (_) {}
      }

      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, Math.max(ctx.currentTime, startWhen - 0.001));
      gain.gain.linearRampToValueAtTime(1.0, startWhen + 0.004);
      gain.connect(this.masterGain);

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      if (loopEnabled) {
        src.loop = true;
        src.loopStart = slice.loop / sr;
        src.loopEnd = slice.end / sr;
        src.start(startWhen, offsetFrame / sr);
      } else {
        src.loop = false;
        const dur = Math.max(0.02, (slice.end - offsetFrame) / sr);
        src.start(startWhen, offsetFrame / sr, dur);
        src.onended = () => {
          if (this.activeSource === src) {
            this.state.playing = false;
            this.state.mode = 'stopped';
            this._emit();
          }
        };
      }
      src.connect(gain);

      this.activeSource = src;
      this.activeGain = gain;

      const barFrames = track.grid ? track.grid.barFrames : (60 * 4 * sr) / track.bpm;
      this.state = {
        playing: true,
        mode: 'slice',
        sliceIndex,
        queuedSliceIndex: -1,
        startCtxTime: startWhen,
        startFrame: offsetFrame,
        loopFrame: slice.loop,
        endFrame: slice.end,
        loopEnabled,
        sampleRate: sr,
        barFrames,
        gridOffsetFrames: track.grid ? track.grid.gridOffsetFrames : 0,
      };
      this._emit();
    }

    /**
     * Play raw audio linearly from any frame position on the waveform.
     */
    playFreeFrom(track, framePos) {
      if (!track) return;
      const ctx = this.ensureContext();
      const buffer = this.loadTrackBuffer(track);
      const sr = track.sampleRate;
      const startFrame = Math.max(0, Math.min(track.totalFrames - 1024, Math.floor(framePos)));

      this.clearQueued();
      if (this.activeSource) {
        try { this.activeSource.stop(); } catch (_) {}
      }

      const startWhen = ctx.currentTime + 0.01;
      const gain = ctx.createGain();
      gain.gain.setValueAtTime(0.0001, ctx.currentTime);
      gain.gain.linearRampToValueAtTime(1.0, startWhen + 0.005);
      gain.connect(this.masterGain);

      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.loop = false;
      src.start(startWhen, startFrame / sr);
      src.connect(gain);
      src.onended = () => {
        if (this.activeSource === src) {
          this.state.playing = false;
          this.state.mode = 'stopped';
          this._emit();
        }
      };

      this.activeSource = src;
      this.activeGain = gain;
      const barFrames = track.grid ? track.grid.barFrames : (60 * 4 * sr) / track.bpm;

      this.state = {
        playing: true,
        mode: 'free',
        sliceIndex: -1,
        queuedSliceIndex: -1,
        startCtxTime: startWhen,
        startFrame,
        loopFrame: startFrame,
        endFrame: track.totalFrames,
        loopEnabled: false,
        sampleRate: sr,
        barFrames,
        gridOffsetFrames: track.grid ? track.grid.gridOffsetFrames : 0,
      };
      this._emit();
    }

    /**
     * Live-update loopStart / loopEnd while a slice is playing (for instant interactive dragging!).
     */
    updateActiveLoopBounds(slice) {
      if (!this.state.playing || !this.activeSource || this.state.mode !== 'slice') return;
      const sr = this.state.sampleRate;
      if (this.state.loopEnabled && slice.loopEnabled !== false && slice.loop < slice.end) {
        this.activeSource.loopStart = slice.loop / sr;
        this.activeSource.loopEnd = slice.end / sr;
        this.state.loopFrame = slice.loop;
        this.state.endFrame = slice.end;
      }
    }

    /**
     * Compute exact current playback frame, lead-in vs looping phase, and loop cycle count.
     */
    getPlayheadInfo() {
      const s = this.state;
      if (!s.playing || !this.ctx) {
        return {
          playing: false,
          frame: 0,
          inLoop: false,
          loopCount: 0,
          sliceIndex: s.sliceIndex,
          queuedSliceIndex: s.queuedSliceIndex,
        };
      }

      const elapsedSec = Math.max(0, this.ctx.currentTime - s.startCtxTime);
      const elapsedFrames = elapsedSec * s.sampleRate;
      const rawFrame = s.startFrame + elapsedFrames;

      if (!s.loopEnabled || s.endFrame <= s.loopFrame) {
        return {
          playing: true,
          frame: Math.min(s.endFrame, rawFrame),
          inLoop: false,
          loopCount: 0,
          sliceIndex: s.sliceIndex,
          queuedSliceIndex: s.queuedSliceIndex,
        };
      }

      if (rawFrame < s.endFrame) {
        return {
          playing: true,
          frame: rawFrame,
          inLoop: rawFrame >= s.loopFrame,
          loopCount: rawFrame >= s.loopFrame ? 1 : 0,
          sliceIndex: s.sliceIndex,
          queuedSliceIndex: s.queuedSliceIndex,
        };
      }

      const loopLen = Math.max(1, s.endFrame - s.loopFrame);
      const pastEnd = rawFrame - s.endFrame;
      const cycle = Math.floor(pastEnd / loopLen) + 2;
      const wrappedFrame = s.loopFrame + (pastEnd % loopLen);

      return {
        playing: true,
        frame: wrappedFrame,
        inLoop: true,
        loopCount: cycle,
        sliceIndex: s.sliceIndex,
        queuedSliceIndex: s.queuedSliceIndex,
      };
    }

    _emit() {
      if (typeof this.onStateChange === 'function') {
        this.onStateChange(this.state);
      }
    }
  }

  OctaSlice.audio = {
    SliceAudioEngine,
  };
})(typeof window !== 'undefined' ? window : globalThis);
