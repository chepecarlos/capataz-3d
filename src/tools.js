// Tools of CapaTaz 3D, stage 1: the printers (FDM Monster) and the catalog of ready files (NAS).
// Read-only: CapaTaz never queues, starts or stops anything. Stock (Dolibarr), filament (Spoolman) and
// events (Notion) come in later stages; meanwhile Claude can cross the answers with those MCP servers.
const catalog = require("./catalog.js");
const dolibarr = require("./dolibarr.js");
const { farm, isIdle, normModel, modelMatch } = require("./farm.js");

const norm = (s) => String(s ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
  .replace(/[_\-.\/\\]+/g, " ").replace(/\s+/g, " ").trim();
const matchesAll = (haystack, text) => {
  const h = norm(haystack);
  return norm(text).split(" ").filter(Boolean).every((w) => h.includes(w));
};

function duration(minutes) {
  if (minutes === null || minutes === undefined) return undefined;
  const m = Math.max(0, Math.round(minutes));
  if (m < 60) return `${m} min`;
  const h = Math.floor(m / 60);
  return m % 60 ? `${h} h ${m % 60} min` : `${h} h`;
}

function clean(obj) {
  if (Array.isArray(obj)) return obj.map(clean);
  if (!obj || typeof obj !== "object") return obj;
  const out = {};
  for (const [k, v] of Object.entries(obj)) {
    const c = clean(v);
    if (c === null || c === undefined || c === "") continue;
    if (Array.isArray(c) && c.length === 0) continue;
    if (typeof c === "object" && !Array.isArray(c) && Object.keys(c).length === 0) continue;
    out[k] = c;
  }
  return out;
}

// Stock of a catalog entry's Dolibarr product (undefined without Dolibarr or without an id)
const stockOf = (stock, e) => {
  const d = stock && e.dolibarrId ? stock.get(Number(e.dolibarrId)) : undefined;
  if (!d) return undefined;
  return { stock: d.stock, inOrders: d.inOrders || undefined, minimum: d.minimum, desired: d.desired, toMake: d.toMake, price: d.price };
};

// Dolibarr stock, or a note saying why there is none (the catalog tools still answer without it)
async function loadStock() {
  if (!dolibarr.configured()) return { stock: null, stockNote: "Dolibarr is not configured: no stock or price" };
  try {
    return { stock: await dolibarr.products() };
  } catch (e) {
    return { stock: null, stockNote: `No stock from Dolibarr: ${e.message}` };
  }
}

const fileRow = (e, stock) => ({
  product: e.product,
  dolibarrId: e.dolibarrId,
  sku: e.sku,
  piecesPerPrint: e.piecesPerPrint,
  file: e.file,
  printerModel: e.printerModel,
  material: e.material,
  time: duration(e.minutes),
  grams: e.grams,
  dolibarr: stockOf(stock, e),
  error: e.error,
});

const lowerMaterial = (e) => String(e.material || "").toLowerCase();

async function ready() {
  const list = await catalog.entries();
  if (!list.length) {
    throw new Error("The catalog index is empty: call refresh_catalog first (and check that the NAS folder is mounted)");
  }
  return list;
}

const tools = [
  {
    name: "refresh_catalog",
    title: "Refresh the catalog index",
    description:
      "Scans the catalog folder of the NAS and has FDM Monster analyze the new or changed G-code, bgcode and 3MF " +
      "files (printer model, material, time, grams). Files already analyzed are skipped, so it is cheap to call " +
      "again. Analyzes at most max_files per call: call again while 'pending' is above 0.",
    inputSchema: {
      type: "object",
      properties: {
        max_files: { type: "integer", minimum: 1, maximum: 500, description: "Files to analyze in this call (default 100)" },
        retry_errors: { type: "boolean", description: "Analyze again the files that failed before" },
      },
    },
    annotations: { readOnlyHint: true, idempotentHint: true },
    handler: async ({ max_files, retry_errors }) => catalog.refresh({ maxFiles: max_files || 100, retryErrors: !!retry_errors }),
  },
  {
    name: "search_catalog",
    title: "Search the catalog",
    description:
      "Ready files of the catalog: product (with its size, Dolibarr id, SKU and pieces per print when the product " +
      "folder has a print-tool project), file, the printer model it was sliced for, material, time and grams. " +
      "Filter by words of the product, SKU or file name, by printer model and by material.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Words of the product, SKU or file name, e.g. 'pokebola 15'" },
        printer_model: { type: "string", description: "Only files sliced for this model, e.g. 'MK4'" },
        material: { type: "string", description: "e.g. 'PLA', 'PETG'" },
        limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50" },
      },
    },
    annotations: { readOnlyHint: true },
    handler: async ({ text, printer_model, material, limit = 50 }) => {
      let list = await ready();
      if (text) list = list.filter((e) => matchesAll(`${e.product} ${e.sku || ""} ${e.file}`, text));
      if (printer_model) list = list.filter((e) => modelMatch(printer_model, e.printerModel) === "match");
      if (material) list = list.filter((e) => lowerMaterial(e).includes(material.toLowerCase()));
      list.sort((a, b) => a.product.localeCompare(b.product) || a.file.localeCompare(b.file));
      const { stock, stockNote } = await loadStock();
      return clean({ total: list.length, stockNote, files: list.slice(0, limit).map((e) => fileRow(e, stock)) });
    },
  },
  {
    name: "missing_gcodes",
    title: "G-codes missing per printer model",
    description:
      "Products of the catalog that have no ready file for a printer model, e.g. 'Pikachu has nothing for the MK4'. " +
      "By default it checks the models of the farm's printers (the fork's Machine model field); give printer_model " +
      "to check only one. A product is a print-tool project (each size or variant apart) or else a product folder.",
    inputSchema: {
      type: "object",
      properties: {
        printer_model: { type: "string", description: "Check only this model, e.g. 'MK4'" },
        text: { type: "string", description: "Only products whose name has these words" },
      },
    },
    annotations: { readOnlyHint: true },
    handler: async ({ printer_model, text }) => {
      const list = await ready();
      let models;
      let modelsFrom;
      if (printer_model) {
        models = [printer_model];
        modelsFrom = "argument";
      } else {
        const rows = await farm().catch(() => []);
        models = [...new Map(rows.filter((r) => r.model).map((r) => [normModel(r.model), r.model])).values()];
        modelsFrom = "farm printers";
        if (!models.length) {
          models = [...new Map(list.filter((e) => e.printerModel).map((e) => [normModel(e.printerModel), e.printerModel])).values()];
          modelsFrom = "catalog files (no printer has a machine model set)";
        }
      }
      const products = new Map();
      for (const e of list) {
        if (text && !matchesAll(`${e.product} ${e.sku || ""}`, text)) continue;
        if (!products.has(e.productDir)) {
          products.set(e.productDir, { product: e.product, dolibarrId: e.dolibarrId, have: new Set() });
        }
        if (e.printerModel) products.get(e.productDir).have.add(normModel(e.printerModel));
      }
      const missing = [];
      for (const p of [...products.values()].sort((a, b) => a.product.localeCompare(b.product))) {
        const lacks = models.filter((m) => !p.have.has(normModel(m)));
        if (lacks.length) missing.push({ product: p.product, dolibarrId: p.dolibarrId, missingFor: lacks });
      }
      return clean({ models, modelsFrom, productsChecked: products.size, missing });
    },
  },
  {
    name: "production_needs",
    title: "What must be made (Dolibarr stock)",
    description:
      "Products Dolibarr says must be made: virtual stock (real stock minus open customer orders) below the " +
      "desired stock, or the minimum when there is no desired stock. For each: stock, units in open orders, minimum, " +
      "desired, how many to make, price, the catalog products (sizes) linked to it by the print-tool Dolibarr id, " +
      "the printer models with a ready G-code and which farm printers fit. Also lists the products to make that have " +
      "no file in the catalog. Needs Dolibarr configured.",
    inputSchema: {
      type: "object",
      properties: {
        text: { type: "string", description: "Only products whose name or ref has these words" },
        include_without_catalog: { type: "boolean", description: "Also list products to make without catalog files (default true)" },
      },
    },
    annotations: { readOnlyHint: true },
    handler: async ({ text, include_without_catalog = true }) => {
      if (!dolibarr.configured()) throw new Error("Dolibarr is not configured (DOLIBARR_URL and DOLIBARR_API_KEY)");
      const [stock, list, rows] = await Promise.all([dolibarr.products({ fresh: true }), ready(), farm().catch(() => [])]);
      const byId = new Map();
      for (const e of list) {
        if (e.error || !e.dolibarrId) continue;
        const id = Number(e.dolibarrId);
        if (!byId.has(id)) byId.set(id, { products: new Set(), models: new Map(), files: 0 });
        const g = byId.get(id);
        g.products.add(e.product);
        g.files++;
        if (e.printerModel) g.models.set(normModel(e.printerModel), e.printerModel);
      }
      const needed = [...stock.values()]
        .filter((d) => d.toMake > 0 && (!text || matchesAll(`${d.label} ${d.ref}`, text)))
        .sort((a, b) => b.toMake - a.toMake || String(a.label).localeCompare(String(b.label)));
      const toMake = [];
      const withoutCatalog = [];
      for (const d of needed) {
        const g = byId.get(d.dolibarrId);
        const row = {
          product: d.label, ref: d.ref, dolibarrId: d.dolibarrId, stock: d.stock, inOrders: d.inOrders || undefined,
          minimum: d.minimum, desired: d.desired, toMake: d.toMake, price: d.price,
        };
        if (!g) { withoutCatalog.push(row); continue; }
        const models = [...g.models.values()];
        const printers = rows.filter((r) => r.model && models.some((m) => modelMatch(r.model, m) === "match"));
        toMake.push({
          ...row,
          catalogProducts: [...g.products].sort(),
          files: g.files,
          printerModels: models,
          printers: printers.map((r) => ({ name: r.name, idle: isIdle(r), state: r.state, queued: r.queued })),
        });
      }
      return clean({ toMake, withoutCatalog: include_without_catalog ? withoutCatalog : undefined });
    },
  },
  {
    name: "suggest_prints",
    title: "What can an idle printer print",
    description:
      "For each idle printer (free and with an empty queue), the ready catalog files sliced for its model, so it " +
      "does not sit doing nothing. Optionally only one printer, a material or a maximum time. CapaTaz does not " +
      "know the stock yet: cross the options with Dolibarr (low stock, upcoming orders) and Spoolman (enough " +
      "filament) when those tools are available, then recommend two or three.",
    inputSchema: {
      type: "object",
      properties: {
        printer: { type: "string", description: "Only this printer (words of its name), even if it is busy" },
        material: { type: "string", description: "Only files of this material, e.g. the one loaded" },
        max_hours: { type: "number", minimum: 0.1, description: "Only files that print in this time or less" },
        per_printer: { type: "integer", minimum: 1, maximum: 50, description: "Options per printer (default 15)" },
        only_needed: { type: "boolean", description: "Only products Dolibarr says must be made (stock below desired or minimum)" },
      },
    },
    annotations: { readOnlyHint: true },
    handler: async ({ printer, material, max_hours, per_printer = 15, only_needed }) => {
      const [rows, list, { stock, stockNote }] = await Promise.all([farm(), ready(), loadStock()]);
      const need = (e) => stockOf(stock, e)?.toMake || 0;
      const targets = printer ? rows.filter((r) => matchesAll(r.name, printer)) : rows.filter(isIdle);
      if (printer && !targets.length) throw new Error(`No printer matches "${printer}"`);
      const busy = printer ? [] : rows.filter((r) => !isIdle(r)).map((r) => ({ name: r.name, state: r.state, queued: r.queued }));
      const printersOut = targets.map((p) => {
        if (!p.model) {
          return { printer: p.name, state: p.state, note: "No machine model set on this printer in FDM Monster: CapaTaz cannot tell which files fit it" };
        }
        let fits = list.filter((e) => !e.error && modelMatch(p.model, e.printerModel) === "match");
        if (material) fits = fits.filter((e) => lowerMaterial(e).includes(material.toLowerCase()));
        if (max_hours) fits = fits.filter((e) => e.minutes !== undefined && e.minutes <= max_hours * 60);
        if (only_needed) fits = fits.filter((e) => need(e) > 0);
        // What Dolibarr says is missing first (most missing first), then by product and time
        fits.sort((a, b) => need(b) - need(a) || a.product.localeCompare(b.product) || (a.minutes ?? 1e9) - (b.minutes ?? 1e9));
        return {
          printer: p.name,
          model: p.model,
          state: p.state,
          queued: p.queued,
          lastFile: p.lastFile,
          options: fits.length,
          needed: stock ? fits.filter((e) => need(e) > 0).length : undefined,
          files: fits.slice(0, per_printer).map((e) => fileRow(e, stock)),
        };
      });
      return clean({ idle: printersOut, busy, stockNote });
    },
  },
];

const INSTRUCTIONS =
  "CapaTaz 3D, the foreman of the print farm: it knows which printers are idle (FDM Monster) and which ready " +
  "G-codes of the catalog (a NAS folder; a product is a print-tool project with its size and Dolibarr id, or a " +
  "product folder) fit each printer model. To decide what an idle printer should print use suggest_prints; to see " +
  "what stock is missing, production_needs; to find a file, search_catalog; to see which products lack a G-code " +
  "for a machine, missing_gcodes. If the index is empty or old, call refresh_catalog. CapaTaz is read-only. With " +
  "Dolibarr configured it knows stock: suggest_prints puts first the files of products below their desired stock " +
  "(field dolibarr.toMake, already counting open customer orders). It does not know filament or events yet: when " +
  "Spoolman or Notion tools are available, use them too (enough filament loaded, upcoming events) and recommend " +
  "two or three. A catalog file is not in FDM Monster until someone uploads it there. Answer in the user's language.";

module.exports = { tools, INSTRUCTIONS };
