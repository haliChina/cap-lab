// Shared-queue hashwx solver with a persistent worker pool.
//
// Why this is faster than "one worker per challenge":
//   * a challenge's nonce space is unbounded, so all cores can work on the SAME
//     challenge — blocks are handed out from a shared cursor. 4 challenges no
//     longer cap us at 4 threads.
//   * hashwx_make() runs once per block, not once per nonce, and the compiled
//     inner kernel runs per nonce (rebuilt after every make: the generated
//     module bakes in the seed).
//   * workers (and their WebAssembly instances) are pooled across tokens: the
//     base64->wasm decode plus WebAssembly.compile costs a few hundred ms per
//     instance and was being paid again on every single token.
//
// Every solution is checked locally with Cap's own verifyHashwxSolution before
// it goes out; a mismatch falls back to the conservative per-nonce loop.
//
// solveHashwxShared(input) returns an array the SAME length as input, aligned
// by index: non-hashwx entries come back null, unsolved hashwx entries null.
// Concurrent calls are serialised onto the one pool. Call closePool() when
// done, or the pooled workers keep the process alive.

import { Worker, isMainThread, parentPort } from "node:worker_threads";
import { fileURLToPath, pathToFileURL } from "node:url";
import os from "node:os";

const CORE =
  process.env.CAP_CORE ||
  fileURLToPath(
    new URL("../cap/standalone/node_modules/capjs-core/src/hashwx.js", import.meta.url),
  );
const HEADER = 2; // Int32 slots per challenge: [blockCursor, solvedFlag]

if (!isMainThread) {
  const core = await import(pathToFileURL(CORE).href);
  const state = await core.hashwxReady();
  const { exports } = state;

  // Compiled mode: hashwx_alloc(1) hands back an inner wasm module plus a
  // registers/memory window. Calling begin -> inner() -> final per nonce runs
  // the same algorithm with much less per-call overhead than hashwx_exec()
  // (docs/SPEED.md: 173,951 vs 30,899 hashes/s single-thread, identical
  // output values when the inner module is rebuilt per block).
  const ctx = exports.hashwx_alloc(1);
  const seedPtr = exports.hashwx_seed(ctx);
  const regPtr = exports.hashwx_registers(ctx);
  const memPtr = exports.hashwx_memory(ctx);

  // the generated module bakes in the seed, so it has to be rebuilt after every
  // hashwx_make — i.e. once per block
  const loadInner = () =>
    new WebAssembly.Instance(
      new WebAssembly.Module(
        new Uint8Array(
          exports.memory.buffer,
          exports.hashwx_module(ctx),
          exports.hashwx_module_size(ctx),
        ).slice(),
      ),
      { env: { memory: exports.memory } },
    ).exports.exec;

  parentPort.on("message", (job) => {
    const { round, challenges, sab, budgetMs } = job;
    const shared = new Int32Array(sab);
    const me = job.workerIndex;
    const t0 = Date.now();
    let hashes = 0;
    const perChallenge = new Map();

    const allSolved = () => {
      for (let i = 0; i < challenges.length; i++) {
        if (Atomics.load(shared, HEADER * i + 1) !== 1) return false;
      }
      return true;
    };

    scan: while (!allSolved()) {
      if (Date.now() - t0 > budgetMs) break;
      let claim = null;
      for (let n = 0; n < challenges.length; n++) {
        const ci = (me + n) % challenges.length;
        if (Atomics.load(shared, HEADER * ci + 1) === 1) continue;
        claim = { ci, block: BigInt(Atomics.add(shared, HEADER * ci, 1)) };
        break;
      }
      if (!claim) break;

      const spec = challenges[claim.ci];
      const chBytes = new Uint8Array(core.HASHWX_CHALLENGE_SIZE);
      for (let i = 0; i < core.HASHWX_CHALLENGE_SIZE; i++) {
        chBytes[i] = parseInt(spec.c.slice(i * 2, i * 2 + 2), 16);
      }
      const seed = core.hashwxSeed(chBytes, claim.block);
      const w = BigInt(spec.n);
      const lim = BigInt.asUintN(64, core.hashwxTarget(spec.d));

      new Uint8Array(exports.memory.buffer, seedPtr, 32).set(seed);
      exports.hashwx_make(ctx, seedPtr);
      const inner = loadInner();
      const base = BigInt.asUintN(64, claim.block * w);
      for (let k = 0n; k < w; k++) {
        const nonce = BigInt.asUintN(64, base + k);
        hashes++;
        perChallenge.set(claim.ci, (perChallenge.get(claim.ci) || 0) + 1);
        exports.hashwx_exec_begin(ctx, nonce);
        inner(regPtr, memPtr);
        if (BigInt.asUintN(64, exports.hashwx_exec_final(ctx)) <= lim) {
          Atomics.store(shared, HEADER * claim.ci + 1, 1);
          parentPort.postMessage({
            round, type: "hit", ci: claim.ci, nonce: nonce.toString(),
          });
          // do NOT exit: other challenges may still need coverage
          continue scan;
        }
        // bail out of a block whose challenge another worker already solved,
        // and honour the budget inside long blocks, not just between them
        if ((hashes & 0x1fff) === 0) {
          if (Atomics.load(shared, HEADER * claim.ci + 1) === 1) continue scan;
          if (Date.now() - t0 > budgetMs) break scan;
        }
      }
    }
    parentPort.postMessage({
      round, type: "end", hashes,
      perChallenge: Object.fromEntries(perChallenge),
      ms: Date.now() - t0,
    });
  });
}

