// Compiled vs interpreted hashwx, with the right context for each mode.
// The compiled inner module is rebuilt after every hashwx_make (per block):
// it bakes in the seed, so reusing it across blocks hashes garbage.
//
//   compiled   : hashwx_alloc(1) -> inner wasm -> begin / inner() / final  (what the widget uses)
//   interpreted: hashwx_alloc(0) -> hashwx_exec(ctx, nonce)               (what we have been using)
//
//   node bench-bulk.mjs [seconds]
import { fileURLToPath, pathToFileURL } from "node:url";

const CORE = process.env.CAP_CORE ||
  fileURLToPath(new URL("../cap/standalone/node_modules/capjs-core/src/hashwx.js", import.meta.url));
const core = await import(pathToFileURL(CORE).href);
const BUDGET = Number(process.argv[2] || 5) * 1000;
if (!(BUDGET > 0)) { console.error("seconds must be positive"); process.exit(1); }
const N = 65536;
const D = 250_000;
const lim = BigInt.asUintN(64, core.hashwxTarget(D));
const chal = new Uint8Array(32).fill(7);
const seedFor = (b) => core.hashwxSeed(chal, BigInt(b));

const st = await core.hashwxReady();
const ex = st.exports;

const iCtx = ex.hashwx_alloc(0);
const iSeedPtr = ex.hashwx_seed(iCtx);

const cCtx = ex.hashwx_alloc(1);
const cSeedPtr = ex.hashwx_seed(cCtx);
new Uint8Array(ex.memory.buffer, cSeedPtr, 32).set(seedFor(0));
ex.hashwx_make(cCtx, cSeedPtr);
const innerBytes = new Uint8Array(
  ex.memory.buffer, ex.hashwx_module(cCtx), ex.hashwx_module_size(cCtx),
).slice();
const inner = new WebAssembly.Instance(new WebAssembly.Module(innerBytes), {
  env: { memory: ex.memory },
}).exports.exec;
const regPtr = ex.hashwx_registers(cCtx);
const memPtr = ex.hashwx_memory(cCtx);
console.log("inner wasm " + innerBytes.length + "B | regPtr=" + regPtr + " memPtr=" + memPtr + "\n");

new Uint8Array(ex.memory.buffer, iSeedPtr, 32).set(seedFor(0));
ex.hashwx_make(iCtx, iSeedPtr);
const viaInterp = BigInt.asUintN(64, ex.hashwx_exec(iCtx, 12345n));
new Uint8Array(ex.memory.buffer, cSeedPtr, 32).set(seedFor(0));
ex.hashwx_make(cCtx, cSeedPtr);
ex.hashwx_exec_begin(cCtx, 12345n);
inner(regPtr, memPtr);
const viaComp = BigInt.asUintN(64, ex.hashwx_exec_final(cCtx));
console.log("cross-check nonce=12345: interpreted=" + viaInterp + " compiled=" + viaComp + " agree=" + (viaInterp === viaComp) + "\n");

function bench(label, mode, budget) {
  const lim2 = budget || BUDGET;
  const t0 = Date.now();
  let n = 0;
  blocks: for (let block = 0; Date.now() - t0 < lim2; block++) {
    const base = BigInt.asUintN(64, BigInt(block) * BigInt(N));
    if (mode === "compiled") {
      new Uint8Array(ex.memory.buffer, cSeedPtr, 32).set(seedFor(block));
      ex.hashwx_make(cCtx, cSeedPtr);
      // inner module bakes in the seed: rebuild after every make, or every
      // block after the first hashes garbage and "hits" are bogus
      const inner = new WebAssembly.Instance(new WebAssembly.Module(
        new Uint8Array(ex.memory.buffer, ex.hashwx_module(cCtx), ex.hashwx_module_size(cCtx)).slice(),
      ), { env: { memory: ex.memory } }).exports.exec;
      for (let k = 0n; k < BigInt(N); k++) {
        n++;
        const nonce = BigInt.asUintN(64, base + k);
        ex.hashwx_exec_begin(cCtx, nonce);
        inner(regPtr, memPtr);
        if (BigInt.asUintN(64, ex.hashwx_exec_final(cCtx)) <= lim) break;
        if ((n & 0x1fff) === 0 && Date.now() - t0 >= lim2) break blocks;
      }
    } else {
      new Uint8Array(ex.memory.buffer, iSeedPtr, 32).set(seedFor(block));
      ex.hashwx_make(iCtx, iSeedPtr);
      const seed = seedFor(block);
      for (let k = 0n; k < BigInt(N); k++) {
        n++;
        if (core.hashwxHash({ exports: ex, ctx: iCtx, seedPtr: iSeedPtr }, seed, base + k) <= lim) break;
        if ((n & 0x1fff) === 0 && Date.now() - t0 >= lim2) break blocks;
      }
    }
  }
  const dt = Math.max(1, Date.now() - t0);
  const rate = Math.round((n / dt) * 1000);
  console.log(label.padEnd(38) + " " + String(rate).padStart(9) + " hashes/s  (" + n + " in " + dt + "ms)");
  return rate;
}

const a1 = bench("compiled   begin+inner+final", "compiled");
const b1 = bench("interpreted hashwxExec per nonce", "interpreted");
const a2 = bench("compiled   begin+inner+final", "compiled");
const b2 = bench("interpreted hashwxExec per nonce", "interpreted");
console.log("\nratio compiled/interpreted: " + ((a1 + a2) / (b1 + b2)).toFixed(2) + "x (mean of two runs each)");
