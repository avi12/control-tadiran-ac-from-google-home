// Offline smoke test of the OAuth + fulfillment logic (no network / no Electra).
// Run:  node test/smoke.mjs
import worker from "../src/index.js";

// Minimal Map-backed KV stub matching the Workers KV surface we use.
function makeKV() {
  const m = new Map();
  return {
    async get(k, type) { const v = m.get(k); return v == null ? null : (type === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); },
    async delete(k) { m.delete(k); },
    _map: m,
  };
}

const env = {
  AC_KV: makeKV(),
  OAUTH_CLIENT_ID: "tadiran-ac-google",
  OAUTH_CLIENT_SECRET: "secret-123",
  AUTH_TOKEN: "bearer-abc",
  TADIRAN_CLIENT_ID: "312eed498hlvku8pdup0lvfpir",
  TADIRAN_REGION: "eu-west-1",
  TADIRAN_ORG: "tenant-00000000-0000-0000-0000-000000000000",
  TADIRAN_DEVICE_ID: "00000000-0000-0000-0000-000000000000",
  TADIRAN_REFRESH: "refresh-xyz",
};

// Mock of the Tadiran cloud: Cognito refresh + device-list GET + shadow PUT.
// Returns a controller so tests can read/assert the simulated light state and the
// exact requests made.
function mockTadiran(initial = {}) {
  const state = {
    light: false, turbo: false, mute: false, swing_ud: false, swing_lr: false,
    calls: [], lastPutBody: null, lastHeaders: null, ...initial,
  };
  globalThis.fetch = async (url, opts = {}) => {
    const u = String(url);
    state.calls.push((opts.method || "GET") + " " + u);
    if (u.includes("cognito-idp")) {
      return Response.json({ AuthenticationResult: { AccessToken: "acc1", IdToken: "id1", ExpiresIn: 3600 } });
    }
    if (u.includes("/tadiran-mobile-app/api/v1/devices/") && (opts.method || "GET") === "GET") {
      state.lastHeaders = opts.headers || {};
      return Response.json([{
        device_id: "00000000-0000-0000-0000-000000000000",
        manufacturer_name: "TUYA", segment_type: "AC", is_owner: true,
        configurations: { power: true, light: state.light, turbo: state.turbo, mute: state.mute,
          swing_ud: state.swing_ud, swing_lr: state.swing_lr, online: true },
      }]);
    }
    if (u.includes("/mobile-app/api/v1/devices/") && u.endsWith("/shadow/update/") && opts.method === "PUT") {
      state.lastPutBody = JSON.parse(opts.body);
      state.lastHeaders = opts.headers || {};
      for (const c of state.lastPutBody) if (c.name in state) state[c.name] = !!c.value;
      return Response.json([{ ok: true }]);
    }
    throw new Error("unexpected fetch " + (opts.method || "GET") + " " + u);
  };
  return state;
}

let pass = 0, fail = 0;
function check(name, cond) { cond ? (pass++, console.log("  ok  " + name)) : (fail++, console.error("FAIL  " + name)); }

// 1) SYNC
{
  const req = new Request("https://x/fulfillment", {
    method: "POST",
    headers: { authorization: "Bearer bearer-abc", "content-type": "application/json" },
    body: JSON.stringify({ requestId: "r1", inputs: [{ intent: "action.devices.SYNC" }] }),
  });
  const res = await worker.fetch(req, env, {});
  const body = await res.json();
  const devs = body.payload.devices;
  const dev = devs[0];
  check("SYNC status 200", res.status === 200);
  check("SYNC exposes a single device", devs.length === 1);
  check("SYNC device id ac-light", dev.id === "ac-light");
  check("SYNC type SWITCH", dev.type === "action.devices.types.SWITCH");
  check("SYNC has NO OnOff trait (immune to 'turn off the AC' / 'turn off everything')",
    !dev.traits.includes("action.devices.traits.OnOff"));
  check("SYNC trait Toggles", dev.traits.includes("action.devices.traits.Toggles"));
  const toggleNames = (dev.attributes.availableToggles || []).map((t) => t.name);
  check("SYNC has 5 toggles (Light/Turbo/Quiet/Swing/Horizontal Swing)",
    ["Light", "Turbo", "Quiet", "Swing", "HorizontalSwing"].every((n) => toggleNames.includes(n)));
  check("SYNC agentUserId", body.payload.agentUserId === "tadiran-ac-user");
}

// 2) unauthorized fulfillment
{
  const req = new Request("https://x/fulfillment", {
    method: "POST",
    headers: { authorization: "Bearer wrong", "content-type": "application/json" },
    body: JSON.stringify({ requestId: "r2", inputs: [{ intent: "action.devices.SYNC" }] }),
  });
  const res = await worker.fetch(req, env, {});
  check("bad bearer -> 401", res.status === 401);
}

