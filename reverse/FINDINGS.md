# MyTadiran reverse-engineering findings

App: `com.tadiran.mytadiran.prod` v1.7.5 (React Native + Hermes). Decoded from the
APKPure xapk. **It is NOT the Electra/ecpiot platform.**

## Architecture

```
MyTadiran (React Native) ──login──► AWS Cognito (user pool)         ── account/auth
          │
          ├──GraphQL (idToken)────► AWS AppSync ──► AWS IoT device shadow ──► Tadiran backend ──► GREE/Tuya cloud ──► AC
          │                         (control plane: read state, write commands)
          └──ThingClips/Tuya SDK──► as.gree.com (cert-pinned)         ── pairing / local / fallback
```

The **primary control path is Cognito + AppSync** (IoT device shadows), not the Tuya
SDK. That means we can drive it from a normal cloud client — no rooting, no Tuya
account, no local network box.

## Extracted credentials (from `decoded/res/values/strings.xml`)

| Key | Value |
|---|---|
| Cognito user pool | `eu-west-1_WG1VW4YTe` |
| Cognito app client id | `312eed498hlvku8pdup0lvfpir` (USER_PASSWORD_AUTH enabled, **no client secret**) |
| Cognito identity pool | `eu-west-1:6f339b1c-924e-4e71-a751-d32bfe454e74` |
| AppSync GraphQL | `https://hz5g3vbxy5h2jhpjclyvzfhiju.appsync-api.eu-west-1.amazonaws.com/graphql` (Cognito-authorized) |
| Tuya/ThingClips appKey | `cr4wn5etxyahneqmtdyr` |
| Tuya/ThingClips appSecret | *(present in `strings.xml`; redacted here — extract it yourself if you need the Tuya path)* |
| Tadiran API | `https://api.tadiran-iot.co.il` |

## Control model (from `decoded/assets/index.android.bundle`)

- Auth uses Amplify JS with an SMS step (`confirmSignIn`). Login = phone (E.164) + password + SMS code.
- Devices are **assets** (`asset_id`). State: `query LastData($asset_id)`, `subscription UpdatedShadow($asset_id,$shadow_name)`. AppSync **introspection appears enabled** (app runs `IntrospectionQuery`).
- Commands are written to a shadow `commands` object. Observed fields:
  `power`, `tempature` (sic), `fan_power`, `fan_swing`, `swing_lr`, `swing_ud`, and **`light`** (a `light_change` handler exists alongside `power_change`/`tempature_change`).

## Probes (verified live)

- AppSync unauth → `401 UnauthorizedException` (endpoint live, needs Cognito idToken).
- Cognito `InitiateAuth USER_PASSWORD_AUTH` with a fake user → `NotAuthorizedException: Incorrect username or password` (⇒ flow enabled, public client, no SECRET_HASH).

## Next step

Run `tadiran_login.py` (Cognito login + SMS + AppSync introspection) → read the exact
device-list query + the control mutation from `schema.json`, then set `commands.light`
and wire it into the Cloudflare Worker (`../src/index.js`), swapping the Electra client
for a Tadiran-AppSync client. The Google-Home side of the Worker is unchanged.

## Device (from `tinytuya scan`, for reference / local fallback)

Tuya v3.3 device on LAN (ids are device-specific — yours will differ): `tinytuya scan` reports a
`productKey`/device id and LAN IP; the `local_key` is not recoverable without a Tuya developer account.
