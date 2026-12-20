(function (global) {
  'use strict';

  const ROW_HEIGHT = 28;
  const MAX_DOM_NODES = 56; // Strictly <= 60 hard cap (4-node safety buffer even at 25% browser zoom!)
  const OVERSCAN = 5;
  const MAX_LOGS = 200000; // Bounded memory ring-cap for extended streaming (Story #10)
  const STICKY_THRESHOLD_PX = 36;
  const SPARKLINE_BUCKETS = 60; // Rolling 60-second telemetry window

  /**
   * Computes the exact visible window slice [start, end) and translateY offset.
   * Strictly guarantees (end - start) <= maxPool (56 <= 60) even when the user
   * zooms out to 25% or stretches the browser across a tall 4K monitor.
   */
  function getVisibleRange(scrollTop, viewportHeight, rowHeight, totalCount, overscan = OVERSCAN, maxPool = MAX_DOM_NODES) {
    if (totalCount <= 0 || rowHeight <= 0) {
      return { start: 0, end: 0, offsetY: 0, count: 0 };
    }
    const safeScrollTop = Math.max(0, Number(scrollTop) || 0);
    const safeViewport = Math.max(rowHeight, Number(viewportHeight) || 600);
    const rawStart = Math.max(0, Math.floor(safeScrollTop / rowHeight) - overscan);
    const desiredCount = Math.ceil(safeViewport / rowHeight) + overscan * 2;
    const clampedCount = Math.min(maxPool, Math.max(1, desiredCount));

    // Keep the slice anchored around the viewport center if zoomed out beyond maxPool
    let start = rawStart;
    const maxStart = Math.max(0, totalCount - clampedCount);
    if (start > maxStart) {
      start = maxStart;
    }
    const end = Math.min(totalCount, start + clampedCount);
    return {
      start,
      end,
      offsetY: start * rowHeight,
      count: end - start
    };
  }

  /**
   * Compiles a search query (plain keyword or Regex mode).
   * Returns { active, regexMode, query, lowerQuery, regex, error }.
   * Invalid regex syntax never throws or breaks the app; returns error message for UI.
   */
  function compileSearch(rawQuery, regexMode = false) {
    const query = typeof rawQuery === 'string' ? rawQuery : '';
    if (query.length === 0) {
      return { active: false, regexMode: Boolean(regexMode), query: '', lowerQuery: '', regex: null, error: null };
    }
    if (!regexMode) {
      return {
        active: true,
        regexMode: false,
        query,
        lowerQuery: query.toLowerCase(),
        regex: null,
        error: null
      };
    }
    try {
      const regex = new RegExp(query, 'gi');
      return {
        active: true,
        regexMode: true,
        query,
        lowerQuery: '',
        regex,
        error: null
      };
    } catch (err) {
      return {
        active: false,
        regexMode: true,
        query,
        lowerQuery: '',
        regex: null,
        error: err && err.message ? err.message : 'Invalid regular expression'
      };
    }
  }

  /**
   * Tests whether a log entry matches active level + service filters.
   */
  function matchesFilters(log, activeLevels, serviceFilter = 'ALL') {
    if (!activeLevels[log.level]) return false;
    if (serviceFilter !== 'ALL' && log.service !== serviceFilter) return false;
    return true;
  }

  /**
   * Tests whether a log entry matches the compiled search query.
   */
  function matchesSearch(log, compiledSearch) {
    if (!compiledSearch || !compiledSearch.active) return false;
    if (!compiledSearch.regexMode) {
      const haystack = typeof log.searchText === 'string'
        ? log.searchText
        : `${log.ts || ''} ${log.level || ''} ${log.service || ''} ${log.message || ''}`.toLowerCase();
      return haystack.indexOf(compiledSearch.lowerQuery) !== -1;
    }
    const re = compiledSearch.regex;
    re.lastIndex = 0;
    if (log.message && re.test(log.message)) return true;
    re.lastIndex = 0;
    if (log.service && re.test(log.service)) return true;
    re.lastIndex = 0;
    if (log.level && re.test(log.level)) return true;
    re.lastIndex = 0;
    if (log.ts && re.test(log.ts)) return true;
    return false;
  }

  /**
   * Splits a text string into safe highlight segments [{ text, isMatch }]
   * for XSS-proof DOM rendering via textContent + <mark> elements.
   * Guards against zero-length regex matches (e.g. /^/ or /a* /) to prevent infinite loops.
   */
  function getHighlightSegments(text, compiledSearch) {
    if (!text || !compiledSearch || !compiledSearch.active) {
      return [{ text: text || '', isMatch: false }];
    }

    const segments = [];
    if (!compiledSearch.regexMode) {
      const needle = compiledSearch.lowerQuery;
      const lower = text.toLowerCase();
      let cursor = 0;
      let idx = lower.indexOf(needle, cursor);
      while (idx !== -1) {
        if (idx > cursor) {
          segments.push({ text: text.slice(cursor, idx), isMatch: false });
        }
        segments.push({ text: text.slice(idx, idx + needle.length), isMatch: true });
        cursor = idx + needle.length;
        idx = lower.indexOf(needle, cursor);
      }
      if (cursor < text.length) {
        segments.push({ text: text.slice(cursor), isMatch: false });
      }
      return segments.length ? segments : [{ text, isMatch: false }];
    }

    const re = new RegExp(compiledSearch.regex.source, 'gi');
    let lastIndex = 0;
    let match;
    let safety = 0;
    while ((match = re.exec(text)) !== null && safety < 200) {
      safety++;
      if (match[0].length === 0) {
        re.lastIndex++;
        continue;
      }
      if (match.index > lastIndex) {
        segments.push({ text: text.slice(lastIndex, match.index), isMatch: false });
      }
      segments.push({ text: match[0], isMatch: true });
      lastIndex = match.index + match[0].length;
    }
    if (lastIndex < text.length) {
      segments.push({ text: text.slice(lastIndex), isMatch: false });
    }
    return segments.length ? segments : [{ text, isMatch: false }];
  }

  /**
   * Computes exact target scrollTop to center a matched row inside the filtered virtual viewport.
   * Note: filteredRowIndex is the index inside state.filteredLogs (post-level-filter), NOT raw allLogs!
   */
  function computeMatchScrollTop(filteredRowIndex, rowHeight, viewportHeight, totalFilteredCount) {
    if (filteredRowIndex < 0 || totalFilteredCount <= 0) return 0;
    const maxScroll = Math.max(0, totalFilteredCount * rowHeight - viewportHeight);
    const centered = filteredRowIndex * rowHeight - Math.floor((viewportHeight - rowHeight) / 2);
    return Math.max(0, Math.min(maxScroll, centered));
  }

  function createLogStore(initialLogs = []) {
    const state = {
      allLogs: [],
      filteredLogs: [], // Active filtered slice (post severity + service filter)
      matchPositions: [], // Indices into filteredLogs that match current search
      activeMatchCursor: -1, // Cursor into matchPositions
      levelCounts: { INFO: 0, WARN: 0, ERROR: 0, DEBUG: 0 },
      activeLevels: { INFO: true, WARN: true, ERROR: true, DEBUG: true },
      serviceFilter: 'ALL',
      search: compileSearch('', false),
      totalIngested: 0,
      trimmedCount: 0,
      // Rolling 60-second sparkline buckets: { total, errors, warns }
      sparkline: Array.from({ length: SPARKLINE_BUCKETS }, () => ({ total: 0, errors: 0, warns: 0 }))
    };

    function rebuildFilteredAndMatches() {
      const nextFiltered = [];
      const nextMatches = [];
      const searchActive = state.search.active;

      for (let i = 0; i < state.allLogs.length; i++) {
        const log = state.allLogs[i];
        if (matchesFilters(log, state.activeLevels, state.serviceFilter)) {
          const filteredIdx = nextFiltered.length;
          nextFiltered.push(log);
          if (searchActive && matchesSearch(log, state.search)) {
            nextMatches.push(filteredIdx);
          }
        }
      }

      state.filteredLogs = nextFiltered;
      state.matchPositions = nextMatches;
      state.activeMatchCursor = -1;
      return {
        filteredCount: nextFiltered.length,
        matchCount: nextMatches.length
      };
    }

    function appendBatch(batch, recordSparkline = true) {
      if (!Array.isArray(batch) || batch.length === 0) {
        return { addedFiltered: 0, trimmedFiltered: 0 };
      }

      let addedFiltered = 0;
      const bucket = state.sparkline[state.sparkline.length - 1];
      const searchActive = state.search.active;

      for (let i = 0; i < batch.length; i++) {
        const log = batch[i];
        state.allLogs.push(log);
        state.totalIngested += 1;
        state.levelCounts[log.level] = (state.levelCounts[log.level] || 0) + 1;

        if (recordSparkline && bucket) {
          bucket.total += 1;
          if (log.level === 'ERROR') bucket.errors += 1;
          else if (log.level === 'WARN') bucket.warns += 1;
        }

        if (matchesFilters(log, state.activeLevels, state.serviceFilter)) {
          const filteredIdx = state.filteredLogs.length;
          state.filteredLogs.push(log);
          addedFiltered += 1;
          if (searchActive && matchesSearch(log, state.search)) {
            state.matchPositions.push(filteredIdx);
          }
        }
      }

      // Bounded ring-buffer memory protection when streaming exceeds MAX_LOGS
      let trimmedFiltered = 0;
      if (state.allLogs.length > MAX_LOGS) {
        const excess = state.allLogs.length - MAX_LOGS;
        const removed = state.allLogs.splice(0, excess);
        state.trimmedCount += excess;
        for (let i = 0; i < removed.length; i++) {
          const r = removed[i];
          state.levelCounts[r.level] = Math.max(0, (state.levelCounts[r.level] || 0) - 1);
          if (matchesFilters(r, state.activeLevels, state.serviceFilter)) {
            trimmedFiltered += 1;
          }
        }
        if (trimmedFiltered > 0) {
          state.filteredLogs.splice(0, trimmedFiltered);
          // Shift matchPositions down by trimmedFiltered and keep activeMatchCursor synced
          if (state.matchPositions.length > 0) {
            const shifted = [];
            let droppedMatches = 0;
            for (let i = 0; i < state.matchPositions.length; i++) {
              const p = state.matchPositions[i] - trimmedFiltered;
              if (p >= 0) {
                shifted.push(p);
              } else {
                droppedMatches += 1;
              }
            }
            state.matchPositions = shifted;
            if (shifted.length === 0) {
              state.activeMatchCursor = -1;
            } else if (state.activeMatchCursor >= 0) {
              state.activeMatchCursor = Math.max(
                0,
                Math.min(shifted.length - 1, state.activeMatchCursor - droppedMatches)
              );
            }
          }
        }
      }

      return { addedFiltered, trimmedFiltered };
    }

    function advanceSparklineBucket() {
      state.sparkline.shift();
      state.sparkline.push({ total: 0, errors: 0, warns: 0 });
    }

    function setLevelEnabled(level, enabled) {
      if (!(level in state.activeLevels)) return;
      state.activeLevels[level] = Boolean(enabled);
      return rebuildFilteredAndMatches();
    }

    function setServiceFilter(service) {
      state.serviceFilter = service || 'ALL';
      return rebuildFilteredAndMatches();
    }

    function setSearch(rawQuery, regexMode = state.search.regexMode) {
      state.search = compileSearch(rawQuery, regexMode);
      // Fast re-index of matches against already-filteredLogs (no need to refilter levels!)
      const nextMatches = [];
      if (state.search.active) {
        for (let i = 0; i < state.filteredLogs.length; i++) {
          if (matchesSearch(state.filteredLogs[i], state.search)) {
            nextMatches.push(i);
          }
        }
      }
      state.matchPositions = nextMatches;
      state.activeMatchCursor = -1;
      return {
        matchCount: nextMatches.length,
        error: state.search.error
      };
    }

    function stepMatch(direction) {
      const len = state.matchPositions.length;
      if (len === 0) return -1;
      if (state.activeMatchCursor < 0) {
        state.activeMatchCursor = direction >= 0 ? 0 : len - 1;
      } else {
        state.activeMatchCursor = (state.activeMatchCursor + direction + len) % len;
      }
      return state.matchPositions[state.activeMatchCursor];
    }

    function getActiveMatchFilteredIndex() {
      if (state.activeMatchCursor < 0 || state.activeMatchCursor >= state.matchPositions.length) {
        return -1;
      }
      return state.matchPositions[state.activeMatchCursor];
    }

    if (initialLogs.length > 0) {
      // Seed sparkline gently from recent tail of initial logs so chart isn't flat on boot
      appendBatch(initialLogs, false);
      const tailLen = Math.min(initialLogs.length, SPARKLINE_BUCKETS * 25);
      const startTail = initialLogs.length - tailLen;
      for (let i = 0; i < tailLen; i++) {
        const bIdx = Math.min(SPARKLINE_BUCKETS - 1, Math.floor((i / tailLen) * SPARKLINE_BUCKETS));
        const log = initialLogs[startTail + i];
        state.sparkline[bIdx].total += 1;
        if (log.level === 'ERROR') state.sparkline[bIdx].errors += 1;
        else if (log.level === 'WARN') state.sparkline[bIdx].warns += 1;
      }
    }

    return {
      state,
      appendBatch,
      advanceSparklineBucket,
      rebuildFilteredAndMatches,
      setLevelEnabled,
      setServiceFilter,
      setSearch,
      stepMatch,
      getActiveMatchFilteredIndex
    };
  }

  const api = {
    ROW_HEIGHT,
    MAX_DOM_NODES,
    OVERSCAN,
    MAX_LOGS,
    STICKY_THRESHOLD_PX,
    SPARKLINE_BUCKETS,
    getVisibleRange,
    compileSearch,
    matchesFilters,
    matchesSearch,
    getHighlightSegments,
    computeMatchScrollTop,
    createLogStore
  };

  global.LogStreamEngine = api;
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }
})(typeof window !== 'undefined' ? window : globalThis);