// 3) /authorize -> 302 with code, code stored in KV
let authCode = null;
{
  const u = "https://x/authorize?client_id=tadiran-ac-google&response_type=code&state=xyz" +
    "&redirect_uri=" + encodeURIComponent("https://oauth-redirect.googleusercontent.com/r/proj-123");
  const res = await worker.fetch(new Request(u), env, {});
  check("authorize -> 302", res.status === 302);
  const loc = new URL(res.headers.get("location"));
  authCode = loc.searchParams.get("code");
  check("authorize echoes state", loc.searchParams.get("state") === "xyz");
  check("authorize returns a code", !!authCode);
  check("authorize stored code in KV", (await env.AC_KV.get(`authcode:${authCode}`)) === "1");
}

// 4) bad redirect_uri rejected
{
  const u = "https://x/authorize?client_id=tadiran-ac-google&response_type=code&redirect_uri=" +
    encodeURIComponent("https://evil.example/steal");
  const res = await worker.fetch(new Request(u), env, {});
  check("evil redirect_uri -> 400", res.status === 400);
}

// 5) /token authorization_code -> access+refresh == AUTH_TOKEN, code consumed
{
  const form = new URLSearchParams({
    grant_type: "authorization_code", client_id: "tadiran-ac-google",
    client_secret: "secret-123", code: authCode,
    redirect_uri: "https://oauth-redirect.googleusercontent.com/r/proj-123",
  });
  const res = await worker.fetch(new Request("https://x/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form,
  }), env, {});
  const body = await res.json();
  check("token(code) 200", res.status === 200);
  check("token(code) access_token", body.access_token === "bearer-abc");
  check("token(code) refresh_token", body.refresh_token === "bearer-abc");
  check("token(code) consumed code", (await env.AC_KV.get(`authcode:${authCode}`)) === null);
}

// 6) /token refresh_token
{
  const form = new URLSearchParams({
    grant_type: "refresh_token", client_id: "tadiran-ac-google",
    client_secret: "secret-123", refresh_token: "bearer-abc",
  });
  const res = await worker.fetch(new Request("https://x/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form,
  }), env, {});
  const body = await res.json();
  check("token(refresh) 200", res.status === 200);
  check("token(refresh) access_token", body.access_token === "bearer-abc");
}

// 7) /token wrong secret -> 401
{
  const form = new URLSearchParams({
    grant_type: "refresh_token", client_id: "tadiran-ac-google",
    client_secret: "WRONG", refresh_token: "bearer-abc",
  });
  const res = await worker.fetch(new Request("https://x/token", {
    method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: form,
  }), env, {});
  check("token wrong secret -> 401", res.status === 401);
}

async function fulfill(requestId, input) {
  const res = await worker.fetch(new Request("https://x/fulfillment", {
    method: "POST",
    headers: { authorization: "Bearer bearer-abc", "content-type": "application/json" },
    body: JSON.stringify({ requestId, inputs: [input] }),
  }), env, {});
  return { res, body: await res.json() };
}

// 8) EXECUTE OnOff=true hits the Tadiran cloud (Cognito refresh + PUT light)
{
  const tad = mockTadiran();
  const { body } = await fulfill("r3", { intent: "action.devices.EXECUTE", payload: { commands: [
    { devices: [{ id: "ac-light" }], execution: [{ command: "action.devices.commands.OnOff", params: { on: true } }] }] } });
  check("EXECUTE(on) SUCCESS", body.payload.commands[0].status === "SUCCESS");
  check("EXECUTE(on) state on=true", body.payload.commands[0].states.on === true);
  check("EXECUTE(on) PUT body is [{name:light,value:true}]",
    JSON.stringify(tad.lastPutBody) === JSON.stringify([{ name: "light", value: true }]));
  check("EXECUTE(on) sent OrganizationID header", tad.lastHeaders.OrganizationID === env.TADIRAN_ORG);
  check("EXECUTE(on) sent Manufacturer header", tad.lastHeaders.Manufacturer === "TUYA");
  check("EXECUTE(on) sent auth headers", tad.lastHeaders.authorization === "acc1" && tad.lastHeaders.idtoken === "id1");
  check("EXECUTE(on) flipped simulated light", tad.light === true);
}

// 8b) EXECUTE OnOff=false turns it off
{
  const tad = mockTadiran({ light: true });
  const { body } = await fulfill("r3b", { intent: "action.devices.EXECUTE", payload: { commands: [
    { devices: [{ id: "ac-light" }], execution: [{ command: "action.devices.commands.OnOff", params: { on: false } }] }] } });
  check("EXECUTE(off) SUCCESS", body.payload.commands[0].status === "SUCCESS");
  check("EXECUTE(off) flipped simulated light off", tad.light === false);
}

// 8c) QUERY reflects live cloud state — light + toggles on the one device
{
  mockTadiran({ light: true, turbo: true, swing_ud: true });
  const { body } = await fulfill("r3c", { intent: "action.devices.QUERY",
    payload: { devices: [{ id: "ac-light" }] } });
  const d = body.payload.devices["ac-light"];
  check("QUERY SUCCESS", d.status === "SUCCESS");
  check("QUERY online", d.online === true);
  check("QUERY Light reflects state", d.currentToggleSettings.Light === true);
  check("QUERY exposes no top-level on (no OnOff trait)", d.on === undefined);
  check("QUERY Turbo reflects state", d.currentToggleSettings.Turbo === true);
  check("QUERY Quiet reflects state", d.currentToggleSettings.Quiet === false);
  check("QUERY Swing reflects state", d.currentToggleSettings.Swing === true);
  check("QUERY Horizontal Swing reflects state", d.currentToggleSettings.HorizontalSwing === false);
}

