// Index of the ready-to-print files of the catalog (a NAS folder mounted read-only).
//
// Layout: the product of a file is the nearest folder above it with a print-tool project file
// (.printtool/info.md: name, size, Dolibarr id, SKU, price, pieces), so each size or variant of a model is its own
// product. Files outside any of them belong to the first CATALOG_PRODUCT_DEPTH folder levels
// (e.g. 2 for Category/Product), shown without their sorting number ("16.Navidad" -> "Navidad").
// Each file is analyzed once by FDM Monster (POST /file-storage/analyze, nothing is stored there) and the
// result is kept in DATA_DIR/catalog-index.json; it is analyzed again only when its size or date changes.
const fs = require("node:fs/promises");
const path = require("node:path");
const api = require("./fdm.js");

const CATALOG_DIR = process.env.CATALOG_DIR || "/catalog";
const DATA_DIR = process.env.DATA_DIR || "/data";
const INDEX_FILE = path.join(DATA_DIR, "catalog-index.json");
const EXTENSIONS = new Set(
  (process.env.CATALOG_EXTENSIONS || ".gcode,.bgcode,.3mf").split(",")
    .map((s) => s.trim().toLowerCase()).filter(Boolean).map((s) => (s.startsWith(".") ? s : "." + s)),
);
const PRODUCT_DEPTH = Math.max(1, Number(process.env.CATALOG_PRODUCT_DEPTH) || 1);
const PROJECT_FILE = path.join(".printtool", "info.md");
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

// The print files of the catalog and the folders with a print-tool project file.
async function walk(dir, rel = "", out = { files: [], projects: [] }) {
  let entries;
  try {
    entries = await fs.readdir(path.join(dir, rel), { withFileTypes: true });
  } catch (e) {
    if (!rel) throw new Error(`Cannot read the catalog folder ${dir} (${e.code || e.message}): is the NAS mounted?`);
    return out;
  }
  for (const e of entries) {
    if (e.isDirectory() && e.name === ".printtool") {
      if (await fs.stat(path.join(dir, rel, PROJECT_FILE)).then((st) => st.isFile(), () => false)) out.projects.push(rel);
      continue;
    }
    // hidden, Synology @eaDir and #recycle / #snapshot folders
    if (e.name.startsWith(".") || e.name.startsWith("@") || e.name.startsWith("#")) continue;
    const r = path.join(rel, e.name);
    if (e.isDirectory()) {
      if (!IGNORE.has(e.name.toLowerCase())) await walk(dir, r, out);
    } else if (e.isFile() && EXTENSIONS.has(path.extname(e.name).toLowerCase())) {
      out.files.push(r);
    }
  }
  return out;
}

// "16.Navidad" -> "Navidad", "3.Bola_Pokemon_Funcional" -> "Bola Pokemon Funcional"
const folderLabel = (name) => name.replace(/^\d+[._\- ]*/, "").replace(/_+/g, " ").trim() || name;

// Minimal reader of the YAML front matter print-tool writes (flat "key: value" lines).
function parseFrontMatter(text) {
  const out = {};
  const lines = String(text).split(/\r?\n/);
  let i = lines[0]?.trim() === "---" ? 1 : 0;
  for (; i < lines.length; i++) {
    const line = lines[i];
    if (/^(---|\.\.\.)\s*$/.test(line)) break;
    const m = line.match(/^([^\s:#][^:]*):\s*(.*)$/);
    if (!m) continue;
    let v = m[2].trim();
    if (/^(null|none|~)?$/i.test(v)) v = null;
    else if (/^(['"]).*\1$/.test(v)) v = v.slice(1, -1);
    else if (/^-?\d+(\.\d+)?$/.test(v)) v = Number(v);
    out[m[1].trim()] = v === "" ? null : v;
  }
  return out;
}

const pick = (...vals) => vals.find((v) => v !== null && v !== undefined && v !== "");

// The fields of a print-tool project that matter to CapaTaz.
function projectInfo(dir, meta) {
  const parts = dir.split(path.sep);
  // A project inside .../03.Gcode/15cm/MK4S: name it after the product folder, above the G-code folders
  const gcodeAt = parts.findIndex((p) => /gcode/i.test(p));
  const productFolder = parts[(gcodeAt > 0 ? gcodeAt : parts.length) - 1] || parts[0];
  const name = pick(meta.nombre, folderLabel(productFolder));
  const size = pick(meta["propiedad"], meta["tamaño"]);
  const dolibarrId = pick(meta.id_producto_dolibarr, meta.idProductoDolibarr);
  return {
    product: size ? `${name} · ${size}` : String(name),
    dolibarrId: dolibarrId === undefined ? undefined : Number(dolibarrId) || String(dolibarrId),
    sku: pick(meta.sku) ?? undefined,
    type: pick(meta.tipo) ?? undefined,
    piecesPerPrint: typeof meta.cantidad === "number" ? meta.cantidad : undefined,
    salePrice: typeof meta.precio_venta === "number" && meta.precio_venta > 0 ? meta.precio_venta : undefined,
  };
}

async function readProjects(dirs) {
  const out = {};
  for (const dir of dirs) {
    try {
      out[dir] = projectInfo(dir, parseFrontMatter(await fs.readFile(path.join(CATALOG_DIR, dir, PROJECT_FILE), "utf8")));
    } catch (_) { /* unreadable: its files fall back to the folder product */ }
  }
  return out;
}

// The project folder nearest above a file, or the folder product.
function productOf(rel, projects) {
  let dir = path.dirname(rel);
  while (dir && dir !== ".") {
    if (projects?.[dir]) return { productDir: dir, ...projects[dir] };
    dir = path.dirname(dir);
  }
  const parts = rel.split(path.sep);
  if (parts.length === 1) return { product: path.basename(rel, path.extname(rel)), productDir: "" };
  const folders = parts.slice(0, Math.min(PRODUCT_DEPTH, parts.length - 1));
  return { product: folders.map(folderLabel).join(" / "), productDir: folders.join(path.sep) };
}

let cache = null;
async function load() {
  if (cache) return cache;
  try {
    cache = JSON.parse(await fs.readFile(INDEX_FILE, "utf8"));
  } catch (_) {
    cache = { updatedAt: null, files: {}, projects: {} };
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
  const { files: found, projects } = await walk(CATALOG_DIR);
  // Project files are small and read on every refresh: a change in print-tool shows up without analyzing again
  index.projects = await readProjects(projects);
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
    const base = { size: st.size, mtimeMs: Math.round(st.mtimeMs), analyzedAt: Date.now() };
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
    products: new Set(found.map((rel) => productOf(rel, index.projects).productDir)).size,
    printToolProjects: Object.keys(index.projects).length,
    analyzed,
    removed,
    pending: Math.max(0, todo.length - maxFiles),
    errors,
  };
}

async function entries() {
  const index = await load();
  return Object.entries(index.files).map(([file, e]) => ({ file, ...e, ...productOf(file, index.projects) }));
}

module.exports = { refresh, entries, CATALOG_DIR, INDEX_FILE, _reset: () => { cache = null; } };
