// One-command Cap bypass for an instance you control / are authorised to test.
//
//   node oneclick.mjs --base http://127.0.0.1:3010 --site <siteKey> [--secret sk-...]
//   node oneclick.mjs --base http://127.0.0.1:3010 --admin <ADMIN_KEY> --create strict
//
// Does the whole chain: proof-of-work, the instrumentation program (executed in a
// Node mini-browser), redeem, and optionally siteverify. No browser involved.
//
// hashwx solving defaults to the shared-queue compiled kernel
// (tools/solve-fast.mjs). SOLVER=pool selects the older one-worker-per-chunk
// interpreted path from cap-lib.mjs.

import { pathToFileURL } from "node:url";
import { runInstrumentation } from "./mini-browser.mjs";
import {
  adminAuth, api, fetchJson, format1Challenges, solveList, trimBase,
} from "./cap-lib.mjs";
import { closePool, solveHashwxShared } from "./solve-fast.mjs";

export { format1Challenges };

const argv = process.argv.slice(2);
const arg = (name, def) => {
  const i = argv.indexOf(`--${name}`);
  if (i < 0) return def;
  const v = argv[i + 1];
  if (v === undefined || v.startsWith("--")) throw new Error(`--${name} needs a value`);
  return v;
};

function log(...a) { console.log(...a); }

// ---- optional: create a site key with the strictest preset ----
async function createKey(base, adminKey, preset) {
  if (preset !== "strict" && preset !== "default") {
    throw new Error(`unknown preset ${preset} (want strict|default)`);
  }
  const cfg = preset === "strict"
    ? { name: "oneclick-strict", protocol: "hashwx", hashwxDifficulty: 1000000, instrumentation: true, blockAutomatedBrowsers: true }
    : { name: "oneclick", protocol: "hashwx", hashwxDifficulty: 1000000 };
  const auth = await adminAuth(base, adminKey);
  const call = api(base, auth);
  const created = await call("POST", "/server/keys", cfg);
  if (!created.data?.siteKey) {
    throw new Error(`key creation failed (HTTP ${created.status}): ${JSON.stringify(created.data).slice(0, 120)}`);
  }
  // Some fields are only honoured on the config route; PUT the same config so
  // the preset is actually applied instead of silently falling back to defaults.
  const { name, ...patch } = cfg;
  const patched = await call("PUT", `/server/keys/${created.data.siteKey}/config`, patch);
  if (patched.status !== 200) {
    await call("DELETE", `/server/keys/${created.data.siteKey}`).catch(() => {});
    throw new Error(`key config failed (HTTP ${patched.status}) for ${created.data.siteKey}: ${JSON.stringify(patched.data).slice(0, 120)}`);
  }
  return created.data;
}

// ---- the whole pipeline ----
export async function getToken(base, siteKey, { secretKey, budgetMs = 180000, apiPrefix } = {}) {
  const t0 = Date.now();
  const root = trimBase(base);
  const apiRoot = apiPrefix ? `${root}${apiPrefix.startsWith("/") ? apiPrefix : `/${apiPrefix}`}`.replace(/\/+$/, "") : `${root}/${siteKey}`;
  const { status: challengeStatus, data: ch } = await fetchJson(`${apiRoot}/challenge`, { method: "POST" });
  if (!ch?.token) {
    return {
      ok: false, stage: "challenge", status: challengeStatus, data: ch, hashes: [],
      hasInstrumentation: false, instrProduced: false, instrError: null,
      ms: Date.now() - t0, protos: [],
    };
  }

  const finish = async (solutions, extra) => {
    const { status, data: res } = await fetchJson(`${apiRoot}/redeem`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: ch.token, solutions }),
    });
    const out = {
      ok: status === 200 && res?.success === true,
      stage: "redeem",
      ms: Date.now() - t0,
      status,
      token: res?.token,
      data: res,
      ...extra,
    };
    if (out.ok && secretKey) {
      const sv = await fetchJson(`${apiRoot}/siteverify`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ secret: secretKey, response: res.token }),
      });
      out.siteverify = sv.data;
    }
    return out;
  };

  // ---- format 1 (classic sha256-pow): everything derives from the token ----
  const isFormat2 = ch.format === 2 || Array.isArray(ch.challenges);
  if (!isFormat2) {
    if (!ch.challenge || typeof ch.challenge !== "object") {
      return {
        ok: false, stage: "challenge-shape", status: challengeStatus, data: ch, hashes: [],
        hasInstrumentation: false, instrProduced: false, instrError: null,
        ms: Date.now() - t0, protos: [],
      };
    }
    const list = format1Challenges(ch.token, ch.challenge);
    const parts = await solveList(
      list.map((x) => ({ protocol: "sha256-pow", payload: x })),
      budgetMs,
    );
    if (parts.some((p) => p?.timeout)) {
      return {
        ok: false, stage: "solve-timeout", status: 0, hashes: parts.map((p) => p?.hashes ?? null),
        hasInstrumentation: false, instrProduced: false, instrError: null,
        ms: Date.now() - t0, protos: ["sha256-pow"], format: 1,
      };
    }
    return finish(parts.map((p) => p.nonce), {
      format: 1,
      hashes: parts.map((p) => p.hashes),
      hasInstrumentation: false, instrProduced: false, instrError: null,
      protos: ["sha256-pow"],
      proto: `sha256-pow c=${ch.challenge.c} d=${ch.challenge.d} s=${ch.challenge.s}`,
    });
  }

  if (!Array.isArray(ch.challenges) || ch.challenges.some((c) => !c || typeof c.protocol !== "string")) {
    return {
      ok: false, stage: "challenge-shape", status: challengeStatus, data: ch, hashes: [],
      hasInstrumentation: false, instrProduced: false, instrError: null,
      ms: Date.now() - t0, protos: [],
    };
  }
  const protos = ch.challenges.map((c) => c.protocol);
  const unknown = protos.find((p) => !["hashwx", "sha256-pow", "rsw", "instrumentation"].includes(p));
  if (unknown !== undefined) {
    return {
      ok: false, stage: "unsupported-protocol", protocol: unknown, status: 0, hashes: [],
      hasInstrumentation: protos.includes("instrumentation"),
      instrProduced: false, instrError: null, ms: Date.now() - t0, protos, format: 2,
    };
  }

  // ---- proof of work ----
  let parts;
  if (process.env.SOLVER === "pool") {
    parts = await solveList(ch.challenges, budgetMs);
  } else {
    // shared-queue compiled kernel for hashwx; cap-lib for the rest
    const shared = await solveHashwxShared(ch.challenges, { budgetMs });
    const rest = ch.challenges
      .map((c, i) => [i, c])
      .filter(([, c]) => c.protocol === "sha256-pow" || c.protocol === "rsw");
    const restSolved = await solveList(rest.map(([, c]) => c), budgetMs);
    parts = ch.challenges.map((c, i) => {
      if (c.protocol === "hashwx") return shared[i] ?? { timeout: true, hashes: null };
      if (c.protocol === "instrumentation") return { skipped: "instrumentation" };
      return restSolved[rest.findIndex(([j]) => j === i)];
    });
  }
  if (parts.some((p) => p?.timeout)) {
    return {
      ok: false, stage: "solve-timeout", status: 0,
      hashes: parts.map((p) => p?.hashes ?? null),
      hasInstrumentation: protos.includes("instrumentation"),
      instrProduced: false, instrError: null, ms: Date.now() - t0, protos, format: 2,
    };
  }

  // ---- instrumentation ----
  const instrEntry = ch.challenges.find((c) => c.protocol === "instrumentation");
  const blob = ch.instrumentation || instrEntry?.payload?.blob;
  let instr = null, instrError = null;
  if (blob) {
    try { instr = await runInstrumentation(blob); } catch (e) { instrError = String(e?.message || e); }
  }

  const solutions = ch.challenges.map((c, i) => {
    if (c.protocol === "hashwx" || c.protocol === "sha256-pow") return { nonce: parts[i].nonce };
    if (c.protocol === "rsw") return { y: parts[i].y };
    return instr ? { instr } : {};
  });

  return finish(solutions, {
    format: 2,
    hashes: parts.map((p) => p?.hashes ?? null),
    hasInstrumentation: !!blob,
    instrProduced: !!instr,
    instrError,
    protos,
  });
}