// 8e) EXECUTE SetToggles turbo=on -> PUTs turbo:true and clears mute (turbo XOR quiet)
{
  const tad = mockTadiran({ mute: true });
  const { body } = await fulfill("r3e", { intent: "action.devices.EXECUTE", payload: { commands: [
    { devices: [{ id: "ac-light" }], execution: [{ command: "action.devices.commands.SetToggles",
      params: { updateToggleSettings: { Turbo: true } } }] }] } });
  const cmd = body.payload.commands[0];
  check("SetToggles(turbo) SUCCESS", cmd.status === "SUCCESS");
  check("SetToggles(turbo) reports Turbo on", cmd.states.currentToggleSettings.Turbo === true);
  check("SetToggles(turbo) reports Quiet off", cmd.states.currentToggleSettings.Quiet === false);
  check("SetToggles(turbo) flipped simulated turbo", tad.turbo === true);
  check("SetToggles(turbo) cleared simulated mute", tad.mute === false);
  const names = tad.lastPutBody.map((c) => c.name).sort();
  check("SetToggles(turbo) PUT both turbo+mute keys", JSON.stringify(names) === JSON.stringify(["mute", "turbo"]));
}

// 8f) EXECUTE SetToggles Swing=on -> PUTs only swing_ud (independent; nothing else touched)
{
  const tad = mockTadiran({ mute: true });
  const { body } = await fulfill("r3f", { intent: "action.devices.EXECUTE", payload: { commands: [
    { devices: [{ id: "ac-light" }], execution: [{ command: "action.devices.commands.SetToggles",
      params: { updateToggleSettings: { Swing: true } } }] }] } });
  check("SetToggles(swing) SUCCESS", body.payload.commands[0].status === "SUCCESS");
  check("SetToggles(swing) flipped simulated swing_ud", tad.swing_ud === true);
  check("SetToggles(swing) left mute untouched", tad.mute === true);
  check("SetToggles(swing) PUT only swing_ud", JSON.stringify(tad.lastPutBody) === JSON.stringify([{ name: "swing_ud", value: true }]));
}

// 8g) EXECUTE OnOff + SetToggles in one request both target the single device
{
  const tad = mockTadiran();
  const { body } = await fulfill("r3g", { intent: "action.devices.EXECUTE", payload: { commands: [
    { devices: [{ id: "ac-light" }], execution: [
      { command: "action.devices.commands.OnOff", params: { on: true } },
      { command: "action.devices.commands.SetToggles", params: { updateToggleSettings: { Quiet: true } } },
    ] }] } });
  check("combined returns 2 command results", body.payload.commands.length === 2);
  check("combined both SUCCESS", body.payload.commands.every((c) => c.status === "SUCCESS"));
  check("combined flipped light on", tad.light === true);
  check("combined flipped quiet on", tad.mute === true);
}

// 8h) EXECUTE SetToggles Light=off -> PUTs only light:false (the display light is a toggle now)
{
  const tad = mockTadiran({ light: true });
  const { body } = await fulfill("r3h", { intent: "action.devices.EXECUTE", payload: { commands: [
    { devices: [{ id: "ac-light" }], execution: [{ command: "action.devices.commands.SetToggles",
      params: { updateToggleSettings: { Light: false } } }] }] } });
  const cmd = body.payload.commands[0];
  check("SetToggles(light off) SUCCESS", cmd.status === "SUCCESS");
  check("SetToggles(light off) reports Light off", cmd.states.currentToggleSettings.Light === false);
  check("SetToggles(light off) flipped simulated light off", tad.light === false);
  check("SetToggles(light off) PUT only light", JSON.stringify(tad.lastPutBody) === JSON.stringify([{ name: "light", value: false }]));
}

// 8d) QUERY -> OFFLINE when the Tadiran cloud errors
{
  globalThis.fetch = async (url) => String(url).includes("cognito-idp")
    ? Response.json({ AuthenticationResult: { AccessToken: "acc1", IdToken: "id1", ExpiresIn: 3600 } })
    : new Response("boom", { status: 500 });
  const { body } = await fulfill("r3d", { intent: "action.devices.QUERY", payload: { devices: [{ id: "ac-light" }] } });
  check("QUERY cloud-error -> OFFLINE", body.payload.devices["ac-light"].status === "OFFLINE");
}

// 9) /token with client creds via HTTP Basic auth (no body creds)
{
  const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: "bearer-abc" });
  const basic = "Basic " + Buffer.from("tadiran-ac-google:secret-123").toString("base64");
  const res = await worker.fetch(new Request("https://x/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", authorization: basic },
    body: form,
  }), env, {});
  const body = await res.json();
  check("token(basic-auth) 200", res.status === 200);
  check("token(basic-auth) access_token", body.access_token === "bearer-abc");
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
