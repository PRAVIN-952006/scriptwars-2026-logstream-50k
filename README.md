# LogStream 50K — Zero-Jank Virtualized Terminal

**Script Wars 2026 · Task #04**  
**Live Demo:** https://scriptwars-2026-logstream-50k-ecru.vercel.app  
Pure Vanilla HTML5, CSS3, and ES6+ JavaScript — zero frameworks, zero virtualizer or chart libraries, zero external dependencies.

## Screenshots & Demo Video

- **[Watch Full Walkthrough Demo Video (`screenshots/demo.mp4`)](screenshots/demo.mp4)**

| Terminal Boot Splash | Live 50,000+ Stream (`56 / 60` DOM Nodes · `60 fps`) |
| :---: | :---: |
| ![Terminal Boot Splash](screenshots/00-splash.png) | ![Live Virtualized Terminal](screenshots/01-live-terminal.png) |

| Level Filter + Regex Search (`1 / N`) + Match-Density Minimap + Log Inspector | `+10K Burst` Stress Test & Graceful Invalid-Regex Handling |
| :---: | :---: |
| ![Regex Search and Log Inspector](screenshots/02-search-regex-inspector.png) | ![Invalid Regex and 10K Burst](screenshots/03-invalid-regex-burst.png) |

## My Approach & Challenges Faced

This task actually hit really close to home for me... I'm a cybersecurity guy (which you can even verify on my GitHub profile), and honestly I've always wanted to solve the real headache of log auditing. Nowadays AI has come along and that's the only relief, or else manually digging through massive audit logs — and doing reconnaissance work too — is a huge pain... and I've also been in practical situations in the PC checking community where you have to hunt through tens of thousands of raw system/event lines fast without your viewer freezing up. Everything in LogStream 50K aligns straight with that real-world problem, so I gave my best to build it like a real, lag-free triage terminal!

When you dump 50,000 log lines straight into the DOM and keep streaming 25 new rows every second, the browser's layout engine chokes almost immediately... even scrolling feels like dragging through mud. So before writing a single line of UI, I split the project into three clean, zero-dependency modules: a deterministic fast log generator (`generator.js`), a pure virtualization + search/filter indexing engine (`engine.js`), and a thin GPU-composited terminal controller (`app.js`).

Instead of destroying and re-creating DOM nodes on every scroll tick, I went with a **fixed pre-allocated DOM pool** of `56` `.log-row` nodes (`MAX_DOM_NODES = 56`, strictly `<= 60` with a 4-node safety margin) and added the exact audit & observability touches I'd actually want during an incident or PC check:

- **Fixed-Pool `translate3d` Virtualizer (`56 / 60` Hard Cap):** `initRowPool()` (`app.js:96-138`) creates 56 `.log-row` elements once at startup and never calls `document.createElement` for a log row again. On scroll, `renderVirtualWindow()` (`app.js:198-263`) shifts the pool via GPU `translate3d(0, ${range.offsetY}px, 0)` (`app.js:216`) and updates each slot's text in place... such that `document.querySelectorAll('.log-row').length` stays locked at `56 <= 60` across 50,000 initial rows, `+10K Burst` spikes, filtering, and even 25% browser zoom-out.
- **Both Optional Tie-Breaker Features Built In:**
  - **Live Regex Search (`.*`) with Graceful Invalid-Regex Handling:** `compileSearch()` (`engine.js:46-81`) wraps `new RegExp(query, 'gi')` in a `try/catch` so incomplete patterns like `[unclosed(` never crash the terminal — instead, `#regexErrorPill` shows the exact syntax error inline and disables Prev/Next safely until the pattern is valid. Both plain keyword and Regex modes match uniformly across `ts`, `level`, `service`, and `message` (`matchesSearch()` at `engine.js:95-113`), and `getHighlightSegments()` (`engine.js:120-165`) guards against zero-length regex matches (`^`, `a*`) so they can never hang the main thread.
  - **Live 60-Second Canvas Error-Rate & Throughput Sparkline:** `renderSparkline()` (`app.js:513-580`) draws a HiDPI-scaled 60-second rolling throughput area (cyan) with an overlaid live error-rate polyline (red) and percentage badge (`#statErrorRate`) directly on an HTML5 `<canvas>` with zero charting libraries, staying visible down to `640px` viewports (`styles.css:1156-1181`).