let pool = null;
let poolSize = 0;
let queue = Promise.resolve();

function ensurePool(size) {
  if (pool && poolSize === size && pool.every((w) => !w.__dead && w.threadId !== -1)) {
    return pool;
  }
  if (pool) for (const w of pool) w.terminate().catch(() => {});
  poolSize = size;
  pool = Array.from({ length: size }, () => {
    const w = new Worker(new URL(import.meta.url));
    // permanent liveness mark: a worker that dies between rounds must not
    // be handed the next round's jobs
    w.once("exit", () => { w.__dead = true; });
    w.once("error", () => { w.__dead = true; });
    return w;
  });
  return pool;
}

// Drains queued rounds first, then terminates the pool. Calling it during a
// round does not kill that round or strand the next one on a rebuilt pool.
export async function closePool() {
  await queue;
  const workers = pool;
  pool = null;
  poolSize = 0;
  if (workers) await Promise.all(workers.map((w) => w.terminate().catch(() => {})));
}

export function solveHashwxShared(input, opts = {}) {
  // Serialise: one pool, one round at a time. A second concurrent call used
  // to queue its jobs behind the first round's synchronous scan and then
  // time out with all nulls.
  const run = queue.then(() => solveRound(input, opts));
  queue = run.catch(() => {});
  return run;
}

