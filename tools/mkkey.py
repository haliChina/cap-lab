#!/usr/bin/env python3
"""Create a Cap site key. Usage: mkkey.py '<json config>'  -> prints "siteKey secretKey".

Reads CAP_BASE (default http://127.0.0.1:3010) and ADMIN_KEY (required).
"""
import base64, json, os, sys, urllib.error, urllib.request

BASE = os.environ.get("CAP_BASE", "http://127.0.0.1:3010").rstrip("/")
ADMIN = os.environ.get("ADMIN_KEY")
if not ADMIN:
    print("set ADMIN_KEY to your instance admin key", file=sys.stderr)
    sys.exit(1)


def post(path, body, tok=None, method="POST"):
    headers = {"content-type": "application/json"}
    if tok:
        headers["authorization"] = tok
    req = urllib.request.Request(BASE + path, data=json.dumps(body).encode(), headers=headers, method=method)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        print(f"{method} {path} -> HTTP {e.code}: {e.read().decode(errors='replace')[:200]}", file=sys.stderr)
        sys.exit(1)
    except urllib.error.URLError as e:
        print(f"{method} {path} failed: {e.reason}", file=sys.stderr)
        sys.exit(1)


d = post("/auth/login", {"admin_key": ADMIN})
if not d.get("success") or not d.get("session_token"):
    print(f"admin login failed: {json.dumps(d)[:200]}", file=sys.stderr)
    sys.exit(1)
tok = "Bearer " + base64.b64encode(
    json.dumps({"token": d["session_token"], "hash": d["hashed_token"]}).encode()
).decode()

try:
    cfg = json.loads(sys.argv[1]) if len(sys.argv) > 1 else {}
except json.JSONDecodeError as e:
    print(f"config is not valid JSON: {e}", file=sys.stderr)
    sys.exit(1)
k = post("/server/keys", cfg, tok)
if not k.get("siteKey"):
    print(f"key creation failed: {json.dumps(k)[:200]}", file=sys.stderr)
    sys.exit(1)
# Some fields are only honoured on the config route; PUT the whole config
# (minus name) so nothing is silently dropped.
patch = {key: v for key, v in cfg.items() if key != "name"}
if patch:
    post(f"/server/keys/{k['siteKey']}/config", patch, tok, method="PUT")
print(k["siteKey"], k["secretKey"])
