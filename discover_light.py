#!/usr/bin/env python3
"""
discover_light.py - find the Tadiran/Electra "display light" command field.

Why this exists
---------------
MyTadiran is a rebrand of the Electra Smart cloud platform (app.ecpiot.co.il).
The AC's full operational state is carried in an "OPER" JSON object. The
open-source client (pyElectra, used by Home Assistant) models the climate keys
- AC_MODE, SPT (temperature), FANSPD, VSWING, HSWING, TURBO, SHABAT, ... -
but NOT the indoor-unit display-light toggle. So the field that the app's
"light" button flips is unknown.

Good news: the cloud returns the ENTIRE OPER object verbatim. So we don't need
mitmproxy. We just authenticate the same way the app does, dump OPER, you toggle
the light in the MyTadiran app, dump again, and DIFF. The key that changed is the
light field. Then `set` it back from here to confirm we can drive it.

Usage
-----
  python discover_light.py auth --phone 0501234567    # step 1: sends an SMS OTP
  python discover_light.py auth --otp 123456          # step 2: stores a token
  python discover_light.py devices                    # list your AC unit(s) and their ids
  python discover_light.py dump  -o before.json        # snapshot current state
  #   --> now tap the Light button in the MyTadiran app <--
  python discover_light.py dump  -o after.json         # snapshot again
  python discover_light.py diff before.json after.json # what changed == the light field
  python discover_light.py set FIELD VALUE             # e.g.  set <FIELD> ON   (confirm we can drive it)

Add  --id <DEVICE_ID>  to dump/set if you have more than one unit.

Dependency:  requests        (pip install requests)
Credentials are stored locally in electra_creds.json next to this script.
This talks only to your own Electra/Tadiran account - nothing is sent anywhere else.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time
from random import randint

try:
    import requests
except ImportError:
    sys.exit("Missing dependency. Run:  pip install requests")

BASE_URL = "https://app.ecpiot.co.il/mobile/mobilecommand"
HEADERS = {"user-agent": "Electra Client"}
CREDS_FILE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "electra_creds.json")

# Known OPER keys from pyElectra / captured telemetry. Anything OUTSIDE this set
# that toggles with the light button is your field.
KNOWN_OPER_KEYS = {
    "AC_MODE", "TURN_ON_OFF", "SPT", "FANSPD", "VSWING", "HSWING",
    "TURBO", "SHABAT", "SLEEP", "IFEEL", "CLEAR_FILT", "TIMER", "AC_STSRC",
}


# --------------------------------------------------------------------------- #
# Low-level API                                                               #
# --------------------------------------------------------------------------- #
def _post(payload: dict) -> dict:
    resp = requests.post(BASE_URL, json=payload, headers=HEADERS, timeout=30)
    resp.raise_for_status()
    data = resp.json()
    return data


def _check(resp: dict, what: str) -> dict:
    if resp.get("status") != 0:
        sys.exit(f"{what} failed: {json.dumps(resp, ensure_ascii=False)}")
    return resp


def generate_imei() -> str:
    return f"2b950000{randint(10**7, 10**8 - 1)}"


def send_otp(imei: str, phone: str) -> None:
    _check(_post({"pvdid": 1, "id": 99, "cmd": "SEND_OTP",
                  "data": {"imei": imei, "phone": phone}}), "SEND_OTP")


def check_otp(imei: str, phone: str, code: str) -> str:
    resp = _check(_post({"pvdid": 1, "id": 99, "cmd": "CHECK_OTP",
                         "data": {"imei": imei, "phone": phone, "code": code,
                                  "os": "android", "osver": "M4B30Z"}}), "CHECK_OTP")
    token = resp["data"].get("token")
    if not token:
        sys.exit(f"No token in CHECK_OTP response: {json.dumps(resp, ensure_ascii=False)}")
    return token


SID_CACHE_TTL = 13 * 60  # seconds; real sid lives ~15 min, refresh a little early


def get_sid(creds: dict) -> str:
    # Reuse a cached sid (persisted in electra_creds.json) to avoid re-validating
    # the token on every command, which can trip Electra's "intruder lockout".
    now = int(time.time())
    if creds.get("sid") and (now - creds.get("sid_ts", 0)) < SID_CACHE_TTL:
        return creds["sid"]
    resp = _check(_post({"pvdid": 1, "id": 99, "cmd": "VALIDATE_TOKEN",
                         "data": {"imei": creds["imei"], "token": creds["token"],
                                  "os": "android", "osver": "M4B30Z"}}), "VALIDATE_TOKEN")
    sid = resp["data"].get("sid")
    if not sid:
        sys.exit("Failed to get sid (token may be invalid - re-run `auth --phone`). "
                 f"Response: {json.dumps(resp, ensure_ascii=False)}")
    creds["sid"] = sid
    creds["sid_ts"] = now
    save_creds(creds)
    return sid


def get_devices(sid: str) -> list[dict]:
    resp = _check(_post({"pvdid": 1, "id": 99, "cmd": "GET_DEVICES", "sid": sid}), "GET_DEVICES")
    return [d for d in resp["data"]["devices"] if d.get("deviceTypeName") == "A/C"]


def get_telemetry(sid: str, device_id) -> dict:
    resp = _check(_post({"pvdid": 1, "id": 99, "cmd": "GET_LAST_TELEMETRY", "sid": sid,
                         "data": {"id": device_id, "commandName": "OPER,DIAG_L2"}}),
                  "GET_LAST_TELEMETRY")
    return resp["data"]


def send_command(sid: str, device_id, oper: dict) -> dict:
    command_json = json.dumps({"OPER": oper})
    return _check(_post({"pvdid": 1, "id": 99, "cmd": "SEND_COMMAND", "sid": sid,
                         "data": {"id": device_id, "commandJson": command_json}}), "SEND_COMMAND")


# --------------------------------------------------------------------------- #
# Helpers                                                                      #
# --------------------------------------------------------------------------- #
def load_creds() -> dict:
    if not os.path.exists(CREDS_FILE):
        sys.exit("No credentials yet. Run:  python discover_light.py auth --phone <number>")
    with open(CREDS_FILE, encoding="utf-8") as fh:
        return json.load(fh)


def save_creds(creds: dict) -> None:
    with open(CREDS_FILE, "w", encoding="utf-8") as fh:
        json.dump(creds, fh, indent=2)
    print(f"Saved credentials to {CREDS_FILE}")


def parse_oper(telemetry: dict) -> dict:
    """OPER is a JSON string nested inside data.commandJson.OPER -> {"OPER": {...}}."""
    cj = telemetry.get("commandJson") or {}
    raw = cj.get("OPER")
    if not raw:
        return {}
    return json.loads(raw).get("OPER", {})


def pick_device(sid: str, want_id) -> dict:
    devices = get_devices(sid)
    if not devices:
        sys.exit("No A/C devices found on this account.")
    if want_id is not None:
        for d in devices:
            if str(d["id"]) == str(want_id):
                return d
        sys.exit(f"Device id {want_id} not found. Run `devices` to list ids.")
    if len(devices) > 1:
        print("Multiple units found - pass --id <id>:")
        for d in devices:
            print(f"  id={d['id']}  name={d.get('name')}")
        sys.exit(0)
    return devices[0]


def deep_diff(a, b, path=""):
    """Yield (path, old, new) for every leaf that differs between two dicts."""
    if isinstance(a, dict) and isinstance(b, dict):
        for k in sorted(set(a) | set(b)):
            yield from deep_diff(a.get(k, "<missing>"), b.get(k, "<missing>"),
                                 f"{path}.{k}" if path else k)
    elif a != b:
        yield path, a, b


# --------------------------------------------------------------------------- #
# Commands                                                                     #
# --------------------------------------------------------------------------- #
def cmd_auth(args) -> None:
    # Two steps, friendly to non-interactive shells:
    #   step 1:  auth --phone <number>   -> sends the SMS OTP, remembers imei+phone
    #   step 2:  auth --otp <code>       -> exchanges the code for a stored token
    if args.otp:
        creds = load_creds()  # written by step 1 (holds imei + phone)
        imei = creds.get("imei")
        phone = args.phone or creds.get("phone")
        if not imei or not phone:
            sys.exit("Run step 1 first:  python discover_light.py auth --phone <number>")
        token = check_otp(imei, phone, args.otp.strip())
        creds.update({"imei": imei, "phone": phone, "token": token})
        save_creds(creds)
        print("Auth OK. Token stored - you won't need the OTP again unless it expires.")
        return

    phone = args.phone
    if not phone:
        try:
            phone = input("Phone number registered in MyTadiran (e.g. 0501234567): ").strip()
        except EOFError:
            phone = None
    if not phone:
        sys.exit("Pass your phone number:  python discover_light.py auth --phone 0501234567")
    imei = generate_imei()
    print("Requesting SMS one-time password...")
    send_otp(imei, phone)
    save_creds({"imei": imei, "phone": phone, "token": None})
    print(f"OTP sent to {phone}. Check your SMS, then run:")
    print("  python discover_light.py auth --otp <CODE_FROM_SMS>")


def cmd_devices(_args) -> None:
    sid = get_sid(load_creds())
    for d in get_devices(sid):
        print(f"id={d['id']}  name={d.get('name')}  status={d.get('status')}")


def cmd_dump(args) -> None:
    creds = load_creds()
    sid = get_sid(creds)
    device = pick_device(sid, args.id)
    telemetry = get_telemetry(sid, device["id"])
    oper = parse_oper(telemetry)

    print(f"\nDevice: id={device['id']}  name={device.get('name')}")
    print("OPER keys:")
    for k in sorted(oper):
        tag = "" if k in KNOWN_OPER_KEYS else "   <-- UNKNOWN (light candidate?)"
        print(f"  {k:<14} = {oper[k]!r}{tag}")

    snapshot = {"deviceId": device["id"], "name": device.get("name"), "OPER": oper}
    if args.out:
        with open(args.out, "w", encoding="utf-8") as fh:
            json.dump(snapshot, fh, indent=2, ensure_ascii=False)
        print(f"\nSnapshot written to {args.out}")
    else:
        print("\n(tip: add  -o before.json  to save this for diffing)")


def cmd_diff(args) -> None:
    with open(args.a, encoding="utf-8") as fh:
        a = json.load(fh)
    with open(args.b, encoding="utf-8") as fh:
        b = json.load(fh)
    changes = list(deep_diff(a.get("OPER", {}), b.get("OPER", {})))
    if not changes:
        print("No OPER fields changed between the two snapshots.")
        print("If you DID toggle the light in between, the light is likely NOT")
        print("cloud-controllable on this unit (IR-remote only) - see the README.")
        return
    print("Changed OPER fields:")
    for path, old, new in changes:
        tag = "" if path.split(".")[0] in KNOWN_OPER_KEYS else "   <== THE LIGHT FIELD (most likely)"
        print(f"  {path}: {old!r} -> {new!r}{tag}")


def cmd_set(args) -> None:
    creds = load_creds()
    sid = get_sid(creds)
    device = pick_device(sid, args.id)
    oper = parse_oper(get_telemetry(sid, device["id"]))
    if not oper:
        sys.exit("Could not read current OPER state.")
    oper[args.field] = args.value
    if "AC_STSRC" in oper:
        oper["AC_STSRC"] = "WI-FI"   # mirror what the app/pyElectra do
    print(f"Setting OPER[{args.field!r}] = {args.value!r} on device {device['id']} ...")
    send_command(sid, device["id"], oper)
    print("Command sent. Check the AC unit.")


def main() -> None:
    parser = argparse.ArgumentParser(description="Discover the Electra/Tadiran display-light command field.")
    sub = parser.add_subparsers(dest="cmd", required=True)

    p_auth = sub.add_parser("auth", help="step 1: --phone <num> sends OTP; step 2: --otp <code> stores token")
    p_auth.add_argument("--phone", help="phone number registered in MyTadiran")
    p_auth.add_argument("--otp", help="the SMS code (run with --phone first to receive it)")
    p_auth.set_defaults(func=cmd_auth)

    sub.add_parser("devices", help="list A/C units").set_defaults(func=cmd_devices)

    p_dump = sub.add_parser("dump", help="print/save current OPER state")
    p_dump.add_argument("--id", help="device id (if more than one unit)")
    p_dump.add_argument("-o", "--out", help="write snapshot to this JSON file")
    p_dump.set_defaults(func=cmd_dump)

    p_diff = sub.add_parser("diff", help="diff two snapshots to find the changed field")
    p_diff.add_argument("a")
    p_diff.add_argument("b")
    p_diff.set_defaults(func=cmd_diff)

    p_set = sub.add_parser("set", help="set an OPER field (e.g. the light) and send it")
    p_set.add_argument("field")
    p_set.add_argument("value")
    p_set.add_argument("--id", help="device id (if more than one unit)")
    p_set.set_defaults(func=cmd_set)

    args = parser.parse_args()
    args.func(args)


if __name__ == "__main__":
    main()
