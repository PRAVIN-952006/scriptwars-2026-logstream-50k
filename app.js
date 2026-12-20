(function () {
  'use strict';

  const G = window.LogStreamGenerator;
  const E = window.LogStreamEngine;

  const INITIAL_LOG_COUNT = 50000;
  const STREAM_BATCH_SIZE = 5;
  const STREAM_INTERVAL_MS = 200; // 5 logs * 5 ticks/sec = 25 logs/sec
  const SPARKLINE_TICK_MS = 1000;

  const dom = {
    splashOverlay: document.getElementById('splashOverlay'),
    btnEnterTerminal: document.getElementById('btnEnterTerminal'),
    streamBadge: document.getElementById('streamBadge'),
    statTotal: document.getElementById('statTotal'),
    statFiltered: document.getElementById('statFiltered'),
    statDomNodes: document.getElementById('statDomNodes'),
    statFps: document.getElementById('statFps'),
    statErrorRate: document.getElementById('statErrorRate'),
    sparklineCanvas: document.getElementById('sparklineCanvas'),
    btnToggleStream: document.getElementById('btnToggleStream'),
    btnBurst10k: document.getElementById('btnBurst10k'),
    btnExport: document.getElementById('btnExport'),
    btnHelp: document.getElementById('btnHelp'),
    levelButtons: Array.from(document.querySelectorAll('.level-pill')),
    countINFO: document.getElementById('countINFO'),
    countWARN: document.getElementById('countWARN'),
    countERROR: document.getElementById('countERROR'),
    countDEBUG: document.getElementById('countDEBUG'),
    serviceSelect: document.getElementById('serviceSelect'),
    searchWrap: document.getElementById('searchWrap'),
    searchInput: document.getElementById('searchInput'),
    btnRegexToggle: document.getElementById('btnRegexToggle'),
    btnClearSearch: document.getElementById('btnClearSearch'),
    matchCounter: document.getElementById('matchCounter'),
    btnPrevMatch: document.getElementById('btnPrevMatch'),
    btnNextMatch: document.getElementById('btnNextMatch'),
    regexErrorPill: document.getElementById('regexErrorPill'),
    logViewport: document.getElementById('logViewport'),
    virtualSpacer: document.getElementById('virtualSpacer'),
    rowPool: document.getElementById('rowPool'),
    matchMinimap: document.getElementById('matchMinimap'),
    emptyState: document.getElementById('emptyState'),
    btnJumpLatest: document.getElementById('btnJumpLatest'),
    unreadBadge: document.getElementById('unreadBadge'),
    inspectorDrawer: document.getElementById('inspectorDrawer'),
    btnCopyLog: document.getElementById('btnCopyLog'),
    btnCloseInspector: document.getElementById('btnCloseInspector'),
    inspId: document.getElementById('inspId'),
    inspTs: document.getElementById('inspTs'),
    inspLevel: document.getElementById('inspLevel'),
    inspSvc: document.getElementById('inspSvc'),
    inspTrace: document.getElementById('inspTrace'),
    inspLatency: document.getElementById('inspLatency'),
    inspMessage: document.getElementById('inspMessage'),
    scrollStatusText: document.getElementById('scrollStatusText'),
    windowRangeText: document.getElementById('windowRangeText'),
    helpModal: document.getElementById('helpModal'),
    btnCloseHelp: document.getElementById('btnCloseHelp'),
    toast: document.getElementById('toast')
  };

  const generator = G.createLogGenerator({ seed: 20261220 });
  const initialLogs = generator.generateInitialBatch(INITIAL_LOG_COUNT, Date.now());
  const store = E.createLogStore(initialLogs);

  // Fixed pre-allocated DOM row pool (never exceeds E.MAX_DOM_NODES = 56 <= 60)
  const rowPool = [];

  // Runtime state
  let streamPaused = false;
  let stickyAutoScroll = true;
  let isProgrammaticScroll = false;
  let lastProgrammaticScrollTop = 0;
  let programmaticClearRaf = 0;
  let minimapDragging = false;
  let unreadSinceUnpin = 0;
  let regexMode = false;
  let selectedLogId = null;
  let selectedLogRef = null;
  let pendingRender = false;
  let renderRafId = 0;
  let streamTimerId = 0;
  let sparklineTimerId = 0;
  let searchDebounceId = 0;
  let toastTimerId = 0;
  let fpsRafId = 0;
  let resizeObserver = null;

  const numFmt = new Intl.NumberFormat('en-US');

  // ---------------------------------------------------------------------------
  // Fixed-Pool DOM Initialization (Hard <= 60 DOM Cap Guarantee)
  // ---------------------------------------------------------------------------
  function initRowPool() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < E.MAX_DOM_NODES; i++) {
      const row = document.createElement('div');
      row.className = 'log-row';
      row.setAttribute('role', 'listitem');
      row.dataset.slot = String(i);
      row.hidden = true;

      const cellLine = document.createElement('span');
      cellLine.className = 'cell-line';

      const cellTime = document.createElement('span');
      cellTime.className = 'cell-time';

      const cellLevel = document.createElement('span');
      cellLevel.className = 'cell-level';

      const cellSvc = document.createElement('span');
      cellSvc.className = 'cell-svc';

      const cellLat = document.createElement('span');
      cellLat.className = 'cell-lat';

      const cellMsg = document.createElement('span');
      cellMsg.className = 'cell-msg';

      row.append(cellLine, cellTime, cellLevel, cellSvc, cellLat, cellMsg);
      frag.appendChild(row);

      rowPool.push({
        el: row,
        cellLine,
        cellTime,
        cellLevel,
        cellSvc,
        cellLat,
        cellMsg,
        boundFilteredIdx: -1
      });
    }
    dom.rowPool.appendChild(frag);
  }

  function populateServiceDropdown() {
    const frag = document.createDocumentFragment();
    for (let i = 0; i < G.SERVICES.length; i++) {
      const opt = document.createElement('option');
      opt.value = G.SERVICES[i];
      opt.textContent = G.SERVICES[i];
      frag.appendChild(opt);
    }
    dom.serviceSelect.appendChild(frag);
  }

  // ---------------------------------------------------------------------------
  // XSS-Safe Text & Match Highlight Rendering (Zero innerHTML)
  // ---------------------------------------------------------------------------
  function renderCellText(el, text, compiledSearch) {
    if (!compiledSearch || !compiledSearch.active) {
      el.textContent = text;
      return;
    }
    const segments = E.getHighlightSegments(text, compiledSearch);
    if (segments.length === 1 && !segments[0].isMatch) {
      el.textContent = text;
      return;
    }
    el.textContent = '';
    const frag = document.createDocumentFragment();
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.isMatch) {
        const mark = document.createElement('mark');
        mark.className = 'match-hl';
        mark.textContent = seg.text;
        frag.appendChild(mark);
      } else {
        frag.appendChild(document.createTextNode(seg.text));
      }
    }
    el.appendChild(frag);
  }

  // ---------------------------------------------------------------------------
  // Virtualized Viewport Rendering
  // ---------------------------------------------------------------------------
  function scheduleRender() {
    if (pendingRender) return;
    pendingRender = true;
    renderRafId = requestAnimationFrame(() => {
      pendingRender = false;
      renderVirtualWindow();
      updateStatsBar();
    });
  }

  function syncSpacerHeight() {
    const totalHeight = store.state.filteredLogs.length * E.ROW_HEIGHT;
    dom.virtualSpacer.style.height = `${totalHeight}px`;
  }

  function renderVirtualWindow() {
    const filtered = store.state.filteredLogs;
    const totalFiltered = filtered.length;
    syncSpacerHeight();

    dom.emptyState.hidden = totalFiltered > 0;

    const viewportHeight = dom.logViewport.clientHeight || 600;
    const scrollTop = dom.logViewport.scrollTop;
    const range = E.getVisibleRange(
      scrollTop,
      viewportHeight,
      E.ROW_HEIGHT,
      totalFiltered,
      E.OVERSCAN,
      E.MAX_DOM_NODES
    );

    dom.rowPool.style.transform = `translate3d(0, ${range.offsetY}px, 0)`;

    const activeMatchFilteredIdx = store.getActiveMatchFilteredIndex();
    const compiledSearch = store.state.search;

    for (let slot = 0; slot < rowPool.length; slot++) {
      const node = rowPool[slot];
      const filteredIdx = range.start + slot;

      if (filteredIdx >= range.end) {
        if (!node.el.hidden) {
          node.el.hidden = true;
          node.boundFilteredIdx = -1;
        }
        continue;
      }

      const log = filtered[filteredIdx];
      node.boundFilteredIdx = filteredIdx;
      if (node.el.hidden) node.el.hidden = false;

      const isOdd = (filteredIdx & 1) === 1;
      const isSelected = selectedLogId !== null && log.id === selectedLogId;
      const isActiveMatch = activeMatchFilteredIdx === filteredIdx;

      node.el.className =
        'log-row' +
        (isOdd ? ' is-odd' : '') +
        (isSelected ? ' is-selected' : '') +
        (isActiveMatch ? ' is-active-match' : '');

      node.cellLine.textContent = `#${log.id}`;
      renderCellText(node.cellTime, log.ts, compiledSearch);
      node.cellLevel.className = `cell-level lvl-${log.level}`;
      renderCellText(node.cellLevel, log.level, compiledSearch);
      renderCellText(node.cellSvc, log.service, compiledSearch);
      node.cellLat.textContent = `${log.latencyMs}ms`;
      renderCellText(node.cellMsg, log.message, compiledSearch);
    }

    if (totalFiltered === 0) {
      dom.windowRangeText.textContent = 'Rows 0–0';
    } else {
      dom.windowRangeText.textContent = `Rows ${numFmt.format(range.start + 1)}–${numFmt.format(range.end)} of ${numFmt.format(totalFiltered)}`;
    }

    renderMatchMinimap();
  }

  // ---------------------------------------------------------------------------
  // Sticky Auto-Scroll & Programmatic Scroll Distinction
  // ---------------------------------------------------------------------------
  function scrollToBottomProgrammatic() {
    const totalHeight = store.state.filteredLogs.length * E.ROW_HEIGHT;
    const maxScroll = Math.max(0, totalHeight - dom.logViewport.clientHeight);
    isProgrammaticScroll = true;
    dom.logViewport.scrollTop = maxScroll;
    lastProgrammaticScrollTop = dom.logViewport.scrollTop;
    if (programmaticClearRaf) cancelAnimationFrame(programmaticClearRaf);
    programmaticClearRaf = requestAnimationFrame(() => {
      isProgrammaticScroll = false;
      programmaticClearRaf = 0;
    });
  }

  function scrollToPositionProgrammatic(targetScrollTop) {
    isProgrammaticScroll = true;
    dom.logViewport.scrollTop = targetScrollTop;
    lastProgrammaticScrollTop = dom.logViewport.scrollTop;
    if (programmaticClearRaf) cancelAnimationFrame(programmaticClearRaf);
    programmaticClearRaf = requestAnimationFrame(() => {
      isProgrammaticScroll = false;
      programmaticClearRaf = 0;
    });
  }

  function setStickyAutoScroll(pinned) {
    stickyAutoScroll = Boolean(pinned);
    if (stickyAutoScroll) {
      unreadSinceUnpin = 0;
      dom.btnJumpLatest.hidden = true;
      dom.scrollStatusText.textContent = '';
      dom.scrollStatusText.append('Sticky Auto-Scroll: ');
      const strong = document.createElement('strong');
      strong.textContent = 'PINNED';
      dom.scrollStatusText.appendChild(strong);
    } else {
      dom.btnJumpLatest.hidden = false;
      updateUnreadBadge();
      dom.scrollStatusText.textContent = '';
      dom.scrollStatusText.append('Sticky Auto-Scroll: ');
      const strong = document.createElement('strong');
      strong.textContent = 'PAUSED (INSPECTING)';
      dom.scrollStatusText.appendChild(strong);
    }
  }

  function updateUnreadBadge() {
    if (unreadSinceUnpin > 0) {
      dom.unreadBadge.textContent = `+${numFmt.format(unreadSinceUnpin)} new`;
      dom.unreadBadge.hidden = false;
    } else {
      dom.unreadBadge.textContent = '';
      dom.unreadBadge.hidden = true;
    }
  }

  function handleViewportScroll() {
    const currentTop = dom.logViewport.scrollTop;
    const isUserScroll = !isProgrammaticScroll || Math.abs(currentTop - lastProgrammaticScrollTop) > 4;
    if (isUserScroll) {
      if (isProgrammaticScroll) {
        isProgrammaticScroll = false;
        if (programmaticClearRaf) {
          cancelAnimationFrame(programmaticClearRaf);
          programmaticClearRaf = 0;
        }
      }
      const totalHeight = store.state.filteredLogs.length * E.ROW_HEIGHT;
      const distFromBottom = totalHeight - (currentTop + dom.logViewport.clientHeight);
      if (distFromBottom > E.STICKY_THRESHOLD_PX) {
        if (stickyAutoScroll) setStickyAutoScroll(false);
      } else if (distFromBottom <= 18) {
        if (!stickyAutoScroll) setStickyAutoScroll(true);
      }
    }
    scheduleRender();
  }

  function jumpToLatest() {
    setStickyAutoScroll(true);
    syncSpacerHeight();
    scrollToBottomProgrammatic();
    renderVirtualWindow();
    updateStatsBar();
  }

  // ---------------------------------------------------------------------------
  // Stats Bar & Live Canvas Sparkline
  // ---------------------------------------------------------------------------
  function updateStatsBar() {
    const s = store.state;
    dom.statTotal.textContent = numFmt.format(s.allLogs.length);
    dom.statFiltered.textContent = numFmt.format(s.filteredLogs.length);
    dom.statDomNodes.textContent = `${rowPool.length} / 60`;

    dom.countINFO.textContent = numFmt.format(s.levelCounts.INFO);
    dom.countWARN.textContent = numFmt.format(s.levelCounts.WARN);
    dom.countERROR.textContent = numFmt.format(s.levelCounts.ERROR);
    dom.countDEBUG.textContent = numFmt.format(s.levelCounts.DEBUG);

    updateMatchControls();
  }

  function updateMatchControls() {
    const search = store.state.search;
    const totalMatches = store.state.matchPositions.length;
    const cursor = store.state.activeMatchCursor;

    dom.btnClearSearch.hidden = search.query.length === 0;

    if (search.error) {
      dom.searchWrap.classList.add('has-error');
      dom.regexErrorPill.textContent = `Regex Error: ${search.error}`;
      dom.regexErrorPill.hidden = false;
      dom.matchCounter.textContent = '0 matches';
      dom.btnPrevMatch.disabled = true;
      dom.btnNextMatch.disabled = true;
      return;
    }

    dom.searchWrap.classList.remove('has-error');
    dom.regexErrorPill.hidden = true;

    if (!search.active) {
      dom.matchCounter.textContent = '0 matches';
      dom.btnPrevMatch.disabled = true;
      dom.btnNextMatch.disabled = true;
      return;
    }

    if (totalMatches === 0) {
      dom.matchCounter.textContent = '0 matches';
      dom.btnPrevMatch.disabled = true;
      dom.btnNextMatch.disabled = true;
    } else if (cursor < 0) {
      dom.matchCounter.textContent = `${numFmt.format(totalMatches)} matches`;
      dom.btnPrevMatch.disabled = false;
      dom.btnNextMatch.disabled = false;
    } else {
      dom.matchCounter.textContent = `${numFmt.format(cursor + 1)} / ${numFmt.format(totalMatches)}`;
      dom.btnPrevMatch.disabled = false;
      dom.btnNextMatch.disabled = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Virtual Scrollbar Match & Error Density Minimap (Canvas)
  // ---------------------------------------------------------------------------
  function renderMatchMinimap() {
    const canvas = dom.matchMinimap;
    if (!canvas) return;
    const cssW = 10;
    const cssH = Math.max(40, dom.logViewport.clientHeight || 400);
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
      canvas.width = cssW * dpr;
      canvas.height = cssH * dpr;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const filtered = store.state.filteredLogs;
    const total = filtered.length;
    if (total === 0) return;

    const buckets = new Uint16Array(cssH);
    const searchActive = store.state.search.active;
    let maxCount = 1;

    if (searchActive) {
      const matches = store.state.matchPositions;
      for (let i = 0; i < matches.length; i++) {
        const y = Math.min(cssH - 1, Math.floor((matches[i] / total) * cssH));
        const next = buckets[y] + 1;
        buckets[y] = next;
        if (next > maxCount) maxCount = next;
      }
      for (let y = 0; y < cssH; y++) {
        const count = buckets[y];
        if (count > 0) {
          const alpha = Math.min(1, 0.45 + (count / maxCount) * 0.55);
          ctx.fillStyle = `rgba(245, 158, 11, ${alpha.toFixed(2)})`;
          ctx.fillRect(1, y, cssW - 2, 2);
        }
      }
      const activeIdx = store.getActiveMatchFilteredIndex();
      if (activeIdx >= 0) {
        const ay = Math.min(cssH - 2, Math.floor((activeIdx / total) * cssH));
        ctx.fillStyle = '#fef08a';
        ctx.fillRect(0, ay, cssW, 2);
      }
    } else {
      for (let i = 0; i < total; i++) {
        if (filtered[i].level === 'ERROR') {
          const y = Math.min(cssH - 1, Math.floor((i / total) * cssH));
          const next = buckets[y] + 1;
          buckets[y] = next;
          if (next > maxCount) maxCount = next;
        }
      }
      for (let y = 0; y < cssH; y++) {
        const count = buckets[y];
        if (count > 0) {
          const alpha = Math.min(0.95, 0.35 + (count / maxCount) * 0.6);
          ctx.fillStyle = `rgba(239, 68, 68, ${alpha.toFixed(2)})`;
          ctx.fillRect(2, y, cssW - 4, 2);
        }
      }
    }

    // Cyan viewport thumb indicator
    const totalHeight = Math.max(1, total * E.ROW_HEIGHT);
    const viewH = dom.logViewport.clientHeight || 600;
    const thumbH = Math.max(10, Math.min(cssH, (viewH / totalHeight) * cssH));
    const maxScroll = Math.max(1, totalHeight - viewH);
    const scrollFrac = Math.max(0, Math.min(1, dom.logViewport.scrollTop / maxScroll));
    const thumbTop = scrollFrac * Math.max(0, cssH - thumbH);

    ctx.fillStyle = 'rgba(6, 182, 212, 0.34)';
    ctx.fillRect(0, thumbTop, cssW, thumbH);
    ctx.strokeStyle = '#22d3ee';
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, thumbTop + 0.5, cssW - 1, Math.max(1, thumbH - 1));
  }

  function jumpMinimapFromEvent(e) {
    const total = store.state.filteredLogs.length;
    if (total === 0) return;
    const rect = dom.matchMinimap.getBoundingClientRect();
    const frac = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    const targetIdx = Math.min(total - 1, Math.floor(frac * total));
    const viewportHeight = dom.logViewport.clientHeight || 600;
    const targetTop = E.computeMatchScrollTop(targetIdx, E.ROW_HEIGHT, viewportHeight, total);
    if (frac >= 0.995) {
      if (!stickyAutoScroll) setStickyAutoScroll(true);
    } else if (stickyAutoScroll) {
      setStickyAutoScroll(false);
    }
    syncSpacerHeight();
    scrollToPositionProgrammatic(targetTop);
    renderVirtualWindow();
  }

  function renderSparkline() {
    const canvas = dom.sparklineCanvas;
    if (!canvas) return;
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const cssW = window.innerWidth <= 960 ? 112 : 168;
    const cssH = 32;
    if (canvas.width !== cssW * dpr || canvas.height !== cssH * dpr) {
      canvas.width = cssW * dpr;
      canvas.height = cssH * dpr;
      canvas.style.width = `${cssW}px`;
      canvas.style.height = `${cssH}px`;
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    const buckets = store.state.sparkline;
    const len = buckets.length;
    let maxTotal = 10;
    let sumTotal = 0;
    let sumErrors = 0;
    for (let i = 0; i < len; i++) {
      if (buckets[i].total > maxTotal) maxTotal = buckets[i].total;
      sumTotal += buckets[i].total;
      sumErrors += buckets[i].errors;
    }

    const errPct = sumTotal > 0 ? (sumErrors / sumTotal) * 100 : 0;
    dom.statErrorRate.textContent = `${errPct.toFixed(1)}%`;

    // Subtle baseline grid
    ctx.strokeStyle = 'rgba(148, 163, 184, 0.14)';
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, cssH - 1);
    ctx.lineTo(cssW, cssH - 1);
    ctx.stroke();

    const stepX = cssW / Math.max(1, len - 1);

    // Cyan throughput area
    ctx.beginPath();
    ctx.moveTo(0, cssH);
    for (let i = 0; i < len; i++) {
      const x = i * stepX;
      const y = cssH - (buckets[i].total / maxTotal) * (cssH - 4);
      ctx.lineTo(x, y);
    }
    ctx.lineTo(cssW, cssH);
    ctx.closePath();
    ctx.fillStyle = 'rgba(6, 182, 212, 0.16)';
    ctx.fill();

    // Red error-rate polyline (scaled to 35% ceiling for visual clarity)
    ctx.beginPath();
    for (let i = 0; i < len; i++) {
      const b = buckets[i];
      const rate = b.total > 0 ? b.errors / b.total : 0;
      const clamped = Math.min(1, rate / 0.35);
      const x = i * stepX;
      const y = cssH - 2 - clamped * (cssH - 6);
      if (i === 0) ctx.moveTo(x, y);
      else ctx.lineTo(x, y);
    }
    ctx.strokeStyle = '#ef4444';
    ctx.lineWidth = 1.6;
    ctx.stroke();
  }

  // ---------------------------------------------------------------------------
  // Live 25 Logs/Sec Streaming & +10K Stress Burst
  // ---------------------------------------------------------------------------
  function ingestBatch(batch, fromBurst = false) {
    const result = store.appendBatch(batch, true);
    if (result.addedFiltered > 0 || result.trimmedFiltered > 0) {
      syncSpacerHeight();
      if (stickyAutoScroll) {
        scrollToBottomProgrammatic();
      } else {
        // Compensate scrollTop if bounded ring-buffer trimmed old filtered rows above viewport
        if (result.trimmedFiltered > 0) {
          const adjusted = Math.max(0, dom.logViewport.scrollTop - result.trimmedFiltered * E.ROW_HEIGHT);
          scrollToPositionProgrammatic(adjusted);
        }
        unreadSinceUnpin += result.addedFiltered;
        updateUnreadBadge();
      }
    }
    scheduleRender();
    if (fromBurst) {
      renderSparkline();
    }
  }

  function startStreamLoops() {
    streamTimerId = setInterval(() => {
      if (streamPaused) return;
      const batch = generator.generateLiveBatch(STREAM_BATCH_SIZE, Date.now());
      ingestBatch(batch, false);
    }, STREAM_INTERVAL_MS);

    sparklineTimerId = setInterval(() => {
      if (!streamPaused) {
        store.advanceSparklineBucket();
      }
      renderSparkline();
    }, SPARKLINE_TICK_MS);
  }

  function toggleStreamPause() {
    streamPaused = !streamPaused;
    if (streamPaused) {
      dom.streamBadge.textContent = '❚❚ PAUSED';
      dom.streamBadge.className = 'stream-badge is-paused';
      dom.btnToggleStream.textContent = 'Resume Stream';
      dom.btnToggleStream.classList.add('is-paused');
      showToast('Live stream paused');
    } else {
      dom.streamBadge.textContent = '● LIVE 25/s';
      dom.streamBadge.className = 'stream-badge is-live';
      dom.btnToggleStream.textContent = 'Pause Stream';
      dom.btnToggleStream.classList.remove('is-paused');
      showToast('Live stream resumed (25 logs/sec)');
    }
  }

  // ---------------------------------------------------------------------------
  // Filtering, Search & Jump-to-Match Navigation
  // ---------------------------------------------------------------------------
  function applySearchNow(autoJumpFirst = false) {
    const raw = dom.searchInput.value;
    store.setSearch(raw, regexMode);
    updateMatchControls();
    if (autoJumpFirst && store.state.matchPositions.length > 0) {
      jumpToActiveMatch();
    } else {
      renderVirtualWindow();
    }
  }

  function jumpToActiveMatch() {
    const filteredIdx = store.getActiveMatchFilteredIndex();
    if (filteredIdx < 0) return;

    // Unpin sticky auto-scroll so incoming live logs do not yank the user away from the match
    if (stickyAutoScroll) {
      setStickyAutoScroll(false);
    }

    const viewportHeight = dom.logViewport.clientHeight || 600;
    const targetTop = E.computeMatchScrollTop(
      filteredIdx,
      E.ROW_HEIGHT,
      viewportHeight,
      store.state.filteredLogs.length
    );
    syncSpacerHeight();
    scrollToPositionProgrammatic(targetTop);
    renderVirtualWindow();
    updateMatchControls();
  }

  function stepToMatch(direction) {
    const filteredIdx = store.stepMatch(direction);
    if (filteredIdx < 0) return;
    jumpToActiveMatch();
  }

  function toggleRegexMode() {
    regexMode = !regexMode;
    dom.btnRegexToggle.classList.toggle('is-active', regexMode);
    dom.btnRegexToggle.setAttribute('aria-pressed', String(regexMode));
    applySearchNow(false);
    showToast(regexMode ? 'Regex search enabled (.*)' : 'Plain keyword search enabled');
  }

  // ---------------------------------------------------------------------------
  // Log Inspector Drawer & Export
  // ---------------------------------------------------------------------------
  function openInspector(log) {
    if (!log) return;
    selectedLogId = log.id;
    selectedLogRef = log;
    dom.inspId.textContent = `#${log.id}`;
    dom.inspTs.textContent = `${log.ts} (${new Date(log.timestampMs).toISOString()})`;
    dom.inspLevel.textContent = log.level;
    dom.inspSvc.textContent = log.service;
    dom.inspTrace.textContent = log.traceId;
    dom.inspLatency.textContent = `${log.latencyMs} ms`;
    dom.inspMessage.textContent = log.message;
    dom.inspectorDrawer.hidden = false;
    renderVirtualWindow();
  }

  function closeInspector() {
    selectedLogId = null;
    selectedLogRef = null;
    dom.inspectorDrawer.hidden = true;
    renderVirtualWindow();
  }

  function exportFilteredLogs() {
    const filtered = store.state.filteredLogs;
    if (filtered.length === 0) {
      showToast('No filtered logs to export');
      return;
    }
    // Export up to the latest 10,000 filtered lines cleanly
    const slice = filtered.slice(-10000);
    const lines = slice.map((l) => `#${l.id} [${l.ts}] [${l.level}] [${l.service}] (${l.latencyMs}ms) ${l.message}`);
    const blob = new Blob([lines.join('\n') + '\n'], { type: 'text/plain;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `logstream-export-${slice.length}.log`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Exported ${numFmt.format(slice.length)} filtered logs`);
  }

  // ---------------------------------------------------------------------------
  // Live FPS Meter, Toast & Splash
  // ---------------------------------------------------------------------------
  function startFpsMeter() {
    let frames = 0;
    let lastSample = performance.now();
    function tick(now) {
      frames++;
      const elapsed = now - lastSample;
      if (elapsed >= 500) {
        const fps = Math.min(60, Math.round((frames * 1000) / elapsed));
        dom.statFps.textContent = `${fps} fps`;
        frames = 0;
        lastSample = now;
      }
      fpsRafId = requestAnimationFrame(tick);
    }
    fpsRafId = requestAnimationFrame(tick);
  }

  function showToast(msg) {
    dom.toast.textContent = msg;
    dom.toast.hidden = false;
    if (toastTimerId) clearTimeout(toastTimerId);
    toastTimerId = setTimeout(() => {
      dom.toast.hidden = true;
      toastTimerId = 0;
    }, 2100);
  }

  function dismissSplash(immediate = false) {
    if (!dom.splashOverlay || dom.splashOverlay.classList.contains('is-hidden')) return;
    if (immediate) {
      dom.splashOverlay.classList.add('is-hidden');
      return;
    }
    dom.splashOverlay.classList.add('is-exiting');
    setTimeout(() => {
      dom.splashOverlay.classList.add('is-hidden');
    }, 380);
  }

  // ---------------------------------------------------------------------------
  // Event Binding & Clean Teardown
  // ---------------------------------------------------------------------------
  function bindEvents() {
    // Splash dismissal
    dom.btnEnterTerminal.addEventListener('click', (e) => {
      e.stopPropagation();
      dismissSplash(false);
    });
    dom.splashOverlay.addEventListener('click', () => dismissSplash(false));

    // Viewport scrolling & immediate user-up-scroll / scrollbar-track detection
    dom.logViewport.addEventListener('scroll', handleViewportScroll, { passive: true });
    dom.logViewport.addEventListener('wheel', (e) => {
      if (e.deltaY < 0 && stickyAutoScroll) {
        setStickyAutoScroll(false);
      }
    }, { passive: true });
    dom.logViewport.addEventListener('pointerdown', (e) => {
      const rect = dom.logViewport.getBoundingClientRect();
      if (e.clientX >= rect.right - 20 && stickyAutoScroll) {
        setStickyAutoScroll(false);
      }
    });

    // Match-Density Minimap click-to-jump & drag-to-scrub
    if (dom.matchMinimap) {
      dom.matchMinimap.addEventListener('pointerdown', (e) => {
        minimapDragging = true;
        if (dom.matchMinimap.setPointerCapture) {
          dom.matchMinimap.setPointerCapture(e.pointerId);
        }
        jumpMinimapFromEvent(e);
      });
      dom.matchMinimap.addEventListener('pointermove', (e) => {
        if (!minimapDragging) return;
        jumpMinimapFromEvent(e);
      });
      const endMinimapDrag = () => { minimapDragging = false; };
      dom.matchMinimap.addEventListener('pointerup', endMinimapDrag);
      dom.matchMinimap.addEventListener('pointercancel', endMinimapDrag);
    }

    // Delegated click handler on the fixed row pool (no per-row listeners!)
    dom.rowPool.addEventListener('click', (e) => {
      const rowEl = e.target.closest('.log-row');
      if (!rowEl) return;
      const slot = Number(rowEl.dataset.slot);
      const node = rowPool[slot];
      if (!node || node.boundFilteredIdx < 0) return;
      const log = store.state.filteredLogs[node.boundFilteredIdx];
      if (log) openInspector(log);
    });

    // Topbar actions
    dom.btnToggleStream.addEventListener('click', toggleStreamPause);
    dom.btnBurst10k.addEventListener('click', () => {
      const burst = generator.generateLiveBatch(10000, Date.now());
      ingestBatch(burst, true);
      showToast('+10,000 logs injected · DOM nodes locked at 56 / 60');
    });
    dom.btnExport.addEventListener('click', exportFilteredLogs);
    dom.btnJumpLatest.addEventListener('click', jumpToLatest);

    // Severity level pills
    dom.levelButtons.forEach((btn) => {
      btn.addEventListener('click', () => {
        const level = btn.dataset.level;
        const nextEnabled = !store.state.activeLevels[level];
        btn.classList.toggle('is-on', nextEnabled);
        btn.setAttribute('aria-pressed', String(nextEnabled));
        store.setLevelEnabled(level, nextEnabled);
        syncSpacerHeight();
        if (stickyAutoScroll) {
          scrollToBottomProgrammatic();
        }
        renderVirtualWindow();
        updateStatsBar();
      });
    });

    // Service filter
    dom.serviceSelect.addEventListener('change', () => {
      store.setServiceFilter(dom.serviceSelect.value);
      syncSpacerHeight();
      if (stickyAutoScroll) {
        scrollToBottomProgrammatic();
      }
      renderVirtualWindow();
      updateStatsBar();
    });

    // Live keyword / regex search with lightweight 60ms debounce
    dom.searchInput.addEventListener('input', () => {
      if (searchDebounceId) clearTimeout(searchDebounceId);
      searchDebounceId = setTimeout(() => {
        searchDebounceId = 0;
        applySearchNow(false);
      }, 60);
    });

    dom.searchInput.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault();
        if (searchDebounceId) {
          clearTimeout(searchDebounceId);
          searchDebounceId = 0;
          applySearchNow(false);
        }
        stepToMatch(e.shiftKey ? -1 : 1);
      } else if (e.key === 'Escape') {
        dom.searchInput.blur();
      }
    });

    dom.btnRegexToggle.addEventListener('click', toggleRegexMode);
    dom.btnClearSearch.addEventListener('click', () => {
      dom.searchInput.value = '';
      applySearchNow(false);
      dom.searchInput.focus();
    });

    dom.btnPrevMatch.addEventListener('click', () => stepToMatch(-1));
    dom.btnNextMatch.addEventListener('click', () => stepToMatch(1));

    // Inspector drawer actions
    dom.btnCloseInspector.addEventListener('click', closeInspector);
    dom.btnCopyLog.addEventListener('click', () => {
      if (!selectedLogRef) return;
      const payload = JSON.stringify({
        id: selectedLogRef.id,
        timestamp: new Date(selectedLogRef.timestampMs).toISOString(),
        level: selectedLogRef.level,
        service: selectedLogRef.service,
        traceId: selectedLogRef.traceId,
        latencyMs: selectedLogRef.latencyMs,
        message: selectedLogRef.message
      }, null, 2);
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(payload).then(() => showToast('Copied log JSON')).catch(() => showToast('Copy unavailable'));
      } else {
        showToast('Clipboard API unavailable');
      }
    });

    // Help modal
    dom.btnHelp.addEventListener('click', () => { dom.helpModal.hidden = false; });
    dom.btnCloseHelp.addEventListener('click', () => { dom.helpModal.hidden = true; });
    dom.helpModal.addEventListener('click', (e) => {
      if (e.target === dom.helpModal) dom.helpModal.hidden = true;
    });

    // Global keyboard shortcuts
    window.addEventListener('keydown', (e) => {
      if (!dom.splashOverlay.classList.contains('is-hidden')) {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Escape') {
          e.preventDefault();
          dismissSplash(false);
        }
        return;
      }

      const tag = document.activeElement ? document.activeElement.tagName : '';
      const inInput = tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';

      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        dom.searchInput.focus();
        dom.searchInput.select();
        return;
      }

      if (e.altKey && e.key.toLowerCase() === 'r') {
        e.preventDefault();
        toggleRegexMode();
        return;
      }

      if (e.key === 'Escape') {
        if (!dom.helpModal.hidden) {
          dom.helpModal.hidden = true;
        } else if (!dom.inspectorDrawer.hidden) {
          closeInspector();
        }
        return;
      }

      if (inInput) return;

      if (e.key === '/') {
        e.preventDefault();
        dom.searchInput.focus();
        dom.searchInput.select();
      } else if (e.key === ' ') {
        e.preventDefault();
        toggleStreamPause();
      } else if (e.key === 'End') {
        e.preventDefault();
        jumpToLatest();
      } else if (e.key === 'ArrowUp' || e.key === 'PageUp' || e.key === 'Home') {
        if (stickyAutoScroll) setStickyAutoScroll(false);
      } else if (e.key === '?') {
        e.preventDefault();
        dom.helpModal.hidden = !dom.helpModal.hidden;
      }
    });

    // Resize / zoom observer
    if (typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => {
        if (stickyAutoScroll) scrollToBottomProgrammatic();
        renderSparkline();
        scheduleRender();
      });
      resizeObserver.observe(dom.logViewport);
    } else {
      window.addEventListener('resize', () => {
        if (stickyAutoScroll) scrollToBottomProgrammatic();
        renderSparkline();
        scheduleRender();
      });
    }
  }

  function cleanup() {
    if (streamTimerId) clearInterval(streamTimerId);
    if (sparklineTimerId) clearInterval(sparklineTimerId);
    if (searchDebounceId) clearTimeout(searchDebounceId);
    if (toastTimerId) clearTimeout(toastTimerId);
    if (renderRafId) cancelAnimationFrame(renderRafId);
    if (fpsRafId) cancelAnimationFrame(fpsRafId);
    if (programmaticClearRaf) cancelAnimationFrame(programmaticClearRaf);
    if (resizeObserver) resizeObserver.disconnect();
  }

  window.addEventListener('beforeunload', cleanup);
  window.addEventListener('pagehide', cleanup);

  // ---------------------------------------------------------------------------
  // Boot Sequence
  // ---------------------------------------------------------------------------
  function boot() {
    const params = new URLSearchParams(window.location.search);
    if (params.get('skipSplash') === '1') {
      dismissSplash(true);
    }

    initRowPool();
    populateServiceDropdown();
    bindEvents();

    syncSpacerHeight();
    scrollToBottomProgrammatic();
    renderVirtualWindow();
    updateStatsBar();
    renderSparkline();

    startStreamLoops();
    startFpsMeter();
  }

  boot();
})();
