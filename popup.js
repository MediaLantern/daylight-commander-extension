// Event handlers for the extension's popup

const $ = (id) => document.getElementById(id);
const statusEl = $("status");

function show(text) {
  statusEl.textContent = text;
}

async function send(msg) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(msg, (reply) =>
      resolve(reply || { ok: false, error: "no reply from the extension" })
    );
  });
}

async function refresh() {
  const r = await send({ type: "getStatus" });
  if (r.ok) {
    $("port").value = r.config.port;
    $("token").value = r.config.token;
    show(r.config.paired ? r.status || "Paired and idle." : "Not paired yet.");
  }
}
refresh();

chrome.runtime.onMessage.addListener((msg) => {
  if (msg.type === "status") show(msg.text);
});

$("pair").addEventListener("click", async () => {
  show("Pairing...");
  const r = await send({
    type: "pair",
    port: Number($("port").value) || 8787,
    token: $("token").value.trim(),
  });
  show(r.ok ? r.message : `Pairing failed: ${r.error}`);
});

$("large").addEventListener("click", async () => {
  // The only view that shows per-item sizes, which is what ranking needs.
  const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
  const url = "https://photos.google.com/quotamanagement/large";
  if (tab?.url?.startsWith("https://photos.google.com/")) {
    await chrome.tabs.update(tab.id, { url });
  } else {
    await chrome.tabs.create({ url });
  }
  show("Opened the large items view. Give it a moment, then Scan.");
});

$("scan").addEventListener("click", async () => {
  show("Scanning...");
  const r = await send({ type: "scan" });
  show(r.ok ? r.message : `Scan failed: ${r.error}`);
});

$("archive").addEventListener("click", async () => {
  const r = await send({ type: "archive", max: 500 });
  show(r.ok ? r.message : `Could not start: ${r.error}`);
});

$("stop").addEventListener("click", async () => {
  const r = await send({ type: "stop" });
  show(r.ok ? r.message : r.error);
});

$("delete").addEventListener("click", async () => {
  show("Asking the app what is approved...");
  const r = await send({ type: "deleteApproved", batch: 50 });
  show(r.ok ? r.message : `Delete failed: ${r.error}`);
});
