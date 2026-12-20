// Stock and price of the catalog products from Dolibarr (REST API, read-only: CapaTaz only lists products).
//
// The catalog links a product to Dolibarr by the id in its print-tool project (id_producto_dolibarr).
// Needs a Dolibarr user with read rights on products and stock; its API key goes in DOLIBARR_API_KEY.
// Without DOLIBARR_URL / DOLIBARR_API_KEY CapaTaz works as before, without stock.
const BASE = (process.env.DOLIBARR_URL || "").replace(/\/+$/, "");
const API_KEY = process.env.DOLIBARR_API_KEY || "";
const TIMEOUT_MS = 20000;
const CACHE_MS = 60000;

const configured = () => Boolean(BASE && API_KEY);

class DolibarrError extends Error {}

async function get(path, query = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query)) url.searchParams.set(k, String(v));
  let res;
  try {
    res = await fetch(url, { headers: { DOLAPIKEY: API_KEY, Accept: "application/json" }, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (e) {
    throw new DolibarrError(`Could not reach Dolibarr (${e.name === "TimeoutError" ? "timed out" : e.message})`);
  }
  // Dolibarr answers 404 to a list with no results
  if (res.status === 404 && path === "/products") return [];
  if (!res.ok) {
    const hint = res.status === 401 || res.status === 403 ? ": check DOLIBARR_API_KEY and the user's read rights on products and stock" : "";
    throw new DolibarrError(`Dolibarr answered ${res.status} on ${path}${hint}`);
  }
  return res.json();
}

const num = (v) => (v === null || v === undefined || v === "" || Number.isNaN(Number(v)) ? null : Number(v));

// What CapaTaz needs from a Dolibarr product. Stock levels are Dolibarr's own: stock_theorique (virtual stock)
// is the real stock minus what open customer orders still need (plus supplier orders, per Dolibarr's settings).
function summarize(p) {
  const stock = num(p.stock_reel) ?? 0;
  const virtual = num(p.stock_theorique) ?? stock;
  const minimum = num(p.seuil_stock_alerte);
  const desired = num(p.desiredstock);
  const target = desired || minimum || 0;
  return {
    dolibarrId: Number(p.id),
    ref: p.ref,
    label: p.label,
    price: num(p.price_ttc) ?? num(p.price),
    stock,
    inOrders: Math.max(0, stock - virtual),
    minimum: minimum || undefined,
    desired: desired || undefined,
    toMake: Math.max(0, target - virtual),
    belowMinimum: minimum ? virtual < minimum : false,
  };
}

let cache = null;
// All products with their stock, by Dolibarr id (cached a minute: a conversation asks several times in a row).
async function products({ fresh = false } = {}) {
  if (!configured()) return null;
  if (!fresh && cache && Date.now() - cache.at < CACHE_MS) return cache.byId;
  const byId = new Map();
  for (let page = 0; page < 50; page++) {
    const list = await get("/products", { limit: 200, page, includestockdata: 1, sortfield: "t.rowid" });
    if (!Array.isArray(list) || !list.length) break;
    for (const p of list) byId.set(Number(p.id), summarize(p));
    if (list.length < 200) break;
  }
  cache = { at: Date.now(), byId };
  return byId;
}

module.exports = { configured, products, summarize, _reset: () => { cache = null; } };
