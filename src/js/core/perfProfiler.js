/* ==========================================================================
   CORE: Real-Time Performance Profiler & A/B Bottleneck Evaluator
   - Zero overhead when Developer Mode is off or panel is closed.
   - Measures real Frame Time, FPS, 1% Low (min FPS), JS Tick ms vs GPU/Paint ms,
     jank frames (>24ms / >33ms), heap memory, and active backdrop/SVG layers.
   - Provides 1-click automated A/B layer isolation benchmark to pinpoint
     EXACTLY where FPS are being lost on PC, Mobile, or Echo Show 8,
     plus 1-click report copy and live manual A/B toggles.
   ========================================================================== */
'use strict';

const PerfProfiler = (() => {
  const MAX_SAMPLES = 90;
  const frameSamples = [];
  const jsSamples = [];
  let longFrames24 = 0;
  let longFrames33 = 0;
  let totalFrames = 0;
  let lastRenderAt = 0;
  let cachedLiveResources = null;
  let lastResourceInspectAt = 0;
  let activeTab = 'logs'; // 'logs' | 'perf'
  let benchmarkRunning = false;
  let lastReport = null;

  // Auto-watchdog for SVG backdrop refraction (protects against Chromium software fallback)
  let lowFpsStreakMs = 0;
  let watchdogTriggered = false;

  const AB_CLASSES = [
    'perf-ab-no-svg',
    'perf-ab-no-blur',
    'perf-ab-no-rims',
    'perf-ab-no-lyric-mask',
    'perf-ab-no-lyric-blur',
    'perf-ab-no-container-mask',
    'perf-ab-no-mesh-spin',
    'perf-ab-no-shadows'
  ];

  function recordFrame(rawFrameMs, jsMs) {
    if (!Number.isFinite(rawFrameMs) || rawFrameMs <= 0 || rawFrameMs > 2000) return;

    // 1. Lightweight auto-watchdog when SVG refraction is active in auto mode
    if (
      !watchdogTriggered &&
      !benchmarkRunning &&
      typeof document !== 'undefined' &&
      document.body &&
      document.body.classList.contains('lg-refraction-on') &&
      typeof LiquidGlass !== 'undefined' &&
      typeof LiquidGlass.isAutoMode === 'function' &&
      LiquidGlass.isAutoMode()
    ) {
      // Ignore hidden tabs
      if (!document.hidden) {
        if (rawFrameMs > 28) { // < ~35 FPS sustained
          lowFpsStreakMs += rawFrameMs;
          if (lowFpsStreakMs >= 2400) {
            watchdogTriggered = true;
            lowFpsStreakMs = 0;
            LiquidGlass.autoDowngradeFromRefraction(Math.round(1000 / rawFrameMs));
          }
        } else {
          lowFpsStreakMs = Math.max(0, lowFpsStreakMs - rawFrameMs * 0.5);
        }
      }
    }

    // 2. Skip telemetry bookkeeping unless Dev Mode is enabled or benchmark is active
    const devOn = typeof state !== 'undefined' && state.devModeEnabled;
    if (!devOn && !benchmarkRunning) return;

    totalFrames++;
    if (rawFrameMs > 24) longFrames24++;
    if (rawFrameMs > 33.4) longFrames33++;

    frameSamples.push(rawFrameMs);
    jsSamples.push(Math.max(0, jsMs || 0));
    if (frameSamples.length > MAX_SAMPLES) {
      frameSamples.shift();
      jsSamples.shift();
    }

    // Refresh UI at ~2.5 Hz ONLY while the Perf tab is actually visible
    const now = performance.now();
    if (activeTab === 'perf' && isPanelOpen() && (now - lastRenderAt >= 400)) {
      lastRenderAt = now;
      renderLiveMetrics();
    }
  }

  function isPanelOpen() {
    const panel = document.getElementById('debugLogPanel');
    return Boolean(panel && panel.classList.contains('open'));
  }

  function computeStats(framesArr, jsArr) {
    const n = framesArr.length;
    if (n === 0) {
      return { fps: 0, minFps: 0, avgFrameMs: 0, p95Ms: 0, avgJsMs: 0, avgGpuMs: 0, budgetPct: 0 };
    }
    let sumF = 0;
    let sumJ = 0;
    let maxF = 0;
    for (let i = 0; i < n; i++) {
      sumF += framesArr[i];
      sumJ += (jsArr[i] || 0);
      if (framesArr[i] > maxF) maxF = framesArr[i];
    }
    const sorted = framesArr.slice().sort((a, b) => a - b);
    const p95Ms = sorted[Math.min(n - 1, Math.floor(n * 0.95))];
    const avgFrameMs = sumF / n;
    const avgJsMs = sumJ / n;
    const avgGpuMs = Math.max(0, avgFrameMs - avgJsMs);
    const fps = avgFrameMs > 0 ? Math.round(1000 / avgFrameMs) : 0;
    const minFps = p95Ms > 0 ? Math.min(fps, Math.max(1, Math.round(1000 / p95Ms))) : fps;
    const budgetPct = Math.round((avgFrameMs / 16.67) * 100);
    return { fps, minFps, avgFrameMs, p95Ms, avgJsMs, avgGpuMs, budgetPct };
  }

  function isEffectivelyVisible(el) {
    let cur = el;
    while (cur && cur.nodeType === 1) {
      const cs = getComputedStyle(cur);
      if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity) <= 0.01) {
        return false;
      }
      cur = cur.parentElement;
    }
    return true;
  }

  function describeEl(el) {
    if (el.id) return `#${el.id}`;
    const cls = (typeof el.className === 'string' ? el.className : '').trim().split(/\s+/).filter(Boolean).slice(0, 2).join('.');
    return cls ? `.${cls}` : el.tagName.toLowerCase();
  }

  function inspectVisibleResources() {
    let backdropCount = 0;
    let svgRefractCount = 0;
    let maskedRimCount = 0;
    const activeBackdropNames = [];
    const domNodes = document.getElementsByTagName('*').length;

    const candidates = document.querySelectorAll(
      '.bottom-dock, .mini-player-v1, .mobile-detail-fab, .profile-btn, .album-back-btn, ' +
      '.artist-nav-btn, .lib-icon-btn, .lib-sort-pill, .segmented-control, .search-bar-wrap, ' +
      '.np-dock-controls, .np-circle-btn, .spotify-toast, .album-timeline-pill, ' +
      '.devices-backdrop, .spotify-modal-backdrop, .editorial-sheet-backdrop, ' +
      '.devices-flyout-card, .spotify-modal-card, .landing-card-glass, ' +
      '.search-sticky-header.is-stuck, .library-sticky-header.is-stuck, .artist-latest-card'
    );

    candidates.forEach((el) => {
      if (!el || !isEffectivelyVisible(el)) return;
      const cs = getComputedStyle(el);
      const bf = cs.backdropFilter || cs.webkitBackdropFilter || '';
      if (bf && bf !== 'none') {
        backdropCount++;
        const hasSvg = bf.indexOf('url(') !== -1;
        if (hasSvg) svgRefractCount++;
        activeBackdropNames.push(describeEl(el) + (hasSvg ? '[SVG]' : ''));
      }
      const before = getComputedStyle(el, '::before');
      if (before && before.content && before.content !== 'none' && (before.maskImage !== 'none' || before.webkitMaskImage !== 'none')) {
        maskedRimCount++;
      }
    });

    let heapMb = null;
    try {
      if (performance && performance.memory && performance.memory.usedJSHeapSize) {
        heapMb = (performance.memory.usedJSHeapSize / (1024 * 1024)).toFixed(1);
      }
    } catch (e) {}

    const activeScreen =
      (document.body.classList.contains('np-fully-open') || (document.getElementById('nowPlayingOverlay') && document.getElementById('nowPlayingOverlay').classList.contains('open')))
        ? `NowPlaying (${(typeof state !== 'undefined' && state.nowPlayingMode) || 'lyrics'})`
        : ((typeof state !== 'undefined' && state.activeScreen) || 'unknown');

    return {
      activeScreen,
      domNodes,
      backdropCount,
      svgRefractCount,
      maskedRimCount,
      activeBackdropNames,
      heapMb,
      viewport: `${window.innerWidth}x${window.innerHeight}`,
      dpr: Number((window.devicePixelRatio || 1).toFixed(2)),
      scale: Number((window._echoViewportScale || 1).toFixed(2)),
      lgMode: (typeof LiquidGlass !== 'undefined' && LiquidGlass.getMode) ? LiquidGlass.getMode() : 'unknown',
      refractionOn: document.body.classList.contains('lg-refraction-on')
    };
  }

  function fpsColor(fps) {
    if (fps >= 55) return '#4ade80';
    if (fps >= 40) return '#facc15';
    return '#fb7185';
  }

  function renderLiveMetrics() {
    const metricsEl = document.getElementById('perfLiveMetrics');
    if (!metricsEl) return;

    const st = computeStats(frameSamples, jsSamples);
    const nowTs = performance.now();
    if (!cachedLiveResources || (nowTs - lastResourceInspectAt >= 2000)) {
      cachedLiveResources = inspectVisibleResources();
      lastResourceInspectAt = nowTs;
    }
    const res = cachedLiveResources;
    const color = fpsColor(st.fps);
    const jsPct = st.avgFrameMs > 0 ? Math.min(100, Math.round((st.avgJsMs / st.avgFrameMs) * 100)) : 0;
    const gpuPct = Math.max(0, 100 - jsPct);
    const verdict = st.fps >= 55
      ? 'Fluido (60 FPS)'
      : (st.avgJsMs > st.avgGpuMs ? 'Cuello en JS/DOM' : 'Cuello en GPU/Compositor');

    metricsEl.innerHTML =
      `<div class="perf-grid">` +
        `<div class="perf-stat"><span class="perf-k">FPS / P95</span><strong style="color:${color}">${st.fps} <small>min ${st.minFps}</small></strong></div>` +
        `<div class="perf-stat"><span class="perf-k">Frame</span><strong>${st.avgFrameMs.toFixed(1)} ms <small>(${st.budgetPct}%)</small></strong></div>` +
        `<div class="perf-stat"><span class="perf-k">JS Tick</span><strong>${st.avgJsMs.toFixed(2)} ms <small>(${jsPct}%)</small></strong></div>` +
        `<div class="perf-stat"><span class="perf-k">GPU/Paint</span><strong>${st.avgGpuMs.toFixed(1)} ms <small>(${gpuPct}%)</small></strong></div>` +
      `</div>` +
      `<div class="perf-meta-line">` +
        `<span>Vista: <b>${res.activeScreen}</b></span> · ` +
        `<span>Glass: <b>${res.lgMode}${res.refractionOn ? ' (SVG)' : ''}</b></span> · ` +
        `<span>Estado: <b style="color:${color}">${verdict}</b></span>` +
      `</div>` +
      `<div class="perf-meta-line">` +
        `<span>DOM: <b>${res.domNodes}</b></span> · ` +
        `<span>Backdrop activos: <b>${res.backdropCount}</b> (SVG: <b>${res.svgRefractCount}</b>)</span> · ` +
        `<span>Jank &gt;24ms: <b>${longFrames24}</b></span>` +
        (res.heapMb ? ` · <span>Heap: <b>${res.heapMb} MB</b></span>` : '') +
        ` · <span>Scale: <b>${res.scale}x</b> @${res.dpr}dpr</span>` +
      `</div>` +
      (res.activeBackdropNames.length
        ? `<div class="perf-meta-line"><span>Capas blur activas: <b>${res.activeBackdropNames.join(', ')}</b></span></div>`
        : '');
  }

  function measureWindow(durationMs) {
    return new Promise((resolve) => {
      const f = [];
      const j = [];
      let prev = performance.now();
      const start = prev;
      // Discard first 360ms settle frames after style toggle
      const warmupEnd = start + 360;

      function step(now) {
        const dt = now - prev;
        prev = now;
        if (now >= warmupEnd && dt > 0 && dt < 1000) {
          f.push(dt);
          j.push(jsSamples.length ? jsSamples[jsSamples.length - 1] : 0);
        }
        if (now - start >= durationMs) {
          resolve(computeStats(f, j));
        } else {
          requestAnimationFrame(step);
        }
      }
      requestAnimationFrame(step);
    });
  }

  async function runBenchmark() {
    if (benchmarkRunning) return null;
    benchmarkRunning = true;

    const btn = document.getElementById('perfRunBenchBtn');
    const outEl = document.getElementById('perfBenchResults');
    if (btn) {
      btn.disabled = true;
      btn.textContent = '⏳ Midiendo…';
    }
    if (outEl) {
      outEl.innerHTML = '<div class="perf-bench-status">Ejecutando pruebas A/B aisladas en esta vista (~6s)… No cambies de pantalla.</div>';
    }

    // Save current AB classes to restore cleanly afterward
    const prevClasses = AB_CLASSES.filter((c) => document.body.classList.contains(c));
    AB_CLASSES.forEach((c) => document.body.classList.remove(c));

    const preResources = inspectVisibleResources();
    const isNowPlaying = preResources.activeScreen.indexOf('NowPlaying') === 0;
    const scenarios = [
      { id: 'baseline', label: 'Actual (Baseline)', cls: null },
      { id: 'no-svg', label: 'Sin SVG Refracción', cls: 'perf-ab-no-svg' },
      { id: 'no-blur', label: 'Sin Backdrop Blur', cls: 'perf-ab-no-blur' },
      { id: 'no-rims', label: 'Sin Bordes/Sombras Glass', cls: 'perf-ab-no-rims' }
    ];
    if (isNowPlaying) {
      scenarios.push(
        { id: 'no-lyric-blur', label: 'Sin Blur Letras (filter)', cls: 'perf-ab-no-lyric-blur' },
        { id: 'no-container-mask', label: 'Sin Mask Contenedor', cls: 'perf-ab-no-container-mask' },
        { id: 'no-mesh-spin', label: 'Sin Fondo Giratorio', cls: 'perf-ab-no-mesh-spin' },
        { id: 'no-lyric-mask', label: 'Sin Máscara Palabras', cls: 'perf-ab-no-lyric-mask' }
      );
    }

    const results = [];
    try {
      for (let i = 0; i < scenarios.length; i++) {
        const sc = scenarios[i];
        AB_CLASSES.forEach((c) => document.body.classList.remove(c));
        if (sc.cls) document.body.classList.add(sc.cls);
        if (outEl) {
          outEl.innerHTML = `<div class="perf-bench-status">Prueba ${i + 1}/${scenarios.length}: <b>${sc.label}</b>…</div>`;
        }
        const stats = await measureWindow(1150);
        results.push({ id: sc.id, label: sc.label, ...stats });
      }
    } finally {
      AB_CLASSES.forEach((c) => document.body.classList.remove(c));
      prevClasses.forEach((c) => document.body.classList.add(c));
      benchmarkRunning = false;
      if (btn) {
        btn.disabled = false;
        btn.textContent = '▶ Diagnosticar Cuellos';
      }
    }

    const base = results[0];
    const deltas = results.slice(1).map((r) => ({
      ...r,
      deltaFps: r.fps - base.fps,
      savedMs: Number((base.avgFrameMs - r.avgFrameMs).toFixed(2))
    }));
    const ranked = deltas.slice().sort((a, b) => b.savedMs - a.savedMs);
    const topCulprit = ranked[0];

    lastReport = {
      timestamp: new Date().toISOString(),
      environment: preResources,
      baseline: base,
      scenarios: deltas,
      topCulprit: topCulprit && topCulprit.savedMs > 1.2 ? topCulprit.label : 'Ningún cuello aislado dominante'
    };

    if (outEl) {
      const rowsHtml = results.map((r, idx) => {
        const dFps = idx === 0 ? '—' : `${r.fps - base.fps >= 0 ? '+' : ''}${r.fps - base.fps}`;
        const dMs = idx === 0 ? '—' : `${(r.avgFrameMs - base.avgFrameMs) <= 0 ? '' : '+'}${(r.avgFrameMs - base.avgFrameMs).toFixed(1)} ms`;
        const isBest = idx > 0 && topCulprit && r.id === topCulprit.id && topCulprit.savedMs > 1.2;
        return (
          `<tr class="${isBest ? 'perf-row-culprit' : ''}">` +
            `<td>${r.label}${isBest ? ' ★' : ''}</td>` +
            `<td style="color:${fpsColor(r.fps)}"><b>${r.fps}</b> <small>(${r.minFps})</small></td>` +
            `<td>${r.avgFrameMs.toFixed(1)} ms</td>` +
            `<td>${dFps}</td>` +
            `<td>${dMs}</td>` +
          `</tr>`
        );
      }).join('');

      const summaryMsg = (topCulprit && topCulprit.savedMs > 1.2)
        ? `Mayor impacto detectado: <b>${topCulprit.label}</b> (ahorra <b>${topCulprit.savedMs} ms/frame</b>, ${topCulprit.deltaFps >= 0 ? '+' : ''}${topCulprit.deltaFps} FPS).`
        : `Rendimiento estable (${base.fps} FPS). Ninguna capa aislada mostró un cuello superior a 1.2 ms/frame.`;

      outEl.innerHTML =
        `<div class="perf-bench-summary">${summaryMsg}</div>` +
        `<table class="perf-bench-table">` +
          `<thead><tr><th>Escenario</th><th>FPS (min)</th><th>Frame</th><th>Δ FPS</th><th>Δ ms</th></tr></thead>` +
          `<tbody>${rowsHtml}</tbody>` +
        `</table>`;
    }

    if (typeof uiLog === 'function') {
      uiLog('PERF', `Benchmark (${preResources.activeScreen}): base=${base.fps} FPS (${base.avgFrameMs.toFixed(1)}ms) | top=${lastReport.topCulprit}`);
    }

    return lastReport;
  }

  function formatReportText() {
    const st = computeStats(frameSamples, jsSamples);
    const nowTs = performance.now();
    if (!cachedLiveResources || (nowTs - lastResourceInspectAt >= 2000)) {
      cachedLiveResources = inspectVisibleResources();
      lastResourceInspectAt = nowTs;
    }
    const res = cachedLiveResources;
    const lines = [
      '=== EchoPotify Performance Report ===',
      `Screen: ${res.activeScreen} | Viewport: ${res.viewport} | Scale: ${res.scale}x | DPR: ${res.dpr}`,
      `LiquidGlass: ${res.lgMode} (SVG refraction active: ${res.refractionOn})`,
      `Live: ${st.fps} FPS (min ${st.minFps}) | Frame: ${st.avgFrameMs.toFixed(1)}ms (JS: ${st.avgJsMs.toFixed(2)}ms, GPU/Paint: ${st.avgGpuMs.toFixed(1)}ms)`,
      `DOM: ${res.domNodes} | Visible backdrop-filter: ${res.backdropCount} (SVG: ${res.svgRefractCount}) [${res.activeBackdropNames.join(', ') || 'none'}] | Jank >24ms: ${longFrames24}` + (res.heapMb ? ` | Heap: ${res.heapMb}MB` : '')
    ];
    if (lastReport) {
      lines.push(`Top Bottleneck: ${lastReport.topCulprit}`);
      lines.push(`Baseline: ${lastReport.baseline.fps} FPS (${lastReport.baseline.avgFrameMs.toFixed(1)}ms)`);
      lastReport.scenarios.forEach((s) => {
        lines.push(`  - ${s.label}: ${s.fps} FPS (min ${s.minFps}) | ${s.avgFrameMs.toFixed(1)}ms | ΔFPS ${s.deltaFps >= 0 ? '+' : ''}${s.deltaFps} | Saved ${s.savedMs}ms`);
      });
    }
    return lines.join('\n');
  }

  async function copyReport() {
    const txt = formatReportText();
    const btn = document.getElementById('perfCopyReportBtn');
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(txt);
      } else {
        const ta = document.createElement('textarea');
        ta.value = txt;
        ta.style.cssText = 'position:fixed;opacity:0;';
        document.body.appendChild(ta);
        ta.select();
        document.execCommand('copy');
        document.body.removeChild(ta);
      }
      if (btn) {
        const old = btn.textContent;
        btn.textContent = '✓ Copiado';
        setTimeout(() => { btn.textContent = old; }, 1600);
      }
    } catch (e) {
      console.log(txt);
    }
    return txt;
  }

  function syncAbButtons() {
    document.querySelectorAll('[data-perf-ab]').forEach((btn) => {
      const cls = btn.getAttribute('data-perf-ab');
      btn.classList.toggle('active', Boolean(cls && document.body.classList.contains(cls)));
    });
    const mode = (typeof LiquidGlass !== 'undefined' && LiquidGlass.getMode) ? LiquidGlass.getMode() : 'balanced';
    document.querySelectorAll('[data-lg-mode-btn]').forEach((btn) => {
      btn.classList.toggle('active', btn.getAttribute('data-lg-mode-btn') === mode);
    });
  }

  function setTab(tabName) {
    activeTab = tabName === 'perf' ? 'perf' : 'logs';
    const logsBody = document.getElementById('debugLogBody');
    const perfBody = document.getElementById('debugPerfBody');
    const tabLogs = document.getElementById('debugTabLogsBtn');
    const tabPerf = document.getElementById('debugTabPerfBtn');

    if (logsBody) logsBody.style.display = activeTab === 'logs' ? 'flex' : 'none';
    if (perfBody) perfBody.style.display = activeTab === 'perf' ? 'flex' : 'none';
    if (tabLogs) tabLogs.classList.toggle('active', activeTab === 'logs');
    if (tabPerf) tabPerf.classList.toggle('active', activeTab === 'perf');

    if (activeTab === 'perf') {
      syncAbButtons();
      renderLiveMetrics();
    }
  }

  function bindUI() {
    const tabLogs = document.getElementById('debugTabLogsBtn');
    const tabPerf = document.getElementById('debugTabPerfBtn');
    const runBtn = document.getElementById('perfRunBenchBtn');
    const copyBtn = document.getElementById('perfCopyReportBtn');

    if (tabLogs) {
      tabLogs.addEventListener('click', (e) => {
        e.stopPropagation();
        setTab('logs');
      });
    }
    if (tabPerf) {
      tabPerf.addEventListener('click', (e) => {
        e.stopPropagation();
        setTab('perf');
      });
    }
    if (runBtn) {
      runBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        runBenchmark();
      });
    }
    if (copyBtn) {
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        copyReport();
      });
    }

    document.querySelectorAll('[data-perf-ab]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const cls = btn.getAttribute('data-perf-ab');
        if (!cls) return;
        document.body.classList.toggle(cls);
        syncAbButtons();
        renderLiveMetrics();
      });
    });

    document.querySelectorAll('[data-lg-mode-btn]').forEach((btn) => {
      btn.addEventListener('click', (e) => {
        e.stopPropagation();
        const m = btn.getAttribute('data-lg-mode-btn');
        if (m && typeof LiquidGlass !== 'undefined' && LiquidGlass.setMode) {
          watchdogTriggered = true; // Respect explicit user choice during session
          LiquidGlass.setMode(m);
          syncAbButtons();
          renderLiveMetrics();
        }
      });
    });
  }

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', bindUI, { once: true });
    } else {
      bindUI();
    }
  }

  return {
    recordFrame,
    runBenchmark,
    getReport: formatReportText,
    copyReport,
    setTab,
    getStats: () => computeStats(frameSamples, jsSamples)
  };
})();

if (typeof window !== 'undefined') {
  window.PerfProfiler = PerfProfiler;
}