// ---- CLI ----
let isMain = false;
try {
  const { realpathSync } = await import("node:fs");
  isMain = !!process.argv[1] &&
    import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
} catch { /* not the entry point */ }
if (isMain) {
  const BASE = arg("base", process.env.CAP_BASE || "http://127.0.0.1:3010");
  let siteKey = arg("site"), secretKey = arg("secret");
  const apiPrefix = arg("api", null);
  if (!siteKey && arg("admin")) {
    const key = await createKey(BASE, arg("admin"), arg("create", "strict"));
    siteKey = key.siteKey; secretKey = key.secretKey;
    log(`created ${arg("create", "strict")} key: ${siteKey}`);
  }
  if (!siteKey && !apiPrefix) {
    console.error("need --site <siteKey>, --api <prefix>, or --admin <ADMIN_KEY> --create strict");
    process.exit(1);
  }

  const rounds = Number(arg("rounds", "1"));
  if (!Number.isSafeInteger(rounds) || rounds < 1) {
    console.error(`--rounds must be a positive integer, got ${arg("rounds", "1")}`);
    process.exit(1);
  }
  let pass = 0;
  const okTimes = [];
  for (let i = 1; i <= rounds; i++) {
    // a network blip on redeem burns the challenge nonce, so retry the WHOLE cycle
    let r = null;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        r = await getToken(BASE, siteKey, { secretKey, apiPrefix });
        if (r.ok || r.stage !== "challenge") break;
      } catch (e) {
        log(`#${i} network error on attempt ${attempt + 1}: ${String(e.cause?.code || e.message).slice(0, 60)}`);
      }
    }
    if (!r) { log(`#${i} gave up after 3 attempts`); continue; }
    if (r.ok) { pass++; okTimes.push(r.ms); }
    const hashes = (r.hashes || []).filter((h) => h !== null && h !== undefined);
    const bits = [
      r.proto ? `pow:${r.proto}` : "",
      r.stage === "challenge" ? `challenge REJECTED: ${JSON.stringify(r.data).slice(0, 70)}`
        : r.hasInstrumentation ? `instr:${r.instrProduced ? "executed" : "MISSING"}${r.instrError ? " (" + r.instrError + ")" : ""}` : "instr:not-required",
      `pow:${hashes.length ? hashes.join("+") + " hashes" : "-"}`,
      r.stage === "redeem" || r.stage === "challenge"
        ? `redeem:${r.status}${r.ok ? " OK" : " " + JSON.stringify(r.data).slice(0, 60)}`
        : `stage:${r.stage}`,
      r.siteverify ? `siteverify:${JSON.stringify(r.siteverify)}` : "",
    ];
    log(`#${i} ${r.ms}ms  ${bits.filter(Boolean).join("  ")}`);
  }
  log(`\n${pass}/${rounds} tokens minted without a browser`);
  if (okTimes.length) {
    const avg = Math.round(okTimes.reduce((a, b) => a + b, 0) / okTimes.length);
    log(`avg ${avg}ms/token  (${(3600000 / avg).toFixed(0)} tokens/hour, single process)`);
  }
  await closePool();
  process.exit(pass === rounds ? 0 : 1);
}
