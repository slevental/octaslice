/**
 * OctaSlice Studio — Techno DSP Analyzer, Beat Grid, Structural Segmenter & Loop Finder
 *
 * Pipeline:
 * 1. 3-band IIR biquad energy envelopes (Sub/Kick <150Hz, Mid 150-2800Hz, High >2800Hz)
 *    + HiDPI 3-band waveform display pyramid
 * 2. Autocorrelation + comb-filter BPM estimation (techno-prioritized 116-152 BPM)
 * 3. Kick-locked beat phase & 4-bar musical phrase downbeat alignment
 * 4. Bar-level spectral + 16-step rhythmic feature matrix & Foote checkerboard novelty curve
 * 5. Optimal Start -> Loop -> End slice selection maximizing seam continuity & stability
 * 6. Phase-preserving zero-crossing snap (click-free loops without tempo drift)
 */
(function (global) {
  'use strict';

  const OctaSlice = (global.OctaSlice = global.OctaSlice || {});

  const HOP_SIZE = 512; // ~11.61ms at 44.1kHz

  /**
   * Compute 2nd-order Butterworth lowpass / highpass biquad coefficients.
   */
  function designBiquad(type, cutoffHz, sampleRate) {
    const w0 = (2 * Math.PI * cutoffHz) / sampleRate;
    const cosW = Math.cos(w0);
    const sinW = Math.sin(w0);
    const alpha = sinW / Math.SQRT2; // Q = 0.7071 (Butterworth)

    let b0, b1, b2, a0, a1, a2;
    if (type === 'lowpass') {
      b0 = (1 - cosW) / 2;
      b1 = 1 - cosW;
      b2 = (1 - cosW) / 2;
    } else {
      b0 = (1 + cosW) / 2;
      b1 = -(1 + cosW);
      b2 = (1 + cosW) / 2;
    }
    a0 = 1 + alpha;
    a1 = -2 * cosW;
    a2 = 1 - alpha;

    return {
      b0: b0 / a0,
      b1: b1 / a0,
      b2: b2 / a0,
      a1: a1 / a0,
      a2: a2 / a0,
    };
  }

  /**
   * Single-pass 3-band envelope extractor + waveform overview pyramid builder.
   */
  function extractFeatures(mono, sampleRate, waveformBins) {
    const totalFrames = mono.length;
    const numHops = Math.max(1, Math.floor(totalFrames / HOP_SIZE));
    const numBins = waveformBins || 4096;

    const subEnv = new Float32Array(numHops);
    const lowMidEnv = new Float32Array(numHops);
    const hiMidEnv = new Float32Array(numHops);
    const midEnv = new Float32Array(numHops);
    const highEnv = new Float32Array(numHops);
    const fullEnv = new Float32Array(numHops);

    // Waveform pyramid for rendering
    const wfPeak = new Float32Array(numBins);
    const wfLow = new Float32Array(numBins);
    const wfMid = new Float32Array(numBins);
    const wfHigh = new Float32Array(numBins);
    const wfCount = new Uint32Array(numBins);

    // 4-band Butterworth split: Sub (<140Hz), Low-Mid (140-650Hz), Hi-Mid (650-3000Hz), High (>3000Hz)
    const lpSub = designBiquad('lowpass', 140, sampleRate);
    const lpMid = designBiquad('lowpass', 650, sampleRate);
    const hpHigh = designBiquad('highpass', 3000, sampleRate);

    // Biquad states (Direct Form II Transposed)
    let lpSubZ1 = 0, lpSubZ2 = 0;
    let lpMidZ1 = 0, lpMidZ2 = 0;
    let hpZ1 = 0, hpZ2 = 0;

    const binScale = numBins / totalFrames;

    for (let h = 0; h < numHops; h++) {
      const start = h * HOP_SIZE;
      const end = Math.min(totalFrames, start + HOP_SIZE);
      let sSub = 0, sLowMid = 0, sHiMid = 0, sHigh = 0, sFull = 0;
      let peak = 0;

      for (let i = start; i < end; i++) {
        const x = mono[i];

        // Sub (<140 Hz)
        const low = lpSub.b0 * x + lpSubZ1;
        lpSubZ1 = lpSub.b1 * x - lpSub.a1 * low + lpSubZ2;
        lpSubZ2 = lpSub.b2 * x - lpSub.a2 * low;

        // Everything below 650 Hz -> Low-Mid = sub650 - low
        const sub650 = lpMid.b0 * x + lpMidZ1;
        lpMidZ1 = lpMid.b1 * x - lpMid.a1 * sub650 + lpMidZ2;
        lpMidZ2 = lpMid.b2 * x - lpMid.a2 * sub650;
        const lowMid = sub650 - low;

        // High (>3000 Hz)
        const high = hpHigh.b0 * x + hpZ1;
        hpZ1 = hpHigh.b1 * x - hpHigh.a1 * high + hpZ2;
        hpZ2 = hpHigh.b2 * x - hpHigh.a2 * high;

        // Hi-Mid (650-3000 Hz) residual
        const hiMid = x - sub650 - high;

        sSub += low * low;
        sLowMid += lowMid * lowMid;
        sHiMid += hiMid * hiMid;
        sHigh += high * high;
        sFull += x * x;

        const ax = x < 0 ? -x : x;
        if (ax > peak) peak = ax;
      }

      const len = end - start;
      const rmsSub = Math.sqrt(sSub / len);
      const rmsLowMid = Math.sqrt(sLowMid / len);
      const rmsHiMid = Math.sqrt(sHiMid / len);
      const rmsMid = Math.sqrt((sLowMid + sHiMid) / len);
      const rmsHigh = Math.sqrt(sHigh / len);
      const rmsFull = Math.sqrt(sFull / len);

      subEnv[h] = rmsSub;
      lowMidEnv[h] = rmsLowMid;
      hiMidEnv[h] = rmsHiMid;
      midEnv[h] = rmsMid;
      highEnv[h] = rmsHigh;
      fullEnv[h] = rmsFull;

      const bIdx = Math.min(numBins - 1, Math.floor((start + len * 0.5) * binScale));
      if (peak > wfPeak[bIdx]) wfPeak[bIdx] = peak;
      wfLow[bIdx] += rmsSub;
      wfMid[bIdx] += rmsMid;
      wfHigh[bIdx] += rmsHigh;
      wfCount[bIdx] += 1;
    }

    // Normalize waveform band averages
    for (let b = 0; b < numBins; b++) {
      const c = wfCount[b];
      if (c > 0) {
        wfLow[b] /= c;
        wfMid[b] /= c;
        wfHigh[b] /= c;
      }
    }

    // Build 4-band onset strength curve + local adaptive thresholding (SuperFlux-style)
    // Subtracting the local moving mean removes flat DC pedestals on subtle/hypnotic tracks!
    const rawOnset = new Float32Array(numHops);
    const kickOnset = new Float32Array(numHops);
    const eps = 1e-4;
    for (let h = 1; h < numHops; h++) {
      const dSub = Math.max(0, Math.log(subEnv[h] + eps) - Math.log(subEnv[h - 1] + eps));
      const dLowMid = Math.max(0, Math.log(lowMidEnv[h] + eps) - Math.log(lowMidEnv[h - 1] + eps));
      const dHiMid = Math.max(0, Math.log(hiMidEnv[h] + eps) - Math.log(hiMidEnv[h - 1] + eps));
      const dHigh = Math.max(0, Math.log(highEnv[h] + eps) - Math.log(highEnv[h - 1] + eps));
      const ampWeight = Math.min(1, fullEnv[h] * 10);
      const subWeight = Math.min(1, subEnv[h] * 12);
      kickOnset[h] = dSub * subWeight;
      rawOnset[h] = (0.42 * dSub * subWeight + 0.24 * dLowMid * ampWeight + 0.18 * dHiMid * ampWeight + 0.16 * dHigh * ampWeight);
    }

    // Local adaptive threshold (subtract 15-hop ~175ms moving average)
    const onset = new Float32Array(numHops);
    const winHalf = 7;
    let runningSum = 0;
    let runningCnt = 0;
    for (let k = 0; k <= Math.min(numHops - 1, winHalf); k++) {
      runningSum += rawOnset[k];
      runningCnt++;
    }
    for (let h = 0; h < numHops; h++) {
      const localMean = runningSum / Math.max(1, runningCnt);
      onset[h] = Math.max(0, rawOnset[h] - localMean * 1.02);
      const addIdx = h + winHalf + 1;
      const remIdx = h - winHalf;
      if (addIdx < numHops) { runningSum += rawOnset[addIdx]; runningCnt++; }
      if (remIdx >= 0) { runningSum -= rawOnset[remIdx]; runningCnt--; }
    }

    normalizePositive(onset);
    normalizePositive(kickOnset);

    return {
      hopSize: HOP_SIZE,
      hopRate: sampleRate / HOP_SIZE,
      numHops,
      subEnv,
      lowMidEnv,
      hiMidEnv,
      midEnv,
      highEnv,
      fullEnv,
      onset,
      kickOnset,
      waveform: {
        bins: numBins,
        peak: wfPeak,
        low: wfLow,
        mid: wfMid,
        high: wfHigh,
      },
    };
  }

  function normalizePositive(arr) {
    let maxV = 1e-9;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] > maxV) maxV = arr[i];
    }
    const inv = 1 / maxV;
    for (let i = 0; i < arr.length; i++) arr[i] *= inv;
  }

  /**
   * Estimate BPM using 4-band adaptive-thresholded zero-mean autocorrelation
   * followed by multi-candidate fine comb-filter verification across the active core of the track.
   * Accurately spans 75–170 BPM (downtempo, dub techno, hypnotic techno, warehouse & hard techno).
   */
  function estimateBpm(features, options) {
    const minBpm = (options && options.minBpm) || 75;
    const maxBpm = (options && options.maxBpm) || 170;
    const { onset, kickOnset, fullEnv, hopRate, numHops } = features;

    // Combine adaptive 4-band onset + kick onset
    const rawSig = new Float32Array(numHops);
    for (let i = 0; i < numHops; i++) {
      rawSig[i] = 0.65 * onset[i] + 0.35 * kickOnset[i];
    }

    // Select the most rhythmically spiky window (up to 150s) using L2 onset peakiness (sig^2)
    // so loud beatless ambient intros/breakdowns don't steal the window from rhythmic kick sections!
    const maxWin = Math.min(numHops, Math.floor(hopRate * 150));
    let startHop = 0;
    if (numHops > maxWin) {
      let bestWinEnergy = -1;
      const step = Math.max(1, Math.floor(hopRate * 15));
      for (let w0 = 0; w0 + maxWin <= numHops; w0 += step) {
        let e = 0;
        for (let i = w0; i < w0 + maxWin; i += 2) e += rawSig[i] * rawSig[i];
        if (e > bestWinEnergy) {
          bestWinEnergy = e;
          startHop = w0;
        }
      }
    }

    const len = Math.min(maxWin, numHops - startHop);
    const sig = rawSig.subarray(startHop, startHop + len);

    // Zero-mean signal for unbiased autocorrelation (prevents DC pedestal bias!)
    let mean = 0;
    for (let i = 0; i < len; i++) mean += sig[i];
    mean /= Math.max(1, len);
    const zm = new Float32Array(len);
    for (let i = 0; i < len; i++) zm[i] = sig[i] - mean;

    const minLag = Math.max(10, Math.floor((60 * hopRate) / maxBpm));
    const maxLag = Math.min(len >> 2, Math.ceil((60 * hopRate) / minBpm));

    // Step 1: Zero-mean multi-harmonic autocorrelation (1x, 2x, 4x beat lags)
    const acCandidates = [];
    for (let lag = minLag; lag <= maxLag; lag++) {
      let ac1 = 0, ac2 = 0, ac4 = 0;
      const lim1 = len - lag;
      const lim2 = len - lag * 2;
      const lim4 = len - lag * 4;

      for (let i = 0; i < lim1; i++) ac1 += zm[i] * zm[i + lag];
      ac1 /= Math.max(1, lim1);

      if (lim2 > 0) {
        for (let i = 0; i < lim2; i++) ac2 += zm[i] * zm[i + lag * 2];
        ac2 /= lim2;
      }
      if (lim4 > 0) {
        for (let i = 0; i < lim4; i++) ac4 += zm[i] * zm[i + lag * 4];
        ac4 /= lim4;
      }

      const candBpm = (60 * hopRate) / lag;
      const score = ac1 + 0.65 * ac2 + 0.45 * ac4;
      acCandidates.push({ bpm: candBpm, score });
    }

    acCandidates.sort((a, b) => b.score - a.score);

    // Collect top 8 distinct coarse BPM peaks (+ octave checks) for fine comb verification
    const seedBpms = [];
    for (const c of acCandidates) {
      if (seedBpms.every((b) => Math.abs(b - c.bpm) > 2.2)) {
        seedBpms.push(c.bpm);
        if (seedBpms.length >= 8) break;
      }
    }

    // Add half/double octave variants of top 4 peaks if inside [minBpm, maxBpm]
    const expandedSeeds = [...seedBpms];
    for (let i = 0; i < Math.min(4, seedBpms.length); i++) {
      const b = seedBpms[i];
      if (b * 2 <= maxBpm && expandedSeeds.every((x) => Math.abs(x - b * 2) > 2.0)) expandedSeeds.push(b * 2);
      if (b * 0.5 >= minBpm && expandedSeeds.every((x) => Math.abs(x - b * 0.5) > 2.0)) expandedSeeds.push(b * 0.5);
    }

    // Step 2: Evaluate fine comb-filter response on the spikiest 65s core window for every candidate!
    const combWin = Math.min(len, Math.floor(hopRate * 65));
    let combStart = 0;
    if (len > combWin) {
      let bestE = -1;
      const step = Math.max(1, Math.floor(hopRate * 12));
      for (let w0 = 0; w0 + combWin <= len; w0 += step) {
        let e = 0;
        for (let i = w0; i < w0 + combWin; i += 2) e += sig[i] * sig[i];
        if (e > bestE) { bestE = e; combStart = w0; }
      }
    }
    const combSig = sig.subarray(combStart, combStart + combWin);

    // Measure baseline background comb noise across 12 evenly spaced BPMs for true SNR confidence!
    const bgScores = [];
    for (let b = 82; b <= 162; b += 7.3) {
      bgScores.push(evaluateBeatComb(combSig, (60 * hopRate) / b, 16));
    }
    bgScores.sort((a, b) => a - b);
    const bgMedian = Math.max(1e-5, bgScores[Math.floor(bgScores.length * 0.5)]);

    // Coarse-to-fine comb scan around each seed candidate
    let bestBpm = 128;
    let bestWeightedComb = -1;
    let bestRawComb = 0;

    for (const seed of expandedSeeds) {
      const lo = Math.max(minBpm, seed - 2.4);
      const hi = Math.min(maxBpm, seed + 2.4);

      // Pass A: 0.25 BPM scan
      let localBestBpm = seed;
      let localBestVal = -1;
      for (let bpm = lo; bpm <= hi; bpm += 0.25) {
        const val = evaluateBeatComb(combSig, (60 * hopRate) / bpm, 20);
        if (val > localBestVal) {
          localBestVal = val;
          localBestBpm = bpm;
        }
      }

      // Pass B: 0.05 BPM refinement around localBestBpm (±0.4 BPM)
      let fineBpm = localBestBpm;
      let fineVal = localBestVal;
      for (let bpm = Math.max(minBpm, localBestBpm - 0.4); bpm <= Math.min(maxBpm, localBestBpm + 0.4); bpm += 0.05) {
        const val = evaluateBeatComb(combSig, (60 * hopRate) / bpm, 24);
        if (val > fineVal) {
          fineVal = val;
          fineBpm = bpm;
        }
      }

      // Gentle octave preference + true 1-beat lag periodicity check (rejects 4/5 & 3/4 polyrhythmic aliases!)
      const lag1 = (60 * hopRate) / fineBpm;
      const ac1Norm = evalLagAutocorr(zm, lag1);
      const octavePref = (fineBpm >= 104 && fineBpm <= 152) ? 1.06 : 1.0;
      const weighted = fineVal * (0.72 + 0.28 * Math.max(0, ac1Norm)) * octavePref;

      if (weighted > bestWeightedComb) {
        bestWeightedComb = weighted;
        bestRawComb = fineVal;
        bestBpm = fineBpm;
      }
    }

    // Compute true Signal-to-Noise Ratio (SNR) of winning BPM peak vs background median
    const snr = bestRawComb / bgMedian;
    // Map SNR: 1.0..1.3 = beatless/ambient (<0.2), 2.0 = moderate (0.55), 4.0+ = rock-solid lock (0.95..1.0)
    const confidence = Math.max(0, Math.min(1, (snr - 1.15) / 2.85));

    // Snap very close values to exact integer or .5 BPM (standard DAW grid)
    const nearestInt = Math.round(bestBpm);
    const nearestHalf = Math.round(bestBpm * 2) / 2;
    if (Math.abs(bestBpm - nearestInt) < 0.18) {
      bestBpm = nearestInt;
    } else if (Math.abs(bestBpm - nearestHalf) < 0.08) {
      bestBpm = nearestHalf;
    } else {
      bestBpm = Math.round(bestBpm * 10) / 10;
    }

    // If track appears beatless/ambient (very low SNR) and caller passed a filename BPM hint, prefer the hint
    let usedHint = false;
    if (confidence < 0.22 && options && options.filenameBpmHint) {
      bestBpm = options.filenameBpmHint;
      usedHint = true;
    }

    return {
      bpm: bestBpm,
      confidence,
      snr,
      usedHint,
    };
  }

  /**
   * Normalized 1-beat lag zero-mean autocorrelation at fractional hop lag `L` (returns ~0..1).
   * Strong on the true beat period (4/4 hits line up every beat), near-zero on 4/5 or 3/4 aliases!
   */
  function evalLagAutocorr(zm, L) {
    const n = zm.length;
    const li = Math.floor(L);
    const frac = L - li;
    if (li < 1 || li + 1 >= n) return 0;
    let num = 0;
    let den = 0;
    const lim = n - li - 1;
    for (let i = 0; i < lim; i += 2) {
      const a = zm[i];
      const b = zm[i + li] * (1 - frac) + zm[i + li + 1] * frac;
      num += a * b;
      den += a * a;
    }
    return den > 1e-9 ? num / den : 0;
  }

  /**
   * Evaluate how strongly a periodic beat train at `periodHops` locks onto onset peaks.
   * Blends linear and sqrt-compressed onset hits so consistent 4/4 beats outperform sparse 3/4 or 4/5 aliases.
   */
  function evaluateBeatComb(sig, periodHops, numPhases) {
    const n = sig.length;
    const phaseSteps = numPhases || 20;
    let bestPhaseEnergy = 0;

    for (let p = 0; p < phaseSteps; p++) {
      const offset = (p / phaseSteps) * periodHops;
      let sumLin = 0;
      let sumSqrt = 0;
      let count = 0;
      for (let pos = offset; pos < n - 1; pos += periodHops) {
        const idx = Math.floor(pos);
        const frac = pos - idx;
        const val = sig[idx] * (1 - frac) + sig[idx + 1] * frac;
        sumLin += val;
        sumSqrt += Math.sqrt(val);
        count++;
      }
      if (count > 0) {
        const avg = 0.6 * (sumLin / count) + 0.4 * Math.pow(sumSqrt / count, 2);
        if (avg > bestPhaseEnergy) bestPhaseEnergy = avg;
      }
    }
    return bestPhaseEnergy;
  }

  /**
   * Align beat 1 phase (sub-millisecond accuracy) and determine the 4-beat bar downbeat.
   */
  function alignBeatGrid(features, mono, bpm, sampleRate) {
    const { kickOnset, onset, subEnv, midEnv, highEnv, hopRate, numHops } = features;
    const beatFrames = (60 * sampleRate) / bpm;
    const beatHops = (60 * hopRate) / bpm;

    // 1. Find exact beat phase within [0, beatHops) at 1/4-hop resolution
    const phaseSteps = Math.max(32, Math.round(beatHops * 4));
    let bestPhaseHops = 0;
    let bestScore = -1;

    for (let s = 0; s < phaseSteps; s++) {
      const ph = (s / phaseSteps) * beatHops;
      let score = 0;
      let count = 0;
      for (let pos = ph; pos < numHops - 1; pos += beatHops) {
        const i = Math.floor(pos);
        const f = pos - i;
        const k = kickOnset[i] * (1 - f) + kickOnset[i + 1] * f;
        const o = onset[i] * (1 - f) + onset[i + 1] * f;
        score += 0.72 * k + 0.28 * o;
        count++;
      }
      if (count > 0 && score / count > bestScore) {
        bestScore = score / count;
        bestPhaseHops = ph;
      }
    }

    // Convert hop phase to sample frame and refine to nearest kick transient attack
    let beatPhaseFrames = bestPhaseHops * HOP_SIZE;
    // Slight anticipation nudge: onset derivative peaks ~0.5 hop after transient start
    beatPhaseFrames = (beatPhaseFrames - HOP_SIZE * 0.45 + beatFrames) % beatFrames;
    // Handle circular wraparound right near frame 0 (common on mastered tracks starting dead on Beat 1!)
    if (beatPhaseFrames > beatFrames * 0.92) {
      beatPhaseFrames = 0;
    }

    // 2. Find which of the 4 beats mod 4 is the musical Bar 1 downbeat
    const totalBeats = Math.floor((mono.length - beatPhaseFrames) / beatFrames);
    let bestDownbeatMod = 0;
    if (totalBeats >= 16) {
      // Measure beat-level 3-band energy vector
      const beatVecs = [];
      for (let b = 0; b < totalBeats; b++) {
        const h0 = Math.floor((beatPhaseFrames + b * beatFrames) / HOP_SIZE);
        const h1 = Math.min(numHops, Math.floor((beatPhaseFrames + (b + 1) * beatFrames) / HOP_SIZE));
        let s = 0, m = 0, hi = 0;
        const c = Math.max(1, h1 - h0);
        for (let h = h0; h < h1; h++) {
          s += subEnv[h];
          m += midEnv[h];
          hi += highEnv[h];
        }
        beatVecs.push([s / c, m / c, hi / c]);
      }

      // Score each downbeat phase (0,1,2,3) by how strongly 4-bar (16-beat) transitions
      // align with spectral/energy changes + crash/high-hat accents on beat 1!
      let bestModScore = -1;
      for (let mod = 0; mod < 4; mod++) {
        let changeSum = 0;
        let count = 0;
        for (let b = mod + 16; b + 16 < totalBeats; b += 16) {
          // Compare 4-beat bar before boundary vs 4-beat bar after boundary
          const before = [0, 0, 0];
          const after = [0, 0, 0];
          for (let k = 0; k < 4; k++) {
            for (let d = 0; d < 3; d++) {
              before[d] += beatVecs[b - 4 + k][d];
              after[d] += beatVecs[b + k][d];
            }
          }
          const diff =
            Math.abs(after[0] - before[0]) * 1.4 +
            Math.abs(after[1] - before[1]) * 1.0 +
            Math.abs(after[2] - before[2]) * 1.1;
          changeSum += diff;
          count++;
        }
        // Slight preference for beat 0 when scores tie (most mastered tracks start on bar 1 beat 1!)
        const startBias = mod === 0 ? 1.08 : 1.0;
        const sc = (count > 0 ? changeSum / count : 0) * startBias;
        if (sc > bestModScore) {
          bestModScore = sc;
          bestDownbeatMod = mod;
        }
      }
    }

    const barFrames = beatFrames * 4;
    const gridOffsetFrames = Math.round(beatPhaseFrames + bestDownbeatMod * beatFrames);
    const totalBars = Math.max(1, Math.floor((mono.length - gridOffsetFrames) / barFrames));

    return {
      bpm,
      beatFrames,
      barFrames,
      gridOffsetFrames,
      totalBars,
    };
  }

  /**
   * Compute rich bar-level feature vectors (4-band energy, kick presence, 16th-note groove profile).
   */
  function computeBarFeatures(features, grid) {
    const { subEnv, lowMidEnv, hiMidEnv, midEnv, highEnv, fullEnv, numHops } = features;
    const { barFrames, gridOffsetFrames, totalBars } = grid;
    const bars = [];

    for (let b = 0; b < totalBars; b++) {
      const fStart = gridOffsetFrames + b * barFrames;
      const fEnd = fStart + barFrames;
      const hStart = Math.max(0, Math.floor(fStart / HOP_SIZE));
      const hEnd = Math.min(numHops, Math.ceil(fEnd / HOP_SIZE));
      const count = Math.max(1, hEnd - hStart);

      let sub = 0, lowMid = 0, hiMid = 0, mid = 0, high = 0, full = 0;
      for (let h = hStart; h < hEnd; h++) {
        sub += subEnv[h];
        lowMid += lowMidEnv ? lowMidEnv[h] : midEnv[h] * 0.5;
        hiMid += hiMidEnv ? hiMidEnv[h] : midEnv[h] * 0.5;
        mid += midEnv[h];
        high += highEnv[h];
        full += fullEnv[h];
      }
      sub /= count;
      lowMid /= count;
      hiMid /= count;
      mid /= count;
      high /= count;
      full /= count;

      // 16-step rhythmic groove profile (sub + mid + high)
      const stepSub = new Float32Array(16);
      const stepMid = new Float32Array(16);
      const stepHigh = new Float32Array(16);
      for (let step = 0; step < 16; step++) {
        const sf0 = fStart + (step / 16) * barFrames;
        const sf1 = fStart + ((step + 1) / 16) * barFrames;
        const sh0 = Math.max(0, Math.floor(sf0 / HOP_SIZE));
        const sh1 = Math.min(numHops, Math.max(sh0 + 1, Math.ceil(sf1 / HOP_SIZE)));
        let ss = 0, sm = 0, sh = 0;
        const sc = Math.max(1, sh1 - sh0);
        for (let h = sh0; h < sh1; h++) {
          ss += subEnv[h];
          sm += midEnv[h];
          sh += highEnv[h];
        }
        stepSub[step] = ss / sc;
        stepMid[step] = sm / sc;
        stepHigh[step] = sh / sc;
      }

      // Kick presence metric: energy on quarter-note beats (steps 0,4,8,12) vs offbeats (2,6,10,14)
      const onBeatSub = (stepSub[0] + stepSub[4] + stepSub[8] + stepSub[12]) * 0.25;
      const offBeatSub = (stepSub[2] + stepSub[6] + stepSub[10] + stepSub[14]) * 0.25;
      const kickPulse = Math.max(0, onBeatSub - offBeatSub * 0.72);

      bars.push({
        index: b,
        startFrame: Math.round(fStart),
        endFrame: Math.round(fEnd),
        sub,
        lowMid,
        hiMid,
        mid,
        high,
        full,
        kickPulse,
        stepSub,
        stepMid,
        stepHigh,
        normBands: null,
        vec: null,
      });
    }

    // Compute track medians & 75th percentiles across ALL 4 bands for perceptual band normalization
    const sortedSub = bars.map((b) => b.sub).sort((a, b) => a - b);
    const sortedLowMid = bars.map((b) => b.lowMid).sort((a, b) => a - b);
    const sortedHiMid = bars.map((b) => b.hiMid).sort((a, b) => a - b);
    const sortedMid = bars.map((b) => b.mid).sort((a, b) => a - b);
    const sortedHigh = bars.map((b) => b.high).sort((a, b) => a - b);
    const sortedFull = bars.map((b) => b.full).sort((a, b) => a - b);
    const sortedKick = bars.map((b) => b.kickPulse).sort((a, b) => a - b);
    const median = (arr) => arr[Math.floor(arr.length * 0.5)] || 1e-6;
    const p75 = (arr) => arr[Math.floor(arr.length * 0.75)] || 1e-6;

    const stats = {
      medSub: median(sortedSub),
      medLowMid: median(sortedLowMid),
      medHiMid: median(sortedHiMid),
      medFull: median(sortedFull),
      medHigh: median(sortedHigh),
      medKick: median(sortedKick),
      p75Full: p75(sortedFull),
      p75Sub: p75(sortedSub),
      p75LowMid: p75(sortedLowMid),
      p75HiMid: p75(sortedHiMid),
      p75Mid: p75(sortedMid),
      p75High: p75(sortedHigh),
      p75Kick: p75(sortedKick),
    };

    // Perceptual log-compressed band normalization so quiet high-frequency hats/rides/synths
    // carry equal structural discrimination weight alongside loud sub-bass kicks!
    const LOG4 = Math.log(4.0);
    const scaleSub = Math.max(stats.p75Sub, 1e-4);
    const scaleLowMid = Math.max(stats.p75LowMid, 1e-4);
    const scaleHiMid = Math.max(stats.p75HiMid, 1e-4);
    const scaleMid = Math.max(stats.p75Mid, 1e-4);
    const scaleHigh = Math.max(stats.p75High, 1e-4);
    const scaleKick = Math.max(stats.p75Kick, 1e-4);
    const normBand = (v, s) => Math.log1p(3.0 * (v / s)) / LOG4;

    // Flag whether each bar has an active 4/4 kick & assemble balanced 21-dim feature vector
    const kickThresh = Math.max(stats.medKick * 0.48, stats.medSub * 0.14);
    for (const bar of bars) {
      bar.hasKick = bar.kickPulse >= kickThresh && bar.sub >= stats.medSub * 0.45;

      const nSub = normBand(bar.sub, scaleSub);
      const nLowMid = normBand(bar.lowMid, scaleLowMid);
      const nHiMid = normBand(bar.hiMid, scaleHiMid);
      const nHigh = normBand(bar.high, scaleHigh);
      const nKick = normBand(bar.kickPulse, scaleKick);
      bar.normBands = [nSub, nLowMid, nHiMid, nHigh];

      const vec = new Float32Array(21);
      vec[0] = nSub * 2.2;
      vec[1] = nLowMid * 2.2;
      vec[2] = nHiMid * 2.5;
      vec[3] = nHigh * 2.6;
      vec[4] = nKick * 2.4;
      for (let step = 0; step < 16; step++) {
        vec[5 + step] =
          normBand(bar.stepSub[step], scaleSub) * 0.7 +
          normBand(bar.stepMid[step], scaleMid) * 0.8 +
          normBand(bar.stepHigh[step], scaleHigh) * 0.9;
      }
      bar.vec = vec;
      // Release temporary step arrays to keep memory light
      bar.stepSub = null;
      bar.stepMid = null;
      bar.stepHigh = null;
    }

    return { bars, stats };
  }

  /**
   * Cosine + L2 perceptual distance similarity between two bar feature vectors (returns 0..1).
   * Responds cleanly to both timbral layer additions (hats/synths/claps) and overall loudness changes.
   */
  function barSimilarity(a, b) {
    const va = a.vec;
    const vb = b.vec;
    let dot = 0, na = 0, nb = 0, sqDiff = 0;
    const dim = va.length;
    for (let i = 0; i < dim; i++) {
      const x = va[i];
      const y = vb[i];
      dot += x * y;
      na += x * x;
      nb += y * y;
      const d = x - y;
      sqDiff += d * d;
    }
    const denom = Math.sqrt(na * nb);
    if (denom < 1e-9) return 1.0;
    const cos = Math.max(0, dot / denom);
    const rmsDiff = Math.sqrt(sqDiff / dim);
    const l2Sim = Math.exp(-rmsDiff * 1.45);

    return 0.42 * cos + 0.58 * l2Sim;
  }

  /**
   * Multi-scale Foote Checkerboard Novelty + 4-band step contrast over bars
   * to pinpoint ALL real musical section transitions (intros, hat/synth entries,
   * breakdowns, drops, peaks, outros) without letting a single silence spike crush quieter changes.
   */
  function computeStructuralNovelty(bars) {
    const N = bars.length;
    const novelty = new Float32Array(N);
    if (N < 6) return novelty;

    const evalScale = (L) => {
      const out = new Float32Array(N);
      if (N <= L * 2) return out;
      const sigma = L * 0.65;
      for (let i = L; i < N - L; i++) {
        let within = 0;
        let across = 0;
        let wWithin = 0;
        let wAcross = 0;

        for (let p = -L; p < L; p++) {
          for (let q = -L; q < L; q++) {
            const w = Math.exp(-(p * p + q * q) / (2 * sigma * sigma));
            const sim = barSimilarity(bars[i + p], bars[i + q]);
            const sameSide = (p < 0 && q < 0) || (p >= 0 && q >= 0);
            if (sameSide) {
              within += w * sim;
              wWithin += w;
            } else {
              across += w * sim;
              wAcross += w;
            }
          }
        }
        out[i] = Math.max(0, within / Math.max(1e-6, wWithin) - across / Math.max(1e-6, wAcross));
      }
      return out;
    };

    const Lshort = Math.min(4, Math.max(2, Math.floor(N / 8)));
    const Llong = Math.min(8, Math.max(Lshort, Math.floor(N / 6)));
    const novShort = evalScale(Lshort);
    const novLong = Llong > Lshort ? evalScale(Llong) : novShort;

    const raw = new Float32Array(N);
    const winStep = Math.min(4, Math.max(2, Math.floor(N / 12)));

    for (let i = Lshort; i < N - Lshort; i++) {
      const checker = 0.56 * novShort[i] + 0.44 * novLong[i];

      // Explicit 4-band perceptual step contrast across boundary i:
      // catches single-layer techno changes (e.g., hi-hats or synth entering over a steady 4/4 kick!)
      const b0 = Math.max(0, i - winStep);
      const b1 = Math.min(N, i + winStep);
      const nBefore = i - b0;
      const nAfter = b1 - i;
      let maxBandStep = 0;
      let sumBandStep = 0;
      for (let k = 0; k < 4; k++) {
        let avgB = 0, avgA = 0;
        for (let j = b0; j < i; j++) avgB += bars[j].normBands[k];
        for (let j = i; j < b1; j++) avgA += bars[j].normBands[k];
        const diff = Math.abs(avgA / Math.max(1, nAfter) - avgB / Math.max(1, nBefore));
        if (diff > maxBandStep) maxBandStep = diff;
        sumBandStep += diff;
      }
      const bandContrast = 0.58 * maxBandStep + 0.42 * (sumBandStep * 0.25);

      // Kick transition bonus (breakdown / drop) — balanced so it doesn't drown out hat/synth entries
      const kickBefore =
        (bars[i - 1].hasKick ? 0.6 : 0) + (i >= 2 && bars[i - 2].hasKick ? 0.4 : 0);
      const kickAfter =
        (bars[i].hasKick ? 0.6 : 0) + (i + 1 < N && bars[i + 1].hasKick ? 0.4 : 0);
      const kickTransition = Math.abs(kickAfter - kickBefore);

      // Phrase-alignment weighting (techno transitions land strongly on 4-bar / 8-bar downbeats)
      const phraseBonus = i % 8 === 0 ? 1.38 : i % 4 === 0 ? 1.24 : i % 2 === 0 ? 0.78 : 0.48;

      raw[i] = (checker * 1.15 + bandContrast * 0.42 + kickTransition * 0.16) * phraseBonus;
    }

    // Robust peak-based normalization: normalize against the 78th percentile of local peaks
    // (floored at 0.12 so flat/constant tracks don't amplify noise) so ONE massive silence breakdown
    // NEVER crushes all genuine layer entries across the rest of the track!
    const peaks = [];
    for (let i = Lshort; i < N - Lshort; i++) {
      if (raw[i] > 0.02 && raw[i] >= raw[i - 1] && raw[i] >= raw[i + 1]) {
        peaks.push(raw[i]);
      }
    }
    peaks.sort((a, b) => a - b);
    const pRef = peaks.length >= 3
      ? peaks[Math.min(peaks.length - 1, Math.floor(peaks.length * 0.78))]
      : (peaks.length ? peaks[peaks.length - 1] : 0.2);
    const scale = Math.max(0.12, pRef * 1.28);

    for (let i = 0; i < N; i++) {
      novelty[i] = Math.min(1.0, raw[i] / scale);
    }
    return novelty;
  }

  /**
   * Evaluate how cleanly a candidate loop [loopBar, loopBar + lenBars) repeats!
   * Returns a detailed object with `{ score, isLoopable, reason, trend, halfFullDrift, wrapSim, kickPurity, isRising }`
   * so the slicer can strictly reject buildups, filter sweeps, pre-drop cutouts, sparse intros,
   * and fade-out outros instead of placing an awkward loop pointer on them.
   */
  function evaluateLoopCandidate(bars, stats, loopBar, lenBars) {
    const N = bars.length;
    const endBar = loopBar + lenBars;
    if (loopBar < 0 || endBar > N || lenBars < 1) {
      return { score: 0, isLoopable: false, reason: 'invalid', trend: 0, halfFullDrift: 1, wrapSim: 0, kickPurity: 0, isRising: false };
    }

    // 1. Internal stability: compare adjacent bars & halves inside the loop
    let internalSum = 0;
    let internalCount = 0;
    for (let i = loopBar; i < endBar - 1; i++) {
      internalSum += barSimilarity(bars[i], bars[i + 1]);
      internalCount++;
    }
    if (lenBars >= 4) {
      const half = lenBars >> 1;
      for (let i = 0; i < half; i++) {
        internalSum += barSimilarity(bars[loopBar + i], bars[loopBar + half + i]) * 1.3;
        internalCount += 1.3;
      }
    }
    const internalScore = internalCount > 0 ? internalSum / internalCount : 0.85;

    // 2. Seam continuity: jumping from bar[endBar - 1] back to bar[loopBar]
    const wrapDirect = barSimilarity(bars[endBar - 1], bars[loopBar]);
    const seamScore = lenBars >= 2
      ? 0.65 * wrapDirect + 0.35 * barSimilarity(bars[endBar - 1], bars[loopBar + 1])
      : wrapDirect;

    // 3. Energy & 4-band ramp / buildup / fade-out diagnostics across [loopBar, endBar)
    const half = Math.max(1, lenBars >> 1);
    let full1 = 0, full2 = 0, avgFull = 0;
    for (let i = loopBar; i < loopBar + half; i++) full1 += bars[i].full;
    for (let i = endBar - half; i < endBar; i++) full2 += bars[i].full;
    for (let i = loopBar; i < endBar; i++) avgFull += bars[i].full;
    full1 /= half;
    full2 /= half;
    avgFull /= lenBars;

    const halfFullDrift = Math.abs(full2 - full1) / Math.max(full1, full2, 1e-6);
    const startEnergy = bars[loopBar].full;
    const endEnergy = bars[endBar - 1].full;
    const edgeFullDrift = Math.abs(endEnergy - startEnergy) / Math.max(startEnergy, endEnergy, 1e-6);

    // Check 4-band perceptual half-drift, edge-drift, and monotonic linear trend (catches brickwall-limited
    // filter sweeps, snare risers, and fading layers even when total RMS stays nearly flat!)
    let maxBandHalfDrift = 0;
    let maxBandEdgeDrift = 0;
    let maxMonoTrend = 0;
    let risingSigned = 0;
    const meanIdx = (lenBars - 1) * 0.5;

    for (let k = 0; k < 4; k++) {
      let h1 = 0, h2 = 0, meanY = 0;
      for (let i = loopBar; i < loopBar + half; i++) h1 += bars[i].normBands[k];
      for (let i = endBar - half; i < endBar; i++) h2 += bars[i].normBands[k];
      for (let i = loopBar; i < endBar; i++) meanY += bars[i].normBands[k];
      h1 /= half;
      h2 /= half;
      meanY /= lenBars;

      const bHalf = Math.abs(h2 - h1);
      if (bHalf > maxBandHalfDrift) maxBandHalfDrift = bHalf;

      const bEdge = Math.abs(bars[endBar - 1].normBands[k] - bars[loopBar].normBands[k]);
      if (bEdge > maxBandEdgeDrift) maxBandEdgeDrift = bEdge;

      if (lenBars >= 3) {
        let num = 0, denX = 0, denY = 0;
        for (let j = 0; j < lenBars; j++) {
          const dx = j - meanIdx;
          const dy = bars[loopBar + j].normBands[k] - meanY;
          num += dx * dy;
          denX += dx * dx;
          denY += dy * dy;
        }
        const slope = num / Math.max(1e-6, denX);
        const totalSpan = slope * (lenBars - 1);
        const r = Math.abs(num) / Math.max(1e-6, Math.sqrt(denX * denY));
        const trendMag = Math.abs(totalSpan) * r;
        if (trendMag > maxMonoTrend) {
          maxMonoTrend = trendMag;
          risingSigned = totalSpan;
        }
      }
    }

    // 4. Silence / low-energy tail check
    const fullRatio = avgFull / Math.max(stats.medFull, 1e-6);
    const silenceFactor = fullRatio < 0.08 ? 0.30 : fullRatio < 0.18 ? 0.65 : 1.0;

    // 5. Kick consistency inside the loop (never loop half-kick / half-breakdown!)
    let kickBars = 0;
    for (let i = loopBar; i < endBar; i++) if (bars[i].hasKick) kickBars++;
    const kickPurity = Math.max(kickBars, lenBars - kickBars) / lenBars;

    // Combined ramp penalty (energy drift + spectral monotonic sweep)
    const combinedRamp = Math.min(1.0, Math.max(edgeFullDrift, halfFullDrift * 1.15, maxMonoTrend * 0.95));

    const raw =
      (0.46 * seamScore + 0.32 * internalScore + 0.22 * kickPurity) *
      (1 - 0.42 * combinedRamp) *
      silenceFactor;

    const score = Math.round(Math.max(15, Math.min(99, raw * 100)));

    // Strict perfect-loop gate for L -> E: ONLY place a Loop pointer when [loopBar, endBar)
    // is a rock-solid, click-free, non-ramping loop! Non-perfect intros/buildups/transitions
    // belong in S -> L (Lead-In), never inside L -> E!
    const strictPure = !!(arguments[4] && arguments[4].strictPure);
    let reason = 'clean';
    if (fullRatio < (strictPure ? 0.28 : 0.18)) {
      reason = 'quiet_tail';
    } else if (strictPure ? kickPurity < 0.99 : kickPurity < 0.90) {
      reason = 'mixed_kick';
    } else if (halfFullDrift > (strictPure ? 0.12 : 0.16)) {
      reason = full2 > full1 ? 'buildup_ramp' : 'fadeout_decay';
    } else if (maxMonoTrend > (strictPure ? 0.18 : 0.22) || maxBandHalfDrift > (strictPure ? 0.15 : 0.18)) {
      reason = risingSigned >= 0 ? 'spectral_buildup' : 'spectral_decay';
    } else if (wrapDirect < (strictPure ? 0.75 : 0.73) || maxBandEdgeDrift > (strictPure ? 0.26 : 0.30)) {
      reason = 'seam_jump';
    } else if (score < (strictPure ? 78 : 72)) {
      reason = 'unstable';
    }

    const isLoopable = reason === 'clean';
    const isRising = reason === 'buildup_ramp' || reason === 'spectral_buildup' || (risingSigned > 0.20 && full2 >= full1 * 0.95);

    return {
      score,
      isLoopable,
      reason,
      trend: maxMonoTrend,
      halfFullDrift,
      wrapSim: wrapDirect,
      kickPurity,
      isRising,
    };
  }

  /**
   * Evaluate how cleanly a candidate loop [loopBar, loopBar + lenBars) repeats!
   * Returns score in [15..99].
   */
  function scoreLoopCandidate(bars, stats, loopBar, lenBars) {
    return evaluateLoopCandidate(bars, stats, loopBar, lenBars).score;
  }

  /**
   * Snap a sample frame to the nearest positive-going zero crossing within ±maxRadius frames.
   */
  function snapZeroCrossing(mono, targetFrame, maxRadius) {
    const N = mono.length;
    const center = Math.max(1, Math.min(N - 2, Math.round(targetFrame)));
    const rad = maxRadius != null ? maxRadius : 220;

    let bestIdx = center;
    let bestCost = Infinity;

    const lo = Math.max(1, center - rad);
    const hi = Math.min(N - 2, center + rad);

    for (let i = lo; i <= hi; i++) {
      const prev = mono[i - 1];
      const curr = mono[i];
      // Prefer positive-going zero crossing (prev <= 0 && curr >= 0) closest to center
      if (prev <= 0 && curr >= 0) {
        const dist = Math.abs(i - center);
        const amp = Math.abs(curr);
        const cost = dist + amp * 80;
        if (cost < bestCost) {
          bestCost = cost;
          bestIdx = i;
        }
      }
    }

    if (bestCost < Infinity) return bestIdx;

    // Fallback: minimum absolute amplitude
    let minAbs = Infinity;
    for (let i = lo; i <= hi; i++) {
      const a = Math.abs(mono[i]);
      if (a < minAbs) {
        minAbs = a;
        bestIdx = i;
      }
    }
    return bestIdx;
  }

  /**
   * Auto-label a slice musically from its position and spectral/kick characteristics.
   */
  function classifySliceLabel(bars, stats, startBar, loopBar, endBar, sliceIdx, totalSlices, loopMeta) {
    const totalBars = bars.length;
    const isOneShot = loopMeta && loopMeta.loopEnabled === false;
    const refBars = isOneShot ? bars.slice(startBar, endBar) : bars.slice(loopBar, endBar);
    if (!refBars.length) return `SLICE ${sliceIdx + 1}`;

    let avgFull = 0, avgSub = 0, avgHigh = 0, kickFrac = 0;
    for (const b of refBars) {
      avgFull += b.full;
      avgSub += b.sub;
      avgHigh += b.high;
      if (b.hasKick) kickFrac++;
    }
    avgFull /= refBars.length;
    avgSub /= refBars.length;
    avgHigh /= refBars.length;
    kickFrac /= refBars.length;

    // Check lead-in characteristics (e.g., kickless build leading into a kick drop!)
    let leadHasKick = null;
    if (!isOneShot && loopBar > startBar) {
      const leadBars = bars.slice(startBar, loopBar);
      const lk = leadBars.filter((b) => b.hasKick).length / leadBars.length;
      leadHasKick = lk >= 0.5;
    }

    if (sliceIdx === 0 && startBar < Math.max(8, totalBars * 0.14)) {
      if (leadHasKick === false && kickFrac >= 0.65) return 'INTRO -> GROOVE';
      return kickFrac >= 0.5 ? 'INTRO GROOVE' : 'INTRO';
    }
    if (sliceIdx === totalSlices - 1 && endBar > totalBars * 0.85 && (avgFull < stats.p75Full * 0.92 || isOneShot)) {
      return 'OUTRO';
    }
    if (isOneShot && loopMeta.isRising) {
      return 'BUILDUP';
    }
    if (leadHasKick === false && kickFrac >= 0.65) {
      return 'BUILD -> DROP';
    }
    if (kickFrac < 0.35) {
      return avgFull > stats.medFull * 0.72 ? 'BREAK / TENSION' : 'BREAKDOWN';
    }
    if (isOneShot && loopMeta.loopReason === 'mixed_kick') {
      return 'TRANSITION';
    }
    if (avgFull >= stats.p75Full * 0.96 && avgHigh >= stats.medHigh * 1.05) {
      return 'PEAK GROOVE';
    }
    if (avgHigh >= stats.medHigh * 1.15) {
      return 'HATS / PERC';
    }
    if (avgSub >= stats.p75Sub * 0.95 && avgHigh < stats.medHigh * 0.85) {
      return 'DEEP SUB';
    }
    return 'MAIN GROOVE';
  }

  /**
   * Compute mean feature profile of a bar range [b0, b1) for comparing two slice loops.
   * Tracks both the 21-dim rhythmic/spectral vector AND normalized 4-band timbral balance
   * so two 4/4 kick sections with different synths/hats/claps stay cleanly distinguishable!
   */
  function meanLoopProfile(bars, b0, b1) {
    const start = Math.max(0, b0);
    const end = Math.min(bars.length, Math.max(start + 1, b1));
    const dim = bars[0].vec.length;
    const vec = new Float32Array(dim);
    let count = 0;
    let kickFrac = 0;
    let sub = 0, lowMid = 0, hiMid = 0, high = 0, full = 0;
    for (let i = start; i < end; i++) {
      const b = bars[i];
      const v = b.vec;
      for (let d = 0; d < dim; d++) vec[d] += v[d];
      if (b.hasKick) kickFrac++;
      sub += b.sub;
      lowMid += b.lowMid;
      hiMid += b.hiMid;
      high += b.high;
      full += b.full;
      count++;
    }
    if (count > 0) {
      for (let d = 0; d < dim; d++) vec[d] /= count;
      kickFrac /= count;
      sub /= count;
      lowMid /= count;
      hiMid /= count;
      high /= count;
      full /= count;
    }
    return { vec, kickFrac, bands: [sub, lowMid, hiMid, high], full };
  }

  /**
   * Similarity (0..1) between two mean loop profiles.
   * Blends rhythmic vector similarity with relative 4-band timbral distance (in log/ratio space)
   * so adding hats, claps, acid leads, or basslines produces a clear drop in similarity.
   */
  function loopProfileSimilarity(pA, pB) {
    const rhythmSim = barSimilarity(pA, pB);

    // 4-band relative ratio similarity (catches hat/clap/synth layer changes even under identical 4/4 kicks!)
    let bandSimSum = 0;
    const weights = [0.22, 0.24, 0.28, 0.26];
    for (let k = 0; k < 4; k++) {
      const a = pA.bands[k] + 1e-5;
      const b = pB.bands[k] + 1e-5;
      bandSimSum += weights[k] * (Math.min(a, b) / Math.max(a, b));
    }

    const kickPenalty = Math.abs(pA.kickFrac - pB.kickFrac) * 0.3;
    return Math.max(0, 0.45 * rhythmSim + 0.55 * bandSimSum - kickPenalty);
  }

  /**
   * Generate musical Octatrack slices with Start -> Loop -> End parameters.
   *
   * Strategies:
   * - 'progression' (Full Track 100% — Default):
   *     Covers 100% of the track contiguously (Slice[i].end === Slice[i+1].start) with ZERO gaps!
   *     Every Start lands on a musically interesting change (Intro, Kick Entry, Perc, Breakdown,
   *     Build -> Drop, Peak, Outro). Slices can naturally be long (playing the whole section evolution
   *     from Start) while locking into a seamless Loop -> End at the tail of the section.
   *     Includes smart pre-build pullback so rising fills/builds become the Lead-In of the NEXT slice
   *     rather than polluting the previous slice's loop!
   * - 'loops' (Pure Loops S = L):
   *     Isolated pure seamless loops where Start === Loop.
   * - 'dense' (Dense Contiguous 100%):
   *     100% contiguous coverage with denser phrase-level slice boundaries.
   */
  function generateSlices(mono, features, grid, barData, options) {
    const opts = options || {};
    const strategy = opts.strategy || 'progression';
    const sensitivity = Math.max(5, Math.min(100, opts.sensitivity != null ? Number(opts.sensitivity) : 50));
    const minLoopBars = Math.max(2, Math.min(16, opts.minLoopBars != null ? parseInt(opts.minLoopBars, 10) : (opts.loopBars > 0 ? opts.loopBars : 4)));
    const loopSpanMode = opts.loopSpanMode || (opts.loopBars > 0 ? 'exact' : 'auto');
    const distinctMode = opts.distinctMode || 'adjacent';
    const targetSliceCount = opts.targetSlices || 0;
    const snapZero = opts.zeroCross !== false;

    const { bars, stats } = barData;
    const N = bars.length;
    const totalFrames = mono.length;

    if (N < 2) {
      return [
        {
          id: uid(),
          label: 'FULL TRACK',
          start: 0,
          loop: 0,
          end: totalFrames,
          loopEnabled: true,
          quality: 80,
          startBar: 0,
          loopBar: 0,
          endBar: N,
        },
      ];
    }

    const novelty = computeStructuralNovelty(bars);
    const sensNorm = sensitivity / 100; // 0.05 .. 1.0
    const isContiguous = strategy !== 'loops';
    const isDense = strategy === 'dense' || strategy === 'dense_pure';
    const strictPure = strategy === 'dense_pure';

    // Map sensitivity to novelty threshold (works with robust peak-normalized novelty)
    const novThreshold = Math.max(0.08, 0.54 * Math.pow(1 - sensNorm, 1.35) + 0.08);

    // Minimum section spacing respects musical powers-of-two multiples of minLoopBars
    // (never odd/6-bar spacing like 5 or 6 that forces boundaries off 4/8-bar DJ phrases!)
    const baseMinSpacing = (minLoopBars <= 4 && sensNorm < 0.65)
      ? minLoopBars * 2
      : minLoopBars;

    const maxAllowedSlices = targetSliceCount > 0
      ? Math.min(64, Math.max(2, targetSliceCount))
      : Math.min(64, Math.max(3, Math.floor(N / minLoopBars)));

    // 1. Peak-pick interesting structural Start points from novelty curve
    let boundaries = [0];
    const candidates = [];

    for (let i = baseMinSpacing; i <= N - minLoopBars; i++) {
      const isPeak =
        novelty[i] >= novelty[i - 1] &&
        novelty[i] >= novelty[i + 1] &&
        novelty[i] >= novThreshold;
      if (isPeak) {
        candidates.push({ bar: i, score: novelty[i] });
      }
    }

    candidates.sort((a, b) => b.score - a.score);

    for (const cand of candidates) {
      if (boundaries.length >= maxAllowedSlices) break;
      const tooClose = boundaries.some((b) => Math.abs(b - cand.bar) < baseMinSpacing);
      if (!tooClose && N - cand.bar >= minLoopBars) {
        boundaries.push(cand.bar);
      }
    }

    boundaries.sort((a, b) => a - b);

    // Subdivide largest spans when user explicitly requested a targetSlices count or Dense mode
    const shouldSubdivide = targetSliceCount > 0 || isDense;
    const densePhraseBars = Math.max(minLoopBars * 2, 8);
    const desiredMinCount = targetSliceCount > 0
      ? Math.min(maxAllowedSlices, targetSliceCount)
      : Math.min(48, Math.max(8, Math.floor(N / densePhraseBars)));

    if (shouldSubdivide) {
      let guard = 0;
      while (boundaries.length < desiredMinCount && guard++ < 64) {
        let bestIdx = -1;
        let bestSpan = 0;
        for (let i = 0; i < boundaries.length; i++) {
          const b0 = boundaries[i];
          const b1 = i + 1 < boundaries.length ? boundaries[i + 1] : N;
          const span = b1 - b0;
          if (span >= minLoopBars * 2 && span > bestSpan) {
            bestSpan = span;
            bestIdx = i;
          }
        }
        if (bestIdx < 0) break;

        const b0 = boundaries[bestIdx];
        const b1 = bestIdx + 1 < boundaries.length ? boundaries[bestIdx + 1] : N;
        let bestSplit = b0 + Math.floor((b1 - b0) / 2);
        let bestSplitScore = -1;
        for (let k = b0 + minLoopBars; k <= b1 - minLoopBars; k++) {
          const phraseW = k % 4 === 0 ? 1.25 : 1.0;
          const sc = (novelty[k] + 0.01) * phraseW;
          if (sc > bestSplitScore) {
            bestSplitScore = sc;
            bestSplit = k;
          }
        }
        boundaries.splice(bestIdx + 1, 0, bestSplit);
      }
    }

    // Helper: pick best tail loop length [endBar - lenB, endBar] for a contiguous section [startBar, endBar].
    // Strictly checks musical loopability (rejects buildups, filter sweeps, pre-drop cutouts, and fade-outs!)
    // so only genuinely clean repeating loops receive a Loop pointer; others remain clean Start -> End 1-SHOTs!
    function chooseTailLoop(secStart, secEnd) {
      const secLen = secEnd - secStart;
      const effectiveMin = Math.min(minLoopBars, Math.max(1, secLen));
      let choices;
      if (loopSpanMode === 'exact') {
        choices = [effectiveMin];
      } else if (loopSpanMode === 'wide') {
        choices = [];
        for (const c of [16, 8, 4, 2]) {
          if (c >= effectiveMin && c <= secLen) choices.push(c);
        }
        if (!choices.length) choices = [effectiveMin];
      } else {
        const dbl = Math.min(16, effectiveMin * 2);
        choices = dbl <= secLen && dbl > effectiveMin ? [dbl, effectiveMin] : [effectiveMin];
      }

      let bestLen = choices[0];
      let bestEval = null;
      let bestRank = -1;
      const evalOpts = strictPure ? { strictPure: true } : null;
      for (const lenB of choices) {
        const lb = secEnd - lenB;
        const ev = evaluateLoopCandidate(bars, stats, lb, lenB, evalOpts);
        // Strongly prioritize candidates that pass the clean-loopability gate over ramps/buildups!
        let rank = ev.score + (ev.isLoopable ? 100 : 0);
        // Gentle preference for 8B / 4B hypnotic loops when both are cleanly loopable
        if (ev.isLoopable) {
          if (lenB >= 8) rank += 2.0;
          else if (lenB >= 4) rank += 1.0;
        }
        if (rank > bestRank) {
          bestRank = rank;
          bestLen = lenB;
          bestEval = ev;
        }
      }
      const loopBar = Math.max(secStart, secEnd - bestLen);
      const finalEval = bestEval || evaluateLoopCandidate(bars, stats, loopBar, secEnd - loopBar, evalOpts);
      return {
        loopBar,
        endBar: secEnd,
        quality: finalEval.score,
        loopEnabled: finalEval.isLoopable,
        loopReason: finalEval.reason,
        isRising: finalEval.isRising,
      };
    }

    // 2. Smart Pre-Build Boundary Pullback (for Contiguous 100% mode):
    // Pull back a boundary when the tail immediately before `curB` is a buildup, filter sweep,
    // or pre-drop cutout fill so that transition becomes the Lead-In of the NEXT slice instead of
    // wrecking the previous slice's loop!
    if (isContiguous && boundaries.length > 1) {
      for (let i = 1; i < boundaries.length; i++) {
        const prevStart = boundaries[i - 1];
        const curB = boundaries[i];
        const nextEnd = i + 1 < boundaries.length ? boundaries[i + 1] : N;
        const curTail = chooseTailLoop(prevStart, curB);

        const tailCheckStart = Math.max(prevStart, curB - 4);
        const eStart = bars[tailCheckStart].full;
        const eEnd = bars[Math.max(0, curB - 1)].full;
        const tailRamp = Math.abs(eEnd - eStart) / Math.max(eStart, eEnd, 1e-6);
        const isUnstableBuild = !curTail.loopEnabled || curTail.quality < 78 || tailRamp > 0.24;

        if (isUnstableBuild) {
          let bestB = curB;
          let bestGain = 0;
          // When current tail is unloopable (e.g. a 2-4 bar pre-drop cutout or riser!), pull back so
          // the transition moves into the next slice's S -> L Lead-In and this slice ends on a perfect L -> E loop!
          const pullShifts = !curTail.loopEnabled ? [4, 2, 8] : (minLoopBars < 4 ? [4, 2] : [4]);
          for (const shift of pullShifts) {
            const candB = curB - shift;
            if (candB - prevStart < minLoopBars) continue;
            if (nextEnd - candB < minLoopBars) continue;
            // Don't pull back across a clean steady breakdown-to-kick boundary unless tail itself is mixed/unloopable
            if (curTail.loopEnabled && bars[candB].hasKick !== bars[curB - 1].hasKick) continue;
            const pulledTail = chooseTailLoop(prevStart, candB);
            const becomesClean = !curTail.loopEnabled && pulledTail.loopEnabled;
            const gain = (pulledTail.quality - curTail.quality) + (becomesClean ? 20 : 0);
            if ((becomesClean || gain >= 8) && gain > bestGain) {
              bestGain = gain;
              bestB = candB;
            }
          }
          boundaries[i] = bestB;
        }
      }
    }

    // 3. Deduplication pass:
    // In Contiguous mode with 'adjacent' (Skip Similar), MERGE truly redundant boundaries
    // by comparing the bars immediately BEFORE vs AFTER the boundary `midB` (NOT `prevTail` vs `nextTail`,
    // which would erase real breakdowns/drops when both ends of a long section return to the groove!).
    const maxAllowedSim = distinctMode === 'off'
      ? 1.01
      : Math.min(0.975, 0.84 + sensNorm * 0.125);

    if (isContiguous && !isDense && distinctMode === 'adjacent' && boundaries.length > 1) {
      let merged = true;
      while (merged && boundaries.length > 1) {
        merged = false;
        for (let i = 1; i < boundaries.length; i++) {
          const prevStart = boundaries[i - 1];
          const midB = boundaries[i];
          const nextEnd = i + 1 < boundaries.length ? boundaries[i + 1] : N;

          const winBefore = Math.min(8, midB - prevStart);
          const winAfter = Math.min(8, nextEnd - midB);
          const pBefore = meanLoopProfile(bars, midB - winBefore, midB);
          const pAfter = meanLoopProfile(bars, midB, midB + winAfter);

          // Never erase a boundary where the 4/4 kick enters or drops out
          if (Math.abs(pBefore.kickFrac - pAfter.kickFrac) >= 0.35) continue;

          const boundarySim = loopProfileSimilarity(pBefore, pAfter);
          if (boundarySim > maxAllowedSim) {
            // Merge section i into section i-1 -> zero gaps, 100% track coverage preserved!
            boundaries.splice(i, 1);
            merged = true;
            break;
          }
        }
      }
    }

    // 4. Build candidate slices
    const rawSlices = [];
    for (let sIdx = 0; sIdx < boundaries.length; sIdx++) {
      const secStart = boundaries[sIdx];
      const secEnd = sIdx + 1 < boundaries.length ? boundaries[sIdx + 1] : N;
      const secLen = secEnd - secStart;
      if (secLen < 1) continue;

      if (isContiguous) {
        // 100% Contiguous: Start = secStart (exact boundary), End = secEnd (exact next boundary!),
        // Loop = best musical tail loop [loopBar, secEnd] ONLY if it genuinely loops cleanly!
        // Otherwise loopEnabled = false (clean Start -> End 1-SHOT, no loop pointer in .ot!).
        const tail = chooseTailLoop(secStart, secEnd);
        const profile = meanLoopProfile(bars, tail.loopEnabled ? tail.loopBar : secStart, tail.endBar);
        rawSlices.push({
          startBar: secStart,
          loopBar: tail.loopEnabled ? tail.loopBar : secStart,
          endBar: secEnd,
          quality: tail.quality,
          loopEnabled: tail.loopEnabled,
          loopReason: tail.loopReason,
          isRising: tail.isRising,
          profile,
          isLast: sIdx === boundaries.length - 1,
        });
      } else {
        // Pure Loops mode (S = L): find best isolated loop window inside [secStart, secEnd]
        const effectiveMinLoop = Math.min(minLoopBars, secLen);
        let loopChoices;
        if (loopSpanMode === 'exact') {
          loopChoices = [effectiveMinLoop];
        } else if (loopSpanMode === 'wide') {
          loopChoices = [];
          for (const cand of [16, 8, 4, 2]) {
            if (cand >= effectiveMinLoop && cand <= secLen) loopChoices.push(cand);
          }
          if (!loopChoices.length) loopChoices = [effectiveMinLoop];
        } else {
          const doubleMin = Math.min(16, effectiveMinLoop * 2);
          loopChoices = doubleMin <= secLen && doubleMin > effectiveMinLoop
            ? [doubleMin, effectiveMinLoop]
            : [effectiveMinLoop];
        }

        let bestLoopBar = secStart;
        let bestLoopLen = loopChoices[0];
        let bestEval = null;
        let bestRank = -1;

        for (const lenB of loopChoices) {
          if (lenB > secLen) continue;
          const step = secLen >= 8 ? 2 : 1;
          for (let lb = secStart; lb <= secEnd - lenB; lb += step) {
            const ev = evaluateLoopCandidate(bars, stats, lb, lenB);
            let rank = ev.score + (ev.isLoopable ? 100 : 0);
            if (ev.isLoopable) {
              if (lenB >= 8) rank += 1.8;
              else if (lenB >= 4) rank += 1.0;
            }
            if (rank > bestRank) {
              bestRank = rank;
              bestLoopBar = lb;
              bestLoopLen = lenB;
              bestEval = ev;
            }
          }
        }

        const sliceEndBar = Math.min(N, bestLoopBar + bestLoopLen);
        const ev = bestEval || evaluateLoopCandidate(bars, stats, bestLoopBar, sliceEndBar - bestLoopBar);
        // In Pure Loops mode, skip sections that have NO clean loop at all (e.g., pure buildup / silent outro!)
        if (!ev.isLoopable && rawSlices.length > 0) continue;
        const profile = meanLoopProfile(bars, bestLoopBar, sliceEndBar);
        rawSlices.push({
          startBar: bestLoopBar,
          loopBar: bestLoopBar,
          endBar: sliceEndBar,
          quality: ev.score,
          loopEnabled: ev.isLoopable,
          loopReason: ev.reason,
          isRising: ev.isRising,
          profile,
          isLast: sIdx === boundaries.length - 1,
        });
      }
    }

    // 4B. Full-Slice Lead-In Folding (Contiguous 100% modes):
    // In Octatrack, an S -> E (1-SHOT) slice stops dead at End instead of advancing to the next slice,
    // whereas S -> L -> E plays any non-perfect Intro / Buildup / Transition ONCE (S -> L) and then
    // seamlessly enters and traps in a PERFECT L -> E loop!
    // Therefore:
    //   - Fold every non-final unloopable section forward into the next loopable slice's S -> L Lead-In!
    //   - Collapse any consecutive trailing unloopable fade-out bars at the very end of the WAV into
    //     ONE single clean final OUTRO (1-SHOT S -> E) so 100% of the track is covered with zero dead stops mid-track!
    let foldedSlices = rawSlices;
    if (isContiguous && distinctMode !== 'unique' && rawSlices.length > 1) {
      const merged = [];
      let pendingStartBar = null;

      for (let i = 0; i < rawSlices.length; i++) {
        const cur = rawSlices[i];
        const hasLoopableAhead = rawSlices.slice(i + 1).some((x) => x.loopEnabled);

        if (!cur.loopEnabled && hasLoopableAhead) {
          // Carry this unloopable Intro / Buildup / Sweep forward into the next loopable slice's S -> L Lead-In!
          if (pendingStartBar === null) pendingStartBar = cur.startBar;
          continue;
        }

        if (cur.loopEnabled) {
          const startBar = pendingStartBar !== null ? pendingStartBar : cur.startBar;
          pendingStartBar = null;
          merged.push({
            ...cur,
            startBar,
          });
        } else {
          // Trailing unloopable tail at the very end of the track (fade-out / silence OUTRO):
          // Merge all remaining trailing unloopable bars into ONE clean final 1-SHOT OUTRO!
          const outroStart = pendingStartBar !== null ? pendingStartBar : cur.startBar;
          pendingStartBar = null;
          const outroEnd = rawSlices[rawSlices.length - 1].endBar;
          merged.push({
            ...cur,
            startBar: outroStart,
            loopBar: outroStart,
            endBar: outroEnd,
            loopEnabled: false,
            isLast: true,
          });
          break;
        }
      }

      if (merged.length > 0) {
        merged[merged.length - 1].isLast = true;
        foldedSlices = merged;
      }
    }

    // Apply Deduplication for 'unique' (global) or non-contiguous 'adjacent'
    const kept = [];
    for (let i = 0; i < foldedSlices.length; i++) {
      const cand = foldedSlices[i];
      if (kept.length === 0 || distinctMode === 'off' || (isContiguous && distinctMode === 'adjacent')) {
        kept.push(cand);
        continue;
      }

      let isDuplicate = false;
      if (distinctMode === 'adjacent') {
        const prev = kept[kept.length - 1];
        if (loopProfileSimilarity(prev.profile, cand.profile) > maxAllowedSim) {
          isDuplicate = true;
          if (cand.quality > prev.quality + 6) kept[kept.length - 1] = cand;
        }
      } else if (distinctMode === 'unique') {
        for (let j = 0; j < kept.length; j++) {
          if (loopProfileSimilarity(kept[j].profile, cand.profile) > maxAllowedSim) {
            isDuplicate = true;
            break;
          }
        }
      }

      if (!isDuplicate) kept.push(cand);
    }

    // 5. Materialize exact sample-frame slices!
    // In Contiguous mode, guarantee sample-exact continuity: Slice[i].end === Slice[i+1].start,
    // Slice[0].start === bar 0 (or 0), and Slice[last].end === totalFrames (100% coverage!).
    const slices = [];

    if (isContiguous && distinctMode !== 'unique') {
      // Pre-compute exact zero-crossing boundary frames shared between adjacent slices
      const boundaryFrames = [];
      for (let i = 0; i < kept.length; i++) {
        const rawStart = i === 0 ? 0 : Math.max(0, Math.min(totalFrames - 2, bars[kept[i].startBar].startFrame));
        boundaryFrames.push(i === 0 ? 0 : (snapZero ? snapZeroCrossing(mono, rawStart, 180) : rawStart));
      }
      // Final slice ends cleanly at the end of the track (or last bar if near end)
      const lastEndBarFrame = kept.length ? bars[kept[kept.length - 1].endBar - 1].endFrame : totalFrames;
      const finalEndFrame = Math.abs(totalFrames - lastEndBarFrame) < grid.barFrames * 0.5
        ? totalFrames
        : Math.min(totalFrames, lastEndBarFrame);
      boundaryFrames.push(finalEndFrame);

      for (let i = 0; i < kept.length; i++) {
        const k = kept[i];
        const startFrame = boundaryFrames[i];
        const endFrame = Math.max(startFrame + 64, boundaryFrames[i + 1]);
        const loopBarsCount = Math.max(1, k.endBar - k.loopBar);
        const exactLoopFrames = Math.round(loopBarsCount * grid.barFrames);

        let loopFrame;
        if (k.startBar === k.loopBar) {
          loopFrame = startFrame;
        } else {
          // Anchor loopFrame backwards from endFrame by exactLoopFrames so loop period is beat-tight!
          const targetLoop = Math.max(startFrame, endFrame - exactLoopFrames);
          loopFrame = snapZero ? snapZeroCrossing(mono, targetLoop, 64) : targetLoop;
          if (loopFrame < startFrame) loopFrame = startFrame;
          if (loopFrame >= endFrame - 64) loopFrame = startFrame;
        }

        const label = classifySliceLabel(bars, stats, k.startBar, k.loopBar, k.endBar, i, kept.length, k);
        slices.push({
          id: uid(),
          label,
          start: startFrame,
          loop: k.loopEnabled !== false ? loopFrame : startFrame,
          end: endFrame,
          loopEnabled: k.loopEnabled !== false,
          loopReason: k.loopReason || 'clean',
          quality: k.quality,
          startBar: k.startBar,
          loopBar: k.loopEnabled !== false ? k.loopBar : k.startBar,
          endBar: k.endBar,
        });
      }
    } else {
      for (let i = 0; i < kept.length; i++) {
        const k = kept[i];
        const rawStartFrame = Math.max(0, Math.min(totalFrames - 2, bars[k.startBar].startFrame));
        const rawLoopFrame = Math.max(rawStartFrame, Math.min(totalFrames - 2, bars[k.loopBar].startFrame));
        const exactLoopLengthFrames = Math.round((k.endBar - k.loopBar) * grid.barFrames);
        const rawEndFrame = Math.max(rawLoopFrame + 1, Math.min(totalFrames, rawLoopFrame + exactLoopLengthFrames));

        let startFrame = rawStartFrame;
        let loopFrame = rawLoopFrame;
        let endFrame = rawEndFrame;

        if (snapZero) {
          startFrame = snapZeroCrossing(mono, rawStartFrame, 220);
          loopFrame = k.startBar === k.loopBar ? startFrame : snapZeroCrossing(mono, rawLoopFrame, 220);
          const targetEnd = Math.min(totalFrames - 1, loopFrame + exactLoopLengthFrames);
          endFrame = snapZeroCrossing(mono, targetEnd, 64);
          if (endFrame <= loopFrame + 64) endFrame = Math.min(totalFrames, rawEndFrame);
        }

        const label = classifySliceLabel(bars, stats, k.startBar, k.loopBar, k.endBar, i, kept.length, k);
        slices.push({
          id: uid(),
          label,
          start: startFrame,
          loop: k.loopEnabled !== false ? loopFrame : startFrame,
          end: endFrame,
          loopEnabled: k.loopEnabled !== false,
          loopReason: k.loopReason || 'clean',
          quality: k.quality,
          startBar: k.startBar,
          loopBar: k.loopEnabled !== false ? k.loopBar : k.startBar,
          endBar: k.endBar,
        });
      }
    }

    return slices;
  }

  /**
   * Full track analysis entry point.
   */
  function analyzeTrack(mono, sampleRate, options) {
    const opts = options || {};
    const features = extractFeatures(mono, sampleRate, opts.waveformBins || 4096);

    const bpmRes = opts.manualBpm
      ? { bpm: opts.manualBpm, confidence: 1 }
      : estimateBpm(features, opts);

    const grid = alignBeatGrid(features, mono, bpmRes.bpm, sampleRate);
    if (opts.gridOffsetFrames != null) {
      grid.gridOffsetFrames = Math.max(0, Math.round(opts.gridOffsetFrames));
      grid.totalBars = Math.max(1, Math.floor((mono.length - grid.gridOffsetFrames) / grid.barFrames));
    }

    const barData = computeBarFeatures(features, grid);
    const slices = generateSlices(mono, features, grid, barData, opts);

    return {
      bpm: grid.bpm,
      bpmConfidence: bpmRes.confidence,
      grid,
      features,
      barData,
      slices,
    };
  }

  /**
   * Re-slice using existing extracted features (instantaneous when user changes BPM, grid offset, or strategy!).
   */
  function resliceTrack(mono, sampleRate, existingFeatures, options) {
    const opts = options || {};
    const bpm = opts.manualBpm || 130;
    const grid = alignBeatGrid(existingFeatures, mono, bpm, sampleRate);
    if (opts.gridOffsetFrames != null) {
      grid.gridOffsetFrames = Math.max(0, Math.round(opts.gridOffsetFrames));
      grid.totalBars = Math.max(1, Math.floor((mono.length - grid.gridOffsetFrames) / grid.barFrames));
    }
    const barData = computeBarFeatures(existingFeatures, grid);
    const slices = generateSlices(mono, existingFeatures, grid, barData, opts);
    return { grid, barData, slices };
  }

  /**
   * Synthesize a realistic 64-bar, 130 BPM stereo club techno track (44.1 kHz)
   * with distinct Intro, Kick Entry, Main Groove, Hats/Perc, Breakdown, Tension Build, Main Drop, and Outro.
   * Great for instant testing & verification without needing an external file!
   */
  function generateDemoTechnoTrack(bpm) {
    const SR = 44100;
    const tempo = bpm || 130;
    const totalBars = 64;
    const beatDur = 60 / tempo;
    const barDur = beatDur * 4;
    const stepDur = beatDur / 4; // 16th note
    const totalFrames = Math.round(totalBars * barDur * SR);

    const L = new Float32Array(totalFrames);
    const R = new Float32Array(totalFrames);

    // Deterministic pseudo-random noise generator for hi-hats & claps
    let seed = 0x12345678;
    const rand = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return (seed / 0xFFFFFFFF) * 2 - 1;
    };

    // Acid 16-step pattern in F minor (Hz)
    const acidNotes = [87.31, 87.31, 103.83, 87.31, 130.81, 87.31, 116.54, 87.31, 87.31, 103.83, 87.31, 155.56, 130.81, 116.54, 103.83, 87.31];
    const stabSteps = [0, 3, 6, 11]; // classic dub techno chord rhythm

    // Simple lowpass state for acid & dub synth
    let acidLp = 0;
    let padPhase1 = 0, padPhase2 = 0, padPhase3 = 0;
    let dubPhase1 = 0, dubPhase2 = 0, dubPhase3 = 0;
    let acidPhase = 0;

    // Delay buffer for dub chord (dotted 8th = 3 steps)
    const delayLen = Math.round(stepDur * 3 * SR);
    const delayL = new Float32Array(delayLen);
    const delayR = new Float32Array(delayLen);
    let delayPtr = 0;

    for (let i = 0; i < totalFrames; i++) {
      const t = i / SR;
      const barFloat = t / barDur;
      const bar = Math.floor(barFloat);
      const beatInBar = (barFloat - bar) * 4;
      const tInBeat = (beatInBar - Math.floor(beatInBar)) * beatDur;
      const stepFloat = (barFloat - bar) * 16;
      const step = Math.floor(stepFloat) % 16;
      const tInStep = (stepFloat - Math.floor(stepFloat)) * stepDur;

      // Section choreography:
      // 0..7   : Intro (dub pulse + atmospheric drone)
      // 8..15  : Kick Entry (4/4 punchy kick + sub rumble + dub)
      // 16..23 : Groove A (kick + crisp offbeat open hats + 16th closed hats)
      // 24..31 : Perc Peak (kick + hats + clap + dub chords)
      // 32..39 : Breakdown (no kick, lush minor pad + dub echoes)
      // 40..43 : Tension Build (rising snare roll + filter sweep into bar 44!)
      // 44..55 : Main Drop / Warehouse Peak (heavy kick + acid 303 + full hats + clap + rumble)
      // 56..63 : Outro (kick + dub pulse)

      const hasKick = (bar >= 8 && bar < 32) || (bar >= 44 && bar < 64);
      const hasOpenHat = (bar >= 16 && bar < 32) || (bar >= 44 && bar < 56);
      const hasClosedHat = (bar >= 16 && bar < 32) || (bar >= 44 && bar < 60);
      const hasClap = (bar >= 24 && bar < 32) || (bar >= 44 && bar < 56);
      const hasDub = (bar < 32) || (bar >= 32 && bar < 40) || (bar >= 56);
      const hasPad = (bar >= 32 && bar < 44);
      const isBuild = (bar >= 40 && bar < 44);
      const hasAcid = (bar >= 44 && bar < 56);

      let sL = 0;
      let sR = 0;

      // 1. 909-style Punchy Techno Kick + Sub Rumble
      if (hasKick) {
        // Exponential pitch envelope 175 Hz -> 46 Hz
        const freq = 46 + 130 * Math.exp(-tInBeat * 42);
        const kickPhase = 2 * Math.PI * (46 * tInBeat + (130 / 42) * (1 - Math.exp(-tInBeat * 42)));
        const ampEnv = Math.exp(-tInBeat * 9.5) * Math.min(1, tInBeat * 600);
        const click = Math.exp(-tInBeat * 220) * 0.35;
        let kick = Math.tanh((Math.sin(kickPhase) + click) * 1.65) * ampEnv * 0.62;

        // Subtle offbeat Berghain sub-rumble
        const rumbleEnv = Math.sin(Math.PI * Math.min(1, tInBeat / beatDur));
        const rumble = Math.sin(2 * Math.PI * 52 * t + Math.sin(2 * Math.PI * 26 * t) * 0.5) * rumbleEnv * 0.14;
        kick += rumble;
        sL += kick;
        sR += kick;
      }

      // 2. Crisp 909 Open & Closed Hi-Hats
      if (hasOpenHat && (step === 2 || step === 6 || step === 10 || step === 14)) {
        const env = Math.exp(-tInStep * 18) * Math.min(1, tInStep * 800);
        const n = (rand() - rand() * 0.5) * env * 0.17;
        sL += n * 0.92;
        sR += n * 1.08;
      }
      if (hasClosedHat) {
        const accent = step % 2 === 0 ? 0.085 : 0.048;
        const env = Math.exp(-tInStep * 55);
        const n = rand() * env * accent;
        sL += n * 1.05;
        sR += n * 0.95;
      }

      // 3. Industrial Clap on beats 2 & 4 (steps 4 & 12)
      if (hasClap && (step === 4 || step === 12)) {
        const env = Math.exp(-tInStep * 22) * (1 + 0.5 * Math.exp(-Math.abs(tInStep - 0.012) * 300));
        const cl = rand() * env * 0.16;
        sL += cl * 0.96;
        sR += cl * 1.04;
      }

      // 4. Hypnotic Dub Techno Minor Chord Stab + Stereo Tape Delay
      let dubDry = 0;
      if (hasDub && stabSteps.includes(step) && (bar % 2 === 0 || step === 0)) {
        const env = Math.exp(-tInStep * 14) * Math.min(1, tInStep * 250);
        dubPhase1 += (2 * Math.PI * 174.61) / SR; // F3
        dubPhase2 += (2 * Math.PI * 207.65) / SR; // Ab3
        dubPhase3 += (2 * Math.PI * 261.63) / SR; // C4
        const chord = (Math.sin(dubPhase1) + 0.8 * Math.sin(dubPhase2) + 0.7 * Math.sin(dubPhase3)) * 0.13;
        dubDry = Math.tanh(chord * 1.8) * env;
      }
      const dOutL = delayL[delayPtr];
      const dOutR = delayR[delayPtr];
      delayL[delayPtr] = dubDry + dOutR * 0.48;
      delayR[delayPtr] = dubDry * 0.8 + dOutL * 0.45;
      delayPtr = (delayPtr + 1) % delayLen;
      sL += dubDry + dOutL * 0.55;
      sR += dubDry + dOutR * 0.55;

      // 5. Breakdown Atmospheric Pad
      if (hasPad) {
        const padProg = Math.min(1, (barFloat - 32) / 2);
        const padFade = bar >= 43 ? Math.max(0, 44 - barFloat) : 1;
        padPhase1 += (2 * Math.PI * 174.61) / SR;
        padPhase2 += (2 * Math.PI * 207.9) / SR;
        padPhase3 += (2 * Math.PI * 311.13) / SR;
        const lfo = 0.65 + 0.35 * Math.sin(2 * Math.PI * 0.25 * t);
        const pad = (Math.sin(padPhase1) + Math.sin(padPhase2) + 0.7 * Math.sin(padPhase3)) * 0.11 * lfo * padProg * padFade;
        sL += pad * 1.1;
        sR += pad * 0.9;
      }

      // 6. Tension Build (bars 40..43): accelerating snare roll + rising noise sweep
      if (isBuild) {
        const buildProg = (barFloat - 40) / 4; // 0 -> 1
        const subDiv = buildProg < 0.5 ? 2 : buildProg < 0.8 ? 4 : 8;
        const rollT = (tInBeat * subDiv) % beatDur;
        const rollEnv = Math.exp(-rollT * 36) * (0.06 + 0.22 * buildProg);
        const riser = rand() * (0.02 + 0.14 * buildProg * buildProg);
        sL += rand() * rollEnv + riser;
        sR += rand() * rollEnv + riser;
      }

      // 7. Acid 303-Style 16th Sequence on Main Drop (bars 44..55)
      if (hasAcid) {
        const noteHz = acidNotes[step] * 2;
        acidPhase = (acidPhase + noteHz / SR) % 1;
        const saw = acidPhase * 2 - 1;
        const filtEnv = 0.08 + 0.42 * Math.exp(-tInStep * 18) * (0.7 + 0.3 * Math.sin(barFloat * 0.5));
        acidLp += filtEnv * (saw - acidLp);
        const acEnv = Math.exp(-tInStep * 12) * Math.min(1, tInStep * 500);
        const acid = Math.tanh(acidLp * 2.6) * acEnv * 0.22;
        sL += acid * 0.92;
        sR += acid * 1.08;
      }

      // Soft club bus limiter
      L[i] = Math.tanh(sL * 0.95);
      R[i] = Math.tanh(sR * 0.95);
    }

    const blob = OctaSlice.wav.encodePcmWav([L, R], SR, 16);
    const filename = `Berlin_Warehouse_${tempo}BPM_Demo.wav`;
    const file = new File([blob], filename, { type: 'audio/wav' });
    return { file, sampleRate: SR, channels: 2, totalFrames, channelData: [L, R], bpm: tempo };
  }

  function uid() {
    return 'sl_' + Math.random().toString(36).slice(2, 9);
  }

  OctaSlice.dsp = {
    HOP_SIZE,
    extractFeatures,
    estimateBpm,
    alignBeatGrid,
    computeBarFeatures,
    scoreLoopCandidate,
    snapZeroCrossing,
    generateSlices,
    analyzeTrack,
    resliceTrack,
    generateDemoTechnoTrack,
  };
})(typeof window !== 'undefined' ? window : globalThis);
