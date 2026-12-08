// Sustained throughput benchmark: mint N tokens per scenario, single or parallel.
//
//   node throughput.mjs '<keyConfigJson>' <tokens> <parallel> [baseUrl]
//
// Prints per-token wall time, aggregate hash rate, and tokens/hour.
// Rates count successful tokens only; failures are reported separately.
// Note: hashwx rounds serialise onto the shared solver pool (one token
// already uses every core), so parallel > 1 mainly overlaps network and
// instrumentation, not PoW.

import { adminAuth, api } from "./cap-lib.mjs";
import { getToken } from "./oneclick.mjs";  // full chain (PoW + instrumentation + redeem)
import { closePool } from "./solve-fast.mjs";

const [cfgJson, tokensArg, parArg, base = process.env.CAP_BASE || "http://127.0.0.1:3010"] = process.argv.slice(2);
let cfg;
try {
  cfg = JSON.parse(cfgJson || "{}");
} catch {
  console.error(`key config is not valid JSON: ${cfgJson}`);
  process.exit(1);
}
const TOKENS = Number(tokensArg || 5);
const PAR = Number(parArg || 1);
if (!Number.isSafeInteger(TOKENS) || TOKENS < 1 || !Number.isSafeInteger(PAR) || PAR < 1) {
  console.error(`tokens and parallel must be positive integers, got ${tokensArg} ${parArg}`);
  process.exit(1);
}
const ADMIN = process.env.ADMIN_KEY;
if (!ADMIN) throw new Error("set ADMIN_KEY to your instance admin key");

const auth = await adminAuth(base, ADMIN);
const call = api(base, auth);
const { name = "bench", ...config } = cfg;
const created = await call("POST", "/server/keys", { name, ...config });
if (!created.data?.siteKey) { console.error("key create failed", created.status, JSON.stringify(created.data).slice(0, 120)); process.exit(1); }
const { siteKey, secretKey } = created.data;

// Some fields are only honoured on the config route; PUT the whole config and
// check the result, otherwise the numbers describe the default preset.
if (Object.keys(config).length) {
  const patch = await call("PUT", `/server/keys/${siteKey}/config`, config);
  if (patch.status !== 200) {
    await call("DELETE", `/server/keys/${siteKey}`).catch(() => {});
    console.error("key config failed", patch.status, siteKey, JSON.stringify(patch.data).slice(0, 120));
    process.exit(1);
  }
}

const t0 = Date.now();
const perToken = [];
let protos = "?";

async function worker(n) {
  for (let i = 0; i < n; i++) {
    const t = Date.now();
    try {
      const r = await getToken(base, siteKey, { secretKey });
      if (r.protos?.length) protos = r.protos.join("+");
      const hashes = (r.hashes || []).reduce((a, b) => a + (b || 0), 0);
      perToken.push({ ms: Date.now() - t, hashes, ok: r.ok });
    } catch (e) {
      perToken.push({ ms: Date.now() - t, hashes: 0, ok: false, error: String(e?.message || e) });
    }
  }
}

// exact split: PAR workers, TOKENS total (ceil-per-worker overshoots)
const counts = Array.from({ length: PAR }, (_, i) =>
  Math.floor(TOKENS / PAR) + (i < TOKENS % PAR ? 1 : 0));
await Promise.all(counts.map((n) => worker(n)));

const wall = Date.now() - t0;
const ok = perToken.filter((t) => t.ok);
const totalHashes = ok.reduce((a, b) => a + b.hashes, 0);
const avgMs = ok.length ? Math.round(ok.reduce((a, b) => a + b.ms, 0) / ok.length) : null;

console.log(
  JSON.stringify({
    config: cfg,
    protos,
    siteKey,
    tokens: perToken.length,
    ok: ok.length,
    failed: perToken.length - ok.length,
    parallel: PAR,
    wallMs: wall,
    avgMsPerToken: avgMs,
    tokensPerMin: +((ok.length / wall) * 60000).toFixed(2),
    tokensPerHour: Math.round((ok.length / wall) * 3600000),
    totalHashes,
    aggregateHashRate: wall ? Math.round((totalHashes / wall) * 1000) : 0,
  }),
);
await closePool();
process.exit(ok.length === perToken.length ? 0 : 1);
