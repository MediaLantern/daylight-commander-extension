// Page-side worker for photos.google.com to handle all the DOM operations.
// Note that we currently look for data-media-key, and track selections on the
// aria-checked property.

(() => {
  // Tolerate reloads by cleaning up any previous listeners
  if (window.__dcPhotosListener) {
    try {
      chrome.runtime.onMessage.removeListener(window.__dcPhotosListener);
    } catch {
      // NOOP
    }
  }

  const MONTHS = "Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec";
  const EXACT_SIZE_RE = /^(\d+(?:[.,]\d+)?)\s*(KB|MB|GB|TB)$/i;
  const SIZE_RE = /(\d+(?:[.,]\d+)?)\s*(KB|MB|GB|TB)\b/i;
  const NOT_TRASH = /cancel|close|clear|deselect|back|undo|exit|select all/i;
  const IS_TRASH = /^(move to (trash|bin)|delete|trash)$/i;
  const DATE_PATTERNS = [
    new RegExp(
      `\\b(?:${MONTHS})[a-z]*\\.?\\s+\\d{1,2},?\\s+\\d{4}` +
        `(?:,?\\s+\\d{1,2}:\\d{2}(?::\\d{2})?\\s*(?:AM|PM)?)?`,
      "i"
    ),
    new RegExp(
      `\\b\\d{1,2}\\s+(?:${MONTHS})[a-z]*\\.?\\s+\\d{4}` +
        `(?:,?\\s+\\d{1,2}:\\d{2}(?::\\d{2})?)?`,
      "i"
    ),
    /\b\d{4}-\d{2}-\d{2}(?:[ T]\d{2}:\d{2}(?::\d{2})?)?\b/,
  ];


  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  function parseSize(text) {
    const m = SIZE_RE.exec(text || "");
    if (!m) return 0;
    const n = parseFloat(m[1].replace(",", "."));
    const mult = { KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12 }[m[2].toUpperCase()];
    return Math.round(n * mult);
  }

  // Sizes come from text notes that look like "543.1 MB"
  function sizeTextIn(tile) {
    const walker = document.createTreeWalker(tile, NodeFilter.SHOW_TEXT);
    let node;
    while ((node = walker.nextNode())) {
      const t = (node.textContent || "").trim();
      if (EXACT_SIZE_RE.test(t)) return t;
    }

    // Sometimes the size is next to the tile for reasons
    const parent = tile.parentElement;
    if (parent) {
      const w2 = document.createTreeWalker(parent, NodeFilter.SHOW_TEXT);
      while ((node = w2.nextNode())) {
        const t = (node.textContent || "").trim();
        if (EXACT_SIZE_RE.test(t)) return t;
      }
    }

    return "";
  }

  function tiles() {
    return [...document.querySelectorAll("[data-media-key]")];
  }

  function tileFor(mediaKey) {
    return document.querySelector(`[data-media-key="${CSS.escape(mediaKey)}"]`);
  }

  // Google's selection count doesn't update instantly so we need to poll it before we act
  async function waitForSelectionCount(target, ms = 1200) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if ((selectionCount() ?? 0) >= target) return true;
      await sleep(50);
    }

    return (selectionCount() ?? 0) >= target;
  }

  function checkboxIn(tile) {
    if (tile.matches('[role="checkbox"]')) return tile;
    return (
      tile.querySelector('[role="checkbox"]') ||
      tile.querySelector("[aria-checked]")
    );
  }

  // Make sure the scroll region is ready for us
  let cachedScroller = null;
  function scroller() {
    if (cachedScroller && document.contains(cachedScroller)) return cachedScroller;
    const before = window.scrollY;
    window.scrollBy(0, 200);

    if (window.scrollY !== before) {
      window.scrollTo(0, before);
      cachedScroller = document.scrollingElement;
      return cachedScroller;
    }
    
    for (const div of document.querySelectorAll("div")) {
      if (div.clientHeight > 400 && div.scrollHeight - div.clientHeight > 1000) {
        cachedScroller = div;
        return cachedScroller;
      }
    }

    cachedScroller = document.scrollingElement;
    return cachedScroller;
  }

  function scrollPos() {
    const el = scroller();
    return el === document.scrollingElement ? window.scrollY : el.scrollTop;
  }

  async function scrollToTop() {
    const el = scroller();
    if (el === document.scrollingElement) window.scrollTo(0, 0);
    else el.scrollTop = 0;
    await sleep(600);
  }

  async function scrollBy(amount) {
    const el = scroller();
    if (el === document.scrollingElement) window.scrollBy(0, amount);
    else el.scrollTop += amount;
    await sleep(280);
  }

  // Have we reached the bottom of the scroll?
  async function reachedBottom(before) {
    if (scrollPos() !== before) return false;
    await sleep(600);
    return scrollPos() === before;
  }

  // The Photos DOM is inconsistent and we found a mix of locations where things 
  // like the date would appear. Pull out everything relevant and let the caller
  // decide.
  function textCandidates(tile) {
    const out = [];
    const push = (s) => {
      const t = (s || "").replace(/\s+/g, " ").trim();
      if (t) out.push(t);
    };

    push(tile.getAttribute("aria-label"));
    push(tile.getAttribute("title"));
    push(tile.querySelector("img")?.getAttribute("alt"));

    for (const el of tile.querySelectorAll("[aria-label],[title]")) {
      push(el.getAttribute("aria-label"));
      push(el.getAttribute("title"));
    }

    let anc = tile.parentElement;
    for (let i = 0; i < 3 && anc; i++, anc = anc.parentElement) {
      push(anc.getAttribute("aria-label"));
      push(anc.getAttribute("title"));
    }

    return out;
  }

  function parseDate(text) {
    for (const re of DATE_PATTERNS) {
      const m = re.exec(text);
      if (!m) continue;
      const ms = Date.parse(m[0]);
      if (!Number.isNaN(ms)) {
        return { ms, hasTime: /\d{1,2}:\d{2}/.test(m[0]) };
      }
    }

    return null;
  }

  // Capture dates are text nodes next to the size e.g.
  //   <div class="NKihpc">Jun 16, 2023</div>
  function dateIn(tile) {
    const walker = document.createTreeWalker(tile, NodeFilter.SHOW_TEXT);
    
    let node;
    while ((node = walker.nextNode())) {
      const t = (node.textContent || "").trim();
      if (!t || t.length > 48) continue;
      const hit = parseDate(t);
      if (hit) return hit;
    }

    return null;
  }

  function takenFrom(candidates) {
    for (const text of candidates) {
      const hit = parseDate(text);
      if (hit) return hit;
    }

    return null;
  }

  // We don't get filenames in the list - we learn those at download. So we just try to 
  // figure out a descriptive label to use as a fallback for now.
  function labelFrom(candidates) {
    let best = "";
    for (const t of candidates) {
      if (/^(select|photo|video|item|open|play)$/i.test(t)) continue;
      if (t.length > best.length) best = t;
    }
    return best.slice(0, 120);
  }

  async function scan(report) {
    const seen = new Map();
    let stable = 0;
    let rounds = 0;
    
    const el = scroller();
    if (el === document.scrollingElement) window.scrollTo(0, 0);
    else el.scrollTop = 0;
    
    await sleep(500);

    while (stable < 6 && rounds < 4000) {
      rounds += 1;
      let added = 0;
      for (const tile of tiles()) {
        const key = tile.getAttribute("data-media-key");
        if (!key || seen.has(key)) continue;
        const sizeText = sizeTextIn(tile);
        const candidates = textCandidates(tile);
        const taken = dateIn(tile) || takenFrom(candidates);
       
        // A tile with neither a size nor a date is scaffolding, not a photo.
        // Recording it just fills the list with unusable 0 B rows.
        if (!sizeText && !taken) continue;
        seen.set(key, {
          media_key: key,
          label: labelFrom(candidates),
          size_text: sizeText,
          size_bytes: parseSize(sizeText),
          taken_ms: taken ? taken.ms : 0,
          // Google captions most grids with a bare date; saying 00:00:00
          // would invent a precision the page never gave us.
          taken_has_time: taken ? taken.hasTime : false,
        });
        added += 1;
      }

      stable = added === 0 ? stable + 1 : 0;
      if (report && rounds % 2 === 0) report(seen.size);

      await scrollBy(window.innerHeight * 0.8);
    }

    const all = [...seen.values()];
    return {
      items: all,
      withSize: all.filter((i) => i.size_bytes > 0).length,
      withDate: all.filter((i) => i.taken_ms > 0).length,
      
      // A sample of raw labels, so a failed date parse is diagnosable
      // without another round of guessing.
      sampleLabels: all
        .slice(0, 3)
        .map((i) => i.label)
        .filter(Boolean),
    };
  }

  function pressShiftD() {
    // We drive Photos' download shortcut (shift-D)
    for (const target of [document, document.body]) {
      for (const type of ["keydown", "keyup"]) {
        target.dispatchEvent(
          new KeyboardEvent(type, {
            key: "D",
            code: "KeyD",
            keyCode: 68,
            which: 68,
            shiftKey: true,
            bubbles: true,
            cancelable: true,
          })
        );
      }
    }
  }

  async function openAndDownload(mediaKey) {
    // The list is virtualized so we have to scroll to make items appear to find them
    let tile = tileFor(mediaKey);
    if (!tile) {
      // Sweep from the top to make sure we don't miss an item we scrolled past already
      await scrollToTop();
      tile = tileFor(mediaKey);
      let guard = 0;
      while (!tile && guard < 3000) {
        guard += 1;
        const before = scrollPos();
        await scrollBy(window.innerHeight * 0.9);
        tile = tileFor(mediaKey);
        if (!tile && (await reachedBottom(before))) break;
      }
    }

    // If we still didn't find it, do the best we can to fail soft
    if (!tile) {
      return {
        ok: false,
        error: `item not found anywhere in this view (${location.pathname}, ${tiles().length} tiles rendered)`,
      };
    }

    const link = tile.closest("a[href]") || tile.querySelector("a[href]");
    (link || tile).click();
    
    await sleep(1200);
    pressShiftD();

    return { ok: true };
  }

  // Try to stop Google from auto-playing the item. This seems to only work about
  // half the time...
  // TODO: Definitely needs more work
  function hushMedia(ms = 12000) {
    // First try to hook the play event
    const onPlay = (e) => {
      const el = e.target;
      if (el && typeof el.pause === "function") {
        el.autoplay = false;
        el.pause();
      }
    };
    document.addEventListener("play", onPlay, true);

    // Then try to just find the video
    const hush = () => {
      for (const v of document.querySelectorAll("video")) {
        v.autoplay = false;
        if (!v.paused) v.pause();
      }
    };
    hush();

    const sweep = setInterval(hush, 200);
    setTimeout(() => {
      clearInterval(sweep);
      document.removeEventListener("play", onPlay, true);
    }, ms);
  }

  // Download the item we're looking at
  function triggerDownload(mediaKey) {
    if (!location.pathname.includes(mediaKey)) {
      return {
        ok: false,
        error: `the page went to ${location.pathname} instead of the requested item`,
      };
    }

    // No need to await these
    hushMedia();
    pressShiftD();

    return { ok: true };
  }

  function closeViewer() {
    document.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Escape",
        code: "Escape",
        keyCode: 27,
        which: 27,
        bubbles: true,
        cancelable: true,
      })
    );
    return { ok: true };
  }


  function clickableLabel(el) {
    return (el.getAttribute("aria-label") || el.textContent || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  // They went old-school with the layout, with both compact and wide variants in the
  // DOM and CSS to hide/show for responsiveness. We need to click the correct one.
  function isVisible(el) {
    if (!el) return false;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    const style = getComputedStyle(el);
    return style.visibility !== "hidden" && style.display !== "none";
  }

  function visibleButtonIn(root) {
    if (!root) return null;

    const buttons = root.matches?.('button,[role="button"]')
      ? [root]
      : [...root.querySelectorAll('button,[role="button"]')];
    return buttons.find(isVisible) || null;
  }

  // Fingers cross this doesn't change...
  function findTrashButton() {
    for (const wrap of document.querySelectorAll("[data-delete-origin]")) {
      const btn = visibleButtonIn(wrap);
      if (btn) return btn;
    }

    for (const el of document.querySelectorAll('button,[role="button"]')) {
      const label = (el.getAttribute("aria-label") || "").trim();
      if (!label || NOT_TRASH.test(label)) continue;
      if (IS_TRASH.test(label) && isVisible(el)) return el;
    }

    return null;
  }

  function findClearSelectionButton() {
    for (const el of document.querySelectorAll('button,[role="button"]')) {
      const label = (el.getAttribute("aria-label") || "").trim();
      if (/^clear selection$/i.test(label) && isVisible(el)) return el;
    }
    return null;
  }

  // The disappearance of the "3 selected" element is the best sign it's done.
  function selectionCount() {
    for (const el of document.querySelectorAll("div,span")) {
      // No word boundary after "selected": the readout runs straight into
      // the size, giving "3 selected289 MB", and \b never matched there.
      const m = /^(\d+)\s+selected/.exec((el.textContent || "").trim());
      if (m && el.children.length <= 2) return Number(m[1]);
    }
    return null;
  }

  // This is more to help troubleshoot if the DOM changes
  function toolbarLabels() {
    const out = [];
    for (const el of document.querySelectorAll('button,[role="button"]')) {
      const label = clickableLabel(el);
      if (label && label.length < 40 && !out.includes(label)) out.push(label);
      if (out.length >= 18) break;
    }
    return out;
  }

  // Look for the "Are you sure?" modal.
  function confirmationBox() {
    const byRole = [
      ...document.querySelectorAll('[role="dialog"],[role="alertdialog"]'),
    ].find(isVisible);
    if (byRole) return byRole;

    for (const el of document.querySelectorAll("div,span")) {
      if (el.children.length > 12 || !isVisible(el)) continue;
      const buttons = [...el.querySelectorAll('button,[role="button"]')].filter(
        isVisible
      );

      if (buttons.length < 2 || buttons.length > 4) continue;
      const labels = buttons.map(clickableLabel);
      if (
        labels.some((l) => /^cancel$/i.test(l)) &&
        labels.some((l) => IS_TRASH.test(l))
      ) {
        return el;
      }
    }

    return null;
  }

  // Say yes please...
  async function confirmTrash(ms = 5000) {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      const box = confirmationBox();
      if (box) {
        for (const el of box.querySelectorAll('button,[role="button"]')) {
          const label = clickableLabel(el);
          if (!label || NOT_TRASH.test(label)) continue;
          if (IS_TRASH.test(label) && isVisible(el)) {
            el.click();
            return true;
          }
        }
      }
      await sleep(200);
    }

    return false;
  }

  // Trashes the item showing, which is sometimes (often) needed if it's not on the grid.
  async function trashHere(mediaKey) {
    if (!location.pathname.includes(mediaKey)) {
      return {
        ok: false,
        gone: true,
        error: `the item's own page went to ${location.pathname} instead`,
      };
    }

    // Open the item page
    hushMedia();
    const trash = findTrashButton();
    if (!trash) {
      return {
        ok: false,
        error: `no trash control on the item page. Controls: ${toolbarLabels().join(" | ")}`,
      };
    }

    trash.click();
    const confirmed = await confirmTrash();
    if (!confirmed && confirmationBox()) {
      return {
        ok: false,
        error: "a confirmation is open but its trash control could not be identified",
      };
    }
    await sleep(1200);
    
    // Try to confirm...
    for (let i = 0; i < 20; i += 1) {
      if (!location.pathname.includes(mediaKey)) return { ok: true };
      await sleep(250);
    }
    return { ok: false, error: "clicked trash but the viewer is still on the item" };
  }

  async function selectAndTrash(mediaKeys) {
    const wanted = new Set(mediaKeys);
    const selected = [];

    // Clear any existing selection so we never trash something unasked.
    const clearBtn = findClearSelectionButton();
    if (clearBtn) {
      clearBtn.click();
      await sleep(400);
    } else {
      for (const tile of tiles()) {
        const box = checkboxIn(tile);
        if (box && box.getAttribute("aria-checked") === "true") {
          box.click();
          await sleep(40);
        }
      }
    }

    // We don't know where the item will be and the list can change too so
    // we have to scan down each time to be safe.
    await scrollToTop();
    let guard = 0;
    const seenKeys = new Set();
    let matchedButUnclickable = 0;
    let sampleSeenKey = "";

    while (selected.length < wanted.size && guard < 3000) {
      guard += 1;
      for (const tile of tiles()) {
        const key = tile.getAttribute("data-media-key");
        if (!key) continue;
        seenKeys.add(key);
        if (!sampleSeenKey) sampleSeenKey = key;
        if (!wanted.has(key) || selected.includes(key)) continue;

        const box = checkboxIn(tile);
        if (!box) {
          matchedButUnclickable += 1;
          continue;
        }

        // Already selected
        if (box.getAttribute("aria-checked") === "true") {
          selected.push(key);
          continue;
        }

        // Select it via a click
        const before = selectionCount() ?? 0;
        box.click();
        if (await waitForSelectionCount(before + 1)) {
          selected.push(key);
          chrome.runtime
            .sendMessage({
              type: "status",
              text: `Selecting ${selected.length}/${wanted.size} to trash...`,
            })
            .catch(() => {});
        } else {
          matchedButUnclickable += 1;
        }
      }

      if (selected.length >= wanted.size) break;
      const before = scrollPos();
      await scrollBy(window.innerHeight * 0.8);
      
      if (await reachedBottom(before)) break;
    }

    // We report as unseen not gone. It could have been pushed below new items.
    const unseen = [...wanted].filter((k) => !seenKeys.has(k));

    if (selected.length === 0) {
      return {
        ok: unseen.length === wanted.size,
        unseen,
        trashed: [],
        error:
          unseen.length === wanted.size
            ? `none of them are in ${location.pathname}`
            : `saw ${wanted.size - unseen.length} of them but their checkboxes would not tick (${matchedButUnclickable} attempts)`,
      };
    }

    const trash = findTrashButton();
    if (!trash) {
      // Keep it selected in case the user wants to try manually
      return {
        ok: false,
        error:
          `selected ${selected.length} items but found no trash button. ` +
          `Controls on screen: ${toolbarLabels().join(" | ")}`,
      };
    }

    const before = selectionCount();
    trash.click();
    
    await confirmTrash();
    await sleep(1200);

    // Try to verify it all "worked"
    const after = selectionCount();
    const exitedSelection = after === null || (before !== null && after < before);
    const stillPresent = selected.filter((k) => tileFor(k));
    if (!exitedSelection && stillPresent.length === selected.length) {
      return {
        ok: false,
        error:
          `clicked "${clickableLabel(trash)}" but ${selected.length} items are still selected. ` +
          `Controls on screen: ${toolbarLabels().join(" | ")}`,
      };
    }
    return { ok: true, trashed: selected, unseen };
  }

  // The progress overlay is in a shadow root, so styling needs a bit of a dance
  // and document.querySelectorAll can't see it.
  const OVERLAY_ID = "dc-overlay-host";

  function overlayRoot() {
    const existing = document.getElementById(OVERLAY_ID);
    if (existing?.shadowRoot) return existing.shadowRoot;

    const host = document.createElement("div");
    host.id = OVERLAY_ID;
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        .card {
          position: fixed; right: 16px; bottom: 16px; width: 300px;
          z-index: 2147483647; box-sizing: border-box;
          font: 13px/1.45 system-ui, -apple-system, sans-serif; color: #e8e8ea;
          background: #202124; border: 1px solid #3c4043; border-radius: 10px;
          box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45); padding: 14px 16px;
        }
        .title { font-weight: 600; margin-bottom: 6px; }
        .text { color: #bdc1c6; overflow-wrap: anywhere; }
        .sub {
          margin-top: 4px;
          color: #8ab4f8;
          font-variant-numeric: tabular-nums;
          min-height: 1.45em;
        }
        .bar {
          height: 6px; background: #3c4043; border-radius: 3px;
          margin: 10px 0 8px; overflow: hidden;
        }
        .fill { height: 100%; width: 0%; background: #8ab4f8; transition: width 0.2s; }
        .row { display: flex; align-items: center; justify-content: space-between; gap: 10px; }
        .count { color: #9aa0a6; font-variant-numeric: tabular-nums; }
        .warn { color: #9aa0a6; margin-top: 10px; }
        button {
          font: inherit; color: #e8e8ea; background: #3c4043; border: 0;
          border-radius: 6px; padding: 5px 12px; cursor: pointer;
        }
        button:hover:enabled { background: #4a4d51; }
        button:disabled { opacity: 0.6; cursor: default; }
      </style>
      <div class="card">
        <div class="title">Daylight Commander</div>
        <div class="text"></div>
        <div class="sub"></div>
        <div class="bar"><div class="fill"></div></div>
        <div class="row"><span class="count"></span><button type="button">Cancel</button></div>
        <div class="warn">Please do not touch this tab while operations are running.</div>
      </div>`;
    root.querySelector("button").addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "cancelRun" }).catch(() => {});
    });
    document.documentElement.appendChild(host);
    return root;
  }

  function showOverlay(patch) {
    if (!patch.show) {
      document.getElementById(OVERLAY_ID)?.remove();
      return { ok: true };
    }

    const root = overlayRoot();
    const total = Number(patch.total) || 0;
    const done = Number(patch.done) || 0;
    root.querySelector(".text").textContent = patch.text || "";
    
    // We don't get a real progress indication, so we just try to simulate
    // so things so we don't look hung.
    root.querySelector(".sub").textContent = patch.sub || "";
    root.querySelector(".count").textContent = total ? `${done} of ${total}` : "";

    // The bar follows the current file
    const frac =
      typeof patch.frac === "number"
        ? Math.max(0, Math.min(1, patch.frac))
        : total
          ? Math.max(0, done - 1) / total
          : 0;
    root.querySelector(".fill").style.width = `${Math.round(frac * 100)}%`;

    // If we're mid-item we let it be
    const btn = root.querySelector("button");
    btn.disabled = !patch.stoppable;
    btn.textContent = patch.stoppable ? "Cancel" : "Cancelling...";
    
    return { ok: true };
  }

  // The confirmation dialog is the same (shadow DOM)
  const ASK_ID = "dc-ask-host";

  function showAsk(patch) {
    document.getElementById(ASK_ID)?.remove();
    if (!patch.show) return { ok: true };

    const host = document.createElement("div");
    host.id = ASK_ID;
    const root = host.attachShadow({ mode: "open" });
    root.innerHTML = `
      <style>
        .card {
          position: fixed; right: 16px; bottom: 16px; width: 320px;
          z-index: 2147483647; box-sizing: border-box;
          font: 13px/1.45 system-ui, -apple-system, sans-serif; color: #e8e8ea;
          background: #202124; border: 1px solid #3c4043; border-radius: 10px;
          box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45); padding: 14px 16px;
        }
        .title { font-weight: 600; margin-bottom: 6px; }
        .text { color: #bdc1c6; }
        .warn { color: #9aa0a6; margin-top: 8px; }
        .row { display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px; }
        button {
          font: inherit; color: #e8e8ea; background: #3c4043; border: 0;
          border-radius: 6px; padding: 6px 14px; cursor: pointer;
        }
        button.primary { background: #8ab4f8; color: #202124; font-weight: 600; }
        button:hover { filter: brightness(1.12); }
      </style>
      <div class="card">
        <div class="title">Daylight Commander</div>
        <div class="text"></div>
        <div class="warn">It will drive this tab, so leave it alone once it starts.</div>
        <div class="row">
          <button type="button" class="later">Not now</button>
          <button type="button" class="primary">Start</button>
        </div>
      </div>`;

    root.querySelector(".text").textContent = patch.text || "";
    const answer = (start) => {
      host.remove();
      chrome.runtime
        .sendMessage({ type: "offerAnswer", start, waiting: patch.waiting ?? 0 })
        .catch(() => {});
    };

    root.querySelector(".primary").addEventListener("click", () => answer(true));
    root.querySelector(".later").addEventListener("click", () => answer(false));
    document.documentElement.appendChild(host);

    return { ok: true };
  }

  const listener = (msg, _sender, sendResponse) => {
    (async () => {
      try {
        if (msg.type === "scan") {
          const r = await scan((n) =>
            chrome.runtime.sendMessage({ type: "scanProgress", count: n }).catch(() => {})
          );
          sendResponse({
            ok: true,
            items: r.items,
            withSize: r.withSize,
            withDate: r.withDate,
            sampleLabels: r.sampleLabels,
          });
        } else if (msg.type === "download") {
          sendResponse(await openAndDownload(msg.mediaKey));
        } else if (msg.type === "triggerDownload") {
          sendResponse(triggerDownload(msg.mediaKey));
        } else if (msg.type === "trashHere") {
          sendResponse(await trashHere(msg.mediaKey));
        } else if (msg.type === "closeViewer") {
          sendResponse(closeViewer());
        } else if (msg.type === "selectAndTrash") {
          sendResponse(await selectAndTrash(msg.mediaKeys));
        } else if (msg.type === "overlay") {
          // Starting work takes the offer down with it.
          if (msg.show) document.getElementById(ASK_ID)?.remove();
          sendResponse(showOverlay(msg));
        } else if (msg.type === "ask") {
          sendResponse(showAsk(msg));
        } else {
          sendResponse({ ok: false, error: `unknown request: ${msg.type}` });
        }
      } catch (e) {
        sendResponse({ ok: false, error: String(e.message || e) });
      }
    })();
    return true;
  };

  window.__dcPhotosListener = listener;
  chrome.runtime.onMessage.addListener(listener);
})();
