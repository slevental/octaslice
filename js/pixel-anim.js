/**
 * OctaSlice Studio — Authentic Digitakt / Digitone / Octatrack 1-Bit Monochrome Pixel OLED Animations
 *
 * Pure black & white pixel-grid animations (#000000, #555558, #97979a, #eeeef2)
 * rendered at crisp integer logical pixel resolution (image-rendering: pixelated):
 *   1. Hero OLED Splash (160x44): Iconic stepped OT monogram + animated slicing crossfader + starburst + zigzag wave
 *   2. Transport Mini OLED (56x20): Live BPM-synced loop reel / lead-in cascade / idle crossfader / busy loader
 *   3. Slice Inspector OLED Diagram (168x24): Live S -> L <-> E Digitakt-style playback & loop wrap schematic
 *   4. Dropzone Micro OLED (44x18): Subtle breathing pixel spectrum + drop-hover starburst
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  const C_BG = '#000000';
  const C_DIM = '#38383b';
  const C_MID = '#7d7d82';
  const C_HI = '#eeeef2';
  const C_PURE = '#ffffff';

  // Iconic Octatrack chunky stepped-pixel "O" (11x11) and "T" (11x11) bitmaps
  const SPRITE_O = [
    '..1111111..',
    '.111111111.',
    '11111111111',
    '11011111111',
    '11011111111',
    '11011111111',
    '11011111111',
    '11011111111',
    '11100000111',
    '.111111111.',
    '..1111111..',
  ];

  const SPRITE_T = [
    '.111111111.',
    '11111111111',
    '11011111111',
    '11100000111',
    '.111111111.',
    '...........',
    '...11111...',
    '..1111111..',
    '..1101011..',
    '..1110111..',
    '...11111...',
  ];

  // 4-frame rotating 8-spoke Octatrack pixel starburst (9x9)
  const STARBURST_FRAMES = [
    [
      '....1....',
      '.1..1..1.',
      '..1...1..',
      '.........',
      '11.....11',
      '.........',
      '..1...1..',
      '.1..1..1.',
      '....1....',
    ],
    [
      '...1.....',
      '....1..1.',
      '.1....1..',
      '..1......',
      '11.....11',
      '......1..',
      '..1....1.',
      '.1..1....',
      '.....1...',
    ],
    [
      '....1....',
      '..1...1..',
      '.1.....1.',
      '....1....',
      '11.1.1.11',
      '....1....',
      '.1.....1.',
      '..1...1..',
      '....1....',
    ],
    [
      '.....1...',
      '.1..1....',
      '..1....1.',
      '......1..',
      '11.....11',
      '..1......',
      '.1....1..',
      '....1..1.',
      '...1.....',
    ],
  ];

  function drawSprite(ctx, sprite, ox, oy, color) {
    ctx.fillStyle = color || C_HI;
    for (let y = 0; y < sprite.length; y++) {
      const row = sprite[y];
      for (let x = 0; x < row.length; x++) {
        if (row[x] === '1') {
          ctx.fillRect(ox + x, oy + y, 1, 1);
        }
      }
    }
  }

  function drawPixelRect(ctx, x, y, w, h, color) {
    ctx.fillStyle = color;
    ctx.fillRect(x, y, w, 1);
    ctx.fillRect(x, y + h - 1, w, 1);
    ctx.fillRect(x, y, 1, h);
    ctx.fillRect(x + w - 1, y, 1, h);
  }

  /**
   * Draw the iconic Octatrack pixel crossfader (width x 11) with gliding stepped fader cap.
   */
  function drawCrossfader(ctx, ox, oy, width, normPos) {
    // Center rail
    ctx.fillStyle = C_MID;
    ctx.fillRect(ox, oy + 5, width, 1);

    // Vertical hash ticks above & below rail (longer at ends & center, matching Octatrack faceplate)
    for (let x = 0; x < width; x += 3) {
      const isEdge = x === 0 || x >= width - 3;
      const isMid = Math.abs(x - Math.floor(width / 2)) <= 1;
      const tickH = isEdge ? 4 : isMid ? 4 : 3;
      ctx.fillStyle = isEdge || isMid ? C_HI : C_DIM;
      ctx.fillRect(ox + x, oy + 4 - tickH, 1, tickH);
      ctx.fillRect(ox + x, oy + 7, 1, tickH);
    }

    // Stepped white pixel fader cap (5x11 with chamfered corners)
    const capX = ox + Math.round(Math.max(0, Math.min(1, normPos)) * (width - 5));
    ctx.fillStyle = C_BG;
    ctx.fillRect(capX - 1, oy, 7, 11);
    ctx.fillStyle = C_HI;
    ctx.fillRect(capX + 1, oy, 3, 1);
    ctx.fillRect(capX, oy + 1, 5, 9);
    ctx.fillRect(capX + 1, oy + 10, 3, 1);
    // Recessed dark groove inside cap
    ctx.fillStyle = C_BG;
    ctx.fillRect(capX + 2, oy + 2, 1, 7);
  }

  class PixelOledController {
    constructor(opts) {
      this.heroCanvas = opts.heroCanvas || null;
      this.miniCanvas = opts.miniCanvas || null;
      this.sliceCanvas = opts.sliceCanvas || null;
      this.dropCanvas = opts.dropCanvas || null;

      this.isDropHover = false;
      this.lastTickMs = 0;
      this.frame = 0;
      this.wrapFlashFrames = 0;
      this.lastLoopCount = 0;

      this._initCanvas(this.heroCanvas, 176, 46);
      this._initCanvas(this.miniCanvas, 56, 20);
      this._initCanvas(this.sliceCanvas, 176, 26);
      this._initCanvas(this.dropCanvas, 44, 18);
    }

    _initCanvas(canvas, w, h) {
      if (!canvas) return;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = false;
    }

    /**
     * Render all active pixel OLED displays (throttled cleanly to ~15 FPS for authentic hardware step feel!).
     */
    render(nowMs, appState) {
      // 15 FPS stepped cadence gives authentic Digitakt / Octatrack OLED animation feel
      if (nowMs - this.lastTickMs < 66) return;
      this.lastTickMs = nowMs;
      this.frame++;

      const { track, slice, playhead, busy } = appState;

      // Trigger short starburst flash whenever playhead wraps End -> Loop!
      if (playhead && playhead.playing && playhead.loopCount > this.lastLoopCount) {
        this.wrapFlashFrames = 5;
      }
      this.lastLoopCount = playhead ? playhead.loopCount : 0;
      if (this.wrapFlashFrames > 0) this.wrapFlashFrames--;

      this._renderDrop(busy);
      this._renderMini(track, playhead, busy);

      if (!track && this.heroCanvas) {
        this._renderHero();
      }
      if (track && slice && this.sliceCanvas) {
        this._renderSliceSchematic(track, slice, playhead);
      }
    }

    /**
     * 1. Empty Hero Stage 176x46 Monochrome OLED Boot Artwork
     * Inspired directly by Octatrack "From 2010 to Eternity" & Digitakt OLED graphics.
     */
    _renderHero() {
      const c = this.heroCanvas;
      const ctx = c.getContext('2d');
      const W = c.width;
      const H = c.height;
      const f = this.frame;

      ctx.fillStyle = C_BG;
      ctx.fillRect(0, 0, W, H);

      // Subtle corner matrix dots ("::")
      ctx.fillStyle = C_DIM;
      for (let i = 0; i < 4; i++) {
        ctx.fillRect(4 + i * 3, 3, 1, 1);
        ctx.fillRect(4 + i * 3, 5, 1, 1);
        ctx.fillRect(W - 14 + i * 3, H - 5, 1, 1);
        ctx.fillRect(W - 14 + i * 3, H - 3, 1, 1);
      }

      // Left: Iconic stepped-pixel "O T" emblem with subtle horizontal scan highlight
      drawSprite(ctx, SPRITE_O, 8, 12, C_HI);
      drawSprite(ctx, SPRITE_T, 22, 12, C_HI);

      // Divider pixel line
      for (let y = 6; y < H - 6; y += 2) {
        ctx.fillStyle = C_DIM;
        ctx.fillRect(40, y, 1, 1);
      }

      // Center: Animated 1-bit pixel slicing waveform + looping bracket + gliding crossfader
      const waveX = 48;
      const waveW = 78;
      const waveMid = 16;
      const loopX0 = waveX + 26;
      const loopX1 = waveX + 58;

      // Dithered pixel loop chamber
      for (let y = 7; y <= 24; y += 2) {
        for (let x = loopX0; x <= loopX1; x += 2) {
          if ((x + y) % 4 === 0) {
            ctx.fillStyle = '#222225';
            ctx.fillRect(x, y, 1, 1);
          }
        }
      }
      ctx.fillStyle = C_HI;
      ctx.fillRect(loopX0, 6, loopX1 - loopX0 + 1, 1);
      ctx.fillRect(loopX0, 25, loopX1 - loopX0 + 1, 1);

      // Animated stepped pixel waveform (scrolls gently & pulses like a 4/4 kick groove)
      const beatPulse = (f % 8) < 2 ? 1.3 : 1.0;
      for (let x = 0; x < waveW; x += 2) {
        const phase = (x + f) * 0.24;
        const kick = ((x + 4) % 16 === 0) ? 7 : 0;
        const amp = Math.min(8, Math.max(1, Math.round((Math.abs(Math.sin(phase)) * 4 + kick * 0.55) * beatPulse)));
        const inLoop = (waveX + x) >= loopX0 && (waveX + x) <= loopX1;
        ctx.fillStyle = inLoop ? C_PURE : C_MID;
        ctx.fillRect(waveX + x, waveMid - amp, 1, amp * 2 + 1);
      }

      // Animated pixel playhead traveling inside loop chamber
      const loopSpan = loopX1 - loopX0 - 2;
      const phX = loopX0 + 1 + ((f * 2) % loopSpan);
      ctx.fillStyle = C_PURE;
      ctx.fillRect(phX, 7, 1, 18);
      // Tiny top arrow
      ctx.fillRect(phX - 1, 4, 3, 1);
      ctx.fillRect(phX, 5, 1, 1);

      // Gliding Octatrack Crossfader beneath waveform
      const faderNorm = 0.5 + 0.45 * Math.sin(f * 0.09);
      drawCrossfader(ctx, waveX + 8, 30, 62, faderNorm);

      // Right divider
      for (let y = 6; y < H - 6; y += 2) {
        ctx.fillStyle = C_DIM;
        ctx.fillRect(133, y, 1, 1);
      }

      // Right: Spinning Octatrack 8-spoke starburst + stepped zigzag oscillator (\/\/\/)
      const starIdx = Math.floor(f / 3) % STARBURST_FRAMES.length;
      drawSprite(ctx, STARBURST_FRAMES[starIdx], 150, 7, C_HI);

      // Stepped pixel zigzag wave below starburst (like the 4 zigzags on the Octatrack badge!)
      const zigY = 27;
      for (let i = 0; i < 24; i++) {
        const z = ((i + f) % 8);
        const dy = z < 4 ? z : 8 - z;
        ctx.fillStyle = i % 2 === 0 ? C_HI : C_MID;
        ctx.fillRect(142 + i, zigY + dy, 1, 1);
      }

      // Bottom blinking status dots
      for (let i = 0; i < 6; i++) {
        ctx.fillStyle = (f >> 2) % 6 === i ? C_PURE : C_DIM;
        ctx.fillRect(142 + i * 4, 37, 2, 2);
      }
    }

    /**
     * 2. Transport Mini OLED (56x20) — Live reactive Digitakt-style instrument glyph
     */
    _renderMini(track, playhead, busy) {
      if (!this.miniCanvas) return;
      const ctx = this.miniCanvas.getContext('2d');
      const W = this.miniCanvas.width;
      const H = this.miniCanvas.height;
      const f = this.frame;

      ctx.fillStyle = C_BG;
      ctx.fillRect(0, 0, W, H);

      if (busy) {
        // Busy: Spinning starburst + marching progress pixels
        const star = STARBURST_FRAMES[Math.floor(f / 2) % STARBURST_FRAMES.length];
        drawSprite(ctx, star, 4, 5, C_HI);
        for (let i = 0; i < 8; i++) {
          const lit = ((f >> 1) + i) % 8 < 3;
          ctx.fillStyle = lit ? C_HI : C_DIM;
          ctx.fillRect(18 + i * 4, 8, 3, 4);
        }
        return;
      }

      if (playhead && playhead.playing) {
        const bpm = track ? track.bpm : 130;
        const beatPhase = track && track.grid
          ? ((playhead.frame - track.grid.gridOffsetFrames) % track.grid.beatFrames) / Math.max(1, track.grid.beatFrames)
          : ((f * bpm) / 900) % 1;
        const isBeatHit = beatPhase < 0.22;

        if (playhead.inLoop) {
          // LOOPING: Digitakt-style orbiting pixel loop box + beat starburst flash!
          drawPixelRect(ctx, 4, 4, 24, 12, C_MID);
          // Corner pixel brackets
          ctx.fillStyle = C_PURE;
          ctx.fillRect(4, 4, 3, 1);
          ctx.fillRect(25, 15, 3, 1);

          // Orbiting pixel bead around perimeter of the 24x12 loop box
          const perim = 2 * (23 + 11);
          const pos = (f * 3) % perim;
          let bx = 4, by = 4;
          if (pos < 23) { bx = 4 + pos; by = 4; }
          else if (pos < 34) { bx = 27; by = 4 + (pos - 23); }
          else if (pos < 57) { bx = 27 - (pos - 34); by = 15; }
          else { bx = 4; by = 15 - (pos - 57); }
          ctx.fillStyle = C_PURE;
          ctx.fillRect(bx - 1, by - 1, 3, 3);

          // Live 4-bar equalizer/kick pulse on right side
          for (let b = 0; b < 4; b++) {
            const h = isBeatHit && b < 3
              ? 12 - b * 2
              : Math.max(2, Math.round(4 + 4 * Math.abs(Math.sin(f * 0.45 + b * 1.4))));
            ctx.fillStyle = b === 0 && isBeatHit ? C_PURE : C_HI;
            ctx.fillRect(34 + b * 5, 16 - h, 3, h);
          }
        } else {
          // LEAD-IN: Marching stepped chevrons >>> + kick beat dot
          for (let k = 0; k < 4; k++) {
            const cx = 4 + ((k * 10 + f * 2) % 36);
            ctx.fillStyle = cx > 24 ? C_PURE : C_MID;
            ctx.fillRect(cx, 6, 1, 1);
            ctx.fillRect(cx + 1, 7, 1, 1);
            ctx.fillRect(cx + 2, 8, 1, 3);
            ctx.fillRect(cx + 1, 11, 1, 1);
            ctx.fillRect(cx, 12, 1, 1);
          }
          // Beat pulse block on right
          const sz = isBeatHit ? 8 : 4;
          const off = Math.floor((10 - sz) / 2);
          ctx.fillStyle = isBeatHit ? C_PURE : C_MID;
          ctx.fillRect(43 + off, 5 + off, sz, sz);
        }
        return;
      }

      // IDLE: Gentle Octatrack crossfader animation + pulsing corner pixel
      const norm = 0.5 + 0.42 * Math.sin(f * 0.06);
      drawCrossfader(ctx, 5, 4, 46, norm);
    }

    /**
     * 3. Slice Inspector Live Digitakt-Style 1-Bit S -> L <-> E Schematic (176x26)
     */
    _renderSliceSchematic(track, slice, playhead) {
      const ctx = this.sliceCanvas.getContext('2d');
      const W = this.sliceCanvas.width;
      const H = this.sliceCanvas.height;
      const f = this.frame;

      ctx.fillStyle = C_BG;
      ctx.fillRect(0, 0, W, H);

      const padX = 8;
      const railW = W - padX * 2; // 160px
      const span = Math.max(1, slice.end - slice.start);
      const loopOn = slice.loopEnabled !== false && slice.loop < slice.end;
      const loopRel = loopOn ? Math.max(0, Math.min(0.85, (slice.loop - slice.start) / span)) : 1;
      const lx = padX + Math.round(loopRel * railW);
      const sx = padX;
      const ex = padX + railW;

      // Subtle top/bottom matrix ticks
      ctx.fillStyle = '#222225';
      for (let x = padX; x <= ex; x += 8) {
        ctx.fillRect(x, 1, 1, 2);
        ctx.fillRect(x, H - 3, 1, 2);
      }

      // Lead-In zone (S -> L): pixel-stepped dotted track + marching arrow when active
      if (loopOn && lx > sx + 2) {
        ctx.fillStyle = C_DIM;
        for (let x = sx; x < lx; x += 3) {
          ctx.fillRect(x, 12, 2, 2);
        }
        // Subtle marching pixel dot along lead-in
        const marchX = sx + ((f * 2) % Math.max(2, lx - sx));
        ctx.fillStyle = C_MID;
        ctx.fillRect(marchX, 12, 2, 2);
      }

      // Loop chamber (L -> E): Crisp 1-bit Digitakt loop box with animated return arrows!
      if (loopOn) {
        const lw = Math.max(8, ex - lx);
        drawPixelRect(ctx, lx, 6, lw, 14, C_HI);

        // Checkerboard micro-dither inside loop box
        ctx.fillStyle = '#252528';
        for (let y = 8; y < 18; y += 2) {
          for (let x = lx + 2; x < ex - 2; x += 4) {
            ctx.fillRect(x + ((y / 2) % 2) * 2, y, 1, 1);
          }
        }

        // Animated marching return pixels along top rail (right-to-left E -> L!)
        const retSpan = Math.max(4, lw - 6);
        const rx1 = ex - 3 - ((f * 2) % retSpan);
        ctx.fillStyle = C_PURE;
        ctx.fillRect(rx1, 3, 3, 1);
        ctx.fillRect(rx1, 2, 1, 3); // tiny left arrowhead

        // Animated forward pixel along bottom rail (left-to-right L -> E)
        const fx1 = lx + 3 + ((f * 2) % retSpan);
        ctx.fillStyle = C_MID;
        ctx.fillRect(fx1, 22, 3, 1);
        ctx.fillRect(fx1 + 2, 21, 1, 3);
      } else {
        // One-shot linear bar S -> E
        drawPixelRect(ctx, sx, 9, railW, 8, C_MID);
      }

      // S, L, E vertical pixel posts
      ctx.fillStyle = C_HI;
      ctx.fillRect(sx, 5, 2, 16);
      if (loopOn) ctx.fillRect(lx, 4, 2, 18);
      ctx.fillRect(ex - 1, 5, 2, 16);

      // Live Playhead inside this slice!
      const isThisSlicePlaying =
        playhead && playhead.playing && playhead.sliceIndex === OctaSlice.app.state.selectedSliceIndex;

      if (isThisSlicePlaying) {
        const rel = Math.max(0, Math.min(1, (playhead.frame - slice.start) / span));
        const px = padX + Math.round(rel * railW);
        ctx.fillStyle = C_PURE;
        ctx.fillRect(px - 1, 7, 3, 12);
        // Flash tiny 5x5 pixel spark at L when playhead wraps End -> Loop!
        if (this.wrapFlashFrames > 0 && loopOn) {
          ctx.fillStyle = C_PURE;
          ctx.fillRect(lx, 10, 1, 5);
          ctx.fillRect(lx - 2, 12, 5, 1);
          ctx.fillRect(lx - 1, 11, 3, 3);
        }
      }
    }

    /**
     * 4. Dropzone 44x18 Pixel Canvas — Subtle breathing waveform / drag-hover starburst
     */
    _renderDrop(busy) {
      if (!this.dropCanvas) return;
      const ctx = this.dropCanvas.getContext('2d');
      const W = this.dropCanvas.width;
      const H = this.dropCanvas.height;
      const f = this.frame;

      ctx.clearRect(0, 0, W, H);

      if (this.isDropHover || busy) {
        const star = STARBURST_FRAMES[Math.floor(f / 2) % STARBURST_FRAMES.length];
        drawSprite(ctx, star, 17, 4, C_HI);
        return;
      }

      // Base pixel line
      ctx.fillStyle = C_DIM;
      ctx.fillRect(4, H - 2, W - 8, 1);

      // Gently breathing stepped pixel audio bars
      for (let i = 0; i < 9; i++) {
        const wave = Math.sin(f * 0.14 + i * 0.85);
        const h = Math.max(2, Math.round(5 + wave * 4 + (i === 4 ? 3 : 0)));
        ctx.fillStyle = i % 2 === 0 ? C_HI : C_MID;
        ctx.fillRect(6 + i * 4, H - 3 - h, 2, h);
      }
    }
  }

  OctaSlice.pixelAnim = {
    PixelOledController,
  };
})(typeof window !== 'undefined' ? window : globalThis);
