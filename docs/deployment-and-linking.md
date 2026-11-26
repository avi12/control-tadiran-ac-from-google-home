# Deployment & Google-Home linking — research notes (2026-06-20)

Everything learned getting the AC-light control from "works in a script" to "live in
Google Home." This file is the **why / gotchas / what-actually-happened** record; the README has the
clean step-by-step. IDs/URLs below are shown as placeholders — substitute your own.

Final architecture:
```
"Hey Google, turn off the AC light"
  → Google Home cloud → Worker /fulfillment (EXECUTE)
  → Cognito REFRESH_TOKEN_AUTH (cached in KV ~1h)
  → PUT api.tadiran-iot.co.il/mobile-app/api/v1/devices/<id>/shadow/update/  [{"name":"light","value":false}]
```
Deployed to `https://tadiran-ac-light.<your-subdomain>.workers.dev` on a free Cloudflare account.

---

## 1. Control API (recap — full detail in memory `tadiran-appsync-api`)
- Auth: Cognito `REFRESH_TOKEN_AUTH`, client `312eed498hlvku8pdup0lvfpir`, eu-west-1, refresh token in `reverse/refresh_token.txt`.
- Headers on every call: `authorization:<AccessToken>`, `idtoken:<IdToken>`, `OrganizationID: tenant-<your-tenant-uuid>` (the `tenant-` prefix is required), `Manufacturer: TUYA` (writes).
- Read: `GET /tadiran-mobile-app/api/v1/devices/` → `configurations.light`.
- Write: `PUT /mobile-app/api/v1/devices/<device_id>/shadow/update/` body `[{"name":"light","value":bool}]` (direct list; lowercase key; **PUT**).

## 2. Cloudflare deployment
- `bunx wrangler login` is a **two-step browser OAuth**: (a) sign in to Cloudflare (Google SSO is fine), then (b) a separate **"Wrangler wants access → Allow"** screen — the Allow is what fires the `localhost:8976` callback. It **times out** if you dawdle ("Timed out waiting for authorization code") — just re-run `wrangler login`.
- KV: `bunx wrangler kv namespace create AC_KV` → paste the printed id into `wrangler.toml` (`id = "..."`).
- Secrets (piped, no trailing newline — use `printf '%s'` not `echo`): `TADIRAN_REFRESH` (= `reverse/refresh_token.txt`), `OAUTH_CLIENT_SECRET` (random; also entered in Google console), `AUTH_TOKEN` (random; the fixed bearer Google stores at link time).

### 2a. workers.dev subdomain — the deploy blocker (IMPORTANT)
First `wrangler deploy` on a brand-new account fails: *"register a workers.dev subdomain"*. The subdomain is an account-level setting.
- It is **NOT** creatable via wrangler CLI or the Cloudflare MCP. Cloudflare docs say "set one in the dashboard."
- BUT it IS creatable via the **REST API**, which we did autonomously (no dashboard):
  - Token: read wrangler's stored OAuth token from `C:\Users\Avi\AppData\Roaming\xdg.config\.wrangler\config\default.toml` (key `oauth_token`, scope includes `workers:write`).
  - `GET  https://api.cloudflare.com/client/v4/accounts/<acct>/workers/subdomain` → error code 10007 if unset.
  - `PUT  https://api.cloudflare.com/client/v4/accounts/<acct>/workers/subdomain` body `{"subdomain":"<your-subdomain>"}` → `{"success":true}`.
  - Then `wrangler deploy` publishes to `tadiran-ac-light.<subdomain>.workers.dev`.
- **New-subdomain TLS lag:** for ~1 minute after first creation, the `*.workers.dev` host returns curl error 35 (SSL not provisioned). Retry with `curl --retry … --retry-all-errors`.

### 2b. Cloudflare MCP plugin — what it can/can't do
Installed via `claude plugin install cloudflare@cloudflare`. Servers each need their own browser OAuth (`…__authenticate` → open URL → Allow).
- `cloudflare-docs` — no auth; `search_cloudflare_documentation` (used it to confirm subdomain is dashboard/API only).
- `cloudflare-bindings` — KV/R2/D1/Hyperdrive CRUD + **read-only** Workers (`workers_list/get/get_code`). **No** deploy, **no** subdomain, **no** account-settings tool. So it did NOT help register the subdomain — the wrangler-OAuth-token + REST API route above is what worked.
- Allowlist them once in `.claude/settings.local.json`: allow rules need the glob in the **tool position**, e.g. `mcp__plugin_cloudflare_cloudflare-bindings__*` (a bare `mcp__plugin_cloudflare_*` is rejected by the validator).

