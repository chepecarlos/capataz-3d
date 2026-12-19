// Index of the ready-to-print files of the catalog (a NAS folder mounted read-only).
//
// Layout: CATALOG_DIR/<product>/.../<file>.gcode|.bgcode|.3mf — the first folder level is the product.
// Each file is analyzed once by FDM Monster (POST /file-storage/analyze, nothing is stored there) and the
// result is kept in DATA_DIR/catalog-index.json; it is analyzed again only when its size or date changes.
const fs = require("node:fs/promises");
const path = require("node:path");
const api = require("./fdm.js");

const CATALOG_DIR = process.env.CATALOG_DIR || "/catalog";
const DATA_DIR = process.env.DATA_DIR || "/data";
const INDEX_FILE = path.join(DATA_DIR, "catalog-index.json");
const EXTENSIONS = new Set([".gcode", ".bgcode", ".3mf"]);
// Folders skipped anywhere in the tree, e.g. customer orders that are not stock
const IGNORE = new Set(
  (process.env.CATALOG_IGNORE || "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean),
);

const round = (n, d = 0) => (typeof n === "number" && !Number.isNaN(n) ? Math.round(n * 10 ** d) / 10 ** d : undefined);

function materialOf(meta) {
  const t = meta?.filamentType;
  if (!t) return undefined;
  const list = (Array.isArray(t) ? t : String(t).split(/[;,]/)).map((x) => String(x).trim()).filter(Boolean);
  return [...new Set(list)].join(", ") || undefined;
}

// The useful part of FDM Monster's analysis.
function summarize(meta) {
  return {
    printerModel: meta?.printerModel || undefined,
    material: materialOf(meta),
    grams: round(meta?.totalFilamentUsedGrams ?? meta?.filamentUsedGrams, 1),
    minutes: meta?.gcodePrintTimeSeconds > 0 ? Math.round(meta.gcodePrintTimeSeconds / 60) : undefined,
    layerHeight: meta?.layerHeight ?? undefined,
    nozzle: meta?.nozzleDiameterMm ?? undefined,
    slicer: meta?.slicerVersion || meta?.generatedBy || undefined,
  };
}

async function walk(dir, rel = "") {
  let entries;
  try {
    entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
  } catch (e) {
    if (!rel) throw new Error(`Cannot read the catalog folder ${dir} (${e.code || e.message}): is the NAS mounted?`);
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (e.name.startsWith(".") || e.name.startsWith("@")) continue; // hidden and Synology @eaDir folders
    const r = path.join(rel, e.name);
    if (e.isDirectory()) {
      if (!IGNORE.has(e.name.toLowerCase())) out.push(...(await walk(dir, r)));
    } else if (e.isFile() && EXTENSIONS.has(path.extname(e.name).toLowerCase())) {
      out.push(r);
    }
  }
  return out;
}

function productOf(rel) {
  const parts = rel.split(path.sep);
  return parts.length > 1 ? parts[0] : path.basename(rel, path.extname(rel));
}

let cache = null;
async function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(await fs.readFile(INDEX_FILE, "utf8"));
  } catch (_) {
    cache = { updatedAt: null, files: {} };
  }
  return cache;
}

async function save(index) {
  await fs.mkdir(DATA_DIR, { recursive: true });
  const tmp = INDEX_FILE + ".tmp";
  await fs.writeFile(tmp, JSON.stringify(index, null, 1));
  await fs.rename(tmp, INDEX_FILE);
}

// Scans the catalog and analyzes new or changed files, at most maxFiles per call (FDM Monster reads each
// one, which takes a moment for big files): call again while "pending" is above 0.
async function refresh({ maxFiles = 100, retryErrors = false } = {}) {
  const index = await load();
  const found = await walk(CATALOG_DIR);
  const seen = new Set(found);
  let removed = 0;
  for (const rel of Object.keys(index.files)) {
    if (!seen.has(rel)) { delete index.files[rel]; removed++; }
  }

  const todo = [];
  for (const rel of found) {
    const st = await fs.stat(path.join(CATALOG_DIR, rel));
    const old = index.files[rel];
    const changed = !old || old.size !== st.size || old.mtimeMs !== Math.round(st.mtimeMs);
    if (changed || (retryErrors && old?.error)) todo.push({ rel, st });
  }

  let analyzed = 0;
  const errors = [];
  for (const { rel, st } of todo.slice(0, maxFiles)) {
    const base = { product: productOf(rel), size: st.size, mtimeMs: Math.round(st.mtimeMs), analyzedAt: Date.now() };
    try {
      const r = await api.analyzeFile(path.join(CATALOG_DIR, rel));
      index.files[rel] = { ...base, ...summarize(r?.metadata) };
      analyzed++;
    } catch (e) {
      if (e.status === 404) {
        throw new Error("This FDM Monster has no POST /api/v2/file-storage/analyze route: it needs the fork's feat/analyze-without-storing change");
      }
      index.files[rel] = { ...base, error: e.message };
      errors.push({ file: rel, error: e.message });
    }
    if (analyzed % 20 === 0) await save(index); // keep progress if the scan is interrupted
  }
  index.updatedAt = Date.now();
  await save(index);
  return {
    files: found.length,
    analyzed,
    removed,
    pending: Math.max(0, todo.length - maxFiles),
    errors,
  };
}

async function entries() {
  const index = await load();
  return Object.entries(index.files).map(([file, e]) => ({ file, ...e }));
}

module.exports = { refresh, entries, CATALOG_DIR, INDEX_FILE, _reset: () => { cache = null; } };
