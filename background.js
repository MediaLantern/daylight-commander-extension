// Service worker - pairing config, desktop bridge, download watcher, etc

// We have a few ports we try in case the first is taken
const CANDIDATE_PORTS = [8787, 8788, 8789];
const DEFAULTS = { port: 8787, token: "", paired: false };
const LARGE_ITEMS_URL = "https://photos.google.com/quotamanagement/large";
const ITEM_URL = "https://photos.google.com/photo/";

async function cfg() {
  const c = await chrome.storage.local.get(DEFAULTS);
  return { ...DEFAULTS, ...c };
}

// Try to auto-discover where the app is
async function discoverPort(preferred) {
  const order = [preferred, ...CANDIDATE_PORTS].filter(
    (p, i, a) => p && a.indexOf(p) === i
  );

  for (const port of order) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`);
      const body = await res.json();
      if (body.app === "daylight-commander") return port;
    } catch {
      // Nope, keep trying...
    }
  }

  return null;
}

async function request(port, token, path, options) {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    ...options,
    headers: {
      "content-type": "application/json",
      "x-dc-token": token,
      ...(options?.headers || {}),
    },
  });

  if (!res.ok) throw new Error(`app returned ${res.status} for ${path}`);

  return res.json();
}

async function api(path, options = {}) {
  const c = await cfg();
  try {
    return await request(c.port, c.token, path, options);
  } catch (e) {
    // See if the port changed
    const found = await discoverPort(c.port);
    if (found === null || found === c.port) throw e;
    await chrome.storage.local.set({ port: found });
    return request(found, c.token, path, options);
  }
}

// Workaround for Chrome's "Download multiple files?" prompt. We can't click it, but we
// can get a permission that skips it.
async function allowMultipleDownloads() {
  try {
    await chrome.contentSettings.automaticDownloads.set({
      primaryPattern: "https://photos.google.com/*",
      setting: "allow",
    });
    return true;
  } catch (e) {
    // Older browser or the permission was declined. Nothing we can do.
    return false;
  }
}

async function photosTab() {
  // If the user already has Photos open, use it.
  const [active] = await chrome.tabs.query({ active: true, currentWindow: true });
  if (active?.url?.startsWith("https://photos.google.com/")) return active.id;

  const all = await chrome.tabs.query({ url: "https://photos.google.com/*" });
  if (!all.length) throw new Error("Open photos.google.com in a tab first");

  const live = all.find((t) => !t.discarded && t.status === "complete") || all[0];
  if (live.discarded) {
    throw new Error(
      "The photos.google.com tab is asleep; click it once to wake it, then retry"
    );
  }
  
  return live.id;
}

// sendMessage's callback doesn't fire in some cases like the listener disappearing.
// We use a timeout to avoid getting stuck.
function sendOnce(tabId, msg, timeoutMs) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (out) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(out);
    };

    const timer = setTimeout(
      () =>
        done({
          ok: false,
          error: `the page did not answer within ${Math.round(timeoutMs / 1000)}s`,
        }),
      timeoutMs
    );

    // TWe need to be sure we target the top frame because Photos uses IFRAMEs heavily
    chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }, (reply) => {
      if (chrome.runtime.lastError) {
        done({ ok: false, error: chrome.runtime.lastError.message });
      } else {
        done(reply || { ok: false, error: "no reply from the page" });
      }
    });
  });
}

// Various operations need different timeouts
const PAGE_TIMEOUTS = {
  scan: 30 * 60_000,
  selectAndTrash: 10 * 60_000,
  download: 2 * 60_000,
};

const DEFAULT_PAGE_TIMEOUT = 60_000;

const NO_RECEIVER = /receiving end does not exist|could not establish connection/i;

// Talk to the page. Inject the content script if we don't get a response. Note that
// this self-heals the listener but also dumps any previously sent messages.
async function toContent(tabId, msg) {
  const timeout = PAGE_TIMEOUTS[msg.type] ?? DEFAULT_PAGE_TIMEOUT;
  const first = await sendOnce(tabId, msg, timeout);
  if (first.ok || !NO_RECEIVER.test(first.error || "")) return first;

  try {
    await chrome.scripting.executeScript({
      target: { tabId, allFrames: false },
      files: ["content.js"],
    });
  } catch (e) {
    let where = "";
    try {
      const tab = await chrome.tabs.get(tabId);
      where = ` (tab: ${tab.url ?? "unknown"})`;
    } catch {
      // Tab vanished; the message below still says enough.
    }

    return {
      ok: false,
      error: `could not run in the page${where}: ${e.message}`,
    };
  }

  await new Promise((r) => setTimeout(r, 250));

  const reply = await sendOnce(tabId, msg, timeout);
  if (!reply.ok && NO_RECEIVER.test(reply.error || "")) {
    return {
      ok: false,
      error:
        "the page did not answer. Reload the photos.google.com tab and try again",
    };
  }

  return reply;
}

let inFlight = null;

// Watches for a download completing. Distinguishes non-started from pending items.
function watchDownload(startMs = 20000, completeMs = 900000) {
  let settled = false;
  let watched = null;
  let resolveResult;
  const result = new Promise((r) => (resolveResult = r));

  const onCreated = (item) => {
    if (watched === null) watched = item.id;
  };

  const finish = (out) => {
    if (settled) return;
    settled = true;
    clearTimeout(startTimer);
    clearTimeout(completeTimer);
    chrome.downloads.onCreated.removeListener(onCreated);
    chrome.downloads.onChanged.removeListener(onChanged);
    resolveResult(out);
  };

  const startTimer = setTimeout(() => {
    if (watched !== null) return;
    finish({
      ok: false,
      error:
        "the download never started. Check the browser for a \"Download multiple files\" prompt and allow it",
    });
  }, startMs);

  const completeTimer = setTimeout(() => {
    finish({ ok: false, error: "the download did not finish in time" });
  }, completeMs);

  async function onChanged(delta) {
    // Anything that is not the download we started is somebody else's.
    if (settled || watched === null || delta.id !== watched) return;
    if (delta.error?.current) {
      finish({ ok: false, error: `the download failed: ${delta.error.current}` });
      return;
    }
    if (!delta.state || delta.state.current !== "complete") return;
    const [item] = await chrome.downloads.search({ id: delta.id });
    if (!item) return;
    finish({
      ok: true,
      path: item.filename,
      bytes: item.fileSize >= 0 ? item.fileSize : item.totalBytes,
      mime: item.mime,
    });
  }

  chrome.downloads.onCreated.addListener(onCreated);
  chrome.downloads.onChanged.addListener(onChanged);
  return {
    result,
    id: () => watched,
    abandon: () => finish({ ok: false, error: "the download was abandoned" }),
  };
}

function mb(bytes) {
  return `${(bytes / 1e6).toFixed(1)} MB`;
}

// Loops

let running = false;
let lastStatus = "idle";
let cancelRequested = false;
let progress = { done: 0, total: 0 };
let sub = "";
let frac = null;
let runGen = 0;

// Keep the service worker from being killed by the 30-second idle timer while
// we wait on downloads to complete. API calls reset it.
let awakeTimer = null;
function keepAwake(on) {
  if (on && awakeTimer === null) {
    awakeTimer = setInterval(() => {
      chrome.runtime.getPlatformInfo().catch(() => {});
    }, 20000);
  } else if (!on && awakeTimer !== null) {
    clearInterval(awakeTimer);
    awakeTimer = null;
  }
}

function status(text) {
  lastStatus = text;
  chrome.runtime.sendMessage({ type: "status", text }).catch(() => {});
  paint({
    show: running,
    text,
    sub,
    frac,
    done: progress.done,
    total: progress.total,
    stoppable: running && !cancelRequested,
  });
}

async function paint(patch) {
  try {
    const tabId = await photosTab();
    // Going through toContent rebuilds the card each nav, which we need because
    // we navigate for each item, destroying the overlay.
    await toContent(tabId, { type: "overlay", ...patch });
  } catch {
    // NOOP
  }
}

function waitForLoad(tabId, timeoutMs = 30000) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = async () => {
      try {
        const t = await chrome.tabs.get(tabId);
        if (t.status === "complete") return resolve(true);
      } catch {
        return resolve(false);
      }
      if (Date.now() - started > timeoutMs) return resolve(false);
      setTimeout(tick, 400);
    };
    tick();
  });
}

// This is the only view with per-item sizes. Thanks, Google.
async function ensureSizedView(tabId) {
  const tab = await chrome.tabs.get(tabId);
  if ((tab.url || "").includes("quotamanagement")) return false;
  status("Opening the large items view...");
  await chrome.tabs.update(tabId, { url: LARGE_ITEMS_URL });
  await waitForLoad(tabId);
  // The grid renders after load; give it a moment before scrolling it.
  await new Promise((r) => setTimeout(r, 2500));
  return true;
}

// Slower than finding items in the list, but much more reliable
async function openItemDirect(tabId, mediaKey) {
  await chrome.tabs.update(tabId, { url: `${ITEM_URL}${mediaKey}` });
  if (!(await waitForLoad(tabId))) {
    return { ok: false, error: "the item page did not finish loading" };
  }
  // The viewer mounts after load; pressing too early goes nowhere.
  await new Promise((r) => setTimeout(r, 1800));
  return toContent(tabId, { type: "triggerDownload", mediaKey });
}

async function scanLibrary() {
  const tabId = await photosTab();
  await ensureSizedView(tabId);
  const tab = await chrome.tabs.get(tabId);
  status("Scanning the library...");

  const reply = await toContent(tabId, { type: "scan" });
  if (!reply.ok) throw new Error(reply.error);
  const result = await api("/inventory", {
    method: "POST",
    body: JSON.stringify({ items: reply.items }),
  });

  // Sizes only appear on the storage-management views. Without them there is
  // no way to rank by what actually frees space, so say so plainly.
  let note = "";
  if (reply.withSize === 0) {
    note = " None carried a size, so ranking by what frees space is not possible here.";
  } else if (reply.withSize < reply.items.length) {
    note = ` ${reply.withSize} of them have sizes.`;
  }
  if (reply.withDate === 0) {
    // Surface a raw label so an unrecognised date format is diagnosable.
    const sample = (reply.sampleLabels || [])[0];
    note += ` No dates found${sample ? ` (label looked like: "${sample}")` : ""}.`;
  } else if (reply.withDate < reply.items.length) {
    note += ` ${reply.withDate} have dates.`;
  }

  const corrected = result.updated ? `, ${result.updated} corrected` : "";
  status(`Found ${reply.items.length}, ${result.added} new${corrected}.${note}`);
  
  return { ...result, found: reply.items.length, note: `${corrected}.${note}` };
}

// Human-readable description of each item
function describe(item) {
  const parts = [];
  if (item.taken_ms) {
    parts.push(
      new Date(item.taken_ms).toLocaleDateString(undefined, {
        year: "numeric",
        month: "short",
        day: "numeric",
      })
    );
  } else if (item.label) {
    parts.push(item.label);
  }
  if (item.size_text) parts.push(`(${item.size_text})`);
  return parts.join(" ") || item.media_key;
}

async function archiveLoop(max) {
  // Numbering runs gives us some measure of idempotency
  const gen = ++runGen;
  keepAwake(true);
  try {
    await runArchive(max, gen);
  } finally {
    keepAwake(false);
    
    if (runGen === gen) {
      running = false;
      cancelRequested = false;
      progress = { done: 0, total: 0 };
      paint({ show: false });
      // Leftovers go back on the icon
      maybeOffer().catch(() => {});
    }
  }
}

async function runArchive(max, gen) {
  const tabId = await photosTab();

  await ensureSizedView(tabId);

  // Stop the browser from interrupting a long run.
  const autoDownloads = await allowMultipleDownloads();
  if (!autoDownloads) {
    status(
      "Could not set this site to allow multiple downloads. If items fail to start, allow it in the browser once."
    );
  }

  cancelRequested = false;

  let total = 0;
  try {
    total = (await api("/health")).ready_to_download || 0;
  } catch {
    // Health is best effort; the run does not depend on it.
  }

  progress = { done: 0, total: Math.min(total, max) };

  await toContent(tabId, {
    type: "overlay",
    show: true,
    text: "Starting...",
    done: 0,
    total: progress.total,
    stoppable: true,
  });

  let done = 0;
  let attempted = 0;

  // If items go nowhere we don't panic immediately (the process is flakey) but
  // we don't want to spin forever either.
  let strikes = 0;
  const MAX_STRIKES = 3;

  // Record failures and decide when to give up
  const giveUp = async (item, error) => {
    try {
      await api("/failed", {
        method: "POST",
        body: JSON.stringify({ media_key: item.media_key, error }),
      });
    } catch {
      // NOOP
    }

    await toContent(tabId, { type: "closeViewer" });

    strikes += 1;
    if (strikes >= MAX_STRIKES) {
      status(
        `Stopping after ${strikes} failures: ${error}`
      );
      return true;
    }
    status(`Skipped: ${error}`);

    return false;
  };

  while (running && runGen === gen && done < max) {
    if (cancelRequested) {
      status(`Canceled after ${done}.`);
      break;
    }

    const { items } = await api("/queue?limit=1&wait_ms=3000");
    if (!items.length) {
      break;
    }

    const item = items[0];
    inFlight = item.media_key;
    attempted += 1;
    progress.done = attempted;
    status(`Archiving ${describe(item)}`);

    // Try going direct first
    const watch = watchDownload();
    let opened = await openItemDirect(tabId, item.media_key);
    if (!opened.ok) {
      status(`Direct open failed (${opened.error}), looking for it instead...`);
      if (await ensureSizedView(tabId)) {
        opened = await toContent(tabId, {
          type: "download",
          mediaKey: item.media_key,
        });
      }
    }

    if (!opened.ok) {
      watch.abandon();
      if (await giveUp(item, opened.error)) break;
      continue;
    }

    let lastBytes = -1;
    let stuckTicks = 0;
    const ticker = setInterval(async () => {
      try {
        const id = watch.id();
        if (id === null) {
          sub = "waiting for the download to start...";
          status(`Archiving ${describe(item)}`);
          return;
        }
        const [d] = await chrome.downloads.search({ id });
        if (!d) return;
        const whole = d.totalBytes || item.size_bytes || 0;
        const got = d.bytesReceived;

        // If we die partway make sure we don't look hung
        if (d.paused || d.state === "interrupted") {
          if (d.canResume) {
            sub = `interrupted at ${mb(got)}, resuming...`;
            chrome.downloads.resume(id).catch(() => {});
          } else {
            sub = `interrupted at ${mb(got)} and cannot resume`;
          }
          stuckTicks = 0;
        } else if (got === lastBytes) {
          stuckTicks += 1;
          sub =
            stuckTicks >= 20
              ? `stalled at ${mb(got)} of ${mb(whole)} for ${stuckTicks}s`
              : `${mb(got)} of ${mb(whole)}`;
        } else {
          stuckTicks = 0;
          sub = whole ? `${mb(got)} of ${mb(whole)}` : mb(got);
        }
        frac = whole ? got / whole : null;
        lastBytes = got;
        status(`Archiving ${describe(item)}`);
      } catch {
        // Cosmetic; never let the readout interrupt the transfer.
      }
    }, 1000);

    const dl = await watch.result;
    clearInterval(ticker);
    frac = null;
    if (!dl.ok) {
      sub = "";
      if (await giveUp(item, dl.error)) break;
      continue;
    }

    // Verify and finalize
    sub = item.dest_dir
      ? `verifying locally, then copying to ${item.dest_dir}...`
      : "verifying locally...";
    status(`Archiving ${describe(item)}`);
    const verdict = await api("/downloaded", {
      method: "POST",
      body: JSON.stringify({
        media_key: item.media_key,
        local_path: dl.path,
        bytes: dl.bytes,
      }),
    });
    sub = "";
    done += 1;
    strikes = 0;
    status(`${describe(item)}: ${verdict.verdict}`);
    await toContent(tabId, { type: "closeViewer" });
  }

  inFlight = null;
  if (cancelRequested) {
    status(`Cancelled after ${done}.`);
  } else {
    try {
      await deleteApproved(250);
    } catch (e) {
      status(`Archived ${done}, but deletion failed: ${e.message || e}`);
    }
  }
}

async function deleteApproved(batch) {
  const tabId = await photosTab();
  const { media_keys } = await api(`/deletable?limit=${batch}`);
  if (!media_keys.length) {
    status("No deletions approved yet.");
    return;
  }

  await ensureSizedView(tabId);
  status(`Selecting ${media_keys.length} items...`);
  const reply = await toContent(tabId, {
    type: "selectAndTrash",
    mediaKeys: media_keys,
  });

  const trashed = [...(reply.trashed || [])];
  if (!reply.ok && !trashed.length) {
    status(`Selection failed: ${reply.error}`);
  }

  // Missed items get hit through detail views
  const missed = media_keys.filter((k) => !trashed.includes(k));
  let vanished = 0;
  for (let n = 0; n < missed.length; n += 1) {
    if (cancelRequested) break;
    status(`Trashing ${n + 1} of ${missed.length} the sweep could not reach...`);
    const one = await trashOne(tabId, missed[n]);
    if (one.ok) {
      trashed.push(missed[n]);
    } else if (one.gone) {
      trashed.push(missed[n]);
      vanished += 1;
    } else {
      status(`Unable to trash: ${one.error}`);
    }
  }

  if (trashed.length) {
    await api("/deleted", {
      method: "POST",
      body: JSON.stringify({ media_keys: trashed }),
    });
  }

  const left = media_keys.length - trashed.length;
  status(
    `Trashed ${trashed.length - vanished}` +
      (vanished ? `, skipped ${vanished}` : "") +
      (left ? `, ${left} missing` : "")
  );
}

async function trashOne(tabId, mediaKey) {
  await chrome.tabs.update(tabId, { url: `${ITEM_URL}${mediaKey}` });
  if (!(await waitForLoad(tabId))) {
    return { ok: false, error: "the item page did not finish loading" };
  }
  await new Promise((r) => setTimeout(r, 1800));
  return toContent(tabId, { type: "trashHere", mediaKey });
}

// Poll for work

let offer = { tabId: null, declinedAt: 0 };

async function readyPhotosTab() {
  const all = await chrome.tabs.query({ url: "https://photos.google.com/*" });
  const live =
    all.find((t) => !t.discarded && t.status === "complete") ||
    all.find((t) => !t.discarded);

    return live ? live.id : null;
}

async function setBadge(waiting) {
  try {
    await chrome.action.setBadgeText({ text: waiting > 0 ? String(waiting) : "" });
    await chrome.action.setBadgeBackgroundColor({ color: "#8ab4f8" });
    await chrome.action.setTitle({
      title: waiting
        ? `Daylight Commander: ${waiting} waiting.`
        : "Daylight Commander",
    });
  } catch {
    // NOOP
  }
}

async function maybeOffer() {
  if (running) return;
  const c = await cfg();
  if (!c.paired) return;

  let waiting = 0;
  try {
    waiting = (await api("/health")).ready_to_download || 0;
  } catch {
    await setBadge(0);
    return; 
  }
  await setBadge(waiting);
  if (waiting === 0) return;

  const tabId = await readyPhotosTab();
  if (tabId === null) {
    status(
      `${waiting} waiting, but no photos.google.com tab is open. Open one and it will offer to start.`
    );
    return;
  }
  if (offer.tabId === tabId && waiting <= offer.declinedAt) return;

  const shown = await toContent(tabId, {
    type: "ask",
    show: true,
    waiting,
    text: `${waiting} item${waiting === 1 ? " is" : "s are"} waiting to be copied out of Google Photos.`,
  });
  if (!shown.ok) {
    status(`${waiting} waiting, but the page did not answer: ${shown.error}`);
  }
}

chrome.tabs.onUpdated.addListener((tabId, change, tab) => {
  if (change.status !== "complete") return;
  if (!tab.url?.startsWith("https://photos.google.com/")) return;
  if (offer.tabId === tabId) offer = { tabId: null, declinedAt: 0 };
  maybeOffer().catch(() => {});
});

chrome.alarms.create("dc-poll", { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(async (alarm) => {
  if (alarm.name !== "dc-poll" || running) return;
  try {
    const c = await cfg();
    if (!c.paired) return;

    const { items } = await api("/queue?limit=1&wait_ms=25000");
    if (!items.length) return;
    await maybeOffer();
  } catch {
    // NOOP
  }
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (msg.type === "offerAnswer") {
        if (msg.start) {
          if (!running) {
            running = true;
            archiveLoop(500).catch((e) => status(String(e.message || e)));
          }
        } else {
          offer = { tabId: sender.tab?.id ?? null, declinedAt: msg.waiting ?? 0 };
          status("Reopen this page or queue more to be asked again.");
        }
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "cancelRun") {
        cancelRequested = true;
        status(
          running ? "Canceling after the current item..." : "Idle"
        );
        sendResponse({ ok: true });
        return;
      }
      if (msg.type === "pair") {
        const port = await discoverPort(msg.port);
        if (port === null) {
          throw new Error(
            "Could not find Daylight Commander. Is the app running?"
          );
        }

        await chrome.storage.local.set({ port, token: msg.token, paired: false });
        await request(port, msg.token, "/queue?limit=0");
        await chrome.storage.local.set({ paired: true });
        const allowed = await allowMultipleDownloads();
        sendResponse({
          ok: true,
          message:
            `Paired on port ${port}.` +
            (allowed
              ? ""
              : " Unable to pre-approve multiple downloads."),
        });
        return;
      }

      if (msg.type === "scanProgress") {
        status(`Scanning: ${msg.count} items found so far...`);
        return;
      }

      if (msg.type === "status") {
        lastStatus = msg.text;
        return;
      }

      if (msg.type === "scan") {
        const r = await scanLibrary();
        sendResponse({
          ok: true,
          message: `Found ${r.found}, ${r.added} new${r.note}`,
        });
        return;
      }

      if (msg.type === "archive") {
        if (running) {
          throw new Error("Already running. Press Stop first if it looks stuck");
        }
        running = true;
        archiveLoop(msg.max ?? 25).catch((e) => {
          status(String(e.message || e));
        });
        sendResponse({ ok: true, message: "Archiving started." });
        return;
      }

      if (msg.type === "stop") {
        running = false;
        runGen += 1;
        cancelRequested = false;
        progress = { done: 0, total: 0 };
        paint({ show: false });
        sendResponse({ ok: true, message: "Stopped." });
        return;
      }

      if (msg.type === "deleteApproved") {
        await deleteApproved(msg.batch ?? 50);
        sendResponse({ ok: true, message: lastStatus });
        return;
      }

      if (msg.type === "getStatus") {
        const c = await cfg();
        sendResponse({ ok: true, status: lastStatus, running, config: c });
        return;
      }

    } catch (e) {
      sendResponse({ ok: false, error: String(e.message || e) });
    }
  })();

  return true;
});