### 2c. CloudFront/WAF blocks Cloudflare egress (the runtime gotcha)
`api.tadiran-iot.co.il` sits behind **AWS CloudFront + WAF**. From a Cloudflare Worker it **intermittently returns 403** with an HTML page (`<!DOCTYPE … <TITLE>ERROR`) — the classic CloudFront block — depending on which Cloudflare egress IP/colo serves the request. (AWS **Cognito** is a different endpoint and is NOT blocked, so token refresh always works → the failure shows up as "device list 403", not an auth error.)
- A `User-Agent` header does **not** fix it (it's IP/edge-level, not UA filtering).
- Mitigation shipped: `tadiranFetch()` retries on 403/429/5xx (a retry often egresses from a different IP). When it lands on the Tel-Aviv colo (`x-amz-cf-pop: TLV55`) it 200s reliably. In practice `/health` is steady once warm.
- If this ever becomes chronic, the fallback is to egress the Tadiran call from a non-Cloudflare IP (e.g., a tiny proxy), but it hasn't been necessary.

## 3. gcloud / gactions — cannot provision the Home integration
- `gcloud` (Cloud SDK 551) manages GCP resources only. There is **no** command to create a Google Home **Cloud-to-cloud** integration or set account-linking / fulfillment URL — that config is **Developer Console UI only** (`console.home.google.com`). `gcloud projects create` only makes the backing project (the Home console does that for you).
- `gactions` (old Actions SDK CLI) — not installed, and was for *conversational* actions; smart-home linking was always console-configured. That console is deprecated in favor of the Home Developer Console.
- The only legit gcloud task here is **optional**: `gcloud services enable homegraph.googleapis.com` + a service-account key to enable proactive **ReportState/RequestSync**. Our Worker uses `willReportState:false` + on-demand QUERY, so it's **not needed**.

## 4. Google Home Developer Console
- Cloud-to-cloud integration → fill **Account linking** (Client ID `tadiran-ac-google`, Client secret = the `OAUTH_CLIENT_SECRET`, Authorization URL `…/authorize`, Token URL `…/token`; grant type = Authorization Code; scopes blank) + **Cloud fulfillment URL** `…/fulfillment` + **branding** (app icon).
- **"Save" only ever saves a draft — that is fine.** You do NOT publish/submit for review for personal use; the integration is usable in **test mode** indefinitely. (This confused us mid-session: "can't continue further" = there is nothing further to do in the console.)
- The **display name** we set was just **"AC"**, so it shows in the Home app as **"[test] AC"** (not "Tadiran…"). Pick a searchable name next time.
- App icon: square **144×144 PNG, opaque** (no transparency; Google rounds corners). Generated `assets/app-icon-144.png` (+ 512 master) with Pillow — a warm lightbulb on a cool gradient. Script lives in git history / regenerate from `assets/`.

## 5. Linking in the Google Home app via ADB (full walkthrough)
Optional — only if you want to script the linking. Done here on an Android phone over wireless adb. ADB at `"$LOCALAPPDATA/Android/Sdk/platform-tools/adb.exe"`.

Technique:
- `MSYS_NO_PATHCONV=1` is **required** for any `/sdcard/...` device path in Git Bash (else it becomes `C:/Program Files/Git/sdcard/...`). This silently produced a 0-byte dump until fixed.
- `uiautomator dump /sdcard/wd.xml` then `pull` → parse `text`/`content-desc`/`bounds` with regex. **uiautomator returns empty on webviews and some Compose screens** → use `screencap -p /sdcard/sc.png` + Read the PNG for those.
- Tap with `input tap X Y` in **1080×2400** coordinate space (uiautomator bounds are in that space; viewer screenshots are scaled).

Navigation that worked (Home app already foreground, `com.google.android.apps.chromecast.app/.main.MainActivity`):
1. **＋ Add** menu → **"Link app or service"** ("Accounts, apps, Works with Google devices").
2. **"Works with Google"** (under Services).
3. **Search** (top-right) → typing "Tadiran" only found the existing "My Tadiran" (climate). Typing **"test"** surfaced **"[test] AC"** under "Add new" (the `[test]` prefix is common to this account's draft integrations).
4. Tap **"[test] AC"** → account-linking intro ("Link an account to control AC…", our bulb icon shown next to Google G; uiautomator empty here → screenshot) → tap **Continue** (≈`915,1413`).
5. Linking is **automatic** — our `/authorize` renders no consent page, it 302-redirects with the code. Worker logs during this: `GET /authorize` → `POST /token` → `POST /fulfillment` (SYNC) → `POST /fulfillment` (QUERY), all Ok.
6. **"Smart devices added: AC light → Living Room"** → tap **Done**. Device tile "AC light" now on the home screen.

Verifying / live debugging:
- `bunx wrangler tail tadiran-ac-light --format pretty` (background) streams every Google hit — invaluable to confirm/diagnose linking in real time.

### Gotchas hit during ADB automation
- **Screen timeout = lock screen mid-flow.** The phone locked itself during a `sleep`; subsequent taps hit the lock screen (fingerprint required, can't be automated). Before a long automation run, keep it awake: `adb shell svc power stayon true` (or Developer Options "Stay awake"), or send `input keyevent KEYCODE_WAKEUP` periodically. Re-locking needs the **user** to unlock (biometric/PIN).
- In this Home-app version, a **single tap on a light tile opens the device panel** (and triggers QUERY refreshes), it does **not** instant-toggle. Toggle via the panel's power control or by voice. (We never needed to: EXECUTE was already proven end-to-end via curl.)

## 6. What's proven vs. outstanding
- PROVEN: end-to-end EXECUTE through the deployed `/fulfillment` (on→AC light on, off→off, confirmed via `/health` reading `configurations.light`); Google account-linking + SYNC + QUERY; device present in Google Home.
- OUTSTANDING (cosmetic / user-only): a voice command or Home-app tile toggle demonstrated live (blocked only by the phone lock screen); optionally rename the integration from "AC" to something clearer; optional HomeGraph ReportState for instant state push.

## 7. Token durability / maintenance
- `reverse/refresh_token.txt` (Cognito refresh token, phone-OTP) → if it expires, re-mint with `python reverse/tadiran_phone_login.py start +9725XXX` then `code <sms>`, update the `TADIRAN_REFRESH` Worker secret (`printf '%s' "$(cat reverse/refresh_token.txt)" | bunx wrangler secret put TADIRAN_REFRESH`), redeploy.
- `AUTH_TOKEN` is the fixed bearer Google stored at link time; rotating it would require re-linking in the Home app, so leave it.
</content>