- **Virtual Scrollbar Match & Error Density Minimap:** During recon or log auditing, you want to see *where* error clusters or regex hits are buried across 50,000+ lines at a glance... so I added a 10px-wide `<canvas id="matchMinimap">` (`index.html:214`) pinned right beside the scrollbar that plots live amber ticks for all `matchPositions` (or red `ERROR` density ticks when no search is active) plus a cyan viewport thumb (`renderMatchMinimap()` at `app.js:415-493`), with click-to-jump and drag-to-scrub (`jumpMinimapFromEvent()` at `app.js:495-511`).
- **Zero-`innerHTML` XSS-Safe Rendering (Verified with Live XSS Probes):** Since I'm coming from cybersecurity, I didn't just claim XSS safety — `generator.js` intentionally injects harmless XSS probe payloads (`<script>alert('xss')</script>` and `<img src=x onerror=alert(1)>`) into the live stream, and `renderCellText()` (`app.js:154-178`) renders timestamps, levels, services, and messages strictly via `textContent`, `document.createTextNode()`, and `<mark class="match-hl">` inside a `DocumentFragment` — zero `innerHTML` anywhere in the codebase.
- **Click-to-Inspect Drawer, `+10K Burst` Stress Button & `.log` Export:** Clicking any virtualized row uses a single delegated listener on `#rowPool` (never per-row listeners) to open the slide-over **Log Inspector** (`openInspector()` at `app.js:692-705`) with ISO timestamp, trace ID, latency, raw XSS-escaped message, and 1-click **Copy JSON**... plus a **`+10K Burst`** stress button such that you can inject 10,000 logs in one click and watch the DOM cap stay frozen at `56 / 60` at `60 fps`.

Main challenges I ran into & solved...
- **Preventing my own auto-scroll from fighting the user's scroll (including scrollbar drags):** At 25 logs/sec, calling `viewport.scrollTop = maxScroll` fires an asynchronous `scroll` event on the viewport. I track `lastProgrammaticScrollTop` alongside `isProgrammaticScroll` (`scrollToBottomProgrammatic()` at `app.js:268-279`); inside `handleViewportScroll()` (`app.js:323-343`), any scroll where `!isProgrammaticScroll || Math.abs(currentTop - lastProgrammaticScrollTop) > 4` (`app.js:325`) is immediately treated as a user scroll even inside the 16ms `rAF` window. Combined with passive `wheel` (`deltaY < 0` at `app.js:790-794`), scrollbar-track `pointerdown` (`app.js:795-800`), and keyboard (`ArrowUp`/`PageUp`/`Home`) listeners, scrolling up or dragging the scrollbar unpins instantly with zero tug-of-war.
- **Long-running streaming memory safety & match cursor sync:** Leaving a 25 logs/sec stream open for hours would eventually grow unbounded in RAM... so `appendBatch()` (`engine.js:219-291`) enforces a bounded ring-buffer (`MAX_LOGS = 200000` at `engine.js:7`), trims the oldest chunk, shifts `matchPositions` down cleanly while decrementing `activeMatchCursor` by `droppedMatches`, and compensates `viewport.scrollTop -= trimmedFiltered * ROW_HEIGHT` (`app.js:594`) so an unpinned user's reading position never jumps.

Finally, I tested everything end to end — ran `node --check` on all three JS files, verified zero external URLs and zero `innerHTML` calls, passed a 14-assertion automated Node.js unit test suite on `generator.js` + `engine.js` (50,000 initial logs in `51ms`, extreme `4000px` 25%-zoom viewport capped at `56 <= 60`, level + service filtering, incremental live append, invalid regex + zero-length regex guard, filtered `computeMatchScrollTop`, first-Enter landing on `1 / N` and Shift+Enter on `N / N`, live match from `0` never showing `0 / 1`, bounded 200K ring-buffer `activeMatchCursor` decrement/clamping, and unified 4-field Regex/plain matching), and verified live streaming, Regex jump-to-match, Match-Density Minimap click-to-jump, `+10K Burst`, Inspector drawer, and Canvas sparkline in Chrome.

## Virtualization & Search Architecture

