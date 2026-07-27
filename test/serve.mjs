// Dev-only: run the Worker as a real local HTTP server on Node (no wrangler needed).
// Adapts Node req/res <-> Fetch Request/Response and provides an in-memory KV.
// NOT used in production — Cloudflare runs src/index.js directly. Run: node test/serve.mjs
import http from "node:http";
import worker from "../src/index.js";

const kv = new Map();
const env = {
  AC_KV: {
    async get(k, type) { const v = kv.get(k); return v == null ? null : (type === "json" ? JSON.parse(v) : v); },
    async put(k, v) { kv.set(k, v); },
    async delete(k) { kv.delete(k); },
  },
  OAUTH_CLIENT_ID: "tadiran-ac-google",
  OAUTH_CLIENT_SECRET: "secret-123",
  AUTH_TOKEN: "bearer-abc",
  // Dummy Electra creds — so /health and EXECUTE will fail *gracefully* (no real account here).
  ELECTRA_IMEI: "2b95000012345678",
  ELECTRA_TOKEN: "dummy-token",
  LIGHT_FIELD: "LIGHT", LIGHT_ON: "ON", LIGHT_OFF: "OFF",
};

const server = http.createServer(async (nreq, nres) => {
  const chunks = [];
  for await (const c of nreq) chunks.push(c);
  const hasBody = !(nreq.method === "GET" || nreq.method === "HEAD");
  const req = new Request(`http://${nreq.headers.host}${nreq.url}`, {
    method: nreq.method,
    headers: nreq.headers,
    body: hasBody ? new Uint8Array(Buffer.concat(chunks)) : undefined,
    redirect: "manual",
  });
  const res = await worker.fetch(req, env, {});
  nres.statusCode = res.status;
  res.headers.forEach((v, k) => nres.setHeader(k, v));
  nres.end(Buffer.from(await res.arrayBuffer()));
});

const port = Number(process.env.PORT || 8787);
server.listen(port, "127.0.0.1", () => console.error(`serving on http://127.0.0.1:${port}`));
