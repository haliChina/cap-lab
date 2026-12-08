// Shared solver core for the Cap lab.
//
// Default hashwx path is the conservative one: Cap's own hashwxHash() per
// nonce (re-seed + re-make every time). CAP_FAST=1 switches to one
// hashwx_make() per block, the shape the official widget worker uses; that
// variant verified correct in isolation but was once rejected by the server
// with identical inputs, so it stays opt-in. The fast default path for the
// full chain is tools/solve-fast.mjs (shared queue + compiled kernel),
// wired into oneclick.mjs unless SOLVER=pool.
//
// Challenges are split into chunks, one chunk per worker thread, and each
// worker solves its chunk sequentially, so a key with c=300 does not spawn
// 300 threads. Results are always written back by original index.

import { createHash } from "node:crypto";
import { Worker, isMainThread, parentPort, workerData } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";

export const CORE_PATH =
  process.env.CAP_CORE ||
  fileURLToPath(
    new URL("../cap/standalone/node_modules/capjs-core/src/hashwx.js", import.meta.url),
  );

export const trimBase = (base) => String(base || "").replace(/\/+$/, "");

export async function fetchJson(url, init = {}, timeoutMs = 30_000) {
  const r = await fetch(url, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(timeoutMs),
  });
  const data = await r.json().catch(() => null);
  return { status: r.status, data };
}

export const sha256hex = (s) => createHash("sha256").update(s).digest("hex");

export const hexToBytes = (hex, len) => {
  if (typeof hex !== "string" || hex.length !== len * 2 || !/^[0-9a-f]*$/i.test(hex)) {
    throw new Error(`expected ${len}-byte hex string, got ${JSON.stringify(hex)?.slice(0, 80)}`);
  }
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return out;
};

function checkBudget(budgetMs) {
  if (!(budgetMs > 0)) throw new Error(`budgetMs must be positive, got ${budgetMs}`);
}

// Returns the nonce (number), or { timeout: true, tried } when the budget
// runs out. Callers must discriminate with typeof, never r === r.timeout.
export function solveSha256Prefix(salt, target, budgetMs = Infinity) {
  checkBudget(budgetMs);
  const t0 = Date.now();
  for (let nonce = 0; ; nonce++) {
    if (sha256hex(salt + nonce).startsWith(target)) return nonce;
    if ((nonce & 0xfff) === 0xfff && Date.now() - t0 > budgetMs) {
      return { timeout: true, tried: nonce + 1 };
    }
  }
}

export function solveRsw({ N, x, t }, budgetMs = Infinity) {
  checkBudget(budgetMs);
  if (!/^[0-9a-f]+$/i.test(N || "") || !/^[0-9a-f]+$/i.test(x || "")) {
    throw new Error("rsw payload needs hex N and x");
  }
  if (!Number.isSafeInteger(t) || t < 0) throw new Error(`rsw t must be a non-negative integer, got ${t}`);
  const M = BigInt(`0x${N}`);
  if (M <= 1n) throw new Error("rsw modulus must be > 1");
  let y = BigInt(`0x${x}`) % M;
  const t0 = Date.now();
  for (let i = 0; i < t; i++) {
    y = (y * y) % M;
    if ((i & 0xfff) === 0xfff && Date.now() - t0 > budgetMs) {
      return { timeout: true, tried: i + 1 };
    }
  }
  return y.toString(16);
}

/* ------------------------------- hashwx -------------------------------- */
// Direct WASM access. `state` is what capjs-core's hashwxReady() resolves to:
//   { exports, ctx, seedPtr }
// hashwx_make() hashes the 32-byte seed into the module state; hashwx_exec(nonce)
// then returns ONE 64-bit hash for that nonce.

let _statePromise = null;
function hashwxState() {
  if (!_statePromise) {
    _statePromise = (async () => {
      const mod = await import(pathToFileURL(CORE_PATH).href);
      return mod.hashwxReady();
    })().catch((e) => {
      _statePromise = null;
      throw e;
    });
  }
  return _statePromise;
}

