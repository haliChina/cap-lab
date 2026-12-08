// Offline regression tests: no Cap instance needed.
//   node tools/selftest.mjs
// hashwx checks run only when CAP_CORE (or the default cap/ clone) exists.
import assert from "node:assert";
import fs from "node:fs";
import http from "node:http";
import zlib from "node:zlib";
import {
  CORE_PATH, format1Challenges, hexToBytes, sha256hex, solveList, solveRsw, solveSha256Prefix,
} from "./cap-lib.mjs";
import { runInstrumentation } from "./mini-browser.mjs";
import { getToken } from "./oneclick.mjs";
import { closePool, solveHashwxShared } from "./solve-fast.mjs";

let passed = 0;
const ok = (name) => { passed++; console.log(`ok ${name}`); };

// sha256 prefix + timeout shape
assert.equal(typeof solveSha256Prefix("salt", "0", 5000), "number");
const timedOut = solveSha256Prefix("salt", "ffffff", 1);
assert.equal(timedOut.timeout, true);
assert.ok(timedOut.tried > 0);
ok("sha256 prefix + timeout");

// regression: worker timeout must be reported as timeout, not as a nonce
const [shaPart] = await solveList(
  [{ protocol: "sha256-pow", payload: { salt: "salt", target: "ffffff" } }],
  1,
);
assert.equal(shaPart.timeout, true);
assert.equal(shaPart.nonce, null);
ok("solveList timeout propagation");

// rsw known answer: 2^(2^3) mod 255 = 256 mod 255 = 1
assert.equal(solveRsw({ N: "ff", x: "02", t: 3 }), "1");
assert.throws(() => solveRsw({ N: "zz", x: "02", t: 3 }));
ok("rsw");

// hex validation is loud, not NaN-to-zero
assert.throws(() => hexToBytes("zz", 2));
assert.throws(() => hexToBytes("abcd", 4));
assert.deepEqual([...hexToBytes("00ff", 2)], [0, 255]);
ok("hexToBytes validation");

// format 1 derivation shape
const f1 = format1Challenges("token", { c: 3, s: 8, d: 2 });
assert.equal(f1.length, 3);
assert.ok(f1.every((x) => x.salt.length === 8 && x.target.length === 2));
assert.notEqual(f1[0].salt, f1[1].salt);
ok("format1Challenges");

// mini-browser: sync onload (used to crash on .then) and async onload
const blobOf = (src) => zlib.deflateRawSync(src).toString("base64");
const syncResult = await runInstrumentation(blobOf(
  "window.onload = () => { parent.postMessage({ result: { state: [1, 2], p: {} } }); };",
));
assert.deepEqual(syncResult.state, [1, 2]);
const asyncResult = await runInstrumentation(blobOf(
  "window.onload = async () => { parent.postMessage({ result: { state: [3], p: {} } }); };",
));
assert.deepEqual(asyncResult.state, [3]);
ok("mini-browser sync/async onload");

// async infinite loop in the blob must time out, not hang the host
await assert.rejects(
  runInstrumentation(
    blobOf("window.onload = async () => { await null; while (1) {} };"),
    { timeoutMs: 1000 },
  ),
  /timed out/,
);
ok("mini-browser async loop timeout");

// full chain against a mock Cap: format 2 sha256-pow + rsw + instrumentation
const instrBlob = blobOf(
  "window.onload = () => { parent.postMessage({ result: { state: [9], p: { ua: navigator.userAgent } } }); };",
);
let redeemBody = null;
const server = http.createServer(async (req, res) => {
  const send = (obj) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(obj));
  };
  if (req.url.endsWith("/challenge")) {
    if (req.url.includes("/fmt1/")) {
      return send({ token: "tok", format: 1, challenge: { c: 2, s: 8, d: 1 } });
    }
    return send({
      token: "tok",
      format: 2,
      challenges: [
        { protocol: "instrumentation", payload: { blob: instrBlob } },
        { protocol: "sha256-pow", payload: { salt: "pepper", target: "0" } },
        { protocol: "rsw", payload: { N: "ff", x: "02", t: 3 } },
      ],
    });
  }
  if (req.url.endsWith("/redeem")) {
    let body = "";
    for await (const chunk of req) body += chunk;
    redeemBody = JSON.parse(body);
    return send({ success: true, token: "site:id:secret" });
  }
  if (req.url.endsWith("/siteverify")) return send({ success: true });
  res.writeHead(404);
  res.end("{}");
});
await new Promise((r) => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;
try {
  const r = await getToken(base, "site", { secretKey: "sk-test" });
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.instrProduced, true);
  assert.deepEqual(redeemBody.solutions[0].instr.state, [9]);
  assert.ok(sha256hex("pepper" + redeemBody.solutions[1].nonce).startsWith("0"));
  assert.equal(redeemBody.solutions[2].y, "1");
  assert.equal(r.siteverify.success, true);
  ok("oneclick format2 chain (instr first, index-aligned)");

  // explicit format: 1 must take the format 1 path
  const r1 = await getToken(base, "fmt1", {});
  assert.equal(r1.ok, true, JSON.stringify(r1));
  assert.equal(r1.format, 1);
  assert.equal(redeemBody.solutions.length, 2);
  ok("oneclick explicit format 1");
} finally {
  server.close();
}

// hashwx shared solver index alignment (needs capjs-core)
if (fs.existsSync(CORE_PATH)) {
  const out = await solveHashwxShared([
    { protocol: "hashwx", payload: { c: "07".repeat(32), d: 1000, n: 65536 } },
    { protocol: "instrumentation", payload: { blob: "x" } },
    { protocol: "hashwx", payload: { c: "08".repeat(32), d: 1000, n: 65536 } },
  ], { budgetMs: 30000 });
  assert.equal(out.length, 3);
  assert.ok(out[0]?.nonce !== undefined);
  assert.equal(out[1], null);
  assert.ok(out[2]?.nonce !== undefined);
  assert.ok(out[0].hashes >= Number(out[0].nonce) + 1 || out[0].hashes > 0);
  ok("solve-fast index alignment + pool totals");
} else {
  console.log(`skip hashwx (no core at ${CORE_PATH})`);
}
await closePool();

console.log(`\n${passed} checks passed`);
