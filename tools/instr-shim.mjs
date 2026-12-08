// Headless attempt against an instrumented key: run Cap's generated program in
// Node inside a hand-built mini-browser (vm context), then submit the result.
// No browser, no WebView — this is the "AI agent" case.
//
//   node instr-shim.mjs <siteKey> [secretKey]     (CAP_BASE overrides the base)
//
// The mini-browser itself lives in mini-browser.mjs; this file is only the
// driver. INSTR_DEBUG=1 numbers every `return null` in the generated program
// so you can tell which env check bailed out.

import { fileURLToPath, pathToFileURL } from "node:url";
import { fetchJson, solveList, trimBase } from "./cap-lib.mjs";
import { runInstrumentation, runInstrumentationDebug } from "./mini-browser.mjs";

const BASE = trimBase(process.env.CAP_BASE || "http://127.0.0.1:3010");
const [siteKey, secretKey] = process.argv.slice(2);
if (!siteKey) {
  console.error("usage: node instr-shim.mjs <siteKey> [secretKey]");
  process.exit(1);
}

const { status: challengeStatus, data: ch } = await fetchJson(`${BASE}/${siteKey}/challenge`, { method: "POST" });
if (!ch?.token || !Array.isArray(ch.challenges) || ch.challenges.some((c) => !c || typeof c.protocol !== "string")) {
  console.error(`challenge failed (HTTP ${challengeStatus}):`, JSON.stringify(ch).slice(0, 300));
  process.exit(1);
}

console.log("challenge protos:", ch.challenges.map((c) => c.protocol).join(", "));
const t0 = Date.now();

const parts = await solveList(ch.challenges, 120000);
if (parts.some((p) => p?.timeout)) {
  console.error("pow solve timed out");
  process.exit(1);
}
const hashes = parts.map((p) => p?.hashes).filter((h) => h !== null && h !== undefined);
console.log(`pow solved in ${Date.now() - t0}ms, hashes=${hashes.join("+")}`);

const instrEntry = ch.challenges.find((c) => c.protocol === "instrumentation");
const blob = ch.instrumentation || instrEntry?.payload?.blob;
let instr = null;
let instrError = null;
if (!blob) {
  console.log("instrumentation: not required by this key");
} else {
  console.log(`instrumentation blob: ${blob.length}b`);
  try {
    if (process.env.INSTR_DEBUG) {
      const dbg = await runInstrumentationDebug(blob);
      instr = dbg.result;
      console.log("failing 'return null' sites:", JSON.stringify(dbg.failed));
      for (const f of dbg.failed) console.log(`  #${f}: ...${dbg.snippets[f]}`);
    } else {
      instr = await runInstrumentation(blob);
    }
  } catch (e) {
    instrError = String(e?.message || e);
  }
  console.log("instrumentation:", instrError ? `THREW ${instrError}` : instr ? "produced a result" : "no result posted");
}
if (instr) {
  console.log("  vars:", JSON.stringify(instr.state));
  console.log("  probe:", JSON.stringify(instr.p));
  const detectPath = process.env.CAP_CORE
    ? process.env.CAP_CORE.replace(/hashwx\.js$/, "detect.js")
    : fileURLToPath(new URL("../cap/standalone/node_modules/capjs-core/src/detect.js", import.meta.url));
  try {
    const { detectAutomation } = await import(pathToFileURL(detectPath).href);
    const r = detectAutomation(instr.p, { fontStackCount: instr.p?.fontWidths?.length });
    console.log(`  local detect: pass=${r.pass} blockedBy=${JSON.stringify(r.blockedBy)}`);
    for (const c of r.checks) console.log(`    ${c.passed ? "ok  " : "FAIL"} ${c.id.padEnd(20)} ${c.detail}`);
  } catch (e) {
    console.log(`  local detect unavailable: ${e.message}`);
  }
}

// for format 2 the instrumentation result goes INSIDE the matching solutions entry;
// parts[] is index-aligned with challenges[] (solveList preserves order)
const solutions = ch.challenges.map((c, i) => {
  if (c.protocol === "hashwx" || c.protocol === "sha256-pow") return { nonce: parts[i].nonce };
  if (c.protocol === "rsw") return { y: parts[i].y };
  return instr ? { instr } : {};
});
const { status, data: res } = await fetchJson(`${BASE}/${siteKey}/redeem`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ token: ch.token, solutions }),
});
console.log(`\nredeem -> ${status}`, JSON.stringify(res).slice(0, 400));

let siteverifyOk = true;
if (res?.success && secretKey) {
  const sv = await fetchJson(`${BASE}/${siteKey}/siteverify`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ secret: secretKey, response: res.token }),
  });
  siteverifyOk = sv.data?.success === true;
  console.log(`siteverify -> ${sv.status} ${JSON.stringify(sv.data).slice(0, 200)}`);
}
process.exit(res?.success && siteverifyOk ? 0 : 1);
