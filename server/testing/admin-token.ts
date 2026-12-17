import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import { bodyHash, ADMIN_TOKEN_ISSUER } from "@/server/http/admin-token";
import type { BackofficePublicJwk } from "@/server/env";

/**
 * Tests only (Backoffice Step 2.1): a throwaway Ed25519 key pair and a signer
 * that builds the tokens the backoffice sends (`server/klecx/token.ts` there).
 */
export type TestSigningKey = { kid: string; privateKey: KeyObject; publicJwk: BackofficePublicJwk };

export function newTestSigningKey(kid = `test-${randomUUID().slice(0, 8)}`): TestSigningKey {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const jwk = publicKey.export({ format: "jwk" }) as { x: string };
  return { kid, privateKey, publicJwk: { kty: "OKP", crv: "Ed25519", x: jwk.x, kid } };
}

export type AdminTokenOptions = {
  key: TestSigningKey;
  audience: string;
  method: string;
  /** Path + query, as `htu`. */
  path: string;
  /** The exact body string sent ("" or omitted for none). */
  body?: string;
  perms: readonly string[];
  adminId?: string;
  email?: string;
  reason?: string;
  rid?: string;
  jti?: string;
  /** Seconds since the epoch; default now. */
  iat?: number;
  /** Lifetime in seconds; default 60. */
  lifetime?: number;
  issuer?: string;
  /** Override or remove (`null`) the body hash. */
  bh?: string | null;
  /** Backoffice Step 4.1: an approved IP reveal of this user id. */
  ipSubject?: string;
  approvalId?: string;
  /** Backoffice Step 5.2: the `credits` claim (limits and an approved delta). */
  credits?: { limit: number | null; dailyLimit: number | null; approvedDelta?: number };
};

export async function signTestAdminToken(o: AdminTokenOptions): Promise<string> {
  const iat = o.iat ?? Math.floor(Date.now() / 1000);
  const isRead = o.method === "GET" || o.method === "HEAD";
  const bh = o.bh === null ? undefined : (o.bh ?? (isRead && !o.body ? undefined : bodyHash(o.body ?? "")));
  return new SignJWT({
    email: o.email ?? "staff@example.com",
    perms: [...o.perms],
    htm: o.method,
    htu: o.path,
    ...(bh ? { bh } : {}),
    ...(o.reason ? { reason: o.reason } : {}),
    rid: o.rid ?? `bo-req-${randomUUID().slice(0, 8)}`,
    ...(o.ipSubject ? { ipSubject: o.ipSubject } : {}),
    ...(o.approvalId ? { approvalId: o.approvalId } : {}),
    ...(o.credits ? { credits: o.credits } : {}),
  })
    .setProtectedHeader({ alg: "EdDSA", kid: o.key.kid })
    .setIssuer(o.issuer ?? ADMIN_TOKEN_ISSUER)
    .setAudience(o.audience)
    .setSubject(o.adminId ?? "adm_test")
    .setJti(o.jti ?? randomUUID())
    .setIssuedAt(iat)
    .setExpirationTime(iat + (o.lifetime ?? 60))
    .sign(o.key.privateKey);
}
