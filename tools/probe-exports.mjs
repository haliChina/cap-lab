// What does the hashwx wasm actually export? The widget worker calls the
// hashwx_* compiled-mode interface and then runs a runtime-compiled inner
// module; this lists what is really there.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const VENDOR = process.env.HASHWX_WASM ||
  fileURLToPath(new URL("../cap/core/vendor/hashwx.wasm", import.meta.url));
const bytes = readFileSync(VENDOR);
console.log("hashwx.wasm size:", bytes.length, "bytes");

const mod = await WebAssembly.compile(bytes);
console.log("\nimports:");
for (const i of WebAssembly.Module.imports(mod)) console.log(`  ${i.module}.${i.name} : ${i.kind}`);

const exports = WebAssembly.Module.exports(mod);
console.log("\nexports:");
for (const e of exports) console.log(`  ${e.name} : ${e.kind}`);

const names = exports.map((e) => e.name);
console.log("\nbulk-interface check:");
for (const h of [
  "hashwx_exec", "hashwx_make", "hashwx_alloc", "hashwx_seed",
  "hashwx_exec_begin", "hashwx_exec_final", "hashwx_module", "hashwx_module_size",
  "hashwx_registers", "hashwx_memory",
]) {
  console.log(`  ${names.includes(h) ? "PRESENT" : "absent "}  ${h}`);
}
