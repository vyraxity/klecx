// Backoffice Step 2.1: a new Ed25519 key pair for the backoffice's admin tokens.
//
// Usage: node scripts/generate-signing-key.mjs [local|preview|production]
//
// Prints three values. They go into environment settings, NEVER into git or chat:
//   - BACKOFFICE_SIGNING_KEY (the private JWK) and BACKOFFICE_KEY_ID → the
//     backoffice's environment (Vercel: Preview scoped to `dev`, or Production);
//   - BACKOFFICE_PUBLIC_KEYS (a JSON array with the public JWK) → Klecx's same
//     environment. During a rotation, put the old and the new public key in the array.
// One key pair per environment: a preview key must never sign production tokens
// (the audience check refuses them too). Details: docs/admin-api.md.
import { generateKeyPairSync, randomBytes } from "node:crypto";

const envName = process.argv[2] ?? "local";
if (!["local", "preview", "production"].includes(envName)) {
  console.error("Usage: node scripts/generate-signing-key.mjs [local|preview|production]");
  process.exit(1);
}

const day = new Date().toISOString().slice(0, 10).replace(/-/g, "");
const kid = `bo-${envName}-${day}-${randomBytes(3).toString("hex")}`;
const { publicKey, privateKey } = generateKeyPairSync("ed25519");
const pub = { ...publicKey.export({ format: "jwk" }), kid, alg: "EdDSA", use: "sig" };
const priv = { ...privateKey.export({ format: "jwk" }), kid, alg: "EdDSA", use: "sig" };

console.log(`# Backoffice admin-token key for "${envName}" (kid ${kid}).`);
console.log("# Copy each line into the environment settings named above it. Never commit or paste them in chat.");
console.log("");
console.log("# Backoffice (private: keep it secret)");
console.log(`BACKOFFICE_KEY_ID=${kid}`);
console.log(`BACKOFFICE_SIGNING_KEY='${JSON.stringify(priv)}'`);
console.log("");
console.log(`# Klecx (public; audience BACKOFFICE_AUDIENCE=klecx-${envName})`);
console.log(`BACKOFFICE_PUBLIC_KEYS='${JSON.stringify([pub])}'`);
