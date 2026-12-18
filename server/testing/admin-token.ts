import { generateKeyPairSync, randomUUID, type KeyObject } from "node:crypto";
import { SignJWT } from "jose";
import { NextRequest } from "next/server";
import { env, type BackofficePublicJwk } from "@/server/env";
import type { AdminActor } from "@/server/admin/actor";
import { bodyHash, ADMIN_TOKEN_ISSUER } from "@/server/http/admin-token";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";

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

/**
 * Tests only (Backoffice Step 7.2): a verified backoffice admin, as
 * `verifyAdminToken()` returns it, for calling admin services directly. Every
 * permission unless `perms` is given. Replaces the Klecx `User.role = ADMIN`
 * actors tests used before the cookie path was removed.
 */
export function testAdminActor(
  perms?: readonly string[],
  overrides: Partial<Omit<AdminActor, "kind" | "source">> = {}
): AdminActor {
  return {
    kind: "admin",
    source: "token",
    adminId: "adm_test",
    email: "staff@example.com",
    perms: new Set(perms ?? ADMIN_PERMISSIONS),
    requestId: null,
    ...overrides,
  };
}

let installedKey: { key: TestSigningKey; audience: string } | null = null;

/**
 * Tests only (Backoffice Step 7.2): trusts a fresh test key for admin tokens
 * (`BACKOFFICE_PUBLIC_KEYS` / `BACKOFFICE_AUDIENCE`) until the returned
 * function restores the previous values. Use with `adminRequest()`.
 */
export function installTestAdminKey(audience: NonNullable<typeof env.BACKOFFICE_AUDIENCE> = "klecx-local"): () => void {
  const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
  const saved = { keys: mutableEnv.BACKOFFICE_PUBLIC_KEYS, audience: mutableEnv.BACKOFFICE_AUDIENCE };
  const key = newTestSigningKey();
  installedKey = { key, audience };
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = audience;
  return () => {
    installedKey = null;
    mutableEnv.BACKOFFICE_PUBLIC_KEYS = saved.keys;
    mutableEnv.BACKOFFICE_AUDIENCE = saved.audience;
  };
}

/**
 * Tests only: a request to an admin route carrying a valid backoffice token
 * for exactly this method, path and body (signed with `installTestAdminKey()`'s
 * key). Every permission unless `perms` is given.
 */
export async function adminRequest(
  path: string,
  o: {
    method?: string;
    body?: unknown;
    perms?: readonly string[];
    adminId?: string;
    email?: string;
    reason?: string;
    headers?: Record<string, string>;
  } = {}
): Promise<NextRequest> {
  if (!installedKey) throw new Error("adminRequest() needs installTestAdminKey() first");
  const method = o.method ?? "POST";
  const body = o.body === undefined ? undefined : JSON.stringify(o.body);
  const token = await signTestAdminToken({
    key: installedKey.key,
    audience: installedKey.audience,
    method,
    path,
    body,
    perms: o.perms ?? ADMIN_PERMISSIONS,
    adminId: o.adminId,
    email: o.email,
    reason: o.reason,
  });
  return new NextRequest(`http://localhost:3000${path}`, {
    method,
    headers: { "content-type": "application/json", authorization: `Backoffice ${token}`, ...(o.headers ?? {}) },
    ...(body !== undefined ? { body } : {}),
  });
}
