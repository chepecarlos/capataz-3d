// What every printer is doing now, from FDM Monster (same rules as fdm-monster-mcp).
// The printer list of the API includes each printer's API key, user and password: only safe fields are kept.
const api = require("./fdm.js");

const MIN = 60 * 1000;
const STALE_MS = 2 * MIN; // no message from the printer in this time → "not_responding"

// "COREONE", "Prusa CORE One" and "Core One" are the same machine; "COREONEMMU3" is another one.
const normModel = (m) => String(m ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[^a-z0-9]/g, "").replace(/^(original)?prusa/, "");

function modelMatch(printerModel, fileModel) {
  const p = normModel(printerModel);
  const f = normModel(fileModel);
  if (!p || !f) return "unknown";
  return p === f ? "match" : "mismatch";
}

async function printers() {
  const list = await api.get("/printer");
  return list.map((p) => ({
    id: p.id,
    name: p.name,
    enabled: !!p.enabled,
    // Machine model set on the printer (fork, "Machine model" field); the official version has none
    model: p.printerModel || undefined,
  }));
}

async function socketOf(id) {
  try { return await api.get(`/printer/${id}/socket`); } catch (_) { return null; }
}

async function globalQueue() {
  const items = [];
  for (let page = 1; page <= 20; page++) {
    const r = await api.get("/print-queue", { page, pageSize: 200 });
    items.push(...(r.items || []));
    if (page >= (r.totalPages || 1)) break;
  }
  return items;
}

function stateOf(p, socket, now) {
  if (!p.enabled) return { state: "disabled" };
  const cur = socket?.current;
  if (!cur || !cur.payload || now - (cur.receivedAt || 0) > STALE_MS) return { state: "not_responding" };
  const payload = cur.payload;
  const flags = payload.state?.flags || {};
  if (flags.paused || flags.pausing) return { state: "paused", file: payload.job?.file?.name };
  if (flags.printing || flags.cancelling || flags.finishing || flags.resuming) {
    const left = payload.progress?.printTimeLeft > 0 ? Math.round(payload.progress.printTimeLeft / 60) : undefined;
    return { state: "printing", file: payload.job?.file?.name, minutesLeft: left };
  }
  if (flags.error || flags.closedOrError) return { state: "error" };
  if (flags.operational === false) return { state: "disconnected" };
  return { state: "free", lastFile: payload.job?.file?.name || undefined };
}

// Every printer with its state and how many jobs wait in its queue.
async function farm() {
  const now = Date.now();
  const [list, queue] = await Promise.all([printers(), globalQueue()]);
  const sockets = await Promise.all(list.map((p) => (p.enabled ? socketOf(p.id) : null)));
  const queued = new Map();
  for (const j of queue) queued.set(j.printerId, (queued.get(j.printerId) || 0) + 1);
  return list.map((p, i) => ({ ...p, ...stateOf(p, sockets[i], now), queued: queued.get(p.id) || 0 }));
}

// A printer is idle when it is free and nothing waits in its queue: that is the one CapaTaz finds work for.
const isIdle = (row) => row.state === "free" && row.queued === 0;

module.exports = { farm, isIdle, normModel, modelMatch };