export async function solveHashwx(payload, budgetMs = Infinity) {
  checkBudget(budgetMs);
  const core = await import(pathToFileURL(CORE_PATH).href);
  const state = await hashwxState();
  const { c, d, n } = payload || {};
  const challenge = hexToBytes(c, core.HASHWX_CHALLENGE_SIZE);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error(`hashwx n must be a positive integer, got ${n}`);
  const target = core.hashwxTarget(d);
  const w = BigInt(n);
  const t0 = Date.now();
  let hashes = 0;
  for (let block = 0n; ; block++) {
    const seed = core.hashwxSeed(challenge, block);
    const base = block * w;
    if (process.env.CAP_FAST === "1") {
      // one make per block, exec per nonce (same shape as the official widget worker)
      const { exports, ctx, seedPtr } = state;
      new Uint8Array(exports.memory.buffer, seedPtr, 32).set(seed);
      exports.hashwx_make(ctx, seedPtr);
      const lim = BigInt.asUintN(64, target);
      for (let k = 0n; k < w; k++) {
        const nonce = BigInt.asUintN(64, base + k);
        hashes++;
        if (BigInt.asUintN(64, exports.hashwx_exec(ctx, nonce)) <= lim) {
          return { nonce: nonce.toString(), hashes, ms: Date.now() - t0 };
        }
        if ((hashes & 0x1fff) === 0 && Date.now() - t0 > budgetMs) {
          return { timeout: true, hashes, ms: Date.now() - t0 };
        }
      }
    } else {
      for (let k = 0n; k < w; k++) {
        const nonce = base + k;
        hashes++;
        if (core.hashwxHash(state, seed, nonce) <= target) {
          return { nonce: nonce.toString(), hashes, ms: Date.now() - t0 };
        }
        if ((hashes & 0x3ff) === 0 && Date.now() - t0 > budgetMs) {
          return { timeout: true, hashes, ms: Date.now() - t0 };
        }
      }
    }
    if (Date.now() - t0 > budgetMs) return { timeout: true, hashes, ms: Date.now() - t0 };
  }
}

/* ---------------------------- format 1 --------------------------------- */
function fnv1aResume(state, str) {
  let h = state;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h += (h << 1) + (h << 4) + (h << 7) + (h << 8) + (h << 24);
  }
  return h >>> 0;
}
const fnv1a = (str) => fnv1aResume(2166136261, str);

function prngFromHash(initialHash, length) {
  let state = initialHash;
  let out = "";
  while (out.length < length) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    out += state.toString(16).padStart(8, "0");
  }
  return out.substring(0, length);
}

// token-derived salt/target, same as core/src/index.js validateChallenge().
// Challenge i (0-based) seeds from String(i + 1).
export function format1Challenges(token, { c, s, d }) {
  const tokenFnv = fnv1a(token);
  const out = [];
  for (let i = 0; i < c; i++) {
    const saltSeed = fnv1aResume(tokenFnv, String(i + 1));
    const targetSeed = fnv1aResume(saltSeed, "d");
    out.push({ salt: prngFromHash(saltSeed, s), target: prngFromHash(targetSeed, d) });
  }
  return out;
}

/* --------------------------- worker plumbing ---------------------------- */
// One worker handles a CHUNK of challenges sequentially.
function chunkWorker(challenges, budgetMs) {
  const w = new Worker(new URL(import.meta.url), {
    workerData: { challenges, budgetMs },
  });
  const promise = new Promise((resolve, reject) => {
    let settled = false;
    const done = (fn, v) => {
      if (settled) return;
      settled = true;
      w.terminate().catch(() => {});
      fn(v);
    };
    w.once("message", (m) => done(resolve, m));
    w.once("error", (e) => done(reject, e));
    w.once("exit", (code) => {
      if (code !== 0) done(reject, new Error(`solver worker exited with code ${code}`));
    });
  });
  return { promise, terminate: () => w.terminate().catch(() => {}) };
}

export function solveChunkInWorker(challenges, budgetMs) {
  return chunkWorker(challenges, budgetMs).promise;
}

