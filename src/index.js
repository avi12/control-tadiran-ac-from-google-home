/**
 * Tadiran AC display-light -> Google Home, via DIRECT CLOUD CONTROL.
 *
 * The MyTadiran consumer API lets us read and toggle the AC display light directly
 * with a Cognito-refreshed token (no phone bridge, no emulator). So this Worker is a
 * Google "cloud-to-cloud" smart-home integration that talks straight to Tadiran:
 *
 *   "Hey Google, turn on the display light"
 *      -> Google Home cloud -> THIS Worker (/fulfillment EXECUTE)
 *      -> Worker refreshes the Cognito token and PUTs the light command to Tadiran
 *
 * Tadiran control recipe (see memory tadiran-appsync-api / reverse/tadiran_mobile.py):
 *   auth   : Cognito REFRESH_TOKEN_AUTH -> AccessToken + IdToken
 *   headers: authorization:<AccessToken>, idtoken:<IdToken>,
 *            OrganizationID:tenant-<id>, (Manufacturer:<name> for writes)
 *   read   : GET <root>/tadiran-mobile-app/api/v1/devices/   -> [{device_id, manufacturer_name,
 *            configurations:{light,power,...}, is_owner, ...}]
 *   write  : PUT <root>/mobile-app/api/v1/devices/<id>/shadow/update/
 *            body [{"name":"light","value":true|false}]
 *
 * ONE Google device is exposed — "Custom AC" (id ac-light), type SWITCH, and it has NO OnOff:
 * it is a flat set of independent Toggles so that "turn off the AC" / "turn off everything"
 * (both OnOff-class commands) can never touch it — a device without the OnOff trait is not a
 * candidate for those commands. That's what keeps it from turning off alongside Tadiran's real
 * "AC" (and leaving the physical unit on). Because there's no OnOff, the tile name is harmless.
 *   Toggles -> Light            -> shadow key `light`   (the display light)
 *              Turbo            -> shadow key `turbo`    ) turbo and quiet are
 *              Quiet            -> shadow key `mute`     ) mutually exclusive
 *              Swing            -> shadow key `swing_ud` (vertical louver up/down)
 *              Horizontal Swing -> shadow key `swing_lr` (horizontal louver left/right)
 *   Voice: "turn on the light on Custom AC", "turn on turbo on Custom AC", "stop Custom AC swing".
 *   Power/temp/fan come from Tadiran's own official Google Home integration; this tile only adds
 *   the extras that integration lacks (light + turbo/quiet/swing).
 *
 * The Worker multiplexes by path:
 *   GET  /authorize   OAuth2 authorize (Google account-linking; single user)
 *   POST /token       OAuth2 token endpoint
 *   POST /fulfillment SYNC / QUERY / EXECUTE / DISCONNECT
 *   GET  /health      status (also verifies Tadiran connectivity)
 */

const DEVICE_ID = "ac-light"; // Google-side device id (stable; not the Tadiran id)
const TADIRAN_ROOT = "https://api.tadiran-iot.co.il";
const COGNITO_HOST = (region) => `https://cognito-idp.${region}.amazonaws.com/`;

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    try {
      switch (url.pathname) {
        case "/authorize":   return handleAuthorize(request, env, url);
        case "/token":       return handleToken(request, env);
        case "/fulfillment": return handleFulfillment(request, env);
        case "/health":      return handleHealth(env);
        default:             return new Response("ac-fix cloud bridge. see /health", { status: 200 });
      }
    } catch (err) {
      return json({ error: "internal", detail: String(err && err.message || err) }, 500);
    }
  },
};

/* ---- OAuth (single user; we own both sides) --------------------------------- */
async function handleAuthorize(request, env, url) {
  const p = url.searchParams;
  if (p.get("client_id") !== env.OAUTH_CLIENT_ID) return new Response("bad client_id", { status: 400 });
  if (p.get("response_type") !== "code") return new Response("bad response_type", { status: 400 });
  const redirect = p.get("redirect_uri") || "";
  if (!redirect.startsWith("https://oauth-redirect.googleusercontent.com/") &&
      !redirect.startsWith("https://oauth-redirect-sandbox.googleusercontent.com/")) {
    return new Response("bad redirect_uri", { status: 400 });
  }
  const code = randomToken();
  await env.AC_KV.put(`authcode:${code}`, "1", { expirationTtl: 300 });
  const back = new URL(redirect);
  back.searchParams.set("code", code);
  if (p.get("state")) back.searchParams.set("state", p.get("state"));
  return Response.redirect(back.toString(), 302);
}

