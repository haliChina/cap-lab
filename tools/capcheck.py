import json, sys, time

if len(sys.argv) < 2:
    print("usage: capcheck.py <challenge.json>", file=sys.stderr)
    sys.exit(1)
with open(sys.argv[1], encoding="utf-8") as f:
    d = json.load(f)
if not isinstance(d, dict):
    print("response is not a JSON object", file=sys.stderr)
    sys.exit(1)

fmt = d.get("format", 2 if isinstance(d.get("challenges"), list) else 1)
ch = d.get("challenge") if isinstance(d.get("challenge"), dict) else {}
protos = [c.get("protocol") for c in d.get("challenges", []) if isinstance(c, dict)]
has_instr = "instrumentation" in protos or bool(d.get("instrumentation"))

print()
print("协议代次      : format {}  ({})".format(
    fmt,
    "旧版 sha256-pow，无浏览器环境检测" if fmt == 1 else "新版 format 2",
))
if fmt == 1:
    bits = (ch.get("d") or 0) * 4
    expect = (ch.get("c") or 0) * (2 ** bits)
    print("工作量        : {} 个挑战 × {} nibble ≈ {:,.0f} 次 SHA-256 / token".format(
        ch.get("c"), ch.get("d"), expect))
else:
    print("协议          : {}".format(protos))
    print("浏览器环境检测: {}".format(
        "已启用（挑战里有 instrumentation 条目）" if has_instr else "未启用"))

expires = d.get("expires")
if isinstance(expires, (int, float)) and expires > 0:
    # servers have shipped both epoch-ms and epoch-s; normalise by magnitude
    expires_ms = expires if expires > 1e12 else expires * 1000
    ttl = round((expires_ms - time.time() * 1000) / 60000)
    print("挑战剩余有效期: {} 分钟".format(ttl))
print()
print("本脚本只取了一次 challenge，没有提交解、没有 redeem。")