export async function solveList(challenges, budgetMs) {
  if (!challenges.length) return [];
  const os = await import("node:os");
  // os.cpus() can be EMPTY in some sandboxes, so prefer availableParallelism()
  // and never go below 1. Chunking preserves the original index: a plain
  // round-robin + flat() scrambles results whenever workers < challenges.
  const cpus = os.availableParallelism?.() || os.cpus()?.length || 1;
  const workers = Math.max(1, Math.min(cpus, challenges.length));
  const chunks = Array.from({ length: workers }, () => []);
  challenges.forEach((c, i) => chunks[i % workers].push([i, c]));
  const running = chunks.map((chunk) => ({
    chunk,
    ...chunkWorker(chunk.map(([, c]) => c), budgetMs),
  }));
  let done;
  try {
    done = await Promise.all(running.map(({ chunk, promise }) => promise.then((r) => ({ chunk, r }))));
  } catch (e) {
    // one chunk failing must not leave orphan workers burning CPU
    for (const { terminate } of running) terminate();
    throw e;
  }
  const out = new Array(challenges.length);
  for (const { chunk, r } of done) chunk.forEach(([i], k) => { out[i] = r[k]; });
  return out;
}

if (!isMainThread) {
  const { challenges, budgetMs } = workerData;
  const out = [];
  for (const challenge of challenges) {
    const t0 = Date.now();
    if (challenge.protocol === "sha256-pow") {
      const r = solveSha256Prefix(challenge.payload.salt, challenge.payload.target, budgetMs);
      out.push(
        typeof r === "object"
          ? { nonce: null, hashes: r.tried, timeout: true, ms: Date.now() - t0 }
          : { nonce: r, hashes: r + 1, timeout: false, ms: Date.now() - t0 },
      );
    } else if (challenge.protocol === "rsw") {
      const r = solveRsw(challenge.payload, budgetMs);
      out.push(
        typeof r === "object"
          ? { y: null, timeout: true, ms: Date.now() - t0 }
          : { y: r, timeout: false, ms: Date.now() - t0 },
      );
    } else if (challenge.protocol === "instrumentation") {
      // not a proof of work: needs the mini-browser to execute the script
      out.push({ skipped: "instrumentation", ms: 0 });
    } else if (challenge.protocol === "hashwx") {
      out.push(await solveHashwx(challenge.payload, budgetMs));
    } else {
      out.push({ unsupported: challenge.protocol ?? null, ms: 0 });
    }
    if (out.at(-1).timeout) break;
  }
  // keep the result index-aligned even when a timeout cut the chunk short
  while (out.length < challenges.length) out.push({ timeout: true, ms: 0 });
  parentPort.postMessage(out);
}

/* ------------------------------ http glue ------------------------------- */
export async function adminAuth(base, adminKey) {
  const { status, data: d } = await fetchJson(`${trimBase(base)}/auth/login`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ admin_key: adminKey }),
  });
  if (!d?.success || !d.session_token || !d.hashed_token) {
    throw new Error(`admin login failed (HTTP ${status})`);
  }
  return "Bearer " + Buffer.from(JSON.stringify({ token: d.session_token, hash: d.hashed_token })).toString("base64");
}

