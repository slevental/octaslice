/**
 * OctaSlice Studio — Pixelated Elektron MKII OLED Waveform & Slice Grid Renderer
 *
 * Authentic monochrome OLED display aesthetic:
 * - Strictly restrained palette: OLED Black (#050505), Bone White (#eae8e1),
 *   Dim Phosphor Gray (#6d6c66), and Elektron Vermilion (#ff4800).
 * - Crisp pixel-stepped waveform columns (2px bar + 1px dark matrix gap)
 *   and 2px vertical pixel quantization with subtle OLED dot-matrix scanlines.
 * - Pixel-dithered checkerboard patterns for Lead-In (S->L) and Loop (L->E) zones.
 * - Tactile draggable [S], [L], [E] pixel flags with bar/beat/zero-crossing snapping.
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  const RULER_H = 22;
  const HANDLE_W = 16;
  const HANDLE_H = 16;

  // Authentic Elektron.se Pure Achromatic Monochrome Palette
  const COL_BG = '#000000';
  const COL_RULER = '#121212';
  const COL_LINE = '#2c2c2c';
  const COL_WHITE = '#eeeef2';
  const COL_PURE = '#ffffff';
  const COL_GRAY_HI = '#8a8a8e';
  const COL_GRAY_LO = '#444447';
  const COL_PLAY_LEAD = '#c84145'; // subtle elektron.se live indicator only during lead-in playback

  class WaveformView {
    constructor(mainCanvas, overviewCanvas, callbacks) {
      this.mainCanvas = mainCanvas;
      this.overviewCanvas = overviewCanvas;
      this.cb = callbacks || {};

      this.track = null;
      this.selectedSliceIndex = 0;
      this.snapMode = 'bar'; // 'bar' | 'beat' | 'free'
      this.zeroCross = true;

      this.viewStart = 0;
      this.viewEnd = 1;
      this.playhead = { playing: false, frame: 0, inLoop: false, loopCount: 0, sliceIndex: -1 };

      this.drag = null;
      this.hoverHandle = null;
      this.hoverFrame = -1;
      this.lastClientX = 0;
      this.lastClientY = 0;
      this._zHeld = false;
      this.mods = { shift: false, fine: false, loupe: false };

      this.loupeEl = typeof document !== 'undefined' ? document.getElementById('waveLoupe') : null;
      this.loupeCanvas = typeof document !== 'undefined' ? document.getElementById('waveLoupeCanvas') : null;
      this.loupeTitle = typeof document !== 'undefined' ? document.getElementById('waveLoupeTitle') : null;
      this.loupeMeta = typeof document !== 'undefined' ? document.getElementById('waveLoupeMeta') : null;
      this.loupeScale = typeof document !== 'undefined' ? document.getElementById('waveLoupeScale') : null;
      this.loupeSnap = typeof document !== 'undefined' ? document.getElementById('waveLoupeSnap') : null;

      this._patterns = null;

      this._bindEvents();
      this._resizeObserver = new ResizeObserver(() => this.render());
      this._resizeObserver.observe(this.mainCanvas);
      this._resizeObserver.observe(this.overviewCanvas);
    }

    _ensurePatterns(ctx) {
      if (this._patterns) return this._patterns;

      // 4x4 diagonal pixel-dither hatch for Lead-In zone (pure monochrome gray dots)
      const leadCan = document.createElement('canvas');
      leadCan.width = 4;
      leadCan.height = 4;
      const lctx = leadCan.getContext('2d');
      lctx.fillStyle = 'rgba(238, 238, 242, 0.12)';
      lctx.fillRect(0, 0, 1, 1);
      lctx.fillRect(1, 1, 1, 1);
      lctx.fillRect(2, 2, 1, 1);
      lctx.fillRect(3, 3, 1, 1);

      // 4x4 monochrome pixel stipple for active Loop zone (higher-contrast OLED matrix)
      const loopCan = document.createElement('canvas');
      loopCan.width = 4;
      loopCan.height = 4;
      const pctx = loopCan.getContext('2d');
      pctx.fillStyle = 'rgba(238, 238, 242, 0.16)';
      pctx.fillRect(0, 0, 1, 1);
      pctx.fillRect(2, 2, 1, 1);

      // Subtle 6x6 dot pattern for unselected slices
      const dimCan = document.createElement('canvas');
      dimCan.width = 6;
      dimCan.height = 6;
      const dctx = dimCan.getContext('2d');
      dctx.fillStyle = 'rgba(238, 238, 242, 0.045)';
      dctx.fillRect(0, 0, 1, 1);

      this._patterns = {
        lead: ctx.createPattern(leadCan, 'repeat'),
        loop: ctx.createPattern(loopCan, 'repeat'),
        dim: ctx.createPattern(dimCan, 'repeat'),
      };
      return this._patterns;
    }

    setTrack(track, selectedSliceIndex) {
      this.track = track;
      this.selectedSliceIndex = selectedSliceIndex != null ? selectedSliceIndex : 0;
      this.viewStart = 0;
      this.viewEnd = 1;
      this.render();
    }

    setSelectedSlice(index) {
      this.selectedSliceIndex = index;
      this.render();
    }

    setPlayhead(info) {
      this.playhead = info;
    }

    zoomIn() {
      this.zoomAround((this.viewStart + this.viewEnd) * 0.5, 0.55);
    }

    zoomOut() {
      this.zoomAround((this.viewStart + this.viewEnd) * 0.5, 1.8);
    }

    zoomFit() {
      this.viewStart = 0;
      this.viewEnd = 1;
      this.render();
    }

    zoomToSlice(index) {
      if (!this.track || !this.track.slices[index]) return;
      const s = this.track.slices[index];
      const total = Math.max(1, this.track.totalFrames);
      const span = Math.max(s.end - s.start, this.track.grid.barFrames * 2);
      const pad = span * 0.35;
      const f0 = Math.max(0, s.start - pad);
      const f1 = Math.min(total, s.end + pad);
      this.viewStart = f0 / total;
      this.viewEnd = Math.max(this.viewStart + 0.004, f1 / total);
      this.render();
    }

    zoomAround(normCenter, factor) {
      const span = this.viewEnd - this.viewStart;
      const newSpan = Math.max(0.0025, Math.min(1, span * factor));
      const rel = (normCenter - this.viewStart) / Math.max(1e-9, span);
      let ns = normCenter - rel * newSpan;
      let ne = ns + newSpan;
      if (ns < 0) { ne -= ns; ns = 0; }
      if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
      this.viewStart = ns;
      this.viewEnd = ne;
      this.render();
    }

    frameToX(frame, width) {
      if (!this.track) return 0;
      const norm = frame / this.track.totalFrames;
      return ((norm - this.viewStart) / (this.viewEnd - this.viewStart)) * width;
    }

    xToFrame(x, width) {
      if (!this.track) return 0;
      const norm = this.viewStart + (x / Math.max(1, width)) * (this.viewEnd - this.viewStart);
      return Math.max(0, Math.min(this.track.totalFrames, Math.round(norm * this.track.totalFrames)));
    }

    snapFrame(rawFrame, freeOverride) {
      if (!this.track) return rawFrame;
      const total = this.track.totalFrames;
      let frame = Math.max(0, Math.min(total, rawFrame));
      const mode = freeOverride ? 'free' : this.snapMode;

      if (mode !== 'free' && this.track.grid) {
        const { gridOffsetFrames, barFrames, beatFrames } = this.track.grid;
        const unit = mode === 'bar' ? barFrames : beatFrames;
        const steps = Math.round((frame - gridOffsetFrames) / unit);
        frame = Math.max(0, Math.min(total, Math.round(gridOffsetFrames + steps * unit)));
      }

      if (this.zeroCross && this.track.mono) {
        frame = OctaSlice.dsp.snapZeroCrossing(this.track.mono, frame, mode === 'free' ? 180 : 120);
      }
      return frame;
    }

    _bindEvents() {
      const mc = this.mainCanvas;
      const oc = this.overviewCanvas;

      mc.addEventListener('wheel', (e) => {
        if (!this.track) return;
        e.preventDefault();
        const rect = mc.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const normX = this.viewStart + (x / rect.width) * (this.viewEnd - this.viewStart);

        if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) {
          const delta = (e.deltaX || e.deltaY) / rect.width;
          const span = this.viewEnd - this.viewStart;
          const shift = delta * span * 0.85;
          let ns = this.viewStart + shift;
          let ne = this.viewEnd + shift;
          if (ns < 0) { ne -= ns; ns = 0; }
          if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
          this.viewStart = ns;
          this.viewEnd = ne;
          this.render();
        } else {
          const factor = e.deltaY < 0 ? 0.76 : 1.32;
          this.zoomAround(normX, factor);
        }
      }, { passive: false });

      mc.addEventListener('mousedown', (e) => {
        if (!this.track) return;
        const rect = mc.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        const w = rect.width;

        if (y <= RULER_H) {
          const f = this.xToFrame(x, w);
          this.drag = { type: 'ruler', width: w, lastSeekMs: performance.now(), lastFrame: f };
          if (this.cb.onRulerClick) this.cb.onRulerClick(f);
          return;
        }

        const hit = this._hitTestHandle(x, y, w, rect.height);
        if (hit) {
          this.mods.shift = e.shiftKey;
          this.mods.loupe = this._zHeld || e.altKey;
          this.lastClientX = e.clientX;
          this.lastClientY = e.clientY;
          const s = this.track.slices[this.selectedSliceIndex];
          this.drag = {
            type: hit,
            sliceIndex: this.selectedSliceIndex,
            origStart: s.start,
            origLoop: s.loop,
            origEnd: s.end,
            startX: x,
            width: w,
          };
          this.render();
          this._updateLoupe();
          return;
        }

        const clickFrame = this.xToFrame(x, w);
        let clickedSlice = -1;
        for (let i = 0; i < this.track.slices.length; i++) {
          const s = this.track.slices[i];
          if (clickFrame >= s.start && clickFrame <= s.end) {
            clickedSlice = i;
            break;
          }
        }

        if (clickedSlice >= 0 && clickedSlice !== this.selectedSliceIndex) {
          this.selectedSliceIndex = clickedSlice;
          if (this.cb.onSelectSlice) this.cb.onSelectSlice(clickedSlice, false);
          this.render();
        }

        if (this.viewEnd - this.viewStart < 0.999) {
          this.drag = {
            type: 'pan',
            startX: x,
            width: w,
            origViewStart: this.viewStart,
            origViewEnd: this.viewEnd,
          };
        }
      });

      mc.addEventListener('dblclick', (e) => {
        if (!this.track) return;
        const rect = mc.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;
        if (y <= RULER_H) return;
        const clickFrame = this.xToFrame(x, rect.width);

        for (let i = 0; i < this.track.slices.length; i++) {
          const s = this.track.slices[i];
          if (clickFrame >= s.start && clickFrame <= s.end) {
            if (this.cb.onSelectSlice) this.cb.onSelectSlice(i, true);
            return;
          }
        }
        if (this.cb.onAddSliceAtFrame) this.cb.onAddSliceAtFrame(clickFrame);
      });

      window.addEventListener('mousemove', (e) => {
        if (!this.track) return;
        this.mods.shift = e.shiftKey;
        this.mods.loupe = this._zHeld || e.altKey;
        this.lastClientX = e.clientX;
        this.lastClientY = e.clientY;

        const rect = mc.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;

        if (!this.drag) {
          if (x >= 0 && x <= rect.width && y >= 0 && y <= rect.height) {
            const hit = this._hitTestHandle(x, y, rect.width, rect.height);
            this.hoverHandle = hit;
            this.hoverFrame = this.xToFrame(x, rect.width);
            mc.style.cursor = hit ? 'ew-resize' : y <= RULER_H ? 'pointer' : 'crosshair';
            this._updateLoupe();
          } else if (this.hoverHandle) {
            this.hoverHandle = null;
            this._hideLoupe();
          }
          return;
        }

        if (this.drag.type === 'ruler') {
          const clampedX = Math.max(0, Math.min(rect.width, x));
          const f = this.xToFrame(clampedX, rect.width);
          this.drag.lastFrame = f;
          const now = performance.now();
          if (now - this.drag.lastSeekMs >= 85) {
            this.drag.lastSeekMs = now;
            if (this.cb.onRulerClick) this.cb.onRulerClick(f);
          }
          return;
        }

        if (this.drag.type === 'pan') {
          const dx = (x - this.drag.startX) / this.drag.width;
          const span = this.drag.origViewEnd - this.drag.origViewStart;
          let ns = this.drag.origViewStart - dx * span;
          let ne = ns + span;
          if (ns < 0) { ne -= ns; ns = 0; }
          if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
          this.viewStart = ns;
          this.viewEnd = ne;
          this.render();
          return;
        }

        if (this.drag.type === 'overviewPan') {
          const oRect = oc.getBoundingClientRect();
          const norm = Math.max(0, Math.min(1, (e.clientX - oRect.left) / oRect.width));
          const span = this.viewEnd - this.viewStart;
          let ns = norm - span * 0.5;
          let ne = ns + span;
          if (ns < 0) { ne -= ns; ns = 0; }
          if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
          this.viewStart = ns;
          this.viewEnd = ne;
          this.render();
          return;
        }

        // F -> fine free zero-crossing snap; Shift -> crisp dashed bars; Z or Option/Alt -> wave loupe!
        const rawFrame = this.xToFrame(x, rect.width);
        const freeOverride = this.mods.fine;
        const snapped = this.snapFrame(rawFrame, freeOverride);
        const s = this.track.slices[this.drag.sliceIndex];
        if (!s) return;

        const minGap = Math.round(this.track.sampleRate * 0.15);

        if (this.drag.type === 'start') {
          const maxStart = s.loopEnabled ? s.loop : s.end - minGap;
          s.start = Math.max(0, Math.min(maxStart, snapped));
        } else if (this.drag.type === 'loop') {
          const nextLoop = Math.max(s.start, Math.min(s.end - minGap, snapped));
          s.loop = nextLoop;
          s.loopEnabled = true;
        } else if (this.drag.type === 'end') {
          const minEnd = (s.loopEnabled ? s.loop : s.start) + minGap;
          s.end = Math.max(minEnd, Math.min(this.track.totalFrames, snapped));
        }

        if (this.cb.onSliceMutated) {
          this.cb.onSliceMutated(this.drag.sliceIndex, false);
        }
        this.render();
        this._updateLoupe();
      });

      window.addEventListener('mouseup', () => {
        if (this.drag) {
          const wasSlice = ['start', 'loop', 'end'].includes(this.drag.type);
          const wasRuler = this.drag.type === 'ruler';
          const lastRulerFrame = this.drag.lastFrame;
          const idx = this.drag.sliceIndex;
          this.drag = null;
          this._hideLoupe();
          if (wasRuler && lastRulerFrame != null && this.cb.onRulerClick) {
            this.cb.onRulerClick(lastRulerFrame);
          }
          if (wasSlice && this.cb.onSliceMutated) {
            this.cb.onSliceMutated(idx, true);
          }
          this.render();
        }
      });

      // Zero-browser-collision modifier keys while dragging or hovering S/L/E:
      //   Shift -> Dashed bar grid | Z or Option/Alt -> Wave loupe | F -> Fine free zero-cross snap
      const syncModsFromKey = (e) => {
        const tag = e.target && e.target.tagName;
        if (tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA') return;

        const isDown = e.type === 'keydown';
        const key = (e.key || '').toLowerCase();
        if (key === 'z') this._zHeld = isDown;
        if (key === 'f') this.mods.fine = isDown;

        const nextShift = e.shiftKey;
        const nextLoupe = this._zHeld || e.altKey;
        const isSliceDrag = this.drag && ['start', 'loop', 'end'].includes(this.drag.type);

        // Prevent Alt menu focus or accidental shortcuts while dragging
        if (isSliceDrag && (key === 'z' || key === 'f' || e.key === 'Alt')) {
          e.preventDefault();
        }

        const changed = nextShift !== this.mods.shift || nextLoupe !== this.mods.loupe || key === 'f';
        this.mods.shift = nextShift;
        this.mods.loupe = nextLoupe;
        if (!changed || !this.track) return;
        if (isSliceDrag || this.hoverHandle) {
          this.render();
          this._updateLoupe();
        }
      };
      window.addEventListener('keydown', syncModsFromKey);
      window.addEventListener('keyup', syncModsFromKey);
      window.addEventListener('blur', () => {
        this._zHeld = false;
        this.mods.shift = false;
        this.mods.fine = false;
        this.mods.loupe = false;
        this._hideLoupe();
      });

      oc.addEventListener('mousedown', (e) => {
        if (!this.track) return;
        this._startOverviewDrag(e.clientX);
      });

      // === TOUCH SUPPORT (iPad / iPhone / Touchscreens): drag S/L/E handles, 1-finger pan, 2-finger pinch zoom ===
      let pinchState = null;

      mc.addEventListener('touchstart', (e) => {
        if (!this.track) return;
        const rect = mc.getBoundingClientRect();

        if (e.touches.length === 2) {
          e.preventDefault();
          this.drag = null;
          const t0 = e.touches[0], t1 = e.touches[1];
          const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
          const midX = ((t0.clientX + t1.clientX) * 0.5) - rect.left;
          const normCenter = this.viewStart + (midX / Math.max(1, rect.width)) * (this.viewEnd - this.viewStart);
          pinchState = {
            startDist: dist,
            origStart: this.viewStart,
            origEnd: this.viewEnd,
            normCenter,
          };
          return;
        }

        if (e.touches.length !== 1) return;
        pinchState = null;
        const t = e.touches[0];
        const x = t.clientX - rect.left;
        const y = t.clientY - rect.top;
        const w = rect.width;

        if (y <= RULER_H + 4) {
          e.preventDefault();
          const f = this.xToFrame(x, w);
          this.drag = { type: 'ruler', width: w, lastSeekMs: performance.now(), lastFrame: f };
          if (this.cb.onRulerClick) this.cb.onRulerClick(f);
          return;
        }

        // Larger touch hit radius (22px) for easy finger dragging of S / L / E handles
        const hit = this._hitTestHandle(x, y, w, rect.height, 22);
        if (hit) {
          e.preventDefault();
          const s = this.track.slices[this.selectedSliceIndex];
          this.drag = {
            type: hit,
            sliceIndex: this.selectedSliceIndex,
            origStart: s.start,
            origLoop: s.loop,
            origEnd: s.end,
            startX: x,
            width: w,
          };
          return;
        }

        // Tap inside any slice selects it
        const clickFrame = this.xToFrame(x, w);
        for (let i = 0; i < this.track.slices.length; i++) {
          const s = this.track.slices[i];
          if (clickFrame >= s.start && clickFrame <= s.end) {
            if (i !== this.selectedSliceIndex) {
              this.selectedSliceIndex = i;
              if (this.cb.onSelectSlice) this.cb.onSelectSlice(i, false);
              this.render();
            }
            break;
          }
        }

        if (this.viewEnd - this.viewStart < 0.999) {
          e.preventDefault();
          this.drag = {
            type: 'pan',
            startX: x,
            width: w,
            origViewStart: this.viewStart,
            origViewEnd: this.viewEnd,
          };
        }
      }, { passive: false });

      mc.addEventListener('touchmove', (e) => {
        if (!this.track) return;
        const rect = mc.getBoundingClientRect();

        if (e.touches.length === 2 && pinchState) {
          e.preventDefault();
          const t0 = e.touches[0], t1 = e.touches[1];
          const dist = Math.max(10, Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY));
          const ratio = pinchState.startDist / dist;
          const origSpan = pinchState.origEnd - pinchState.origStart;
          const newSpan = Math.max(0.0025, Math.min(1, origSpan * ratio));
          const rel = (pinchState.normCenter - pinchState.origStart) / Math.max(1e-9, origSpan);
          let ns = pinchState.normCenter - rel * newSpan;
          let ne = ns + newSpan;
          if (ns < 0) { ne -= ns; ns = 0; }
          if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
          this.viewStart = ns;
          this.viewEnd = ne;
          this.render();
          return;
        }

        if (!this.drag || e.touches.length !== 1) return;
        e.preventDefault();
        const t = e.touches[0];
        const x = t.clientX - rect.left;

        if (this.drag.type === 'ruler') {
          const clampedX = Math.max(0, Math.min(rect.width, x));
          const f = this.xToFrame(clampedX, rect.width);
          this.drag.lastFrame = f;
          const now = performance.now();
          if (now - this.drag.lastSeekMs >= 85) {
            this.drag.lastSeekMs = now;
            if (this.cb.onRulerClick) this.cb.onRulerClick(f);
          }
          return;
        }

        if (this.drag.type === 'pan') {
          const dx = (x - this.drag.startX) / this.drag.width;
          const span = this.drag.origViewEnd - this.drag.origViewStart;
          let ns = this.drag.origViewStart - dx * span;
          let ne = ns + span;
          if (ns < 0) { ne -= ns; ns = 0; }
          if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
          this.viewStart = ns;
          this.viewEnd = ne;
          this.render();
          return;
        }

        const rawFrame = this.xToFrame(x, rect.width);
        const snapped = this.snapFrame(rawFrame, false);
        const s = this.track.slices[this.drag.sliceIndex];
        if (!s) return;
        const minGap = Math.round(this.track.sampleRate * 0.15);

        if (this.drag.type === 'start') {
          const maxStart = s.loopEnabled ? s.loop : s.end - minGap;
          s.start = Math.max(0, Math.min(maxStart, snapped));
        } else if (this.drag.type === 'loop') {
          s.loop = Math.max(s.start, Math.min(s.end - minGap, snapped));
          s.loopEnabled = true;
        } else if (this.drag.type === 'end') {
          const minEnd = (s.loopEnabled ? s.loop : s.start) + minGap;
          s.end = Math.max(minEnd, Math.min(this.track.totalFrames, snapped));
        }

        if (this.cb.onSliceMutated) this.cb.onSliceMutated(this.drag.sliceIndex, false);
        this.render();
      }, { passive: false });

      mc.addEventListener('touchend', () => {
        pinchState = null;
        if (this.drag) {
          const wasSlice = ['start', 'loop', 'end'].includes(this.drag.type);
          const idx = this.drag.sliceIndex;
          this.drag = null;
          if (wasSlice && this.cb.onSliceMutated) {
            this.cb.onSliceMutated(idx, true);
          }
        }
      });

      oc.addEventListener('touchstart', (e) => {
        if (!this.track || e.touches.length !== 1) return;
        e.preventDefault();
        this._startOverviewDrag(e.touches[0].clientX);
      }, { passive: false });

      oc.addEventListener('touchmove', (e) => {
        if (!this.track || !this.drag || this.drag.type !== 'overviewPan' || e.touches.length !== 1) return;
        e.preventDefault();
        const oRect = oc.getBoundingClientRect();
        const norm = Math.max(0, Math.min(1, (e.touches[0].clientX - oRect.left) / oRect.width));
        const span = this.viewEnd - this.viewStart;
        let ns = norm - span * 0.5;
        let ne = ns + span;
        if (ns < 0) { ne -= ns; ns = 0; }
        if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
        this.viewStart = ns;
        this.viewEnd = ne;
        this.render();
      }, { passive: false });

      oc.addEventListener('touchend', () => {
        if (this.drag && this.drag.type === 'overviewPan') this.drag = null;
      });
    }

    _startOverviewDrag(clientX) {
      const rect = this.overviewCanvas.getBoundingClientRect();
      const norm = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      const span = this.viewEnd - this.viewStart;
      if (span >= 0.999) {
        const f = Math.round(norm * this.track.totalFrames);
        for (let i = 0; i < this.track.slices.length; i++) {
          if (f >= this.track.slices[i].start && f <= this.track.slices[i].end) {
            this.selectedSliceIndex = i;
            if (this.cb.onSelectSlice) this.cb.onSelectSlice(i, false);
            this.render();
            break;
          }
        }
        return;
      }
      let ns = norm - span * 0.5;
      let ne = ns + span;
      if (ns < 0) { ne -= ns; ns = 0; }
      if (ne > 1) { ns = Math.max(0, ns - (ne - 1)); ne = 1; }
      this.viewStart = ns;
      this.viewEnd = ne;
      this.drag = { type: 'overviewPan' };
      this.render();
    }

    _hitTestHandle(x, y, width, height, customTol) {
      if (!this.track || !this.track.slices[this.selectedSliceIndex]) return null;
      const s = this.track.slices[this.selectedSliceIndex];
      const sx = this.frameToX(s.start, width);
      const lx = this.frameToX(s.loop, width);
      const ex = this.frameToX(s.end, width);
      const tol = customTol || 11;

      if (s.loopEnabled && Math.abs(x - lx) <= tol && (Math.abs(sx - lx) > 4 || y > RULER_H + 26)) {
        return 'loop';
      }
      if (Math.abs(x - ex) <= tol) return 'end';
      if (Math.abs(x - sx) <= tol) return 'start';
      if (s.loopEnabled && Math.abs(x - lx) <= tol) return 'loop';
      return null;
    }

    render() {
      this._renderOverview();
      this._renderMain();
    }

    _setupCanvas(canvas) {
      const dpr = global.devicePixelRatio || 1;
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(10, Math.floor(rect.width));
      const h = Math.max(10, Math.floor(rect.height));
      if (canvas.width !== Math.floor(w * dpr) || canvas.height !== Math.floor(h * dpr)) {
        canvas.width = Math.floor(w * dpr);
        canvas.height = Math.floor(h * dpr);
      }
      const ctx = canvas.getContext('2d');
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;
      return { ctx, w, h };
    }

    _renderOverview() {
      const { ctx, w, h } = this._setupCanvas(this.overviewCanvas);
      const pat = this._ensurePatterns(ctx);

      ctx.fillStyle = COL_BG;
      ctx.fillRect(0, 0, w, h);

      if (!this.track) return;

      const wf = this.track.features.waveform;
      const bins = wf.bins;
      const midY = Math.floor(h * 0.5);

      // Slice bands in monochrome + vermilion highlight for selected
      for (let i = 0; i < this.track.slices.length; i++) {
        const s = this.track.slices[i];
        const x0 = Math.floor((s.start / this.track.totalFrames) * w);
        const xl = Math.floor((s.loop / this.track.totalFrames) * w);
        const x1 = Math.floor((s.end / this.track.totalFrames) * w);
        const isSel = i === this.selectedSliceIndex;

        if (isSel) {
          if (s.loopEnabled && xl > x0) {
            ctx.fillStyle = pat.lead;
            ctx.fillRect(x0, 0, xl - x0, h);
          }
          ctx.fillStyle = s.loopEnabled ? pat.loop : pat.lead;
          const ls = s.loopEnabled ? xl : x0;
          ctx.fillRect(ls, 0, Math.max(2, x1 - ls), h);
          ctx.fillStyle = COL_WHITE;
          ctx.fillRect(x0, 0, 2, h);
        } else {
          ctx.fillStyle = '#2e2e30';
          ctx.fillRect(x0, 0, 1, h);
        }
      }

      // Pixel-stepped monochrome overview bars (2px block + 1px dark gap)
      for (let px = 0; px < w; px += 3) {
        const b = Math.min(bins - 1, Math.floor((px / w) * bins));
        const amp = wf.peak[b];
        const barH = Math.max(2, Math.round((amp * (h * 0.78)) / 2) * 2);
        const isEnergetic = wf.low[b] > 0.14;
        ctx.fillStyle = isEnergetic ? COL_WHITE : COL_GRAY_HI;
        ctx.fillRect(px, midY - Math.floor(barH * 0.5), 2, barH);
      }

      // Viewport dimming + crisp pure white frame
      const vx0 = Math.floor(this.viewStart * w);
      const vx1 = Math.ceil(this.viewEnd * w);
      if (this.viewEnd - this.viewStart < 0.999) {
        ctx.fillStyle = 'rgba(0, 0, 0, 0.65)';
        ctx.fillRect(0, 0, vx0, h);
        ctx.fillRect(vx1, 0, w - vx1, h);
      }

      ctx.strokeStyle = COL_PURE;
      ctx.lineWidth = 1;
      ctx.strokeRect(vx0 + 0.5, 0.5, Math.max(4, vx1 - vx0 - 1), h - 1);

      // Playhead on overview
      if (this.playhead.playing) {
        const px = Math.floor((this.playhead.frame / this.track.totalFrames) * w);
        ctx.fillStyle = this.playhead.inLoop ? COL_PURE : COL_PLAY_LEAD;
        ctx.fillRect(px, 0, 2, h);
      }
    }

    _renderMain() {
      const { ctx, w, h } = this._setupCanvas(this.mainCanvas);
      const pat = this._ensurePatterns(ctx);

      // Pure OLED black glass
      ctx.fillStyle = COL_BG;
      ctx.fillRect(0, 0, w, h);

      // Top pixel-stepped bar ruler
      ctx.fillStyle = COL_RULER;
      ctx.fillRect(0, 0, w, RULER_H);
      ctx.fillStyle = COL_LINE;
      ctx.fillRect(0, RULER_H, w, 1);

      if (!this.track) {
        ctx.fillStyle = COL_GRAY_LO;
        ctx.font = 'bold 11px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'center';
        ctx.fillText('[ NO SAMPLE LOADED — DROP WAV TRACK ]', w * 0.5, h * 0.5 + 8);
        return;
      }

      const waveTop = RULER_H + 1;
      const waveH = h - waveTop - 2;
      const midY = Math.floor(waveTop + waveH * 0.5);
      const total = this.track.totalFrames;
      const startFrame = Math.floor(this.viewStart * total);
      const endFrame = Math.ceil(this.viewEnd * total);
      const visibleFrames = Math.max(1, endFrame - startFrame);

      // 1. Dotted OLED Bar & Beat Grid
      if (this.track.grid) {
        const { gridOffsetFrames, barFrames, beatFrames } = this.track.grid;
        const pxPerBar = (barFrames / visibleFrames) * w;
        const firstBar = Math.max(0, Math.floor((startFrame - gridOffsetFrames) / barFrames));
        const lastBar = Math.ceil((endFrame - gridOffsetFrames) / barFrames);
        const stride = pxPerBar > 52 ? 1 : pxPerBar > 26 ? 2 : pxPerBar > 13 ? 4 : pxPerBar > 6 ? 8 : 16;

        ctx.font = 'bold 9.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.textAlign = 'left';

        for (let b = firstBar; b <= lastBar; b++) {
          const bf = gridOffsetFrames + b * barFrames;
          const x = Math.floor(this.frameToX(bf, w));
          if (x < -10 || x > w + 10) continue;

          const isPhrase = b % 8 === 0;
          const is4Bar = b % 4 === 0;

          if (b % stride === 0 || isPhrase) {
            ctx.fillStyle = isPhrase ? '#2e2e2a' : is4Bar ? '#1e1e1c' : '#141413';
            // Pixel-dashed vertical bar line (2px on, 2px off)
            for (let py = waveTop; py < h; py += 4) {
              ctx.fillRect(x, py, 1, 2);
            }
          }

          if (b % stride === 0) {
            ctx.fillStyle = isPhrase ? COL_WHITE : COL_GRAY_LO;
            ctx.fillText(`B${b + 1}`, x + 4, 14);
            ctx.fillStyle = isPhrase ? COL_WHITE : COL_GRAY_LO;
            ctx.fillRect(x, RULER_H - 5, 1, 5);
          }

          if (pxPerBar > 72) {
            ctx.fillStyle = '#181816';
            for (let beat = 1; beat < 4; beat++) {
              const bx = Math.floor(this.frameToX(bf + beat * beatFrames, w));
              for (let py = waveTop; py < h; py += 6) {
                ctx.fillRect(bx, py, 1, 2);
              }
            }
          }
        }
      }

      // Pixel-dotted zero-crossing horizontal axis
      ctx.fillStyle = '#252522';
      for (let px = 0; px < w; px += 4) {
        ctx.fillRect(px, midY, 2, 1);
      }

      // 2. Draw Unselected Slice Regions (Minimal Monochrome)
      for (let i = 0; i < this.track.slices.length; i++) {
        if (i === this.selectedSliceIndex) continue;
        this._drawSliceOverlay(ctx, pat, this.track.slices[i], i, w, h, waveTop, false);
      }

      // 3. Pixelated Monochrome Elektron OLED Waveform!
      // Step in crisp 3px columns (2px lit pixel column + 1px dark OLED matrix gap)
      // with 2px vertical pixel quantization!
      const wf = this.track.features.waveform;
      const samplesPerPx = visibleFrames / w;
      const useRawPcm = samplesPerPx < 130 && this.track.mono;
      const colStep = 3;
      const colW = 2;

      if (useRawPcm) {
        const mono = this.track.mono;
        // Scan local visible peak for clean dynamic scaling when deeply zoomed in
        let localPeak = 0.05;
        const scanStep = Math.max(1, Math.floor(visibleFrames / 4096));
        for (let f = Math.max(0, startFrame); f < Math.min(total, endFrame); f += scanStep) {
          const av = Math.abs(mono[f]);
          if (av > localPeak) localPeak = av;
        }
        const invPeak = 1 / Math.max(0.05, localPeak);

        for (let px = 0; px < w; px += colStep) {
          const f0 = Math.max(0, Math.floor(startFrame + px * samplesPerPx));
          const f1 = Math.min(total, Math.max(f0 + 1, Math.floor(startFrame + (px + colStep) * samplesPerPx)));
          let minV = 0, maxV = 0, sumSq = 0;
          const cnt = Math.max(1, f1 - f0);
          for (let f = f0; f < f1; f++) {
            const v = mono[f];
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
            sumSq += v * v;
          }
          const rms = Math.sqrt(sumSq / cnt) * invPeak;
          const yTop = Math.floor((midY - Math.min(1, maxV * invPeak) * (waveH * 0.44)) / 2) * 2;
          const yBot = Math.ceil((midY - Math.max(-1, minV * invPeak) * (waveH * 0.44)) / 2) * 2;
          const rmsH = Math.max(2, Math.round((Math.min(1, rms * 1.35) * (waveH * 0.82)) / 2) * 2);

          // Dim peak halo + bright RMS loudness core so kicks & dynamics pop clearly!
          ctx.fillStyle = COL_GRAY_LO;
          ctx.fillRect(px, yTop, colW, Math.max(2, yBot - yTop));
          ctx.fillStyle = COL_WHITE;
          ctx.fillRect(px, midY - Math.floor(rmsH * 0.5), colW, rmsH);
        }
      } else {
        const bins = wf.bins;
        for (let px = 0; px < w; px += colStep) {
          const f0 = startFrame + (px / w) * visibleFrames;
          const f1 = startFrame + ((px + colStep) / w) * visibleFrames;
          const b0 = Math.max(0, Math.min(bins - 1, Math.floor((f0 / total) * bins)));
          const b1 = Math.max(b0, Math.min(bins - 1, Math.ceil((f1 / total) * bins)));

          let peak = 0, low = 0, mid = 0, high = 0;
          const count = b1 - b0 + 1;
          for (let b = b0; b <= b1; b++) {
            if (wf.peak[b] > peak) peak = wf.peak[b];
            low += wf.low[b];
            mid += wf.mid[b];
            high += wf.high[b];
          }
          low /= count;
          mid /= count;
          high /= count;

          // Quantize bar heights to 2px pixel grid!
          const fullBarH = Math.max(2, Math.round((peak * (waveH * 0.86)) / 2) * 2);
          const rmsAmp = Math.min(peak, (low + mid + high) * 1.45);
          const coreBarH = Math.max(2, Math.round((rmsAmp * (waveH * 0.80)) / 2) * 2);

          // Outer peak halo in muted OLED gray
          ctx.fillStyle = COL_GRAY_LO;
          ctx.fillRect(px, midY - Math.floor(fullBarH * 0.5), colW, fullBarH);

          // Inner core in crisp OLED bone white (dimmer during kickless breakdowns so structure pops!)
          const totalBand = low + mid + high + 1e-6;
          const isKickSection = low / totalBand > 0.36;
          ctx.fillStyle = isKickSection ? COL_WHITE : COL_GRAY_HI;
          ctx.fillRect(px, midY - Math.floor(coreBarH * 0.5), colW, coreBarH);
        }
      }

      // Subtle OLED horizontal pixel-matrix scanlines (breaks vertical bars into authentic micro-pixels!)
      ctx.fillStyle = 'rgba(5, 5, 5, 0.34)';
      for (let py = waveTop; py < h; py += 3) {
        ctx.fillRect(0, py, w, 1);
      }

      // 4. Draw Selected Slice Pixel Overlay & Handles On Top
      const sel = this.track.slices[this.selectedSliceIndex];
      if (sel) {
        this._drawSliceOverlay(ctx, pat, sel, this.selectedSliceIndex, w, h, waveTop, true);
      }

      // 4b. High-Contrast Dashed Bar Grid Overlay when holding Shift or F while dragging S / L / E!
      const isSliceDragging = this.drag && ['start', 'loop', 'end'].includes(this.drag.type);
      if (isSliceDragging && (this.mods.shift || this.mods.fine) && this.track.grid && sel) {
        this._drawDragDashedBars(ctx, sel, w, h, waveTop, startFrame, endFrame, visibleFrames);
      }

      // 5. Crisp Pixelated Live Playhead
      if (this.playhead.playing) {
        const px = Math.floor(this.frameToX(this.playhead.frame, w));
        if (px >= -2 && px <= w + 2) {
          const isLoopPhase = this.playhead.inLoop;
          const color = isLoopPhase ? COL_PURE : COL_PLAY_LEAD;

          ctx.fillStyle = color;
          ctx.fillRect(px, 0, 2, h);

          // Stepped pixel playhead cursor triangle in ruler
          ctx.fillRect(px - 4, 0, 10, 2);
          ctx.fillRect(px - 3, 2, 8, 2);
          ctx.fillRect(px - 2, 4, 6, 2);
          ctx.fillRect(px - 1, 6, 4, 2);
        }
      }
    }

    _drawSliceOverlay(ctx, pat, s, idx, w, h, waveTop, isSelected) {
      const sx = Math.floor(this.frameToX(s.start, w));
      const lx = Math.floor(this.frameToX(s.loop, w));
      const ex = Math.floor(this.frameToX(s.end, w));

      if (ex < -20 || sx > w + 20) return;

      const loopOn = s.loopEnabled !== false && s.loop < s.end;
      const bodyH = h - waveTop;

      if (!isSelected) {
        ctx.fillStyle = pat.dim;
        ctx.fillRect(sx, waveTop, Math.max(1, ex - sx), bodyH);

        // Crisp hairline divider
        ctx.fillStyle = '#2f2f32';
        ctx.fillRect(sx, waveTop, 1, bodyH);

        // Minimal monochrome pixel index [02] + subtle top rail (solid if looped, dotted if 1-shot)
        if (loopOn) {
          ctx.fillStyle = '#48484c';
          ctx.fillRect(Math.max(sx, lx), waveTop, Math.max(1, ex - Math.max(sx, lx)), 2);
        } else {
          ctx.fillStyle = '#333336';
          for (let rx = sx; rx < ex; rx += 6) {
            ctx.fillRect(rx, waveTop, 2, 1);
          }
        }
        if (ex - sx > 24) {
          ctx.fillStyle = '#151515';
          ctx.fillRect(sx + 3, waveTop + 4, 20, 13);
          ctx.strokeStyle = loopOn ? '#4b4b50' : '#2e2e31';
          ctx.lineWidth = 1;
          ctx.strokeRect(sx + 3.5, waveTop + 4.5, 19, 12);
          ctx.fillStyle = loopOn ? COL_GRAY_HI : '#6a6a6e';
          ctx.font = 'bold 9px "Silkscreen", ui-monospace, monospace';
          ctx.textAlign = 'center';
          ctx.fillText(String(idx + 1).padStart(2, '0'), sx + 13, waveTop + 14);
        }
        return;
      }

      // === SELECTED SLICE (Pure Monochrome Elektron OLED Highlight) ===
      // Lead-In zone (Start -> Loop): Diagonal monochrome pixel hatch + dotted rail
      if (loopOn && lx > sx + 1) {
        ctx.fillStyle = pat.lead;
        ctx.fillRect(sx, waveTop, lx - sx, bodyH);

        ctx.fillStyle = COL_GRAY_HI;
        for (let rx = sx; rx < lx; rx += 4) {
          ctx.fillRect(rx, waveTop, 2, 2);
        }
      }

      // Active zone:
      // - LOOP ON: Crisp white OLED stipple + solid 2px white rails
      // - 1-SHOT (no loop): Subtle diagonal hatch + crisp dashed white rails so 1-SHOT is unmistakable!
      const activeStartX = loopOn ? lx : sx;
      const activeW = Math.max(1, ex - activeStartX);
      if (loopOn) {
        ctx.fillStyle = pat.loop;
        ctx.fillRect(activeStartX, waveTop, activeW, bodyH);
        ctx.fillStyle = COL_WHITE;
        ctx.fillRect(activeStartX, waveTop, activeW, 2);
        ctx.fillRect(activeStartX, h - 2, activeW, 2);
      } else {
        ctx.fillStyle = pat.lead;
        ctx.fillRect(activeStartX, waveTop, activeW, bodyH);
        ctx.fillStyle = COL_WHITE;
        for (let rx = activeStartX; rx < ex; rx += 6) {
          const dw = Math.min(3, ex - rx);
          ctx.fillRect(rx, waveTop, dw, 2);
          ctx.fillRect(rx, h - 2, dw, 2);
        }
      }

      // Inverted OLED text pills inside selected slice
      ctx.font = '400 9px "Silkscreen", ui-monospace, monospace';
      if (loopOn && lx - sx > 68) {
        const cx = Math.floor((sx + lx) * 0.5);
        ctx.fillStyle = COL_BG;
        ctx.fillRect(cx - 28, waveTop + 5, 56, 13);
        ctx.strokeStyle = COL_GRAY_HI;
        ctx.lineWidth = 1;
        ctx.strokeRect(cx - 27.5, waveTop + 5.5, 55, 12);
        ctx.fillStyle = COL_WHITE;
        ctx.textAlign = 'center';
        ctx.fillText('LEAD', cx, waveTop + 15);
      }

      if (ex - activeStartX > 96) {
        const barFrames = this.track.grid ? this.track.grid.barFrames : 81415;
        const loopBars = ((s.end - (loopOn ? s.loop : s.start)) / barFrames).toFixed(1).replace(/\.0$/, '');
        const txt = loopOn ? `LOOP ${loopBars}B · ${s.quality}%` : `1-SHOT ${loopBars}B · S→E`;
        const boxW = Math.min(ex - activeStartX - 38, Math.max(88, txt.length * 7 + 12));
        if (boxW >= 72) {
          const cx = Math.floor((activeStartX + ex) * 0.5);
          if (loopOn) {
            ctx.fillStyle = COL_WHITE;
            ctx.fillRect(cx - Math.floor(boxW * 0.5), waveTop + 5, Math.floor(boxW), 14);
            ctx.fillStyle = COL_BG;
          } else {
            ctx.fillStyle = COL_BG;
            ctx.fillRect(cx - Math.floor(boxW * 0.5), waveTop + 5, Math.floor(boxW), 14);
            ctx.strokeStyle = COL_WHITE;
            ctx.lineWidth = 1;
            ctx.strokeRect(cx - Math.floor(boxW * 0.5) + 0.5, waveTop + 5.5, Math.floor(boxW) - 1, 13);
            ctx.fillStyle = COL_WHITE;
          }
          ctx.textAlign = 'center';
          ctx.fillText(txt, cx, waveTop + 15);
        }
      }

      // Crisp Monochrome Pixelated [S], [L], [E] Handles
      // START: Outlined black-on-white frame (distinct from solid white L)
      this._drawHandle(ctx, sx, waveTop, h, COL_BG, COL_WHITE, COL_WHITE, 'S', 'top', this.hoverHandle === 'start', false);

      // LOOP: Solid inverted OLED White
      if (loopOn) {
        const overlapsStart = Math.abs(lx - sx) < 20;
        this._drawHandle(ctx, lx, waveTop, h, COL_WHITE, COL_BG, COL_WHITE, 'L', overlapsStart ? 'bottom' : 'top', this.hoverHandle === 'loop', false);
      }

      // END: Solid inverted OLED White aligned left
      this._drawHandle(ctx, ex, waveTop, h, COL_WHITE, COL_BG, COL_WHITE, 'E', 'top', this.hoverHandle === 'end', true);
    }

    _drawHandle(ctx, x, topY, bottomY, fillCol, textCol, strokeCol, letter, pos, isHovered, alignLeft) {
      const rx = Math.floor(x);
      ctx.fillStyle = strokeCol;
      ctx.fillRect(rx, topY, isHovered ? 2 : 1, bottomY - topY);

      const flagY = pos === 'bottom' ? bottomY - HANDLE_H - 4 : topY + 4;
      const flagX = alignLeft ? rx - HANDLE_W : rx;

      ctx.fillStyle = fillCol;
      ctx.fillRect(flagX, flagY, HANDLE_W, HANDLE_H);
      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 1;
      ctx.strokeRect(flagX + 0.5, flagY + 0.5, HANDLE_W - 1, HANDLE_H - 1);

      ctx.fillStyle = textCol;
      ctx.font = '700 9.5px "Silkscreen", ui-monospace, monospace';
      ctx.textAlign = 'center';
      ctx.fillText(letter, flagX + HANDLE_W * 0.5, flagY + 11.5);
    }

    /**
     * High-contrast dashed Bar & Beat guide overlay shown when holding Shift (or Cmd/Ctrl)
     * while dragging S / L / E handles, plus live bar position HUD pill next to the handle!
     */
    _drawDragDashedBars(ctx, slice, w, h, waveTop, startFrame, endFrame, visibleFrames) {
      const { gridOffsetFrames, barFrames, beatFrames } = this.track.grid;
      const pxPerBar = (barFrames / visibleFrames) * w;
      const firstBar = Math.max(0, Math.floor((startFrame - gridOffsetFrames) / barFrames));
      const lastBar = Math.ceil((endFrame - gridOffsetFrames) / barFrames);
      const barStep = pxPerBar >= 16 ? 1 : pxPerBar >= 8 ? 2 : 4;
      const labelStep = pxPerBar >= 36 ? 1 : pxPerBar >= 18 ? 2 : pxPerBar >= 9 ? 4 : 8;

      const activeFrame = this.drag.type === 'start' ? slice.start : this.drag.type === 'loop' ? slice.loop : slice.end;
      const activeBarFloat = (activeFrame - gridOffsetFrames) / barFrames;
      const nearestBar = Math.round(activeBarFloat);

      ctx.font = '700 9px "Silkscreen", ui-monospace, monospace';
      ctx.textAlign = 'left';

      for (let b = firstBar; b <= lastBar; b += barStep) {
        const bf = gridOffsetFrames + b * barFrames;
        const x = Math.floor(this.frameToX(bf, w));
        if (x < -8 || x > w + 8) continue;

        const isNearest = b === nearestBar;
        const is4Bar = b % 4 === 0;

        // Crisp high-contrast dashed vertical bar lines (4px on, 3px off)
        ctx.fillStyle = isNearest ? COL_PURE : is4Bar ? 'rgba(238, 238, 242, 0.72)' : 'rgba(238, 238, 242, 0.36)';
        const dashOn = isNearest ? 5 : 4;
        const dashPeriod = isNearest ? 8 : 7;
        for (let py = waveTop; py < h; py += dashPeriod) {
          ctx.fillRect(x, py, isNearest ? 2 : 1, Math.min(dashOn, h - py));
        }

        // Ruler bar ticks & inverted badge on the snapped bar
        if (isNearest) {
          const tag = `B${b + 1}`;
          const tw = Math.max(26, tag.length * 7 + 8);
          ctx.fillStyle = COL_PURE;
          ctx.fillRect(Math.max(2, Math.min(w - tw - 2, x - Math.floor(tw * 0.5))), 2, tw, RULER_H - 4);
          ctx.fillStyle = COL_BG;
          ctx.textAlign = 'center';
          ctx.fillText(tag, Math.max(2 + tw * 0.5, Math.min(w - tw * 0.5 - 2, x)), 14);
          ctx.textAlign = 'left';
        } else if (b % labelStep === 0) {
          ctx.fillStyle = is4Bar ? COL_WHITE : COL_GRAY_HI;
          ctx.fillText(`B${b + 1}`, x + 3, 14);
        }

        // Sub-beat dashes when zoomed in enough
        if (pxPerBar >= 44) {
          ctx.fillStyle = 'rgba(238, 238, 242, 0.22)';
          for (let beat = 1; beat < 4; beat++) {
            const bx = Math.floor(this.frameToX(bf + beat * beatFrames, w));
            for (let py = waveTop; py < h; py += 6) {
              ctx.fillRect(bx, py, 1, 2);
            }
          }
        }
      }

      // Floating handle HUD pill inside canvas showing exact Bar.Beat + Loop Length
      const hx = Math.floor(this.frameToX(activeFrame, w));
      const barDisp = Math.max(1, Math.floor(activeBarFloat) + 1);
      const beatDisp = Math.max(1, Math.min(4, Math.floor(((activeBarFloat % 1) + 1) % 1 * 4) + 1));
      const loopBars = ((slice.end - (slice.loopEnabled ? slice.loop : slice.start)) / barFrames).toFixed(1).replace(/\.0$/, '');
      const modeLabel = this.mods.fine ? 'FINE' : 'BAR GRID';
      const hudTxt = `${this.drag.type.toUpperCase()} B${barDisp}.${beatDisp} · ${loopBars}B · ${modeLabel}`;

      ctx.font = '700 9px "Silkscreen", ui-monospace, monospace';
      const hudW = Math.max(132, hudTxt.length * 6.8 + 14);
      const hudH = 18;
      let hudX = hx + 10;
      if (hudX + hudW > w - 6) hudX = hx - hudW - 10;
      hudX = Math.max(6, Math.min(w - hudW - 6, hudX));
      const hudY = h - hudH - 8;

      ctx.fillStyle = COL_BG;
      ctx.fillRect(hudX, hudY, hudW, hudH);
      ctx.strokeStyle = COL_PURE;
      ctx.lineWidth = 1;
      ctx.strokeRect(hudX + 0.5, hudY + 0.5, hudW - 1, hudH - 1);
      ctx.fillStyle = COL_PURE;
      ctx.textAlign = 'center';
      ctx.fillText(hudTxt, hudX + hudW * 0.5, hudY + 12);
    }

    /**
     * Hide the floating Option/Alt waveform precision Loupe popup.
     */
    _hideLoupe() {
      if (this.loupeEl) {
        this.loupeEl.classList.add('hidden');
      }
    }

    /**
     * Render & position the zoomed-in Elektron OLED Precision Loupe popup (#waveLoupe)
     * whenever Option/Alt is held while dragging (or hovering) S / L / E!
     */
    _updateLoupe() {
      if (!this.loupeEl || !this.loupeCanvas || !this.track || !this.track.mono) {
        this._hideLoupe();
        return;
      }

      const activeHandle = (this.drag && ['start', 'loop', 'end'].includes(this.drag.type))
        ? this.drag.type
        : this.hoverHandle;

      if (!this.mods.loupe || !activeHandle) {
        this._hideLoupe();
        return;
      }

      const s = this.track.slices[this.selectedSliceIndex];
      if (!s) {
        this._hideLoupe();
        return;
      }

      const targetFrame = activeHandle === 'start' ? s.start : activeHandle === 'loop' ? s.loop : s.end;
      const sr = this.track.sampleRate;
      const mono = this.track.mono;
      const total = mono.length;

      // Default Option/Alt zoom = ±1 BAR (2 full bars: 1 bar ending on left | CUT | 1 bar starting on right!)
      // so volume/energy separation between one track section ending and the next starting is crystal clear!
      // Option + Cmd/Ctrl = ±35 ms ultra-micro raw PCM transient / zero-crossing microscope!
      const isMicro = this.mods.fine;
      const beatFrames = this.track.grid ? this.track.grid.beatFrames : Math.round(sr * 0.4615);
      const barFrames = this.track.grid ? this.track.grid.barFrames : beatFrames * 4;
      const halfSamples = isMicro
        ? Math.max(256, Math.round(0.035 * sr))
        : Math.max(8192, Math.round(barFrames));
      const halfMs = Math.round((halfSamples / sr) * 1000);

      // Position popup cleanly above or below the handle (clamped inside viewport)
      const rect = this.mainCanvas.getBoundingClientRect();
      const hx = rect.left + this.frameToX(targetFrame, rect.width);
      const popW = 288;
      const popH = 142;
      let left = Math.round(hx - popW * 0.5);
      left = Math.max(10, Math.min(global.innerWidth - popW - 10, left));
      let top = Math.round(rect.top - popH - 10);
      if (top < 58) top = Math.round(rect.bottom + 10);
      top = Math.max(58, Math.min(global.innerHeight - popH - 10, top));

      this.loupeEl.style.left = `${left}px`;
      this.loupeEl.style.top = `${top}px`;
      this.loupeEl.classList.remove('hidden');

      // Scan local surrounding window [targetFrame - halfSamples .. targetFrame + halfSamples]
      // for true local auto-gain normalization (so quiet breakdowns scale cleanly & loud drops show dynamics!)
      const winStart = Math.max(0, targetFrame - halfSamples);
      const winEnd = Math.min(total, targetFrame + halfSamples);
      let localPeak = 0;
      const peakStep = Math.max(1, Math.floor((winEnd - winStart) / 3000));
      for (let f = winStart; f < winEnd; f += peakStep) {
        const av = Math.abs(mono[f]);
        if (av > localPeak) localPeak = av;
      }
      // Also check right-hand side specifically when at start of track (where left side is before frame 0)
      const effectivePeak = Math.max(0.025, localPeak);
      const gainScale = 1 / effectivePeak;
      const autoGainDb = Math.round(20 * Math.log10(gainScale));

      // Update header/footer text
      const sec = targetFrame / sr;
      const mm = String(Math.floor(sec / 60)).padStart(2, '0');
      const ss = (sec % 60).toFixed(3).padStart(6, '0');
      const letter = activeHandle === 'start' ? 'S / START' : activeHandle === 'loop' ? 'L / LOOP' : 'E / END';
      if (this.loupeTitle) this.loupeTitle.textContent = `LOUPE // ${letter}`;
      if (this.loupeMeta) this.loupeMeta.textContent = `${mm}:${ss} · ${targetFrame.toLocaleString()}`;
      if (this.loupeScale) {
        const gainTag = autoGainDb > 1 ? ` · +${autoGainDb}DB` : '';
        this.loupeScale.textContent = isMicro
          ? `±${halfMs} MS MICRO${gainTag}`
          : `±1 BAR (2B)${gainTag}`;
      }

      const prevSample = targetFrame > 0 ? mono[targetFrame - 1] : 0;
      const curSample = mono[Math.min(total - 1, targetFrame)] || 0;
      const isZeroCross = (prevSample <= 0 && curSample >= 0) || Math.abs(curSample) < 0.015;
      if (this.loupeSnap) {
        this.loupeSnap.textContent = isZeroCross ? '0-CROSS ✓' : `AMP ${curSample.toFixed(2)}`;
      }

      // Draw crisp pixelated Elektron OLED Loupe view!
      const canvas = this.loupeCanvas;
      const ctx = canvas.getContext('2d');
      const W = canvas.width;
      const H = canvas.height;
      const midY = Math.floor(H * 0.5);
      const cx = Math.floor(W * 0.5);
      const samplesPerPx = (halfSamples * 2) / W;

      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = COL_BG;
      ctx.fillRect(0, 0, W, H);

      // Mark out-of-bounds areas (before sample 0 or past track end) with subtle diagonal pixel hatch
      const trackStartPx = Math.round(cx + (0 - targetFrame) / samplesPerPx);
      const trackEndPx = Math.round(cx + (total - targetFrame) / samplesPerPx);
      if (trackStartPx > 0) {
        ctx.fillStyle = '#151517';
        ctx.fillRect(0, 0, Math.min(W, trackStartPx), H);
        ctx.fillStyle = '#2a2a2e';
        for (let py = 0; py < H; py += 4) {
          for (let px = 0; px < Math.min(W, trackStartPx); px += 4) {
            ctx.fillRect(px + ((py >> 2) & 1) * 2, py, 1, 1);
          }
        }
      }
      if (trackEndPx < W) {
        const x0 = Math.max(0, trackEndPx);
        ctx.fillStyle = '#151517';
        ctx.fillRect(x0, 0, W - x0, H);
        ctx.fillStyle = '#2a2a2e';
        for (let py = 0; py < H; py += 4) {
          for (let px = x0; px < W; px += 4) {
            ctx.fillRect(px + ((py >> 2) & 1) * 2, py, 1, 1);
          }
        }
      }

      // Draw Beat grid lines inside the ±2 beat window (or quarter markers in micro mode)
      if (!isMicro && this.track.grid) {
        const { gridOffsetFrames, barFrames } = this.track.grid;
        const firstBeat = Math.floor((targetFrame - halfSamples - gridOffsetFrames) / beatFrames);
        const lastBeat = Math.ceil((targetFrame + halfSamples - gridOffsetFrames) / beatFrames);
        ctx.font = '700 8px "Silkscreen", ui-monospace, monospace';
        ctx.textAlign = 'center';
        for (let bt = firstBeat; bt <= lastBeat; bt++) {
          const bf = Math.round(gridOffsetFrames + bt * beatFrames);
          const bx = Math.round(cx + (bf - targetFrame) / samplesPerPx);
          if (bx < 2 || bx > W - 2) continue;
          const isBarDownbeat = ((bt % 4) + 4) % 4 === 0;
          ctx.fillStyle = isBarDownbeat ? '#505056' : '#26262a';
          for (let py = 0; py < H; py += isBarDownbeat ? 3 : 5) {
            ctx.fillRect(bx, py, 1, isBarDownbeat ? 2 : 1);
          }
        }
      } else {
        ctx.fillStyle = '#232327';
        for (const frac of [0.25, 0.75]) {
          const gx = Math.floor(W * frac);
          for (let py = 0; py < H; py += 4) ctx.fillRect(gx, py, 1, 2);
        }
      }

      // Dotted zero-crossing horizontal centerline
      ctx.fillStyle = '#36363b';
      for (let px = 0; px < W; px += 3) ctx.fillRect(px, midY, 1, 1);

      if (isMicro) {
        // ULTRA-MICRO MODE (±35 ms): crisp 1-bit oscillographic PCM trace scaled to local surrounding peak!
        let prevY = midY;
        let hasPrev = false;
        for (let px = 0; px < W; px++) {
          const f0 = Math.floor(targetFrame + (px - cx) * samplesPerPx);
          const f1 = Math.max(f0 + 1, Math.floor(targetFrame + (px + 1 - cx) * samplesPerPx));
          if (f1 <= 0 || f0 >= total) { hasPrev = false; continue; }

          let minV = 1, maxV = -1;
          for (let f = Math.max(0, f0); f < Math.min(total, f1); f++) {
            const v = mono[f] * gainScale;
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }
          const yTop = Math.max(2, Math.min(H - 3, Math.floor(midY - Math.min(1, maxV) * (H * 0.43))));
          const yBot = Math.max(2, Math.min(H - 3, Math.ceil(midY - Math.max(-1, minV) * (H * 0.43))));
          const isActiveSide = activeHandle === 'end' ? px <= cx : px >= cx;

          ctx.fillStyle = isActiveSide ? COL_PURE : COL_GRAY_HI;
          ctx.fillRect(px, yTop, 1, Math.max(1, yBot - yTop + 1));
          const curY = Math.round((yTop + yBot) * 0.5);
          if (hasPrev && Math.abs(curY - prevY) > 1) {
            ctx.fillRect(px, Math.min(curY, prevY), 1, Math.abs(curY - prevY));
          }
          prevY = curY;
          hasPrev = true;
        }
      } else {
        // MUSICAL 2-BAR LOUPE (±1 BAR): dual-layer Peak halo + bright RMS loudness core
        // normalized against the shared surrounding window so relative volume drops/entries jump right out!
        const colStep = 2;
        const binPeaks = [];
        const binRms = [];
        let maxRms = 0.015;
        let leftRmsSum = 0, leftRmsCnt = 0;
        let rightRmsSum = 0, rightRmsCnt = 0;

        for (let px = 0; px < W; px += colStep) {
          const f0 = Math.floor(targetFrame + (px - cx) * samplesPerPx);
          const f1 = Math.max(f0 + 1, Math.floor(targetFrame + (px + colStep - cx) * samplesPerPx));
          if (f1 <= 0 || f0 >= total) {
            binPeaks.push(null);
            binRms.push(null);
            continue;
          }
          const c0 = Math.max(0, f0);
          const c1 = Math.min(total, f1);
          const stride = Math.max(1, Math.floor((c1 - c0) / 48));
          let pk = 0, sumSq = 0, cnt = 0;
          for (let f = c0; f < c1; f += stride) {
            const v = mono[f];
            const av = v < 0 ? -v : v;
            if (av > pk) pk = av;
            sumSq += v * v;
            cnt++;
          }
          const rms = cnt > 0 ? Math.sqrt(sumSq / cnt) : 0;
          if (rms > maxRms) maxRms = rms;
          if (px < cx) { leftRmsSum += rms; leftRmsCnt++; }
          else { rightRmsSum += rms; rightRmsCnt++; }
          binPeaks.push(pk * gainScale);
          binRms.push(rms);
        }

        // Update right footer with crisp Left vs Right RMS dB readout so section volume contrast is numeric too!
        if (this.loupeSnap) {
          const toDb = (r) => r > 1e-4 ? `${(20 * Math.log10(r)).toFixed(0)}DB` : '-INF';
          const lDb = leftRmsCnt > 0 ? toDb(leftRmsSum / leftRmsCnt) : 'START';
          const rDb = rightRmsCnt > 0 ? toDb(rightRmsSum / rightRmsCnt) : 'END';
          this.loupeSnap.textContent = `L ${lDb} | R ${rDb}`;
        }

        // Normalize RMS core against shared surrounding maxRms (gamma 1.35 accentuates kick & loudness drops!)
        const invMaxRms = 1 / Math.max(0.015, maxRms);
        for (let i = 0; i < binPeaks.length; i++) {
          const pk = binPeaks[i];
          if (pk == null) continue;
          const px = i * colStep;
          const isActiveSide = activeHandle === 'end' ? px <= cx : px >= cx;

          const peakH = Math.max(2, Math.round((Math.min(1, pk) * (H * 0.88)) / 2) * 2);
          const rmsNorm = Math.pow(Math.min(1, binRms[i] * invMaxRms), 1.35);
          const rmsH = Math.max(2, Math.round((rmsNorm * (H * 0.82)) / 2) * 2);

          // Dim peak envelope halo
          ctx.fillStyle = isActiveSide ? '#44444a' : '#2d2d32';
          ctx.fillRect(px, midY - Math.floor(peakH * 0.5), 1, peakH);

          // Bright RMS loudness core (shows true section volume separation & beat transients!)
          ctx.fillStyle = isActiveSide ? COL_PURE : '#a0a0a6';
          ctx.fillRect(px, midY - Math.floor(rmsH * 0.5), 1, rmsH);
        }

        // Subtle OLED horizontal scanlines
        ctx.fillStyle = 'rgba(0, 0, 0, 0.24)';
        for (let py = 0; py < H; py += 3) ctx.fillRect(0, py, W, 1);
      }

      // Exact center cut beam (x = cx) + stepped pixel arrows top & bottom!
      ctx.fillStyle = COL_PLAY_LEAD;
      ctx.fillRect(cx, 0, 1, H);
      ctx.fillStyle = COL_PURE;
      ctx.fillRect(cx - 3, 0, 7, 2);
      ctx.fillRect(cx - 2, 2, 5, 2);
      ctx.fillRect(cx - 1, 4, 3, 2);
      ctx.fillRect(cx - 3, H - 2, 7, 2);
      ctx.fillRect(cx - 2, H - 4, 5, 2);
      ctx.fillRect(cx - 1, H - 6, 3, 2);

      // Center zero-crossing dot in micro mode
      if (isMicro) {
        const sampleDotY = Math.round(midY - Math.max(-1, Math.min(1, curSample * gainScale)) * (H * 0.43));
        ctx.fillStyle = COL_PURE;
        ctx.fillRect(cx - 2, sampleDotY - 2, 5, 5);
        ctx.fillStyle = COL_BG;
        ctx.fillRect(cx - 1, sampleDotY - 1, 3, 3);
      }
    }
  }

  OctaSlice.waveform = {
    WaveformView,
  };
})(typeof window !== 'undefined' ? window : globalThis);
