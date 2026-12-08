// Minimal feedback service around the Cap bypass lab.
//
//   node feedback/server.mjs
//
// GET  /            single-page UI (one button)
// POST /api/run     mint one token, record the result, return the verdict
// GET  /api/logs    recent records
// GET  /api/stats   aggregate over all records
//
// Zero dependencies: node:http + fs. Records append to results.jsonl.

import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { adminAuth, api } from "../cap-lib.mjs";
// full chain: PoW + instrumentation program + redeem + siteverify.
// cap-lib getToken is PoW-only (it submits an empty slot for instrumentation).
import { getToken } from "../oneclick.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LOG = path.join(HERE, "results.jsonl");
const TARGET = path.join(HERE, "target.json");
const PORT = Number(process.env.FEEDBACK_PORT || process.env.PORT || 3011);
if (!Number.isSafeInteger(PORT) || PORT < 1 || PORT > 65535) {
  throw new Error(`invalid port: ${process.env.FEEDBACK_PORT || process.env.PORT}`);
}
const HOST = process.env.FEEDBACK_HOST || "127.0.0.1";
const BASE = process.env.CAP_BASE || "http://127.0.0.1:3010";
const ADMIN = process.env.ADMIN_KEY;
if (!ADMIN) throw new Error("set ADMIN_KEY to your instance admin key");

// One site key for the whole service. If none is configured, create the strictest
// preset the instance offers so the button is meaningful out of the box.
let SITE_KEY = process.env.CAP_SITE_KEY || null;
let SECRET_KEY = process.env.CAP_SECRET_KEY || null;
let CONFIG = "env";

// reuse the same key across restarts; minting a fresh one per boot would litter
// the target instance with throwaway keys
if (!SITE_KEY && fs.existsSync(TARGET)) {
  try {
    const saved = JSON.parse(fs.readFileSync(TARGET, "utf8"));
    SITE_KEY = saved.siteKey; SECRET_KEY = saved.secretKey; CONFIG = saved.config;
  } catch {}
}

let ensureKeyPromise = null;
function ensureKey() {
  if (SITE_KEY) return Promise.resolve();
  // concurrent POST /api/run must not each mint their own key
  if (!ensureKeyPromise) {
    ensureKeyPromise = (async () => {
      const auth = await adminAuth(BASE, ADMIN);
      const call = api(BASE, auth);
      const cfg = {
        protocol: "hashwx",
        hashwxDifficulty: 1_000_000,
        instrumentation: true,
        blockAutomatedBrowsers: true,
      };
      const created = await call("POST", "/server/keys", { name: "feedback-demo", ...cfg });
      if (!created.data?.siteKey) throw new Error(`key create failed: ${created.status}`);
      // some fields are only honoured on the config route
      const patched = await call("PUT", `/server/keys/${created.data.siteKey}/config`, cfg);
      if (patched.status !== 200) {
        await call("DELETE", `/server/keys/${created.data.siteKey}`).catch(() => {});
        throw new Error(`key config failed: ${patched.status} for ${created.data.siteKey}`);
      }
      SITE_KEY = created.data.siteKey;
      SECRET_KEY = created.data.secretKey;
      CONFIG = "strict (hashwx 1M + instrumentation + blockAutomatedBrowsers)";
      fs.writeFileSync(
        TARGET,
        JSON.stringify({ siteKey: SITE_KEY, secretKey: SECRET_KEY, config: CONFIG }),
        { mode: 0o600 },
      );
      fs.chmodSync(TARGET, 0o600); // mode only applies on creation
      console.log(`[feedback] created site key ${SITE_KEY}`);
    })().catch((e) => {
      ensureKeyPromise = null;
      throw e;
    });
  }
  return ensureKeyPromise;
}

function record(entry) {
  fs.appendFileSync(LOG, JSON.stringify(entry) + "\n");
}

function readRecords() {
  if (!fs.existsSync(LOG)) return [];
  const out = [];
  for (const line of fs.readFileSync(LOG, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try { out.push(JSON.parse(line)); } catch { /* skip a half-written line */ }
  }
  return out;
}

function recent(limit = 20) {
  const n = Number.isSafeInteger(limit) ? Math.min(Math.max(limit, 1), 1000) : 20;
  return readRecords().slice(-n).reverse();
}

function stats() {
  const all = readRecords();
  const ok = all.filter((r) => r.ok);
  const avg = (xs, f) => (xs.length ? Math.round(xs.reduce((a, b) => a + f(b), 0) / xs.length) : null);
  return {
    total: all.length,
    passed: ok.length,
    failed: all.length - ok.length,
    avgMs: avg(ok, (r) => r.ms),
    avgHashes: avg(ok, (r) => r.hashes || 0),
  };
}

async function runOnce() {
  await ensureKey();
  const t0 = Date.now();
  let r;
  try {
    r = await getToken(BASE, SITE_KEY, { secretKey: SECRET_KEY });
  } catch (e) {
    r = { ok: false, stage: "network", status: 0, hashes: [], data: String(e?.message || e) };
  }
  const hashes = (r.hashes || []).reduce((a, b) => a + (b || 0), 0);
  const entry = {
    ts: new Date().toISOString(),
    siteKey: SITE_KEY,
    config: CONFIG,
    ok: !!r.ok,
    ms: Date.now() - t0,
    hashes,
    status: r.status ?? null,
    error: r.ok ? null : JSON.stringify(r.data ?? r.stage ?? r).slice(0, 160),
    protos: r.protos ?? null,
    instrumentation: r.instrProduced ?? null,
    siteverify: r.siteverify?.success ?? null,
  };
  record(entry);
  return entry;
}

const json = (res, code, body) => {
  res.writeHead(code, {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
  });
  res.end(JSON.stringify(body));
}

let running = false;
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host}`);
  try {
    if (req.method === "GET" && url.pathname === "/") {
      const html = fs.readFileSync(path.join(HERE, "index.html"));
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" });
      return res.end(html);
    }
    if (req.method === "POST" && url.pathname === "/api/run") {
      if (running) return json(res, 409, { error: "a run is already in progress" });
      running = true;
      try {
        const entry = await runOnce();
        return json(res, 200, { ...entry, stats: stats() });
      } finally {
        running = false;
      }
    }
    if (req.method === "GET" && url.pathname === "/api/logs") {
      return json(res, 200, { records: recent(Number(url.searchParams.get("limit") || 20)) });
    }
    if (req.method === "GET" && url.pathname === "/api/stats") {
      return json(res, 200, stats());
    }
    return json(res, 404, { error: "not found" });
  } catch (e) {
    return json(res, 500, { error: String(e?.message || e) });
  }
});

server.on("error", (e) => {
  console.error(`[feedback] listen failed: ${e.message}`);
  process.exit(1);
});
server.listen(PORT, HOST, () => {
  console.log(`[feedback] http://${HOST}:${PORT}  target=${BASE}  log=${LOG}`);
});
