// Mint N tokens against an existing key via cap-lib (PoW only) and report
// per-token solve time and hash rate.
//
//   node bench.mjs <baseUrl> <siteKey> [secretKey] [rounds]
import { getToken } from "./cap-lib.mjs";

const [base, key, secret, n = "3"] = process.argv.slice(2);
const rounds = Number(n);
if (!base || !key || !Number.isSafeInteger(rounds) || rounds < 1) {
  console.error("usage: node bench.mjs <baseUrl> <siteKey> [secretKey] [rounds]");
  process.exit(1);
}
for (let i = 1; i <= rounds; i++) {
  const r = await getToken(base, key, { secretKey: secret });
  const h = (r.work?.hashes || []).filter((x) => x !== null && x !== undefined);
  const total = h.reduce((a, b) => a + b, 0);
  const slowest = Math.max(0, ...(r.work?.ms || []).filter((x) => x !== null && x !== undefined));
  const hps = total && slowest ? Math.round(total / slowest * 1000) : 0;
  console.log(
    `#${i} ok=${r.ok} solve=${r.solveMs ?? "-"}ms total=${r.ms ?? "-"}ms hashes=[${h.join(",")}] ` +
      `agg=${hps}/s/slowest-thread sv=${JSON.stringify(r.siteverify ?? null)}`,
  );
  if (!r.ok) console.log("   ", JSON.stringify(r.data || r.stage).slice(0, 200));
}
