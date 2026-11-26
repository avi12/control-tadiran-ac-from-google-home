# Control a Tadiran AC from Google Home

Add **voice control of your Tadiran / Electra air-conditioner's display light** (plus
Turbo, Quiet, and swing) to Google Home / Gemini — features the official Tadiran
integration doesn't expose.

> "Hey Google, turn on the light on the AC"
> "Hey Google, turn on turbo on the AC"

It runs as a free **Cloudflare Worker** that presents a Google
[Cloud-to-cloud](https://developers.home.google.com/cloud-to-cloud) smart-home device and
talks **directly to the MyTadiran consumer cloud** — no Home Assistant, no local hub, no
always-on machine at home.

---

## How it works

```
"Hey Google, turn on the light on the AC"
   → Gemini / Google Home cloud
   → POST {SYNC | QUERY | EXECUTE | DISCONNECT}  →  Cloudflare Worker (this repo)
                                                    ├ /authorize + /token  (single-user OAuth2 — the Worker IS the auth server)
                                                    └ Tadiran client: Cognito refresh → read/PUT device shadow
   → api.tadiran-iot.co.il → your AC unit
```

- **One Google device** ("Custom AC", type `SWITCH`) exposing independent **Toggles**:
  `Light`, `Turbo`, `Quiet`, `Swing`, `Horizontal Swing`.
- It deliberately has **no `OnOff` trait**, so "turn off the AC" / "turn off everything"
  can never sweep it up and leave your real AC in a weird state. Power/temperature/fan
  stay with Tadiran's own official integration; this only adds what that one lacks.
- **No re-linking.** The Worker issues a fixed, non-expiring OAuth refresh token, so the
  Google link survives indefinitely in test mode (no certification needed for personal use).

The control recipe (reverse-engineered — see [research](#the-research)):

| | |
|---|---|
| **Auth** | AWS Cognito `REFRESH_TOKEN_AUTH` → `AccessToken` + `IdToken` |
| **Headers** | `authorization`, `idtoken`, `OrganizationID: tenant-<your-tenant>`, `Manufacturer: TUYA` (writes) |
| **Read state** | `GET https://api.tadiran-iot.co.il/tadiran-mobile-app/api/v1/devices/` → `configurations.{light,turbo,mute,swing_ud,swing_lr,...}` |
| **Write** | `PUT .../mobile-app/api/v1/devices/<id>/shadow/update/` body `[{"name":"light","value":true}]` |

---

## Setup

### 0. Prerequisites
- Node + Bun, and a free [Cloudflare](https://cloudflare.com) account.
- The Google account you use in the Google Home app.
- A MyTadiran account (your AC already added to the app).

### 1. Get your credentials

Mint a Cognito **refresh token** for your account via the app's passwordless phone flow:

```bash
python reverse/tadiran_phone_login.py start +9725XXXXXXXX   # your phone in E.164 → SMS code
python reverse/tadiran_phone_login.py code 123456           # the code you received
# → writes reverse/refresh_token.txt (git-ignored)
```

### 2. Find your own IDs

Your **tenant (`OrganizationID`)** and **device id** are account-specific:

```bash
export TADIRAN_ORG="tenant-xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"   # temporary — see below
python reverse/tadiran_mobile.py list
```

You can read your tenant from the `IdToken` claims (decode the JWT), or from a captured
app request. `list` prints each device's `device_id` and live `configurations`. Confirm
control works end-to-end:

```bash
python reverse/tadiran_mobile.py light off
python reverse/tadiran_mobile.py light on
```

### 3. Deploy the Worker

```bash
bun install
bunx wrangler login
bunx wrangler kv namespace create AC_KV     # paste the printed id into wrangler.toml

# in wrangler.toml, set TADIRAN_ORG (and optionally TADIRAN_DEVICE_ID)

# secrets (not committed):
printf '%s' "$(cat reverse/refresh_token.txt)" | bunx wrangler secret put TADIRAN_REFRESH
bunx wrangler secret put OAUTH_CLIENT_SECRET   # invent a long random string — save it for step 4
bunx wrangler secret put AUTH_TOKEN            # invent another long random string

bunx wrangler deploy                           # → https://tadiran-ac-light.<you>.workers.dev
```

Verify it reaches your AC (read-only):

```bash
curl https://tadiran-ac-light.<you>.workers.dev/health
# {"ok":true,"tadiran":"connected","device":"...","online":true,"light":false,...}
```

### 4. Register the Google smart-home integration

At [console.home.google.com](https://console.home.google.com), signed in with your Google
Home account → **Create project** → add a **Cloud-to-cloud** integration:

- **Account linking (OAuth):** Client ID `tadiran-ac-google` (matches `OAUTH_CLIENT_ID` in
  `wrangler.toml`); Client secret = the `OAUTH_CLIENT_SECRET` you set; Authorization URL
  `…/authorize`; Token URL `…/token`; grant type Authorization code; scopes blank.
- **Cloud fulfillment URL:** `…/fulfillment`
- **Branding:** upload a 144×144 opaque PNG (one is in [`assets/`](assets/)).
- Open the **Test** tab. "Save" saves a draft — that's all you need for personal use.

### 5. Link & talk

Google Home app → **+ Add** → **Works with Google Home** → pick **`[test] …`** → it runs
the OAuth (auto-approves) and fires the first SYNC. If it doesn't appear, say
"Hey Google, sync my devices." Watch it live with `bunx wrangler tail`.

Full deploy/linking gotchas (Cloudflare subdomain registration, CloudFront/WAF, ADB
linking): [`docs/deployment-and-linking.md`](docs/deployment-and-linking.md).

---

## The research

This project started with **no documented light API**. The write-up of how the MyTadiran
app was reverse-engineered — architecture (Cognito → AppSync → AWS IoT device shadow →
Tuya/GREE), extracted platform constants, and the observed shadow fields — is in
[`reverse/FINDINGS.md`](reverse/FINDINGS.md).

Two API surfaces were explored:

- **`discover_light.py`** (repo root) — a self-contained client for the **Electra Smart**
  cloud (`app.ecpiot.co.il`) that snapshots the `OPER` object, diffs it around a light
  toggle to *discover* the light field, and can drive it. Useful if your unit is on the
  Electra platform.
- **`reverse/tadiran_mobile.py`** — the client for the **MyTadiran** consumer cloud
  (`api.tadiran-iot.co.il`), which is what this Worker ultimately uses.

The decompiled app APK it was all derived from is kept at
[`reverse/mytadiran-1.7.5.apk`](reverse/mytadiran-1.7.5.apk) (MyTadiran v1.7.5, originally
from APKPure) for reproducibility.

---

## Project layout

| Path | What |
|---|---|
| `src/index.js` | The Cloudflare Worker: OAuth + Google fulfillment + Tadiran client + `/health` |
| `wrangler.toml` | Worker config (fill in your `TADIRAN_ORG` and KV id) |
| `.dev.vars.example` | Template for local secrets (`wrangler dev`) |
| `test/smoke.mjs` | Offline tests of OAuth + fulfillment (`bun run test`) |
| `test/live.mjs` | Read-only live check against the real cloud (`bun run live`) |
| `discover_light.py` | Electra-platform light-field discovery tool |
| `reverse/` | Reverse-engineering findings, the MyTadiran client, and the APK |
| `docs/` | Deployment & linking research notes |

---

## Disclaimer

Educational / personal-use reverse-engineering. Tadiran, Electra, MyTadiran, Google Home,
and Tuya are trademarks of their respective owners; this project is not affiliated with or
endorsed by any of them. `reverse/mytadiran-1.7.5.apk` is the vendor's unmodified app,
included only for research reproducibility — all rights to it belong to Tadiran. Use
against your own account and hardware, at your own risk.

MIT licensed — see [LICENSE](LICENSE).