async function handleToken(request, env) {
  let form;
  try { form = await request.formData(); } catch { return json({ error: "invalid_request" }, 400); }
  const { id, secret } = clientCreds(request, form);
  if (!timingSafeEqual(id, env.OAUTH_CLIENT_ID) || !timingSafeEqual(secret, env.OAUTH_CLIENT_SECRET)) {
    return json({ error: "invalid_client" }, 401);
  }
  const grant = form.get("grant_type");
  if (grant === "authorization_code") {
    const code = form.get("code");
    if (!code || !(await env.AC_KV.get(`authcode:${code}`))) return json({ error: "invalid_grant" }, 400);
    await env.AC_KV.delete(`authcode:${code}`);
    return json({ token_type: "Bearer", access_token: env.AUTH_TOKEN, refresh_token: env.AUTH_TOKEN, expires_in: 3600 });
  }
  if (grant === "refresh_token") {
    if (!timingSafeEqual(form.get("refresh_token"), env.AUTH_TOKEN)) return json({ error: "invalid_grant" }, 400);
    return json({ token_type: "Bearer", access_token: env.AUTH_TOKEN, expires_in: 3600 });
  }
  return json({ error: "unsupported_grant_type" }, 400);
}

function clientCreds(request, form) {
  let id = form.get("client_id"), secret = form.get("client_secret");
  if (!id || !secret) {
    const a = request.headers.get("authorization") || "";
    if (a.startsWith("Basic ")) {
      try { const d = atob(a.slice(6)); const i = d.indexOf(":");
            if (i >= 0) { id = id || d.slice(0, i); secret = secret || d.slice(i + 1); } } catch {}
    }
  }
  return { id, secret };
}

/* ---- Google smart-home fulfillment ------------------------------------------ */
async function handleFulfillment(request, env) {
  if (!timingSafeEqual(request.headers.get("authorization") || "", `Bearer ${env.AUTH_TOKEN}`)) {
    return json({ error: "unauthorized" }, 401);
  }
  const body = await request.json();
  const requestId = body.requestId;
  const intent = body.inputs && body.inputs[0] && body.inputs[0].intent;

  if (intent === "action.devices.SYNC") {
    return json({
      requestId,
      payload: {
        agentUserId: "tadiran-ac-user",
        devices: [{
          id: DEVICE_ID,
          // Toggles-ONLY (deliberately NO OnOff): "turn off the AC" and "turn off everything" are
          // OnOff-class commands, and a device that doesn't declare the OnOff trait is not a
          // candidate for them — so Google can't sweep this tile up alongside Tadiran's real "AC".
          // That immunity comes from the missing trait, not the name, so "Custom AC" is safe here.
          // Every function (including the display light) is an independent Toggle flipped by name.
          type: "action.devices.types.SWITCH",
          traits: ["action.devices.traits.Toggles"],
          name: { name: "Custom AC", nicknames: ["Custom AC", "AC Extras", "AC Panel"], defaultNames: ["Tadiran Custom AC"] },
          willReportState: false,
          roomHint: "Living Room",
          attributes: {
            availableToggles: [
              // First synonym is the user-facing label Google displays; the rest are voice-match aliases.
              { name: "Light", name_values: [{ name_synonym: ["Light", "Display Light", "Panel Light", "Screen Light", "AC Light", "display light"], lang: "en" }] },
              { name: "Turbo", name_values: [{ name_synonym: ["Turbo", "Turbo Mode", "Boost", "turbo", "max power"], lang: "en" }] },
              { name: "Quiet", name_values: [{ name_synonym: ["Quiet", "Quiet Mode", "Silent", "Sleep", "quiet", "mute"], lang: "en" }] },
              { name: "Swing", name_values: [{ name_synonym: ["Vertical Swing", "Swing", "Up-Down Swing", "Vertical Louver", "Vertical Blinds", "swing", "blinds"], lang: "en" }] },
              { name: "HorizontalSwing", name_values: [{ name_synonym: ["Horizontal Swing", "Left-Right Swing", "Side-to-Side Swing", "Horizontal Louver", "Horizontal Blinds", "horizontal swing"], lang: "en" }] },
            ],
          },
          deviceInfo: { manufacturer: "Tadiran", model: "MyTadiran cloud", hwVersion: "1.0", swVersion: "2.2" },
        }],
      },
    });
  }

  if (intent === "action.devices.QUERY") {
    try {
      const dev = await tadiranGetDevice(env);
      return json({ requestId, payload: { devices: {
        [DEVICE_ID]: { online: !!dev.online, status: "SUCCESS", currentToggleSettings: toggleSettings(dev) },
      } } });
    } catch (e) {
      return json({ requestId, payload: { devices: {
        [DEVICE_ID]: { online: false, status: "OFFLINE" },
      } } });
    }
  }

  if (intent === "action.devices.EXECUTE") {
    const out = [];
    for (const cmd of body.inputs[0].payload.commands || []) {
      const ids = (cmd.devices || []).map((d) => d.id);
      for (const ex of cmd.execution || []) {
        try {
          out.push(await runExecution(env, ids, ex));
        } catch (e) {
          out.push({ ids, status: "ERROR", errorCode: "deviceOffline" });
        }
      }
    }
    if (!out.length) out.push({ ids: [], status: "ERROR", errorCode: "actionNotAvailable" });
    return json({ requestId, payload: { commands: out } });
  }

  if (intent === "action.devices.DISCONNECT") return json({});
  return json({ requestId, payload: { errorCode: "notSupported" } });
}