export const api = (base, auth) => async (method, path, body) => {
  return fetchJson(`${trimBase(base)}${path.startsWith("/") ? path : `/${path}`}`, {
    method,
    headers: { "content-type": "application/json", authorization: auth },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
};

// One full token, PoW only: challenge -> solve -> redeem -> optional
// siteverify. Instrumentation results are NOT produced here; the matching
// solutions entry is left empty unless opts.instrResult is supplied.
// Use oneclick.mjs getToken() for the full chain. budgetMs caps each
// individual challenge, not the whole token.
export async function getToken(base, siteKey, { secretKey, budgetMs = 60000, instrResult = null } = {}) {
  const t0 = Date.now();
  const root = `${trimBase(base)}/${siteKey}`;
  const { status: challengeStatus, data: ch } = await fetchJson(`${root}/challenge`, { method: "POST" });
  if (!ch?.token) {
    return { ok: false, stage: "challenge", status: challengeStatus, data: ch, ms: Date.now() - t0 };
  }

  const isFormat2 = ch.format === 2 || Array.isArray(ch.challenges);
  let solutions;
  let work = null;
  let protos;
  if (isFormat2) {
    if (!Array.isArray(ch.challenges) || ch.challenges.some((c) => !c || typeof c.protocol !== "string")) {
      return { ok: false, stage: "challenge-shape", status: challengeStatus, data: ch, ms: Date.now() - t0 };
    }
    protos = ch.challenges.map((x) => x.protocol);
    const parts = await solveList(ch.challenges, budgetMs);
    if (parts.some((p) => p?.timeout)) {
      return { ok: false, stage: "solve-timeout", work: parts, ms: Date.now() - t0, protos };
    }
    const unsupported = parts.find((p) => p && "unsupported" in p);
    if (unsupported) {
      return { ok: false, stage: "unsupported-protocol", protocol: unsupported.unsupported, ms: Date.now() - t0, protos };
    }
    solutions = ch.challenges.map((c, i) => {
      if (c.protocol === "instrumentation") return instrResult ? { instr: instrResult } : {};
      if (c.protocol === "rsw") return { y: parts[i].y };
      if (c.protocol === "sha256-pow") return { nonce: parts[i].nonce };
      return { nonce: parts[i].nonce };
    });
    work = {
      hashes: parts.map((p) => p?.hashes ?? null),
      ms: parts.map((p) => p?.ms ?? null),
    };
  } else if (ch.challenge && typeof ch.challenge === "object") {
    const list = format1Challenges(ch.token, ch.challenge);
    protos = [`sha256-pow c=${ch.challenge.c} d=${ch.challenge.d}`];
    const parts = await solveList(
      list.map((x) => ({ protocol: "sha256-pow", payload: x })),
      budgetMs,
    );
    if (parts.some((p) => p?.timeout)) {
      return { ok: false, stage: "solve-timeout", work: parts, ms: Date.now() - t0, protos };
    }
    solutions = parts.map((p) => p.nonce);
    work = {
      hashes: parts.map((p) => p?.hashes ?? null),
      ms: parts.map((p) => p?.ms ?? null),
      count: list.length,
      difficulty: ch.challenge.d,
      size: ch.challenge.s,
    };
  } else {
    return { ok: false, stage: "challenge-shape", status: challengeStatus, data: ch, ms: Date.now() - t0 };
  }
  const solveMs = Date.now() - t0;

  const body = { token: ch.token, solutions };
  if (process.env.CAP_DEBUG) {
    console.error("[debug solutions]", JSON.stringify(body.solutions).slice(0, 400));
    if (process.env.CAP_DEBUG === "2" && isFormat2) {
      const mod = await import(pathToFileURL(CORE_PATH).href);
      for (let i = 0; i < ch.challenges.length; i++) {
        const c = ch.challenges[i];
        if (c.protocol !== "hashwx") continue;
        const ok = await mod.verifyHashwxSolution({ ...c.payload }, body.solutions[i]);
        console.error(
          `[oracle] #${i} c=${c.payload.c.slice(0, 8)} d=${c.payload.d} nonce=${body.solutions[i].nonce} ok=${ok}`,
        );
      }
    }
  }
  const { status, data: res } = await fetchJson(`${root}/redeem`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const out = {
    ok: status === 200 && res?.success === true,
    stage: "redeem",
    status,
    solveMs,
    ms: Date.now() - t0,
    data: res,
    work,
    format: isFormat2 ? 2 : 1,
    protos,
    hasInstrumentation: isFormat2 && protos.includes("instrumentation"),
    instrProduced: !!instrResult,
  };
  if (out.ok && secretKey) {
    const sv = await fetchJson(`${root}/siteverify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ secret: secretKey, response: res.token }),
    });
    out.siteverify = sv.data;
  }
  return out;
}
