#!/usr/bin/env python3
"""
tadiran_mobile.py - CONTROL the Tadiran AC via the consumer mobile-app API.

This is the working control path (no emulator/Google/mitmproxy needed):
  base    : https://api.tadiran-iot.co.il/tadiran-mobile-app/api/v1
  auth    : headers authorization=<AccessToken>, idtoken=<IdToken>,
            OrganizationID=tenant-<tenant>, Manufacturer=<manufacturer_name>
  list    : GET  /devices/
  command : POST /devices/<device_id>/shadow/update/  body {"commands":[{"name":..,"value":..}]}

Usage:
  python tadiran_mobile.py list                 # list devices + live configurations
  python tadiran_mobile.py get                  # show first device's configurations
  python tadiran_mobile.py light on|off         # set the display light
  python tadiran_mobile.py cmd NAME VALUE       # generic: e.g. cmd POWER true / cmd TEMP_SET 23
"""
import json, os, sys, urllib.request, urllib.error

REGION = "eu-west-1"
CLIENT_ID = "312eed498hlvku8pdup0lvfpir"
COG = f"https://cognito-idp.{REGION}.amazonaws.com/"
ROOT = "https://api.tadiran-iot.co.il"
API = f"{ROOT}/tadiran-mobile-app/api/v1"   # device list lives here
API_DEV = f"{ROOT}/mobile-app/api/v1"       # per-device shadow/command lives here

# YOUR tenant, from the app / your account. Export it before running:
#   export TADIRAN_ORG="tenant-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"   (keep the "tenant-" prefix)
ORG = os.environ.get("TADIRAN_ORG", "").strip()
if not ORG:
    sys.exit("Set TADIRAN_ORG (e.g. tenant-xxxxxxxx-...). See README 'Finding your own IDs'.")
HERE = os.path.dirname(os.path.abspath(__file__))


def _http(url, method="GET", body=None, headers=None):
    data = json.dumps(body).encode() if body is not None else None
    h = dict(headers or {})
    if data is not None:
        h.setdefault("content-type", "application/json")
    r = urllib.request.Request(url, data=data, headers=h, method=method)
    try:
        resp = urllib.request.urlopen(r, timeout=30)
        return resp.status, resp.read().decode()
    except urllib.error.HTTPError as e:
        return e.code, e.read().decode()
    except Exception as e:
        return -1, f"{type(e).__name__}: {e}"


def tokens():
    rt = open(os.path.join(HERE, "refresh_token.txt")).read().strip()
    s, b = _http(COG, "POST",
                 {"AuthFlow": "REFRESH_TOKEN_AUTH", "ClientId": CLIENT_ID,
                  "AuthParameters": {"REFRESH_TOKEN": rt}},
                 {"content-type": "application/x-amz-json-1.1",
                  "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth"})
    if s != 200:
        sys.exit(f"token refresh failed [{s}]: {b[:300]}")
    a = json.loads(b)["AuthenticationResult"]
    return a["AccessToken"], a["IdToken"]


def headers(manufacturer=None):
    acc, idt = tokens()
    h = {"authorization": acc, "idtoken": idt, "OrganizationID": ORG}
    if manufacturer:
        h["Manufacturer"] = manufacturer
        h["manufacturer"] = manufacturer
    return h


def list_devices():
    s, b = _http(f"{API}/devices/", "GET", None, headers())
    if s != 200:
        sys.exit(f"list failed [{s}]: {b[:300]}")
    return json.loads(b)


def show(label="state"):
    devs = list_devices()
    for d in devs:
        print(f"[{label}] {d['device_id']}  ({d.get('description')})")
        print("        configurations:", json.dumps(d.get("configurations"), ensure_ascii=False))
    return devs


def command(name, value):
    """Set one shadow field. name = lowercase config key (light, power, temp_set,
    mode, wind_speed, swing_ud, swing_lr, turbo, mute). PUT a direct list body."""
    return command_multi([(name, value)])


def command_multi(pairs):
    """PUT several shadow fields atomically. pairs = [(name, value), ...].
    Lowercase config keys (== ModelOperationKeyEnum values in the app)."""
    devs = list_devices()
    d = devs[0]
    did, manuf = d["device_id"], d.get("manufacturer_name")
    body = [{"name": n, "value": v} for (n, v) in pairs]
    url = f"{API_DEV}/devices/{did}/shadow/update/"
    s, b = _http(url, "PUT", body, headers(manuf))
    ok = "OK" if s == 200 else "FAIL"
    print(f"[{ok} {s}] PUT {url}  body={json.dumps(body)}")
    if s != 200:
        print("   ->", b[:300])
    return s, b


def main():
    if len(sys.argv) < 2:
        print(__doc__); return
    cmd = sys.argv[1]
    if cmd == "list":
        print(json.dumps(list_devices(), ensure_ascii=False, indent=2))
    elif cmd == "get":
        show()
    elif cmd == "light":
        command("light", sys.argv[2].lower() in ("on", "true", "1"))
    elif cmd == "turbo":
        # App enforces turbo XOR mute: enabling turbo forces mute off (TUYA).
        on = sys.argv[2].lower() in ("on", "true", "1")
        command_multi([("turbo", on), ("mute", False)])
    elif cmd == "quiet":
        # "Quiet" in the UI == the `mute` shadow key. Enabling it forces turbo off.
        on = sys.argv[2].lower() in ("on", "true", "1")
        command_multi([("mute", on), ("turbo", False)])
    elif cmd == "cmd":
        v = sys.argv[3]
        val = True if v.lower() == "true" else False if v.lower() == "false" else (
            int(v) if v.lstrip("-").isdigit() else v)
        command(sys.argv[2], val)
    else:
        print(__doc__)


if __name__ == "__main__":
    main()