// currentToggleSettings for the SWITCH device, from a tadiranGetDevice() result.
// `dev.on` is the display light, now surfaced as the "Light" toggle (no OnOff trait).
function toggleSettings(dev) {
  return { Light: !!dev.on, Turbo: !!dev.turbo, Quiet: !!dev.quiet, Swing: !!dev.swingUD, HorizontalSwing: !!dev.swingLR };
}

// Run a single Google execution against the Tadiran cloud; returns one commands[] entry.
async function runExecution(env, ids, ex) {
  switch (ex.command) {
    case "action.devices.commands.OnOff": {
      // Legacy path: the tile no longer advertises OnOff (the light is now the "Light" toggle),
      // so Google won't send this once re-synced. Kept as a harmless fallback for any stale link.
      const on = !!ex.params.on;
      await tadiranSetLight(env, on);
      return { ids, status: "SUCCESS", states: { on, online: true } };
    }
    case "action.devices.commands.SetToggles": {
      const dev = await tadiranApplyToggles(env, ex.params.updateToggleSettings || {});
      return { ids, status: "SUCCESS", states: { online: true, currentToggleSettings: toggleSettings(dev) } };
    }
    default:
      return { ids, status: "ERROR", errorCode: "actionNotAvailable" };
  }
}

/* ---- Tadiran cloud client --------------------------------------------------- */
// Cached Cognito tokens (access+id) live in KV with the access-token TTL.
async function tadiranTokens(env) {
  const cached = await env.AC_KV.get("tadiran:tok", "json");
  if (cached && cached.exp > Date.now() + 60_000) return cached;
  const region = env.TADIRAN_REGION || "eu-west-1";
  const res = await fetch(COGNITO_HOST(region), {
    method: "POST",
    headers: { "content-type": "application/x-amz-json-1.1",
               "x-amz-target": "AWSCognitoIdentityProviderService.InitiateAuth" },
    body: JSON.stringify({ AuthFlow: "REFRESH_TOKEN_AUTH", ClientId: env.TADIRAN_CLIENT_ID,
                           AuthParameters: { REFRESH_TOKEN: env.TADIRAN_REFRESH } }),
  });
  if (!res.ok) throw new Error(`cognito refresh ${res.status}: ${(await res.text()).slice(0, 200)}`);
  const ar = (await res.json()).AuthenticationResult;
  if (!ar || !ar.AccessToken) throw new Error("cognito: no AuthenticationResult");
  const ttl = ar.ExpiresIn || 3600;
  const tok = { access: ar.AccessToken, id: ar.IdToken, exp: Date.now() + ttl * 1000 };
  await env.AC_KV.put("tadiran:tok", JSON.stringify(tok), { expirationTtl: ttl });
  return tok;
}

// CloudFront/WAF in front of the Tadiran API occasionally 403s a given Cloudflare
// egress IP; retry a few times (a retry may egress differently) before giving up.
async function tadiranFetch(url, init, attempts = 4) {
  let last;
  for (let i = 0; i < attempts; i++) {
    const r = await fetch(url, init);
    if (r.ok) return r;
    last = r;
    if (r.status === 403 || r.status === 429 || r.status >= 500) {
      await new Promise((res) => setTimeout(res, 300 * (i + 1)));
      continue;
    }
    return r; // non-transient error (401/400/404…): don't retry
  }
  return last;
}

function tadiranHeaders(env, tok, manufacturer) {
  const h = {
    authorization: tok.access, idtoken: tok.id, OrganizationID: env.TADIRAN_ORG,
    "user-agent": "okhttp/4.9.2", accept: "application/json",
  };
  if (manufacturer) h.Manufacturer = manufacturer;
  return h;
}