async function solveRound(input, { budgetMs = 120_000, oversubscribe = 1 } = {}) {
  if (!(budgetMs > 0)) throw new Error(`budgetMs must be positive, got ${budgetMs}`);
  if (!(oversubscribe > 0)) throw new Error(`oversubscribe must be positive, got ${oversubscribe}`);
  const items = input || [];
  const specs = [];
  const specIndex = []; // specs[j] came from items[specIndex[j]]
  items.forEach((c, i) => {
    const payload = c?.payload ?? c;
    if (payload && payload.c !== undefined && (c.protocol === undefined || c.protocol === "hashwx")) {
      specs.push(payload);
      specIndex.push(i);
    }
  });
  const out = new Array(items.length).fill(null);
  if (!specs.length) return out;

  const cores = os.availableParallelism?.() || os.cpus()?.length || 1;
  const size = Math.max(1, Math.min(16, Math.floor(cores * oversubscribe) || 1));
  const workers = ensurePool(size);

  const round = Date.now() + "-" + Math.random().toString(36).slice(2, 8);
  const shared = new SharedArrayBuffer(4 * HEADER * specs.length);
  const found = new Array(specs.length).fill(null);
  const totalHashes = new Array(specs.length).fill(0);
  let foundCount = 0;
  let endedCount = 0;
  const t0 = Date.now();

  await new Promise((resolve, reject) => {
    let settled = false;
    const cleanup = () => {
      clearInterval(tick);
      for (const w of workers) {
        w.off("message", onMsg);
        w.off("error", onErr);
        w.off("exit", onExit);
      }
    };
    const finish = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const fail = (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      // a dead worker poisons the pool; drop it so the next round rebuilds
      closePool().catch(() => {});
      reject(e);
    };
    const onMsg = (m) => {
      if (!m || m.round !== round) return;
      if (m.type === "hit") {
        if (found[m.ci] === null) {
          found[m.ci] = { nonce: m.nonce, hashes: 0 };
          foundCount++;
        }
      } else if (m.type === "end") {
        endedCount++;
        for (const [ci, n] of Object.entries(m.perChallenge || {})) {
          totalHashes[Number(ci)] += n;
        }
      }
      // Done when every worker reported its totals, or everything is solved
      // and the workers have had a chance to report (they bail out of solved
      // blocks within 8192 hashes), or the budget grace expires.
      if (endedCount >= workers.length) finish();
    };
    const onErr = (e) => fail(e);
    const onExit = (code) => {
      // pooled workers never exit on their own during a round
      fail(new Error(`solver worker exited with code ${code}`));
    };
    for (const w of workers) {
      w.on("message", onMsg);
      w.on("error", onErr);
      w.on("exit", onExit);
    }
    const tick = setInterval(() => {
      if (Date.now() - t0 > budgetMs + 5000) finish();
    }, 40);

    workers.forEach((w, i) =>
      w.postMessage({
        round, challenges: specs, sab: shared, budgetMs,
        workerIndex: i, workerCount: size,
      }),
    );
  });

  // hashes = whole-pool total for that challenge, not just the winner's share
  found.forEach((f, i) => { if (f) f.hashes = totalHashes[i]; });

  const core = await import(pathToFileURL(CORE).href);
  for (let i = 0; i < specs.length; i++) {
    if (!found[i]) continue;
    const ok = await core.verifyHashwxSolution({ ...specs[i] }, { nonce: found[i].nonce });
    if (ok) continue;
    process.stdout.write(`[solve-fast] #${i} failed local verify -> conservative path\n`);
    const remaining = budgetMs - (Date.now() - t0);
    if (remaining <= 0) {
      found[i] = null;
      continue;
    }
    const fallback = await solveHashwxConservative(core, specs[i], remaining);
    fallback.hashes += totalHashes[i];
    found[i] = fallback;
  }
  const ms = Date.now() - t0;
  found.forEach((f, j) => {
    if (f) {
      f.ms = ms;
      out[specIndex[j]] = f.nonce === null ? null : f;
    }
  });
  return out;
}

async function solveHashwxConservative(core, spec, budgetMs) {
  const state = await core.hashwxReady();
  const chBytes = new Uint8Array(core.HASHWX_CHALLENGE_SIZE);
  for (let i = 0; i < core.HASHWX_CHALLENGE_SIZE; i++) {
    chBytes[i] = parseInt(spec.c.slice(i * 2, i * 2 + 2), 16);
  }
  const target = core.hashwxTarget(spec.d);
  const w = BigInt(spec.n);
  const t0 = Date.now();
  let hashes = 0;
  for (let block = 0n; ; block++) {
    const seed = core.hashwxSeed(chBytes, block);
    const base = block * w;
    for (let k = 0n; k < w; k++) {
      hashes++;
      if (core.hashwxHash(state, seed, base + k) <= target) {
        return { nonce: (base + k).toString(), hashes };
      }
      if ((hashes & 0x3ff) === 0 && Date.now() - t0 > budgetMs) {
        return { nonce: null, hashes };
      }
    }
    if (Date.now() - t0 > budgetMs) return { nonce: null, hashes };
  }
}
