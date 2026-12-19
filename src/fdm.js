// Minimal client of the FDM Monster REST API v2 (Node's own fetch).
// FDM_API_KEY is optional: only needed when FDM Monster has login enabled
// (created in Settings > API keys, sent as "Authorization: Bearer").
const { openAsBlob } = require("node:fs");
const { basename } = require("node:path");

const BASE = (process.env.FDM_URL || "http://fdm-monster:4000").replace(/\/+$/, "") + "/api/v2";
const API_KEY = process.env.FDM_API_KEY || "";
const TIMEOUT_MS = 15000;
const ANALYZE_TIMEOUT_MS = Number(process.env.ANALYZE_TIMEOUT_MS) || 120000;

class FdmError extends Error {}

async function send(method, path, { query, body, form, timeout = TIMEOUT_MS } = {}) {
  const url = new URL(BASE + path);
  for (const [k, v] of Object.entries(query || {})) {
    if (v !== undefined && v !== null && v !== "") url.searchParams.set(k, String(v));
  }
  const headers = {};
  if (API_KEY) headers.Authorization = `Bearer ${API_KEY}`;
  if (body !== undefined) headers["Content-Type"] = "application/json";
  let res;
  try {
    res = await fetch(url, {
      method,
      headers,
      body: form ?? (body !== undefined ? JSON.stringify(body) : undefined),
      signal: AbortSignal.timeout(timeout),
    });
  } catch (e) {
    throw new FdmError(`Could not reach FDM Monster (${e.name === "TimeoutError" ? "timed out" : e.message})`);
  }
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch (_) { data = text; }
  if (!res.ok) {
    const detail = data?.error || data?.message || text || res.statusText;
    const err = new FdmError(`FDM Monster answered ${res.status} on ${path}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
    err.status = res.status;
    throw err;
  }
  return data;
}

// Slicer metadata of a file that is NOT stored in FDM Monster (POST /file-storage/analyze, added in the
// fork's feat/analyze-without-storing branch). FDM Monster reads it and deletes its copy: nothing is stored.
async function analyzeFile(filePath) {
  const form = new FormData();
  form.append("file", await openAsBlob(filePath), basename(filePath));
  return send("POST", "/file-storage/analyze", { form, timeout: ANALYZE_TIMEOUT_MS });
}

module.exports = {
  FdmError,
  get: (path, query) => send("GET", path, { query }),
  analyzeFile,
};