// Returns { id, manufacturer, online, on, turbo, quiet, swingUD, swingLR } for the
// configured (or first) AC. `on` is the display light; the rest are the toggle state.
async function tadiranGetDevice(env) {
  const tok = await tadiranTokens(env);
  const res = await tadiranFetch(`${TADIRAN_ROOT}/tadiran-mobile-app/api/v1/devices/`,
                                 { headers: tadiranHeaders(env, tok) });
  if (!res.ok) throw new Error(`device list ${res.status}: ${(await res.text()).slice(0, 300)}`);
  const list = await res.json();
  if (!Array.isArray(list) || list.length === 0) throw new Error("no devices");
  const want = env.TADIRAN_DEVICE_ID;
  const d = (want && list.find((x) => x.device_id === want)) ||
            list.find((x) => x.segment_type === "AC") || list[0];
  const cfg = d.configurations || {};
  return {
    id: d.device_id, manufacturer: d.manufacturer_name, online: cfg.online !== false,
    on: !!cfg.light, turbo: !!cfg.turbo, quiet: !!cfg.mute, swingUD: !!cfg.swing_ud, swingLR: !!cfg.swing_lr,
  };
}

// PUT a list of {name,value} shadow updates for a device.
async function tadiranPutShadow(env, dev, tok, updates) {
  const res = await tadiranFetch(`${TADIRAN_ROOT}/mobile-app/api/v1/devices/${dev.id}/shadow/update/`, {
    method: "PUT",
    headers: { ...tadiranHeaders(env, tok, dev.manufacturer), "content-type": "application/json" },
    body: JSON.stringify(updates),
  });
  if (!res.ok) throw new Error(`shadow update ${res.status}: ${(await res.text()).slice(0, 300)}`);
  return true;
}

async function tadiranSetLight(env, on) {
  const dev = await tadiranGetDevice(env);
  const tok = await tadiranTokens(env);
  return tadiranPutShadow(env, dev, tok, [{ name: "light", value: !!on }]);
}

// Apply a Google updateToggleSettings ({Light?,Turbo?,Quiet?,Swing?,HorizontalSwing?}) to the
// AC. Turbo and Quiet are mutually exclusive (the just-requested one wins, mirroring the app);
// light and swings are independent. Only changed keys are PUT. Returns the new device state.
async function tadiranApplyToggles(env, updates) {
  const dev = await tadiranGetDevice(env);
  const target = { light: dev.on, turbo: dev.turbo, quiet: dev.quiet, swingUD: dev.swingUD, swingLR: dev.swingLR };
  if ("Light" in updates) target.light = !!updates.Light;
  if ("Turbo" in updates) target.turbo = !!updates.Turbo;
  if ("Quiet" in updates) target.quiet = !!updates.Quiet;
  if ("Swing" in updates) target.swingUD = !!updates.Swing;
  if ("HorizontalSwing" in updates) target.swingLR = !!updates.HorizontalSwing;
  if (target.turbo && target.quiet) {            // enforce turbo XOR quiet
    if ("Turbo" in updates) target.quiet = false; else target.turbo = false;
  }
  const body = [];
  if (target.light !== dev.on) body.push({ name: "light", value: target.light });
  if (target.turbo !== dev.turbo) body.push({ name: "turbo", value: target.turbo });
  if (target.quiet !== dev.quiet) body.push({ name: "mute", value: target.quiet });
  if (target.swingUD !== dev.swingUD) body.push({ name: "swing_ud", value: target.swingUD });
  if (target.swingLR !== dev.swingLR) body.push({ name: "swing_lr", value: target.swingLR });
  if (body.length) {
    const tok = await tadiranTokens(env);
    await tadiranPutShadow(env, dev, tok, body);
  }
  return { ...dev, on: target.light, turbo: target.turbo, quiet: target.quiet, swingUD: target.swingUD, swingLR: target.swingLR };
}

async function handleHealth(env) {
  try {
    const dev = await tadiranGetDevice(env);
    return json({ ok: true, tadiran: "connected", device: dev.id, online: dev.online,
      light: dev.on, turbo: dev.turbo, quiet: dev.quiet, swing_ud: dev.swingUD, swing_lr: dev.swingLR });
  } catch (e) {
    return json({ ok: false, tadiran: "error", detail: String(e && e.message || e) }, 200);
  }
}

/* ---- helpers ---------------------------------------------------------------- */
function json(o, status = 200) { return new Response(JSON.stringify(o), { status, headers: { "content-type": "application/json" } }); }
function randomToken() { const a = new Uint8Array(24); crypto.getRandomValues(a); return [...a].map(b => b.toString(16).padStart(2, "0")).join(""); }
function timingSafeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let o = 0; for (let i = 0; i < a.length; i++) o |= a.charCodeAt(i) ^ b.charCodeAt(i); return o === 0;
}
