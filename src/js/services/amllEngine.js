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
        Math.abs(this.targetPosition - this.currentPosition) < 0.05 &&
        Math.abs(this.getV(this.currentTime)) < 0.5 &&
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
      if (Math.abs(this.targetPosition - this.currentPosition) < 0.01 && Math.abs(curV) < 0.5) {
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
        if (Math.abs(this.targetPosition - target) < 0.01 && Math.abs(this.currentPosition - target) < 0.01) {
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
    if (CJK_RE.test(trimmed)) return durMs >= 1000;
    const len = Array.from(trimmed.replace(/[^a-zA-Z0-9áéíóúñüÁÉÍÓÚÑÜ']/g, '')).length;
    if (durMs >= 1000 && len >= 2 && len <= 7) return true;
    if (isLastWord && durMs >= 900 && len >= 2 && len <= 9) return true;
    return false;
  }

  function calculateEmphasizeParams(durMs, charCount, isLastWord) {
    let du = Math.max(1000, durMs);
    let amount = du / 2000;
    amount = amount > 1 ? Math.sqrt(amount) : Math.pow(amount, 3);

    let blur = du / 3000;
    blur = blur > 1 ? Math.sqrt(blur) : Math.pow(blur, 3);

    amount *= 0.6;
    blur *= 0.5;

    if (isLastWord) {
      amount *= 1.6;
      blur *= 1.5;
      du *= 1.2;
    }

    amount = Math.min(1.2, amount);
    blur = Math.min(0.8, blur);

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
      const up = isBG ? 0.10 : 0.05;
      const sinAmp = isBG ? 0.10 : 0.05;

      for (let i = 0; i < totalChars; i++) {
        const chEl = charEls[i];
        const charDelay = (params.du / 2.5 / params.anchorCharCount) * i;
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
          const scale = 1 + transX * 0.1 * params.amount;
          // AMLL horizontal push outward from word center + vertical lift
          const offsetX = -transX * 0.03 * params.amount * (totalChars / 2 - i);
          const offsetY = -transX * 0.025 * params.amount;

          glowFrames.push({
            offset: x,
            transform: `translate3d(${offsetX.toFixed(4)}em, ${offsetY.toFixed(4)}em, 0) scale(${scale.toFixed(4)})`,
            textShadow: `0 0 ${Math.min(0.3, params.blur * 0.3).toFixed(3)}em rgba(255, 255, 255, ${glowLevel.toFixed(3)})`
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

  global.AMLLEngine = {
    AMLLSpring,
    getPosYSpringPolicy,
    empEasing,
    shouldEmphasizeWord,
    calculateEmphasizeParams,
    createWordAnimations,
    generateFadeMask
  };
})(typeof window !== 'undefined' ? window : globalThis);
