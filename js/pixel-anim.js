/**
 * OctaSlice Studio — Authentic Digitakt / Digitone / Octatrack 1-Bit Pixel OLED Engine
 *
 * Strictly monochrome (#000000, #38383b, #7d7d82, #eeeef2, #ffffff) at crisp integer pixels:
 *   - True 1px Bresenham line renderer (zero anti-aliasing)
 *   - 3D rotating wireframe Octahedron (Digitone / Digitakt II OLED style, depth-shaded back/front edges)
 *   - Real-time audio-reactive 1-bit oscilloscope & 4-band spectrum synced to live playback frame
 *   - Actual 1-bit silhouette of the selected slice inside the Slice Inspector S -> L <-> E schematic
 *   - Particle spark bursts on every End -> Loop wraparound
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  const C_BG = '#000000';
  const C_DARK = '#252528';
  const C_DIM = '#45454a';
  const C_MID = '#88888e';
  const C_HI = '#eeeef2';
  const C_PURE = '#ffffff';

  // 3D Octahedron geometry (6 vertices, 12 edges) — iconic for OctaSlice & Digitone OLED vibe
  const OCTA_VERTS = [
    [0, -1, 0],  // top
    [0, 1, 0],   // bottom
    [1, 0, 0],   // right
    [-1, 0, 0],  // left
    [0, 0, 1],   // front
    [0, 0, -1],  // back
  ];

  const OCTA_EDGES = [
    [0, 2], [0, 3], [0, 4], [0, 5],
    [1, 2], [1, 3], [1, 4], [1, 5],
    [2, 4], [4, 3], [3, 5], [5, 2],
  ];

  // Crisp 3x5 pixel micro-glyphs for S, L, E inside OLED diagrams
  const MICRO_GLYPHS = {
    S: ['111', '100', '111', '001', '111'],
    L: ['100', '100', '100', '100', '111'],
    E: ['111', '100', '110', '100', '111'],
  };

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

  /**
   * 1-bit Bresenham integer pixel line (razor-sharp, zero antialiasing).
   */
  function drawPixelLine(ctx, x0, y0, x1, y1, color, dashed) {
    x0 = Math.round(x0);
    y0 = Math.round(y0);
    x1 = Math.round(x1);
    y1 = Math.round(y1);
    const dx = Math.abs(x1 - x0);
    const dy = Math.abs(y1 - y0);
    const sx = x0 < x1 ? 1 : -1;
    const sy = y0 < y1 ? 1 : -1;
    let err = dx - dy;
    let step = 0;

    ctx.fillStyle = color;
    while (true) {
      if (!dashed || (step & 1) === 0) {
        ctx.fillRect(x0, y0, 1, 1);
      }
      if (x0 === x1 && y0 === y1) break;
      const e2 = 2 * err;
      if (e2 > -dy) { err -= dy; x0 += sx; }
      if (e2 < dx) { err += dx; y0 += sy; }
      step++;
    }
  }

  function drawSprite(ctx, sprite, ox, oy, color) {
    ctx.fillStyle = color || C_HI;
    for (let y = 0; y < sprite.length; y++) {
      const row = sprite[y];
      for (let x = 0; x < row.length; x++) {
        if (row[x] === '1') ctx.fillRect(ox + x, oy + y, 1, 1);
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
   * Render a crisp 1-bit 3D wireframe rotating Octahedron centered at (cx, cy).
   */
  function drawWireframeOctahedron(ctx, cx, cy, radius, rotY, rotX, rotZ) {
    const cosY = Math.cos(rotY), sinY = Math.sin(rotY);
    const cosX = Math.cos(rotX), sinX = Math.sin(rotX);
    const cosZ = Math.cos(rotZ || 0), sinZ = Math.sin(rotZ || 0);

    const proj = OCTA_VERTS.map(([vx, vy, vz]) => {
      // Rotate Y
      const x1 = vx * cosY - vz * sinY;
      const z1 = vx * sinY + vz * cosY;
      // Rotate X
      const y2 = vy * cosX - z1 * sinX;
      const z2 = vy * sinX + z1 * cosX;
      // Rotate Z
      const x3 = x1 * cosZ - y2 * sinZ;
      const y3 = x1 * sinZ + y2 * cosZ;
      // Gentle perspective
      const p = 3.2 / (3.2 - z2 * 0.75);
      return {
        x: cx + x3 * radius * p,
        y: cy + y3 * radius * p,
        z: z2,
      };
    });

    // Sort edges back-to-front so front edges cleanly overwrite dim back edges
    const edges = OCTA_EDGES.map(([a, b]) => ({
      a: proj[a],
      b: proj[b],
      depth: (proj[a].z + proj[b].z) * 0.5,
    })).sort((u, v) => u.depth - v.depth);

    for (const e of edges) {
      const isBack = e.depth < -0.1;
      drawPixelLine(ctx, e.a.x, e.a.y, e.b.x, e.b.y, isBack ? C_DIM : C_HI, isBack);
    }

    // Crisp bright vertex pixels on foreground corners
    for (const pt of proj) {
      if (pt.z >= -0.1) {
        ctx.fillStyle = C_PURE;
        ctx.fillRect(Math.round(pt.x), Math.round(pt.y), 1, 1);
      }
    }
  }

  /**
   * Draw the iconic Octatrack pixel crossfader (width x 9) with gliding stepped fader cap.
   */
  function drawCrossfader(ctx, ox, oy, width, normPos) {
    ctx.fillStyle = C_DIM;
    ctx.fillRect(ox, oy + 4, width, 1);

    for (let x = 0; x < width; x += 3) {
      const isEdge = x === 0 || x >= width - 3;
      const isMid = Math.abs(x - Math.floor(width / 2)) <= 1;
      const tickH = isEdge || isMid ? 3 : 2;
      ctx.fillStyle = isEdge ? C_HI : isMid ? C_MID : C_DIM;
      ctx.fillRect(ox + x, oy + 3 - tickH, 1, tickH);
      ctx.fillRect(ox + x, oy + 6, 1, tickH);
    }

    const capX = ox + Math.round(Math.max(0, Math.min(1, normPos)) * (width - 5));
    ctx.fillStyle = C_BG;
    ctx.fillRect(capX - 1, oy, 7, 9);
    ctx.fillStyle = C_HI;
    ctx.fillRect(capX + 1, oy, 3, 1);
    ctx.fillRect(capX, oy + 1, 5, 7);
    ctx.fillRect(capX + 1, oy + 8, 3, 1);
    ctx.fillStyle = C_BG;
    ctx.fillRect(capX + 2, oy + 2, 1, 5);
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
      this.lastLoopCount = 0;
      this.wrapSparks = [];
      this.heroSparks = [];

      this._initCanvas(this.heroCanvas, 200, 52);
      this._initCanvas(this.miniCanvas, 68, 22);
      this._initCanvas(this.sliceCanvas, 184, 28);
      this._initCanvas(this.dropCanvas, 52, 20);
    }

    _initCanvas(canvas, w, h) {
      if (!canvas) return;
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d');
      ctx.imageSmoothingEnabled = false;
    }

    _spawnSparks(list, x, y, count) {
      for (let i = 0; i < count; i++) {
        const ang = (Math.PI * 2 * i) / count + (this.frame % 3) * 0.25;
        const spd = 0.9 + (i % 3) * 0.55;
        list.push({
          x,
          y,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          life: 6 + (i % 4),
        });
      }
    }

    _stepAndDrawSparks(ctx, list) {
      for (let i = list.length - 1; i >= 0; i--) {
        const p = list[i];
        p.x += p.vx;
        p.y += p.vy;
        p.life--;
        if (p.life <= 0) {
          list.splice(i, 1);
          continue;
        }
        ctx.fillStyle = p.life > 3 ? C_PURE : C_MID;
        ctx.fillRect(Math.round(p.x), Math.round(p.y), 1, 1);
      }
    }

    render(nowMs, appState) {
      // Crisp 18 FPS hardware OLED cadence (snappy yet distinctly stepped!)
      if (nowMs - this.lastTickMs < 55) return;
      this.lastTickMs = nowMs;
      this.frame++;

      const { track, slice, playhead, busy } = appState;

      // Spawn radial pixel spark burst whenever audio wraps End -> Loop!
      if (playhead && playhead.playing && playhead.loopCount > this.lastLoopCount) {
        if (slice && this.sliceCanvas) {
          const span = Math.max(1, slice.end - slice.start);
          const loopRel = Math.max(0, Math.min(0.85, (slice.loop - slice.start) / span));
          const lx = 8 + Math.round(loopRel * (this.sliceCanvas.width - 16));
          this._spawnSparks(this.wrapSparks, lx, 14, 8);
        }
      }
      this.lastLoopCount = playhead ? playhead.loopCount : 0;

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
     * 1. Hero OLED Boot Display (200x52)
     * Left: 3D Rotating Wireframe Octahedron
     * Center: Live Slice-Chopper Oscilloscope + Loop Spark + Gliding Crossfader
     * Right: Digitone Morph Wave + Spinning Starburst + 16-Step Pixel Matrix
     */
    _renderHero() {
      const ctx = this.heroCanvas.getContext('2d');
      const W = this.heroCanvas.width;
      const H = this.heroCanvas.height;
      const f = this.frame;

      ctx.fillStyle = C_BG;
      ctx.fillRect(0, 0, W, H);

      // Corner fiducial ticks
      ctx.fillStyle = C_DIM;
      ctx.fillRect(2, 2, 3, 1); ctx.fillRect(2, 2, 1, 3);
      ctx.fillRect(W - 5, 2, 3, 1); ctx.fillRect(W - 3, 2, 1, 3);
      ctx.fillRect(2, H - 3, 3, 1); ctx.fillRect(2, H - 5, 1, 3);
      ctx.fillRect(W - 5, H - 3, 3, 1); ctx.fillRect(W - 3, H - 5, 1, 3);

      // === LEFT PANEL: 3D Rotating Wireframe Octahedron (Digitone vibe) ===
      const beatBounce = (f % 12) < 2 ? 1.5 : 0;
      drawWireframeOctahedron(ctx, 25, 26, 15 + beatBounce, f * 0.085, 0.42 + Math.sin(f * 0.04) * 0.22, Math.sin(f * 0.03) * 0.15);

      // Dotted vertical divider
      for (let y = 5; y < H - 5; y += 2) {
        ctx.fillStyle = C_DARK;
        ctx.fillRect(50, y, 1, 1);
      }

      // === CENTER PANEL: Animated Slicing Oscilloscope + Loop Wrap Sparks + Crossfader ===
      const waveX = 56;
      const waveW = 88;
      const waveMid = 18;
      const loopX0 = waveX + 30;
      const loopX1 = waveX + 68;

      // Dithered Loop Chamber
      ctx.fillStyle = C_DARK;
      for (let y = 7; y <= 29; y += 2) {
        for (let x = loopX0; x <= loopX1; x += 2) {
          if (((x + y) & 2) === 0) ctx.fillRect(x, y, 1, 1);
        }
      }
      ctx.fillStyle = C_HI;
      ctx.fillRect(loopX0, 6, loopX1 - loopX0 + 1, 1);
      ctx.fillRect(loopX0, 30, loopX1 - loopX0 + 1, 1);
      // Micro L and E markers
      drawSprite(ctx, MICRO_GLYPHS.L, loopX0 + 2, 8, C_HI);
      drawSprite(ctx, MICRO_GLYPHS.E, loopX1 - 4, 8, C_HI);

      // Dynamic rhythmic 1-bit pixel waveform
      const kickPulse = (f % 12) < 3 ? 1.25 : 0.92;
      for (let x = 0; x < waveW; x += 2) {
        const px = waveX + x;
        const inLoop = px >= loopX0 && px <= loopX1;
        const beatSpike = ((x + 2) % 16 === 0) ? 7.5 : ((x + 10) % 16 === 0) ? 4.5 : 0;
        const synthWave = Math.abs(Math.sin((x + f * 1.4) * 0.21)) * 4.5;
        const amp = Math.min(10, Math.max(1, Math.round((synthWave + beatSpike * 0.65) * kickPulse)));
        ctx.fillStyle = inLoop ? C_HI : C_DIM;
        ctx.fillRect(px, waveMid - amp, 1, amp * 2 + 1);
      }

      // Playhead looping inside [loopX0 .. loopX1] with spark burst on wrap!
      const loopSpan = loopX1 - loopX0 - 2;
      const prevStep = ((f - 1) * 2) % loopSpan;
      const curStep = (f * 2) % loopSpan;
      const phX = loopX0 + 1 + curStep;
      if (curStep < prevStep) {
        this._spawnSparks(this.heroSparks, loopX0 + 1, waveMid, 7);
      }
      ctx.fillStyle = C_PURE;
      ctx.fillRect(phX, 7, 1, 23);
      ctx.fillRect(phX - 1, 4, 3, 1);
      ctx.fillRect(phX, 5, 1, 1);
      this._stepAndDrawSparks(ctx, this.heroSparks);

      // Octatrack Crossfader below waveform
      const faderNorm = 0.5 + 0.45 * Math.sin(f * 0.075);
      drawCrossfader(ctx, waveX + 8, 37, 72, faderNorm);

      // Right dotted vertical divider
      for (let y = 5; y < H - 5; y += 2) {
        ctx.fillStyle = C_DARK;
        ctx.fillRect(150, y, 1, 1);
      }

      // === RIGHT PANEL: Starburst + Digitone Morph Wave + 16-Step Sequencer Matrix ===
      const starIdx = Math.floor(f / 3) % STARBURST_FRAMES.length;
      drawSprite(ctx, STARBURST_FRAMES[starIdx], 156, 6, C_HI);

      // Digitone-style 1-bit FM morph curve beside starburst
      const fmX = 169;
      let prevFy = 10;
      for (let i = 0; i < 24; i++) {
        const mod = Math.sin(f * 0.09) * 2.2;
        const val = Math.sin(i * 0.42 + f * 0.22 + Math.sin(i * 0.85) * mod);
        const fy = Math.round(10 + val * 4);
        if (i > 0) drawPixelLine(ctx, fmX + i - 1, prevFy, fmX + i, fy, C_HI, false);
        prevFy = fy;
      }

      // 4x4 (16-step) Elektron sequencer pixel matrix below!
      const activeStep = Math.floor(f / 2) % 16;
      const gridX = 158;
      const gridY = 23;
      for (let s = 0; s < 16; s++) {
        const col = s % 4;
        const row = Math.floor(s / 4);
        const sx = gridX + col * 9;
        const sy = gridY + row * 6;
        const isCurrent = s === activeStep;
        const isBeat1 = s % 4 === 0;
        if (isCurrent) {
          ctx.fillStyle = C_PURE;
          ctx.fillRect(sx, sy, 6, 4);
        } else {
          drawPixelRect(ctx, sx, sy, 6, 4, isBeat1 ? C_MID : C_DIM);
          if (isBeat1) {
            ctx.fillStyle = C_MID;
            ctx.fillRect(sx + 2, sy + 1, 2, 2);
          }
        }
      }
    }

    /**
     * 2. Transport Mini OLED (68x22)
     * - Idle: Mini 3D rotating pixel Octahedron + Octatrack Crossfader
     * - Playing: Real-time 1-bit audio oscilloscope + live 4-band spectrum from actual playing audio!
     * - Busy: Fast spinning Octahedron + scan bar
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
        drawWireframeOctahedron(ctx, 13, 11, 8, f * 0.24, 0.5, 0);
        for (let i = 0; i < 9; i++) {
          const lit = ((f >> 1) + i) % 9 < 3;
          ctx.fillStyle = lit ? C_HI : C_DIM;
          ctx.fillRect(27 + i * 4, 9, 3, 4);
        }
        return;
      }

      if (playhead && playhead.playing && track && track.mono) {
        const curFrame = Math.floor(playhead.frame);
        const mono = track.mono;
        const N = mono.length;

        // Left (0..41): REAL-TIME 1-bit pixel oscilloscope sampled directly from track.mono!
        const scopeW = 42;
        const midY = 11;
        // Center dotted baseline
        ctx.fillStyle = C_DARK;
        for (let x = 2; x < scopeW; x += 3) ctx.fillRect(x, midY, 1, 1);

        const stride = 24; // ~23ms scope window at 44.1kHz
        let prevY = midY;
        for (let x = 0; x < scopeW - 2; x++) {
          const idx = Math.max(0, Math.min(N - 1, curFrame + x * stride));
          const sample = mono[idx] || 0;
          const sy = Math.max(2, Math.min(H - 3, Math.round(midY - sample * 9)));
          if (x > 0) {
            drawPixelLine(ctx, 1 + x - 1, prevY, 1 + x, sy, playhead.inLoop ? C_PURE : C_HI, false);
          }
          prevY = sy;
        }

        // Divider
        ctx.fillStyle = C_DARK;
        ctx.fillRect(44, 2, 1, H - 4);

        // Right (47..66): Live 4-band stepped OLED spectrum (Sub, LowMid, HiMid, High) from actual track features!
        const feat = track.features;
        const hopIdx = feat ? Math.max(0, Math.min(feat.numHops - 1, Math.floor(curFrame / feat.hopSize))) : 0;
        const bands = feat
          ? [
              feat.subEnv[hopIdx] * 3.0,
              (feat.lowMidEnv ? feat.lowMidEnv[hopIdx] : feat.midEnv[hopIdx] * 0.6) * 3.4,
              (feat.hiMidEnv ? feat.hiMidEnv[hopIdx] : feat.midEnv[hopIdx] * 0.6) * 3.8,
              feat.highEnv[hopIdx] * 4.5,
            ]
          : [0.5, 0.4, 0.3, 0.2];

        for (let b = 0; b < 4; b++) {
          const h = Math.max(2, Math.min(16, Math.round(bands[b] * 16)));
          const bx = 47 + b * 5;
          // Draw segmented 2px pixel blocks (like Digitakt level meter!)
          for (let py = 0; py < h; py += 2) {
            ctx.fillStyle = py >= 12 ? C_PURE : C_HI;
            ctx.fillRect(bx, H - 3 - py, 3, 1);
          }
        }
        return;
      }

      // IDLE: Mini 3D rotating pixel Octahedron (left) + gliding Octatrack Crossfader (right)
      drawWireframeOctahedron(ctx, 12, 11, 7.5, f * 0.08, 0.45, 0.1);
      ctx.fillStyle = C_DARK;
      ctx.fillRect(24, 3, 1, H - 6);
      const norm = 0.5 + 0.43 * Math.sin(f * 0.065);
      drawCrossfader(ctx, 28, 6, 36, norm);
    }

    /**
     * 3. Slice Inspector Live Digitakt-Style 1-Bit S -> L <-> E Schematic (184x28)
     * Renders the ACTUAL 1-bit waveform silhouette of the selected slice + animated loop arrows & wrap sparks!
     */
    _renderSliceSchematic(track, slice, playhead) {
      const ctx = this.sliceCanvas.getContext('2d');
      const W = this.sliceCanvas.width;
      const H = this.sliceCanvas.height;
      const f = this.frame;

      ctx.fillStyle = C_BG;
      ctx.fillRect(0, 0, W, H);

      const padX = 8;
      const railW = W - padX * 2; // 168px
      const span = Math.max(1, slice.end - slice.start);
      const loopOn = slice.loopEnabled !== false && slice.loop < slice.end;
      const loopRel = loopOn ? Math.max(0, Math.min(0.86, (slice.loop - slice.start) / span)) : 1;
      const lx = padX + Math.round(loopRel * railW);
      const sx = padX;
      const ex = padX + railW;
      const midY = 14;

      // Subtle ruler ticks
      ctx.fillStyle = C_DARK;
      for (let x = padX; x <= ex; x += 8) {
        ctx.fillRect(x, 1, 1, 2);
        ctx.fillRect(x, H - 3, 1, 2);
      }

      // Draw ACTUAL miniature 1-bit pixel waveform of [slice.start .. slice.end]!
      const wf = track.features && track.features.waveform;
      if (wf) {
        const bins = wf.bins;
        const total = Math.max(1, track.totalFrames);
        for (let x = 0; x < railW; x += 2) {
          const frameAt = slice.start + (x / railW) * span;
          const bIdx = Math.max(0, Math.min(bins - 1, Math.floor((frameAt / total) * bins)));
          const amp = Math.max(1, Math.min(6, Math.round(wf.peak[bIdx] * 6.5)));
          const inLoop = loopOn && (padX + x) >= lx;
          ctx.fillStyle = inLoop ? C_MID : C_DIM;
          ctx.fillRect(padX + x, midY - amp, 1, amp * 2 + 1);
        }
      }

      // Lead-in center rail + marching pixel dots
      if (loopOn && lx > sx + 4) {
        ctx.fillStyle = C_DIM;
        for (let x = sx + 2; x < lx - 2; x += 4) {
          ctx.fillRect(x, midY, 2, 1);
        }
        const march = sx + 2 + ((f * 2) % Math.max(2, lx - sx - 4));
        ctx.fillStyle = C_HI;
        ctx.fillRect(march, midY - 1, 2, 3);
      }

      // Framed Loop Chamber (L <-> E) with marching top return arrow & bottom forward arrow
      if (loopOn) {
        const lw = Math.max(10, ex - lx);
        drawPixelRect(ctx, lx, 6, lw, 16, C_HI);

        const arrowSpan = Math.max(6, lw - 8);
        // Top return arrow (E -> L)
        const rx = ex - 4 - ((f * 2) % arrowSpan);
        ctx.fillStyle = C_PURE;
        ctx.fillRect(rx, 3, 4, 1);
        ctx.fillRect(rx, 2, 1, 3);

        // Bottom forward arrow (L -> E)
        const fx = lx + 4 + ((f * 2) % arrowSpan);
        ctx.fillStyle = C_MID;
        ctx.fillRect(fx, H - 4, 4, 1);
        ctx.fillRect(fx + 3, H - 5, 1, 3);
      } else {
        drawPixelRect(ctx, sx, 8, railW, 12, C_MID);
      }

      // Micro pixel labels S / L / E
      drawSprite(ctx, MICRO_GLYPHS.S, sx + 2, 1, C_HI);
      if (loopOn && lx > sx + 12) drawSprite(ctx, MICRO_GLYPHS.L, lx + 2, 8, C_PURE);
      drawSprite(ctx, MICRO_GLYPHS.E, ex - 5, 8, C_PURE);

      // Vertical posts
      ctx.fillStyle = C_HI;
      ctx.fillRect(sx, 5, 2, 18);
      if (loopOn) ctx.fillRect(lx, 4, 2, 20);
      ctx.fillRect(ex - 1, 5, 2, 18);

      // Live Playhead inside slice
      const isThisSlicePlaying =
        playhead && playhead.playing && playhead.sliceIndex === OctaSlice.app.state.selectedSliceIndex;

      if (isThisSlicePlaying) {
        const rel = Math.max(0, Math.min(1, (playhead.frame - slice.start) / span));
        const px = padX + Math.round(rel * railW);
        ctx.fillStyle = C_PURE;
        ctx.fillRect(px, 6, 2, 16);
      }

      // Render End -> Loop wrap spark particles!
      this._stepAndDrawSparks(ctx, this.wrapSparks);
    }

    /**
     * 4. Dropzone Micro OLED (52x20) — Animated sliced waveform with scanning cut blade
     */
    _renderDrop(busy) {
      if (!this.dropCanvas) return;
      const ctx = this.dropCanvas.getContext('2d');
      const W = this.dropCanvas.width;
      const H = this.dropCanvas.height;
      const f = this.frame;

      ctx.clearRect(0, 0, W, H);

      if (this.isDropHover || busy) {
        drawWireframeOctahedron(ctx, Math.floor(W / 2), Math.floor(H / 2), 7.5, f * 0.22, 0.5, 0);
        return;
      }

      // Outer micro frame corners
      ctx.fillStyle = C_DIM;
      ctx.fillRect(2, 2, 3, 1); ctx.fillRect(2, 2, 1, 3);
      ctx.fillRect(W - 5, 2, 3, 1); ctx.fillRect(W - 3, 2, 1, 3);
      ctx.fillRect(2, H - 3, 3, 1); ctx.fillRect(2, H - 5, 1, 3);
      ctx.fillRect(W - 5, H - 3, 3, 1); ctx.fillRect(W - 3, H - 5, 1, 3);

      // Scanning slice blade sweeping gently across the breathing pixel bars
      const bladeX = 6 + ((f >> 1) % (W - 12));
      for (let x = 6; x < W - 6; x += 3) {
        const wave = Math.sin(f * 0.12 + x * 0.35);
        const amp = Math.max(2, Math.round(4 + Math.abs(wave) * 4));
        const nearBlade = Math.abs(x - bladeX) <= 2;
        ctx.fillStyle = nearBlade ? C_PURE : C_MID;
        ctx.fillRect(x, 10 - Math.floor(amp * 0.5), 2, amp);
      }

      // Crisp 1px vertical slice blade
      ctx.fillStyle = C_HI;
      ctx.fillRect(bladeX, 3, 1, H - 6);
    }
  }

  OctaSlice.pixelAnim = {
    PixelOledController,
  };
})(typeof window !== 'undefined' ? window : globalThis);
