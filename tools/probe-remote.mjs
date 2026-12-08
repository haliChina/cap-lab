// Probe a Cap endpoint end to end, printing RAW responses.
// Only use it against an instance you own or are authorised to test.
//
//   node probe-remote.mjs <baseUrl> <apiPrefix> [siteKey]
//     baseUrl    e.g. http://127.0.0.1:3010
//     apiPrefix  e.g. /  (Cap standalone)   or  /api/cap/  (reverse-proxied)
//     siteKey    appended after the prefix: <base><prefix><siteKey>/challenge
//
// Format 1 challenges are solved and redeemed. Format 2 responses are
// reported as-is (use oneclick.mjs for the full format 2 chain).
import { format1Challenges, solveList, trimBase } from "./cap-lib.mjs";

const BASE = process.argv[2];
if (!BASE) { console.error("usage: node probe-remote.mjs <baseUrl> <apiPrefix> [siteKey]"); process.exit(1); }
let API = process.argv[3] || "/";
if (!API.startsWith("/")) API = `/${API}`;
if (!API.endsWith("/")) API += "/";
const siteKey = process.argv[4];
const root = `${trimBase(BASE)}${API}${siteKey ? `${siteKey}/` : ""}`;

console.log(`POST ${root}challenge`);
const cr = await fetch(`${root}challenge`, {
  method: "POST",
  signal: AbortSignal.timeout(30_000),
});
const ctext = await cr.text();
console.log(`  -> ${cr.status} ${cr.headers.get("content-type")}`);
console.log(`  body: ${ctext.slice(0, 200)}`);

let ch;
try { ch = JSON.parse(ctext); } catch { console.log("  !! not JSON"); process.exit(1); }
if (!ch.token) { console.log("  !! no token in response"); process.exit(1); }

const isFormat2 = ch.format === 2 || Array.isArray(ch.challenges);
if (isFormat2) {
  console.log(`  format=2 protos=${(ch.challenges || []).map((c) => c.protocol).join("+")}`);
  console.log("  format 2: not redeemed here; use oneclick.mjs for the full chain");
  process.exit(0);
}
if (!ch.challenge || typeof ch.challenge !== "object") {
  console.log("  !! format 1 response without challenge parameters");
  process.exit(1);
}

const list = format1Challenges(ch.token, ch.challenge);
console.log(`  format=1 c=${ch.challenge.c} d=${ch.challenge.d} | salt[0]=${list[0].salt.slice(0, 16)}… target[0]=${list[0].target}`);

const t0 = Date.now();
const parts = await solveList(
  list.map((x) => ({ protocol: "sha256-pow", payload: x })),
  180000,
);
if (parts.some((p) => p?.timeout)) { console.log("  !! solve timed out"); process.exit(1); }
console.log(`  solved ${parts.length}/${list.length} in ${Date.now() - t0}ms`);

const rr = await fetch(`${root}redeem`, {
  method: "POST",
  headers: { "content-type": "application/json" },
  body: JSON.stringify({ token: ch.token, solutions: parts.map((p) => p.nonce) }),
  signal: AbortSignal.timeout(30_000),
});
const rtext = await rr.text();
console.log(`\nPOST ${root}redeem`);
console.log(`  -> ${rr.status} ${rr.headers.get("content-type")}`);
console.log(`  body: ${rtext.slice(0, 300)}`);
process.exit(rr.status === 200 ? 0 : 1);
