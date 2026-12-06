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
          if (this.cb.onRulerClick) this.cb.onRulerClick(f);
          return;
        }

        const hit = this._hitTestHandle(x, y, w, rect.height);
        if (hit) {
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
        const rect = mc.getBoundingClientRect();
        const x = e.clientX - rect.left;
        const y = e.clientY - rect.top;

        if (!this.drag) {
          if (x >= 0 && x <= rect.width && y >= 0 && y <= rect.height) {
            const hit = this._hitTestHandle(x, y, rect.width, rect.height);
            this.hoverHandle = hit;
            this.hoverFrame = this.xToFrame(x, rect.width);
            mc.style.cursor = hit ? 'ew-resize' : y <= RULER_H ? 'pointer' : 'crosshair';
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

        const rawFrame = this.xToFrame(x, rect.width);
        const snapped = this.snapFrame(rawFrame, e.shiftKey);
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
      });

      window.addEventListener('mouseup', () => {
        if (this.drag) {
          const wasSlice = ['start', 'loop', 'end'].includes(this.drag.type);
          const idx = this.drag.sliceIndex;
          this.drag = null;
          if (wasSlice && this.cb.onSliceMutated) {
            this.cb.onSliceMutated(idx, true);
          }
        }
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
          ctx.fillStyle = pat.loop;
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
        for (let px = 0; px < w; px += colStep) {
          const f0 = Math.max(0, Math.floor(startFrame + px * samplesPerPx));
          const f1 = Math.min(total, Math.max(f0 + 1, Math.floor(startFrame + (px + colStep) * samplesPerPx)));
          let minV = 0, maxV = 0;
          for (let f = f0; f < f1; f++) {
            const v = mono[f];
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }
          const yTop = Math.floor((midY - maxV * (waveH * 0.44)) / 2) * 2;
          const yBot = Math.ceil((midY - minV * (waveH * 0.44)) / 2) * 2;
          ctx.fillStyle = COL_WHITE;
          ctx.fillRect(px, yTop, colW, Math.max(2, yBot - yTop));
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

        // Minimal monochrome pixel index [02]
        if (ex - sx > 24) {
          ctx.fillStyle = '#151515';
          ctx.fillRect(sx + 3, waveTop + 4, 20, 13);
          ctx.strokeStyle = '#3c3c3f';
          ctx.lineWidth = 1;
          ctx.strokeRect(sx + 3.5, waveTop + 4.5, 19, 12);
          ctx.fillStyle = COL_GRAY_HI;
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

      // Active Loop zone (Loop -> End): Crisp white OLED stipple + solid 2px white rails
      const activeStartX = loopOn ? lx : sx;
      ctx.fillStyle = pat.loop;
      ctx.fillRect(activeStartX, waveTop, Math.max(1, ex - activeStartX), bodyH);

      ctx.fillStyle = COL_WHITE;
      ctx.fillRect(activeStartX, waveTop, Math.max(1, ex - activeStartX), 2);
      ctx.fillRect(activeStartX, h - 2, Math.max(1, ex - activeStartX), 2);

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
        const txt = loopOn ? `LOOP ${loopBars}B · ${s.quality}%` : `1-SHOT ${loopBars}B`;
        const boxW = Math.min(ex - activeStartX - 38, Math.max(88, txt.length * 7 + 12));
        if (boxW >= 72) {
          const cx = Math.floor((activeStartX + ex) * 0.5);
          ctx.fillStyle = COL_WHITE;
          ctx.fillRect(cx - Math.floor(boxW * 0.5), waveTop + 5, Math.floor(boxW), 14);
          ctx.fillStyle = COL_BG;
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
  }

  OctaSlice.waveform = {
    WaveformView,
  };
})(typeof window !== 'undefined' ? window : globalThis);