- **DOM Structure:** `#logViewport` (fixed-height scroll container) → `#virtualSpacer` (`height: filteredLogs.length * 28px` for an exact native scrollbar) → `#rowPool` (`position: absolute; transform: translate3d(0, offsetY, 0); will-change: transform`) holding `56` fixed `28px` `.log-row` nodes with `contain: layout style`, flanked by `<canvas id="matchMinimap">` (`10px` wide) along the right edge of `.viewport-wrap`.
- **Two-Stage Indexing (`engine.js`):**
  1. `state.allLogs` holds all ingested logs (up to `MAX_LOGS = 200000`).
  2. `state.filteredLogs` holds only entries matching the active severity levels (`INFO`, `WARN`, `ERROR`, `DEBUG`) and microservice filter.
  3. `state.matchPositions` stores indices directly into **`state.filteredLogs`** (not `allLogs`), updated incrementally in `O(batch)` during live streaming (`appendBatch()` at `engine.js:219-291`) and re-indexed cleanly on search change (`setSearch()` at `engine.js:309-326`).

## README Questions

### Question 01
> *Show me how you update `.log-row` elements on scroll. Are you reusing a fixed pool of nodes or re-rendering the visible slice, and how do you guarantee it never goes above 60 nodes even if I zoom out?*

I reuse a **fixed pre-allocated pool of 56 `.log-row` DOM nodes** — created once on boot and never created or destroyed on scroll...

1. **One-time pool allocation (`initRowPool()` at `app.js:96-138`):** On startup, I allocate `E.MAX_DOM_NODES` (`56`, defined at `engine.js:5`) `.log-row` elements (each with 6 pre-bound child `<span>` references: `cellLine`, `cellTime`, `cellLevel`, `cellSvc`, `cellLat`, `cellMsg`) and store them in `rowPool[]`. No other function in the entire app creates `.log-row` nodes.
2. **Scroll-time in-place update (`renderVirtualWindow()` at `app.js:198-263`):** Every scroll event schedules a single `requestAnimationFrame` pass (`scheduleRender()` at `app.js:183-191`). Inside `renderVirtualWindow()`, I compute the visible slice via `E.getVisibleRange()` (`app.js:207-214`), position the pool with `dom.rowPool.style.transform = translate3d(0, ${range.offsetY}px, 0)` (`app.js:216`), and loop through the 56 pooled slots (`app.js:221-254`) updating `textContent` (or XSS-safe `<mark>` fragments via `renderCellText()` at `app.js:154-178` across timestamp, level, service, and message) and setting `node.el.hidden = true` on unused trailing slots.
3. **Hard `<= 60` guarantee even at 25% browser zoom (`getVisibleRange()` at `engine.js:16-39`):** Even if you zoom out to 25% on a 4K monitor where `viewportHeight` spikes to `4000px` (`desiredCount = Math.ceil(4000 / 28) + 10 = 153`), `getVisibleRange()` clamps the slice strictly to `maxPool = 56`:

```js
const desiredCount = Math.ceil(safeViewport / rowHeight) + overscan * 2;
const clampedCount = Math.min(maxPool, Math.max(1, desiredCount)); // Hard cap: 56 <= 60
```

Because `rowPool` has a fixed length of `56` and `clampedCount` never exceeds `56`, `document.querySelectorAll('.log-row').length` is mathematically guaranteed to stay `<= 60` at any zoom level or screen resolution.

### Question 02
> *While 25 new logs are coming in every second, how does your code know the difference between me scrolling up and your own auto-scroll? Also, how does "Next Match" figure out the exact `scrollTop` when a level filter is turned on?*

**1. Distinguishing user scroll-up from programmatic auto-scroll:**  
Whenever live logs arrive while `stickyAutoScroll === true`, `ingestBatch()` (`app.js:585-605`) calls `scrollToBottomProgrammatic()` (`app.js:268-279`), which sets `isProgrammaticScroll = true`, assigns `dom.logViewport.scrollTop = maxScroll`, records `lastProgrammaticScrollTop = dom.logViewport.scrollTop`, and clears the flag on the next `requestAnimationFrame`:

```js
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
```

