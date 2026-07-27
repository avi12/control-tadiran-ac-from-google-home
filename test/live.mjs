// LIVE check: run the Worker's real code path against the real Tadiran cloud.
// Read-only (/health + QUERY). Uses Node's native fetch (same API as Workers).
//
// Provide YOUR credentials via env vars (never commit them), e.g.:
//   TADIRAN_REFRESH=... TADIRAN_ORG=tenant-... TADIRAN_DEVICE_ID=... node test/live.mjs
import worker from "../src/index.js";

const refresh = process.env.TADIRAN_REFRESH;
if (!refresh) {
  console.error("Set TADIRAN_REFRESH (your Cognito refresh token) — see reverse/tadiran_phone_login.py");
  process.exit(2);
}

function makeKV() {
  const m = new Map();
  return {
    async get(k, t) { const v = m.get(k); return v == null ? null : (t === "json" ? JSON.parse(v) : v); },
    async put(k, v) { m.set(k, v); }, async delete(k) { m.delete(k); },
  };
}

const env = {
  AC_KV: makeKV(),
  OAUTH_CLIENT_ID: "tadiran-ac-google", OAUTH_CLIENT_SECRET: "x", AUTH_TOKEN: "bearer-abc",
  TADIRAN_CLIENT_ID: "312eed498hlvku8pdup0lvfpir",
  TADIRAN_REGION: process.env.TADIRAN_REGION || "eu-west-1",
  TADIRAN_ORG: process.env.TADIRAN_ORG || "tenant-YOUR-TENANT-UUID",
  TADIRAN_DEVICE_ID: process.env.TADIRAN_DEVICE_ID || "",
  TADIRAN_REFRESH: refresh,
};

const health = await worker.fetch(new Request("https://x/health"), env, {});
console.log("/health ->", await health.text());

const q = await worker.fetch(new Request("https://x/fulfillment", {
  method: "POST",
  headers: { authorization: "Bearer bearer-abc", "content-type": "application/json" },
  body: JSON.stringify({ requestId: "live1", inputs: [{ intent: "action.devices.QUERY",
    payload: { devices: [{ id: "ac-light" }] } }] }),
}), env, {});
console.log("QUERY  ->", await q.text());
