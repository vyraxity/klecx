// Backoffice Step 2.1: call one Klecx admin route from a terminal, signed like
// the backoffice does. Since Backoffice Step 7.2 it is also the only way to call
// one locally without the backoffice (the old "browser console" calls with a
// `role = ADMIN` account are refused everywhere): use KLECX_API_URL=http://localhost:3000,
// KLECX_AUDIENCE=klecx-local and a pair from `generate-signing-key.mjs local`.
//
// Usage (the values come from that environment's settings; never commit them or paste them in chat):
//   export KLECX_API_URL=https://dev.klecx.com KLECX_AUDIENCE=klecx-preview
//   export BACKOFFICE_KEY_ID=… BACKOFFICE_SIGNING_KEY='{"kty":"OKP",…,"d":"…"}'
//   node scripts/admin-call.mjs GET /api/v1/admin/features
//   node scripts/admin-call.mjs PUT /api/v1/admin/features/ai '{"enabled":false,"reason":"provider outage"}'
// Optional: ADMIN_EMAIL (recorded in audit_logs; default owner-cli@localhost),
// ADMIN_REASON (the token's reason), VERCEL_AUTOMATION_BYPASS_SECRET (deployment protection).
//
// The token carries every permission Klecx lists in GET /api/v1/admin/meta, so
// it is as powerful as the Owner: keep the private key off shared machines.
import { createHash, createPrivateKey, randomUUID } from "node:crypto";
import { SignJWT } from "jose";

const [rawMethod = "", rawPath = "", body = ""] = process.argv.slice(2);
const method = rawMethod.toUpperCase();
// Git Bash on Windows rewrites an argument starting with "/" into a Windows path
// ("C:/Program Files/Git/api/v1/..."): keep what starts at /api/v1/admin/.
const at = rawPath.replace(/\\/g, "/").indexOf("/api/v1/admin/");
const path = at >= 0 ? rawPath.replace(/\\/g, "/").slice(at) : rawPath;
const { KLECX_API_URL, KLECX_AUDIENCE, BACKOFFICE_KEY_ID, BACKOFFICE_SIGNING_KEY } = process.env;
if (!/^(GET|POST|PUT|PATCH|DELETE)$/.test(method) || !path.startsWith("/api/v1/admin/")) {
  console.error("Usage: node scripts/admin-call.mjs <GET|POST|PUT|PATCH|DELETE> /api/v1/admin/... ['<json body>']");
  process.exit(1);
}
if (!KLECX_API_URL || !KLECX_AUDIENCE || !BACKOFFICE_KEY_ID || !BACKOFFICE_SIGNING_KEY) {
  console.error("Set KLECX_API_URL, KLECX_AUDIENCE, BACKOFFICE_KEY_ID and BACKOFFICE_SIGNING_KEY first.");
  process.exit(1);
}
const key = createPrivateKey({ key: JSON.parse(BACKOFFICE_SIGNING_KEY), format: "jwk" });

async function call(m, p, b, perms) {
  const now = Math.floor(Date.now() / 1000);
  const write = m !== "GET";
  const token = await new SignJWT({
    email: process.env.ADMIN_EMAIL || "owner-cli@localhost",
    perms,
    htm: m,
    htu: p,
    ...(write ? { bh: createHash("sha256").update(b, "utf8").digest("base64url") } : {}),
    rid: `cli-${randomUUID().slice(0, 8)}`,
    ...(process.env.ADMIN_REASON ? { reason: process.env.ADMIN_REASON } : {}),
  })
    .setProtectedHeader({ alg: "EdDSA", kid: BACKOFFICE_KEY_ID })
    .setIssuer("klecx-backoffice")
    .setAudience(KLECX_AUDIENCE)
    .setSubject("owner-cli")
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .sign(key);
  const headers = { authorization: `Backoffice ${token}` };
  if (write) {
    headers["content-type"] = "application/json";
    headers["idempotency-key"] = randomUUID();
  }
  if (process.env.VERCEL_AUTOMATION_BYPASS_SECRET) {
    headers["x-vercel-protection-bypass"] = process.env.VERCEL_AUTOMATION_BYPASS_SECRET;
  }
  const res = await fetch(new URL(p, KLECX_API_URL), { method: m, headers, ...(write ? { body: b } : {}) });
  return { status: res.status, json: await res.json().catch(() => null) };
}

const meta = await call("GET", "/api/v1/admin/meta", "", []);
if (meta.status !== 200) {
  console.error(`GET /api/v1/admin/meta → ${meta.status}`, JSON.stringify(meta.json));
  process.exit(1);
}
const result = await call(method, path, body, meta.json.data.permissions);
console.log(`${method} ${path} → ${result.status}`);
console.log(JSON.stringify(result.json, null, 2));
process.exit(result.status < 400 ? 0 : 1);