When the browser fires the `scroll` event into `handleViewportScroll()` (`app.js:323-343`), it checks `const isUserScroll = !isProgrammaticScroll || Math.abs(currentTop - lastProgrammaticScrollTop) > 4;` (`app.js:325`). My own auto-scroll matches `lastProgrammaticScrollTop` and is ignored, while any user scroll or scrollbar drag moving more than `4px` away immediately breaks through (even within the 16ms `rAF` window), checks `distFromBottom > STICKY_THRESHOLD_PX` (`36px`, `engine.js:8`), calls `setStickyAutoScroll(false)` (`app.js:337`), and reveals the **Jump to Latest** button (`+N new`). On top of that, a passive `wheel` listener (`app.js:790-794`), scrollbar-track `pointerdown` listener (`e.clientX >= rect.right - 20` at `app.js:795-800`), and keyboard listener (`ArrowUp`/`PageUp`/`Home` at `app.js:976-977`) unpin immediately on upward intent such that a 25/sec live batch can never fight the user.

**2. Computing exact `scrollTop` for "Next Match" when a level filter is active:**  
Search matches are never indexed against the raw 50,000+ `allLogs` array... both `rebuildFilteredAndMatches()` (`engine.js:194-217`) and `setSearch()` (`engine.js:309-326`) scan **`state.filteredLogs`** (the post-severity, post-service filtered array), store each match's **filtered row index** in `state.matchPositions`, and initialize `activeMatchCursor = -1` (showing `N matches` until the user steps in).

When you click **Next** (or press `Enter`), `stepToMatch(1)` (`app.js:675-679`) advances `activeMatchCursor` from `-1` to `0` (`1 / N` on first Enter, or `N / N` on `Shift+Enter`, wrapping modulo `matchPositions.length` in `stepMatch()` at `engine.js:328-337`) and passes that `filteredIdx` into `jumpToActiveMatch()` (`app.js:653-673`) → `computeMatchScrollTop()` (`engine.js:171-176`):

```js
function computeMatchScrollTop(filteredRowIndex, rowHeight, viewportHeight, totalFilteredCount) {
  if (filteredRowIndex < 0 || totalFilteredCount <= 0) return 0;
  const maxScroll = Math.max(0, totalFilteredCount * rowHeight - viewportHeight);
  const centered = filteredRowIndex * rowHeight - Math.floor((viewportHeight - rowHeight) / 2);
  return Math.max(0, Math.min(maxScroll, centered));
}
```

Because `filteredRowIndex` is the exact position inside `filteredLogs` and the virtual spacer height is `filteredLogs.length * 28`, multiplying `filteredRowIndex * 28` and subtracting half the viewport height lands the matched row dead-center on screen — regardless of how many `INFO`, `DEBUG`, or `WARN` rows are filtered out. `jumpToActiveMatch()` also automatically unpins `stickyAutoScroll` (`app.js:658-660`) such that incoming live logs do not yank you away from the match.

## Future Extensions (Beyond Scope)

If I extend LogStream 50K into a full cybersecurity audit & recon workbench, here are the upgrades I would build next...

- **Web Worker Background Indexing & Threat IOC Signatures:** Moving regex search and IOC (IP/hash/CVE/payload) pattern matching over 500,000+ logs onto a dedicated Web Worker such that scanning huge audit dumps never touches main-thread frame time.
- **Drag-and-Drop Real `.log` / `.evtx` / `.jsonl` File Ingestion:** Letting security analysts and PC-check reviewers drop real system, Nginx, Docker, or Windows Event exports straight into the terminal for instant zero-jank triage.
- **Saved Filter Presets & Multi-Trace Timeline View:** Clicking a `traceId` in the Log Inspector to isolate every microservice hop for that single request in chronological order.

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `/` or `Ctrl/Cmd+K` | Focus search input |
| `Enter` / `Shift+Enter` | Jump to Next (`1 / N`) / Previous (`N / N`) match |
| `Alt+R` | Toggle Regular Expression (`.*`) search mode |
| `Space` | Pause / Resume live 25 logs/sec stream |
| `End` | Jump to Latest (re-pin sticky auto-scroll) |
| `Click minimap` | Jump directly to that fraction of the virtualized stream |
| `Click any row` | Open slide-over Log Inspector drawer |
| `?` | Open Shortcuts & Architecture modal |
| `Esc` | Close modal, inspector drawer, or blur search |

## Running Locally

No build step or server is required — you can open `index.html` directly in any modern browser, or serve the folder locally:

```sh
python3 -m http.server 8085
```

Then open `localhost:8085` in Chrome, Edge, or Firefox and click **Launch Live Terminal** (or press `Enter`).
