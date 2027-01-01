/* ==========================================================================
   AMLL (Apple Music-Like Lyrics) Exact Physics & Animation Engine
   Ported from amll-dev/applemusic-like-lyrics (Spring, Float, Emphasize,
   Continuous Gradient Mask) while preserving custom LyricFx sparkles.
   ========================================================================== */
'use strict';

(function (global) {
  // ------------------------------------------------------------------------
  // 1. EXACT CLOSED-FORM SPRING SOLVER (AMLL utils/spring.ts + base/spring.ts)
  // ------------------------------------------------------------------------
  function solveSpring(from, velocity, to, delay, params) {
    const soft = Boolean(params && params.soft);
    const stiffness = (params && typeof params.stiffness === 'number') ? params.stiffness : 100;
    const damping = (params && typeof params.damping === 'number') ? params.damping : 10;
    const mass = (params && typeof params.mass === 'number' && params.mass > 0) ? params.mass : 1;

    const delta = to - from;
    if (soft || 1.0 <= damping / (2.0 * Math.sqrt(stiffness * mass))) {
      const angularFreq = -Math.sqrt(stiffness / mass);
      const leftover = -angularFreq * delta - velocity;
      return (t) => {
        const dt = t - delay;
        if (dt <= 0) return from;
        return to - (delta + dt * leftover) * Math.exp(dt * angularFreq);
      };
    }

    const dampingFreq = Math.sqrt(4.0 * mass * stiffness - damping * damping);
    const leftover = (damping * delta - 2.0 * mass * velocity) / dampingFreq;
    const dfm = (0.5 * dampingFreq) / mass;
    const dm = -(0.5 * damping) / mass;
    return (t) => {
      const dt = t - delay;
      if (dt <= 0) return from;
      return to - (Math.cos(dt * dfm) * delta + Math.sin(dt * dfm) * leftover) * Math.exp(dt * dm);
    };
  }

  function makeDerivative(fn) {
    const h = 0.001;
    return (t) => (fn(t + h) - fn(t)) / h;
  }

  class AMLLSpring {
    constructor(initialPos = 0, params = {}) {
      this.currentPosition = initialPos;
      this.targetPosition = initialPos;
      this.currentTime = 0;
      this.epsilon = (params && typeof params.epsilon === 'number') ? params.epsilon : 0.05;
      this.vEpsilon = (params && typeof params.vEpsilon === 'number') ? params.vEpsilon : 0.5;
      this.params = { mass: 1, stiffness: 170, damping: 28, soft: false, ...params };
      this.currentSolver = () => this.targetPosition;
      this.getV = () => 0;
      this.queueTarget = null;
      this.queueParams = null;
    }

    resetSolver() {
      const curV = this.getV(this.currentTime);
      this.currentTime = 0;
      this.currentSolver = solveSpring(
        this.currentPosition,
        curV,
        this.targetPosition,
        0,
        this.params
      );
      this.getV = makeDerivative(this.currentSolver);
    }

    arrived() {
      return (
        Math.abs(this.targetPosition - this.currentPosition) < this.epsilon &&
        Math.abs(this.getV(this.currentTime)) < this.vEpsilon &&
        !this.queueTarget &&
        !this.queueParams
      );
    }

    setPosition(pos) {
      this.targetPosition = pos;
      this.currentPosition = pos;
      this.currentTime = 0;
      this.currentSolver = () => this.targetPosition;
      this.getV = () => 0;
      this.queueTarget = null;
      this.queueParams = null;
    }

    shiftPosition(deltaPos) {
      // Shift coordinate frame (current + target + queued target) while preserving live velocity
      const curV = this.getV(this.currentTime);
      this.currentPosition += deltaPos;
      this.targetPosition += deltaPos;
      if (this.queueTarget) {
        this.queueTarget.position += deltaPos;
      }
      this.currentTime = 0;
      if (Math.abs(this.targetPosition - this.currentPosition) < this.epsilon * 0.2 && Math.abs(curV) < this.vEpsilon) {
        this.currentSolver = () => this.targetPosition;
        this.getV = () => 0;
      } else {
        this.currentSolver = solveSpring(
          this.currentPosition,
          curV,
          this.targetPosition,
          0,
          this.params
        );
        this.getV = makeDerivative(this.currentSolver);
      }
    }

    updateParams(nextParams, delayMs = 0) {
      const delaySec = Math.max(0, delayMs) / 1000;
      if (delaySec > 0) {
        this.queueParams = { ...(this.queueParams || {}), ...nextParams, time: delaySec };
      } else {
        this.queueParams = null;
        this.params = { ...this.params, ...nextParams };
        this.resetSolver();
      }
    }

    setTargetPosition(target, delayMs = 0) {
      const delaySec = Math.max(0, delayMs) / 1000;
      if (delaySec > 0) {
        this.queueTarget = { position: target, time: delaySec };
      } else {
        this.queueTarget = null;
        if (Math.abs(this.targetPosition - target) < this.epsilon * 0.2 && Math.abs(this.currentPosition - target) < this.epsilon * 0.2) {
          return;
        }
        this.targetPosition = target;
        this.resetSolver();
      }
    }

    update(deltaMs) {
      const dt = Math.min(0.1, Math.max(0, deltaMs / 1000));
      if (dt <= 0) return this.currentPosition;

      if (this.queueParams) {
        this.queueParams.time -= dt;
        if (this.queueParams.time <= 0) {
          const qp = this.queueParams;
          this.queueParams = null;
          delete qp.time;
          this.params = { ...this.params, ...qp };
          this.resetSolver();
        }
      }
      if (this.queueTarget) {
        this.queueTarget.time -= dt;
        if (this.queueTarget.time <= 0) {
          const pos = this.queueTarget.position;
          this.queueTarget = null;
          this.targetPosition = pos;
          this.resetSolver();
        }
      }

      this.currentTime += dt;
      this.currentPosition = this.currentSolver(this.currentTime);
      if (this.arrived()) {
        this.setPosition(this.targetPosition);
      }
      return this.currentPosition;
    }
  }

  // AMLL base/spring.ts exact dynamic stiffness/damping policy
  const SLOW_STIFFNESS = 90;
  const SLOW_DAMPING = 15;
  const MIN_INTERVAL = 100;
  const MAX_INTERVAL = 800;
  const MIN_STIFFNESS = 170;
  const MAX_STIFFNESS = 220;
  const DAMPING_MULTIPLIER = 2.2;
  const INTERVAL_EXPONENT = 0.2;

  function getPosYSpringPolicy(isSeeking, isInterludeActive, intervalMs) {
    if (isSeeking || isInterludeActive || intervalMs == null) {
      return { stiffness: SLOW_STIFFNESS, damping: SLOW_DAMPING, mass: 1 };
    }
    const clamped = Math.min(Math.max(intervalMs, MIN_INTERVAL), MAX_INTERVAL);
    let ratio = 1 - (clamped - MIN_INTERVAL) / (MAX_INTERVAL - MIN_INTERVAL);
    ratio = Math.pow(ratio, INTERVAL_EXPONENT);
    const stiffness = MIN_STIFFNESS + ratio * (MAX_STIFFNESS - MIN_STIFFNESS);
    const damping = Math.sqrt(stiffness) * DAMPING_MULTIPLIER;
    return { stiffness, damping, mass: 1 };
  }

  // ------------------------------------------------------------------------
  // 2. EXACT AMLL BEZIER & EMPHASIZE MATH (dom/animation/emphasize/index.ts)
  // ------------------------------------------------------------------------
  function createCubicBezier(x1, y1, x2, y2) {
    const cx = 3 * x1;
    const bx = 3 * (x2 - x1) - cx;
    const ax = 1 - cx - bx;
    const cy = 3 * y1;
    const by = 3 * (y2 - y1) - cy;
    const ay = 1 - cy - by;
    const sampleX = (t) => ((ax * t + bx) * t + cx) * t;
    const sampleY = (t) => ((ay * t + by) * t + cy) * t;
    const sampleDX = (t) => (3 * ax * t + 2 * bx) * t + cx;
    return (x) => {
      if (x <= 0) return 0;
      if (x >= 1) return 1;
      let t = x;
      for (let i = 0; i < 6; i++) {
        const dx = sampleDX(t);
        if (Math.abs(dx) < 1e-6) break;
        t -= (sampleX(t) - x) / dx;
      }
      return sampleY(Math.max(0, Math.min(1, t)));
    };
  }

  const bezIn = createCubicBezier(0.2, 0.4, 0.58, 1.0);
  const bezOut = createCubicBezier(0.3, 0.0, 0.58, 1.0);
  function empEasing(x) {
    const c = Math.max(0, Math.min(1, x));
    return c < 0.5 ? bezIn(c * 2) : 1 - bezOut((c - 0.5) * 2);
  }

  const CJK_RE = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

  function shouldEmphasizeWord(wordText, durMs, isLastWord, isBg) {
    if (isBg) return false;
    const trimmed = String(wordText || '').trim();
    if (!trimmed) return false;
    if (CJK_RE.test(trimmed)) return durMs >= 950;
    const len = Array.from(trimmed.replace(/[^a-zA-Z0-9áéíóúñüÁÉÍÓÚÑÜ']/g, '')).length;
    if (durMs >= 950 && len >= 2 && len <= 11) return true;
    if (isLastWord && durMs >= 820 && len >= 2 && len <= 12) return true;
    return false;
  }

  function calculateEmphasizeParams(durMs, charCount, isLastWord) {
    let du = Math.max(950, durMs);
    let amount = du / 1850;
    amount = amount > 1 ? Math.sqrt(amount) : Math.pow(amount, 1.85);

    let blur = du / 2600;
    blur = blur > 1 ? Math.sqrt(blur) : Math.pow(blur, 1.85);

    // Ensure 1.0s-1.4s held vocal words have a clearly perceptible Apple Music swell with a clean, subtle halo
    amount = Math.max(0.36, amount * 0.72);
    blur = Math.max(0.14, blur * 0.28);

    if (isLastWord) {
      amount *= 1.45;
      blur *= 1.25;
      du *= 1.18;
    }

    amount = Math.min(1.25, amount);
    blur = Math.min(0.34, blur);

    return {
      amount,
      blur,
      du,
      anchorCharCount: Math.max(1, charCount)
    };
  }

  // Exact AMLL WAAPI Float + Emphasize character animations (paused, driven by audio clock)
  function createWordAnimations(wordEl, charEls, durMs, isBG, isLastWord, isEmphasized) {
    const anims = [];
    if (!wordEl || typeof wordEl.animate !== 'function') return anims;

    if (isEmphasized && Array.isArray(charEls) && charEls.length > 0) {
      const params = calculateEmphasizeParams(durMs, charEls.length, isLastWord);
      const totalChars = charEls.length;
      const FRAMES = 24;
      const up = isBG ? 0.10 : 0.055;
      const sinAmp = isBG ? 0.10 : 0.06;

      for (let i = 0; i < totalChars; i++) {
        const chEl = charEls[i];
        const charDelay = (params.du / 2.6 / params.anchorCharCount) * i;
        const glowFrames = [{
          offset: 0,
          transform: 'translate3d(0, 0, 0) scale(1)',
          textShadow: '0 0 0 rgba(255, 255, 255, 0)'
        }];
        const floatFrames = [{
          offset: 0,
          transform: 'translate3d(0, 0, 0)'
        }];

        for (let j = 0; j < FRAMES; j++) {
          const x = (j + 1) / FRAMES;
          const transX = empEasing(x);
          const glowLevel = transX * params.blur;
          const scale = 1 + transX * 0.135 * params.amount;
          // AMLL horizontal push outward from word center + vertical wave lift
          const offsetX = -transX * 0.036 * params.amount * (totalChars / 2 - i);
          const offsetY = -transX * 0.038 * params.amount;
          const glowRadius = Math.min(0.22, 0.08 + params.blur * 0.36);

          glowFrames.push({
            offset: x,
            transform: `translate3d(${offsetX.toFixed(4)}em, ${offsetY.toFixed(4)}em, 0) scale(${scale.toFixed(4)})`,
            textShadow: `0 0 ${glowRadius.toFixed(3)}em rgba(255, 255, 255, ${glowLevel.toFixed(3)})`
          });

          const floatY = -(Math.sin(x * Math.PI) * sinAmp + x * up);
          floatFrames.push({
            offset: x,
            transform: `translate3d(0, ${floatY.toFixed(4)}em, 0)`
          });
        }

        try {
          const glowAnim = chEl.animate(glowFrames, {
            duration: params.du,
            delay: charDelay,
            fill: 'both',
            composite: 'replace'
          });
          glowAnim.pause();
          anims.push(glowAnim);

          const floatAnim = chEl.animate(floatFrames, {
            duration: params.du * 1.4,
            delay: charDelay,
            fill: 'both',
            composite: 'add'
          });
          floatAnim.pause();
          anims.push(floatAnim);
        } catch (_) { }
      }
      return anims;
    }

    // Standard AMLL Float Animation (dom/animation/float/index.ts):
    // Smooth 0 -> -0.05em (-0.10em for BG) ease-out over max(1000ms, wordDur)
    const up = isBG ? 0.10 : 0.05;
    const duration = Math.max(1000, durMs);
    try {
      const floatAnim = wordEl.animate(
        [
          { transform: 'translate3d(0, 0, 0)' },
          { transform: `translate3d(0, ${-up}em, 0)` }
        ],
        {
          duration,
          delay: 0,
          easing: 'ease-out',
          fill: 'both'
        }
      );
      floatAnim.pause();
      anims.push(floatAnim);
    } catch (_) { }

    return anims;
  }

  // ------------------------------------------------------------------------
  // 3. EXACT AMLL CONTINUOUS GRADIENT MASK (dom/animation/mask/utils.ts)
  // ------------------------------------------------------------------------
  function generateFadeMask(fadeWidthPx, wordBoxWidthPx) {
    const safeBox = Math.max(8, wordBoxWidthPx);
    const widthRatio = Math.max(0.18, fadeWidthPx / safeBox);
    const totalAspect = 2 + widthRatio;
    const halfFadePercent = (widthRatio / totalAspect) * 50;
    const leftPct = (50 - halfFadePercent).toFixed(2);
    const rightPct = (50 + halfFadePercent).toFixed(2);
    return {
      maskImage: `linear-gradient(to right, rgba(0,0,0,1) ${leftPct}%, rgba(0,0,0,0.34) ${rightPct}%)`,
      maskSize: `${(totalAspect * 100).toFixed(2)}% 100%`,
      minOffsetPx: -(safeBox + fadeWidthPx)
    };
  }

  // ------------------------------------------------------------------------
  // 4. AMLL PER-LINE SCALE SPRING POLICY (dom/lyric-line.ts)
  // ------------------------------------------------------------------------
  function getScaleSpringParams(isActive) {
    return isActive
      ? { mass: 1, stiffness: 175, damping: 27, soft: true }
      : { mass: 1, stiffness: 145, damping: 25, soft: true };
  }

  // ------------------------------------------------------------------------
  // 5. AMLL 3-DOT BREATHING INTERLUDE SOLVER (base/interlude-dots.ts)
  //    - ENTER_HOLD_MS = 500ms delay before fading in
  //    - Continuous sinusoidal breathing on container
  //    - Smooth progressive dot illumination across 3 dots (DOT3_TRAILING_MS = 750ms)
  //    - 2-phase shrink-and-pop exit (EXIT_PHASE1_MS = 750ms + EXIT_PHASE2_MS = 250ms)
  // ------------------------------------------------------------------------
  const INTERLUDE_ENTER_HOLD_MS = 500;
  const INTERLUDE_ENTER_FADE_MS = 380;
  const INTERLUDE_EXIT_PHASE1_MS = 750;
  const INTERLUDE_EXIT_PHASE2_MS = 250;
  const INTERLUDE_EXIT_TOTAL_MS = INTERLUDE_EXIT_PHASE1_MS + INTERLUDE_EXIT_PHASE2_MS;
  const INTERLUDE_DOT3_TRAILING_MS = 750;

  function clamp01(v) {
    return v < 0 ? 0 : (v > 1 ? 1 : v);
  }

  function easeOutCubic(t) {
    const u = 1 - clamp01(t);
    return 1 - u * u * u;
  }

  function easeInOutQuad(t) {
    const x = clamp01(t);
    return x < 0.5 ? 2 * x * x : 1 - Math.pow(-2 * x + 2, 2) / 2;
  }

  function computeInterludeState(lyricTimeMs, iStartMs, iEndMs, isPlaying) {
    const durMs = Math.max(1, iEndMs - iStartMs);
    const elapsedMs = lyricTimeMs - iStartMs;
    const remainingMs = iEndMs - lyricTimeMs;

    if (elapsedMs < 0 || remainingMs <= 0) {
      return {
        visible: false,
        containerOpacity: 0,
        containerScale: 0.85,
        containerY: 4,
        dotOpacities: [0.24, 0.24, 0.24],
        dotScales: [0.86, 0.86, 0.86],
        dotGlows: [0, 0, 0],
        readyPulse: false
      };
    }

    // For short breaks (< 3s), skip the 500ms hold so dots still appear gracefully
    const enterHold = durMs >= 3000 ? INTERLUDE_ENTER_HOLD_MS : Math.min(200, durMs * 0.12);
    if (elapsedMs < enterHold) {
      return {
        visible: true,
        containerOpacity: 0,
        containerScale: 0.86,
        containerY: 3,
        dotOpacities: [0.24, 0.24, 0.24],
        dotScales: [0.86, 0.86, 0.86],
        dotGlows: [0, 0, 0],
        readyPulse: false
      };
    }

    const activeElapsed = elapsedMs - enterHold;
    const enterProg = easeOutCubic(activeElapsed / INTERLUDE_ENTER_FADE_MS);

    // Sinusoidal container breathing (~2.35s period, damped when paused)
    const breathAmp = isPlaying ? 1 : 0.25;
    const breathWave = Math.sin((activeElapsed / 1000) * Math.PI * 0.85);
    let containerScale = 0.88 + enterProg * 0.12 + breathWave * 0.048 * breathAmp * enterProg;
    let containerY = (1 - enterProg) * 3 - breathWave * 1.4 * breathAmp * enterProg;
    let containerOpacity = enterProg;

    // 2-phase AMLL exit right before next lyric enters:
    // Phase 1 (1000ms -> 250ms): gentle inhale swell (1.0 -> 1.12)
    // Phase 2 (250ms -> 0ms): crisp shrink-and-pop collapse (1.12 -> 0.0)
    if (remainingMs <= INTERLUDE_EXIT_TOTAL_MS && durMs >= 2000) {
      if (remainingMs > INTERLUDE_EXIT_PHASE2_MS) {
        const p1 = 1 - (remainingMs - INTERLUDE_EXIT_PHASE2_MS) / INTERLUDE_EXIT_PHASE1_MS;
        const swell = easeInOutQuad(p1);
        containerScale = 1.0 + swell * 0.12;
        containerY = -swell * 1.5;
        containerOpacity = 1;
      } else {
        const p2 = 1 - remainingMs / INTERLUDE_EXIT_PHASE2_MS;
        const collapse = easeInOutQuad(p2);
        containerScale = 1.12 * (1 - collapse * 0.92);
        containerY = -1.5 + collapse * 5;
        containerOpacity = Math.max(0, 1 - collapse * 1.15);
      }
    }

    // Progressive illumination across the 3 dots over the active span (leaving trailing window for dot 3)
    const usableSpan = Math.max(400, durMs - enterHold - Math.min(INTERLUDE_DOT3_TRAILING_MS, durMs * 0.25));
    const overallProg = clamp01(activeElapsed / usableSpan);
    const dotOpacities = [0.24, 0.24, 0.24];
    const dotScales = [0.86, 0.86, 0.86];
    const dotGlows = [0, 0, 0];

    for (let d = 0; d < 3; d++) {
      const segStart = d / 3;
      const segEnd = (d + 1) / 3;
      const localP = clamp01((overallProg - segStart) / (segEnd - segStart));
      const eased = easeOutCubic(localP);
      dotOpacities[d] = 0.24 + eased * 0.74;
      dotScales[d] = 0.86 + eased * 0.24;
      dotGlows[d] = eased;
    }

    const readyPulse = dotGlows[2] >= 0.95 && remainingMs <= 2600 && remainingMs > INTERLUDE_EXIT_PHASE2_MS;

    return {
      visible: true,
      containerOpacity,
      containerScale,
      containerY,
      dotOpacities,
      dotScales,
      dotGlows,
      readyPulse
    };
  }

  global.AMLLEngine = {
    AMLLSpring,
    getPosYSpringPolicy,
    getScaleSpringParams,
    empEasing,
    shouldEmphasizeWord,
    calculateEmphasizeParams,
    createWordAnimations,
    generateFadeMask,
    computeInterludeState
  };
})(typeof window !== 'undefined' ? window : globalThis);
