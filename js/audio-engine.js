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
        exitingLoop: false,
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
      this.quantizeSteps = 16; // Synced to active track's .ot TRIG QUANTIZE (16=1B, 64=4B, 128=8B, 0=Direct)
      this.volume = 0.9;
      this.onStateChange = null;

      // Unlock Web Audio immediately on first touch interaction (iOS / iPadOS Safari requirement)
      if (typeof document !== 'undefined') {
        const unlock = () => {
          if (this.ctx && this.ctx.state === 'suspended') {
            this.ctx.resume().catch(() => {});
          }
          document.removeEventListener('touchstart', unlock, true);
        };
        document.addEventListener('touchstart', unlock, true);
      }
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
      this.state.exitingLoop = false;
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
      this.state.exitingLoop = false;
      this._emit();
    }

    /**
     * Break out of the current loop naturally at `End` and flow seamlessly into the next slice!
     * - If on slice i < N-1: finishes current loop iteration to slice[i].end, then hands off
     *   seamlessly into slice[i+1].start (which plays its lead-in and traps in slice[i+1]'s loop).
     * - If on the final slice: releases the loop so playback finishes naturally to the end of the track.
     * - Calling again while already armed cancels the breakout and keeps looping.
     */
    exitLoopNaturally(track) {
      if (!track || !track.slices.length) return;

      // Toggle off if already armed
      if (this.state.exitingLoop) {
        this.clearQueued();
        // Restore looping on active source if we had disabled it on the final slice
        if (this.activeSource && this.state.mode === 'slice') {
          const curSlice = track.slices[this.state.sliceIndex];
          if (curSlice && track.ot.loop !== 0 && curSlice.loopEnabled !== false && curSlice.loop < curSlice.end) {
            this.activeSource.loop = true;
            this.state.loopEnabled = true;
          }
        }
        this._emit();
        return;
      }

      if (!this.state.playing || this.state.mode !== 'slice') {
        return;
      }

      const curIdx = this.state.sliceIndex;
      const curSlice = track.slices[curIdx];
      if (!curSlice) return;

      const ctx = this.ensureContext();
      const sr = track.sampleRate;
      const pos = this.getPlayheadInfo();
      let framesToEnd = curSlice.end - pos.frame;

      // If almost right on the boundary (<25ms), let it wrap one cycle cleanly to avoid scheduling in the past
      if (framesToEnd < sr * 0.025) {
        if (this.state.loopEnabled && curSlice.end > curSlice.loop) {
          framesToEnd += (curSlice.end - curSlice.loop);
        } else {
          framesToEnd = sr * 0.025;
        }
      }

      const nextIdx = curIdx + 1;

      // Case 1: Already on the final slice -> release the loop trap so track plays out to the end!
      if (nextIdx >= track.slices.length) {
        this.clearQueued();
        if (this.activeSource) {
          this.activeSource.loop = false;
        }
        this.state.loopEnabled = false;
        this.state.exitingLoop = true;
        this.state.queuedSliceIndex = -1;
        this._emit();
        return;
      }

      // Case 2: Schedule sample-exact natural breakout at curSlice.end -> nextSlice.start!
      const nextSlice = track.slices[nextIdx];
      const buffer = this.loadTrackBuffer(track);
      const nextLoopEnabled = track.ot.loop !== 0 && nextSlice.loopEnabled !== false && nextSlice.loop < nextSlice.end;
      const waitSec = framesToEnd / sr;
      const launchCtxTime = ctx.currentTime + waitSec;

      this.clearQueued();
      this.state.exitingLoop = true;
      this.state.queuedSliceIndex = nextIdx;

      const nextGain = ctx.createGain();
      nextGain.gain.setValueAtTime(0.0001, Math.max(ctx.currentTime, launchCtxTime - 0.001));
      nextGain.gain.linearRampToValueAtTime(1.0, launchCtxTime + 0.003);
      nextGain.connect(this.masterGain);

      const nextSrc = ctx.createBufferSource();
      nextSrc.buffer = buffer;
      if (nextLoopEnabled) {
        nextSrc.loop = true;
        nextSrc.loopStart = nextSlice.loop / sr;
        nextSrc.loopEnd = nextSlice.end / sr;
        nextSrc.start(launchCtxTime, nextSlice.start / sr);
      } else {
        nextSrc.loop = false;
        const dur = Math.max(0.02, (nextSlice.end - nextSlice.start) / sr);
        nextSrc.start(launchCtxTime, nextSlice.start / sr, dur);
      }
      nextSrc.connect(nextGain);

      const oldSrc = this.activeSource;
      const oldGain = this.activeGain;
      if (oldGain) {
        oldGain.gain.cancelScheduledValues(Math.max(ctx.currentTime, launchCtxTime - 0.004));
        oldGain.gain.setValueAtTime(1.0, Math.max(ctx.currentTime, launchCtxTime - 0.003));
        oldGain.gain.linearRampToValueAtTime(0.0, launchCtxTime + 0.002);
      }
      if (oldSrc) {
        try { oldSrc.stop(launchCtxTime + 0.005); } catch (_) {}
      }

      this.queuedSource = nextSrc;
      this.queuedGain = nextGain;
      this._emit();

      const barFrames = track.grid ? track.grid.barFrames : (60 * 4 * sr) / track.bpm;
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
          sliceIndex: nextIdx,
          queuedSliceIndex: -1,
          exitingLoop: false,
          startCtxTime: launchCtxTime,
          startFrame: nextSlice.start,
          loopFrame: nextSlice.loop,
          endFrame: nextSlice.end,
          loopEnabled: nextLoopEnabled,
          sampleRate: sr,
          barFrames,
          gridOffsetFrames: track.grid ? track.grid.gridOffsetFrames : 0,
        };

        if (!nextLoopEnabled) {
          nextSrc.onended = () => {
            if (this.activeSource === nextSrc) {
              this.state.playing = false;
              this.state.mode = 'stopped';
              this.state.exitingLoop = false;
              this._emit();
            }
          };
        }
        this._emit();
      }, msWait);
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

      const activeQuantSteps = this.quantize1Bar ? Math.max(0, this.quantizeSteps || 0) : 0;
      const forceImmediate = !!options.immediate || activeQuantSteps <= 0 || !this.state.playing || this.state.mode !== 'slice';
      const loopEnabled = track.ot.loop !== 0 && slice.loopEnabled !== false && slice.loop < slice.end;

      const offsetFrame = options.auditionSeam
        ? Math.max(slice.start, slice.end - Math.round(sr * 1.65))
        : slice.start;

      if (forceImmediate || options.auditionSeam) {
        this._startSliceNow(track, buffer, sliceIndex, slice, offsetFrame, loopEnabled, ctx.currentTime + 0.012);
        return;
      }

      // Quantized launch matching Octatrack's .ot TRIG QUANTIZE (e.g. 16 steps = 1B, 64 steps = 4B, 128 steps = 8B)
      const pos = this.getPlayheadInfo();
      const barFrames = track.grid ? track.grid.barFrames : (60 * 4 * sr) / track.bpm;
      const quantFrames = Math.max(barFrames / 16, (activeQuantSteps / 16) * barFrames);
      const currentFrame = pos.frame;

      // Distance inside current quantize period relative to slice's loop/start anchor
      const anchor = pos.inLoop ? this.state.loopFrame : this.state.startFrame;
      const elapsedInAnchor = Math.max(0, currentFrame - anchor);
      const fracInQuant = (elapsedInAnchor % quantFrames) / quantFrames;
      let framesUntilSwitch = (1 - fracInQuant) * quantFrames;
      // If we are within 25ms of the boundary, jump to the boundary after that to prevent jitter
      if (framesUntilSwitch < sr * 0.025) {
        framesUntilSwitch += quantFrames;
      }
      // Cap at loop/slice End if it occurs at or before the quantize boundary (exact loop-end switch!)
      if (this.state.endFrame > currentFrame) {
        const framesToEnd = this.state.endFrame - currentFrame;
        if (framesToEnd < framesUntilSwitch && framesToEnd >= sr * 0.025 && framesToEnd <= quantFrames * 1.05) {
          framesUntilSwitch = framesToEnd;
        }
      }

      const waitSec = framesUntilSwitch / sr;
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
          exitingLoop: false,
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
        exitingLoop: false,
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
     * Seek playback to any frame position while ALWAYS obeying slice loop traps.
     * Finds the slice containing `framePos` (or the next slice ahead if in a gap),
     * starts playing from `framePos`, and locks into `[slice.loop, slice.end)` unless
     * `EXIT LOOP ▶` is explicitly triggered (or loop is turned off for that slice/track).
     */
    seekToFrame(track, framePos, preferredSliceIndex) {
      if (!track) return;
      const slices = track.slices || [];
      if (!slices.length) {
        this._playRawLinearFrom(track, framePos);
        return;
      }

      const clampedFrame = Math.max(0, Math.min(track.totalFrames - 512, Math.floor(framePos)));

      // 1. Prefer the currently selected slice if the click falls inside it (handles overlapping slices cleanly)
      let targetIdx = -1;
      if (
        typeof preferredSliceIndex === 'number' &&
        preferredSliceIndex >= 0 &&
        preferredSliceIndex < slices.length
      ) {
        const pref = slices[preferredSliceIndex];
        if (clampedFrame >= pref.start && clampedFrame < pref.end) {
          targetIdx = preferredSliceIndex;
        }
      }

      // 2. Otherwise pick the slice containing clampedFrame
      if (targetIdx < 0) {
        for (let i = 0; i < slices.length; i++) {
          if (clampedFrame >= slices[i].start && clampedFrame < slices[i].end) {
            targetIdx = i;
            break;
          }
        }
      }

      // 3. If clicked in a gap (e.g., Pure Loops S=L mode), target the next slice ahead so playback traps into it!
      if (targetIdx < 0) {
        for (let i = 0; i < slices.length; i++) {
          if (clampedFrame < slices[i].end) {
            targetIdx = i;
            break;
          }
        }
      }

      // 4. If clicked at/after the final slice's End, stay inside the final slice's loop rather than escaping
      if (targetIdx < 0) {
        targetIdx = slices.length - 1;
      }

      const slice = slices[targetIdx];
      const ctx = this.ensureContext();
      const buffer = this.loadTrackBuffer(track);
      const loopEnabled = track.ot.loop !== 0 && slice.loopEnabled !== false && slice.loop < slice.end;

      // Ensure offsetFrame is strictly before slice.end so AudioBufferSourceNode always obeys the loop trap
      let offsetFrame = clampedFrame;
      if (offsetFrame >= slice.end - 256) {
        offsetFrame = loopEnabled ? slice.loop : slice.start;
      }
      offsetFrame = Math.max(0, Math.min(slice.end - 64, offsetFrame));

      this._startSliceNow(track, buffer, targetIdx, slice, offsetFrame, loopEnabled, ctx.currentTime + 0.01);
    }

    /**
     * Backwards-compatible alias — always enforces slice loop traps via seekToFrame.
     */
    playFreeFrom(track, framePos, preferredSliceIndex) {
      return this.seekToFrame(track, framePos, preferredSliceIndex);
    }

    _playRawLinearFrom(track, framePos) {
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
        exitingLoop: false,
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
     * Live-update loopStart / loopEnd / loopEnabled while a slice is playing
     * (for instant interactive dragging without escaping the loop or desyncing the playhead!).
     */
    updateActiveLoopBounds(slice, track) {
      if (!this.state.playing || !this.activeSource || this.state.mode !== 'slice') return;
      if (this.state.exitingLoop) return;
      const sr = this.state.sampleRate;
      const curPos = this.getPlayheadInfo();
      const trackAllowsLoop = !track || track.ot.loop !== 0;
      const shouldLoop = trackAllowsLoop && slice.loopEnabled !== false && slice.loop < slice.end;

      if (shouldLoop) {
        const needsReanchor =
          !this.state.loopEnabled ||
          curPos.frame >= slice.end - 256 ||
          (curPos.loopCount >= 2 && (slice.loop !== this.state.loopFrame || slice.end !== this.state.endFrame));

        if (needsReanchor && track) {
          const buffer = this.loadTrackBuffer(track);
          const safeFrame = curPos.frame >= slice.end - 256 ? slice.loop : curPos.frame;
          this._startSliceNow(
            track,
            buffer,
            this.state.sliceIndex,
            slice,
            Math.max(0, Math.min(slice.end - 64, Math.floor(safeFrame))),
            true,
            this.ctx.currentTime + 0.006
          );
          return;
        }

        this.activeSource.loop = true;
        this.activeSource.loopStart = slice.loop / sr;
        this.activeSource.loopEnd = slice.end / sr;
        this.state.loopFrame = slice.loop;
        this.state.endFrame = slice.end;
        this.state.loopEnabled = true;
      } else {
        this.activeSource.loop = false;
        this.state.loopEnabled = false;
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
          exitingLoop: false,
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
          exitingLoop: s.exitingLoop,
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
          exitingLoop: s.exitingLoop,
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
        exitingLoop: s.exitingLoop,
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
