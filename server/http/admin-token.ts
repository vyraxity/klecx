import "server-only";
import { createHash } from "node:crypto";
import { importJWK, jwtVerify, decodeProtectedHeader, type JWK, type KeyObject, type CryptoKey } from "jose";
import { z } from "zod";
import { env } from "@/server/env";
import { log } from "@/server/log";
import { ApiError } from "./errors";
import { getRedisClient } from "./rate-limit";
import type { AdminActor } from "@/server/admin/actor";

/**
 * Backoffice Step 2.1 — verifies `Authorization: Backoffice <jwt>` (guide A2).
 *
 * The backoffice signs one token per request with its Ed25519 key; Klecx holds
 * only the public keys (`BACKOFFICE_PUBLIC_KEYS`, looked up by `kid`). A token
 * is accepted when: the algorithm is EdDSA, the signature matches a known key,
 * `iss` = `klecx-backoffice`, `aud` = `BACKOFFICE_AUDIENCE`, it was issued at
 * most `MAX_TOKEN_LIFETIME_S` before it expires and is within ±30 s of our
 * clock, `htm` / `htu` are this request's method and path (+ query), `bh` is
 * the SHA-256 of this request's body (required for writes), and its `jti` has
 * not been seen in the last 120 s. Anything else: 401 `admin_token_invalid`.
 */

export const ADMIN_TOKEN_SCHEME = "Backoffice";
export const ADMIN_TOKEN_ISSUER = "klecx-backoffice";
export const ADMIN_TOKEN_CLOCK_SKEW_S = 30;
export const MAX_TOKEN_LIFETIME_S = 60;
export const ADMIN_JTI_TTL_S = 120;

const claimsSchema = z.object({
  sub: z.string().min(1).max(128),
  email: z.string().min(3).max(320),
  perms: z.array(z.string().min(1).max(64)).max(200),
  jti: z.string().min(16).max(128),
  iat: z.number().int(),
  exp: z.number().int(),
  htm: z.string().min(3).max(10),
  htu: z.string().min(1).max(2048),
  bh: z.string().min(43).max(64).optional(),
  rid: z.string().min(1).max(128).optional(),
  reason: z.string().max(500).optional(),
  // Backoffice Step 4.1: an approved IP reveal (guide A3). The backoffice adds
  // both only while the approval is valid; `GET /users/:id/sign-in-ips` needs
  // `ipSubject` = that id.
  ipSubject: z.string().min(1).max(128).optional(),
  approvalId: z.string().min(1).max(128).optional(),
  // Backoffice Step 5.2: what this admin may adjust without a second person
  // (their roles' limits, credits; null = nothing without approval), and an
  // approved four-eyes adjustment (`approvalId` + `approvedDelta`). Only
  // `POST /users/:id/credits/adjust` reads it.
  credits: z
    .object({
      limit: z.number().int().min(0).max(1_000_000_000).nullable(),
      dailyLimit: z.number().int().min(0).max(1_000_000_000).nullable(),
      approvedDelta: z.number().int().min(-1_000_000_000).max(1_000_000_000).optional(),
    })
    .strict()
    .optional(),
});

export type AdminTokenFailure =
  | "not_configured"
  | "missing"
  | "malformed"
  | "unknown_key"
  | "bad_signature_or_claims"
  | "bad_claims"
  | "lifetime_too_long"
  | "method_mismatch"
  | "path_mismatch"
  | "body_mismatch"
  | "replayed"
  | "replay_store_unavailable";

export class AdminTokenError extends ApiError {
  constructor(public failure: AdminTokenFailure) {
    super(401, "admin_token_invalid", "Admin token invalid");
    this.name = "AdminTokenError";
  }
}

/** base64url(SHA-256(body)), as the backoffice computes `bh`. */
export function bodyHash(raw: string): string {
  return createHash("sha256").update(raw, "utf8").digest("base64url");
}

// --- keys -------------------------------------------------------------------

type VerifyKey = KeyObject | CryptoKey | Uint8Array;
let keyCache: { source: string; keys: Map<string, Promise<VerifyKey>> } | null = null;

function publicKeys(): Map<string, Promise<VerifyKey>> | null {
  const source = env.BACKOFFICE_PUBLIC_KEYS;
  if (!source || source.length === 0) return null;
  const marker = JSON.stringify(source);
  if (keyCache?.source !== marker) {
    const keys = new Map<string, Promise<VerifyKey>>();
    for (const jwk of source) keys.set(jwk.kid, importJWK(jwk as JWK, "EdDSA") as Promise<VerifyKey>);
    keyCache = { source: marker, keys };
  }
  return keyCache.keys;
}

// --- replay store -------------------------------------------------------------

const memoryJtis = new Map<string, number>();

/** Records `jti`; false if it was already used in the last `ADMIN_JTI_TTL_S`. */
async function claimJti(jti: string): Promise<boolean> {
  const key = `admin:jti:${jti}`;
  const redis = getRedisClient();
  if (redis) {
    try {
      const res = await redis.set(key, "1", { nx: true, ex: ADMIN_JTI_TTL_S });
      return res === "OK";
    } catch {
      // Fail closed: without the replay store a token could be used twice.
      throw new AdminTokenError("replay_store_unavailable");
    }
  }
  if (env.NODE_ENV === "production" && !env.E2E_TEST_MODE) {
    throw new AdminTokenError("replay_store_unavailable");
  }
  const now = Date.now();
  for (const [k, until] of memoryJtis) if (until <= now) memoryJtis.delete(k);
  if (memoryJtis.has(key)) return false;
  memoryJtis.set(key, now + ADMIN_JTI_TTL_S * 1000);
  return true;
}

/** Tests: forget the in-memory `jti`s. */
export function resetAdminJtisForTesting(): void {
  memoryJtis.clear();
  keyCache = null;
}

// --- verification -------------------------------------------------------------

/** Whether the request carries a backoffice token (whatever its validity). */
export function hasAdminToken(req: Request): boolean {
  const header = req.headers.get("authorization") ?? "";
  return header.slice(0, ADMIN_TOKEN_SCHEME.length + 1).toLowerCase() === `${ADMIN_TOKEN_SCHEME.toLowerCase()} `;
}

/**
 * Verifies the request's admin token against this request (`rawBody` = the
 * body exactly as received, "" when there is none). Throws `AdminTokenError`.
 */
export async function verifyAdminToken(req: Request, rawBody: string): Promise<AdminActor> {
  const keys = publicKeys();
  const audience = env.BACKOFFICE_AUDIENCE;
  if (!keys || !audience) throw fail("not_configured");

  const header = req.headers.get("authorization") ?? "";
  if (!hasAdminToken(req)) throw fail("missing");
  const token = header.slice(ADMIN_TOKEN_SCHEME.length + 1).trim();
  if (!token || token.length > 8192) throw fail("malformed");

  let kid: string | undefined;
  try {
    const protectedHeader = decodeProtectedHeader(token);
    if (protectedHeader.alg !== "EdDSA") throw fail("malformed");
    kid = protectedHeader.kid;
  } catch (e) {
    if (e instanceof AdminTokenError) throw e;
    throw fail("malformed");
  }
  const key = kid ? keys.get(kid) : undefined;
  if (!key) throw fail("unknown_key");

  let payload: unknown;
  try {
    ({ payload } = await jwtVerify(token, await key, {
      algorithms: ["EdDSA"],
      issuer: ADMIN_TOKEN_ISSUER,
      audience,
      clockTolerance: ADMIN_TOKEN_CLOCK_SKEW_S,
      requiredClaims: ["iat", "exp", "jti", "sub"],
    }));
  } catch {
    throw fail("bad_signature_or_claims");
  }

  const parsed = claimsSchema.safeParse(payload);
  if (!parsed.success) throw fail("bad_claims");
  const claims = parsed.data;
  if (claims.exp - claims.iat > MAX_TOKEN_LIFETIME_S) throw fail("lifetime_too_long");
  if (claims.iat > Math.floor(Date.now() / 1000) + ADMIN_TOKEN_CLOCK_SKEW_S) throw fail("bad_claims");

  if (claims.htm.toUpperCase() !== req.method.toUpperCase()) throw fail("method_mismatch");
  const url = new URL(req.url);
  if (claims.htu !== `${url.pathname}${url.search}`) throw fail("path_mismatch");
  const isRead = req.method === "GET" || req.method === "HEAD";
  if (!isRead || claims.bh !== undefined || rawBody.length > 0) {
    if (claims.bh !== bodyHash(rawBody)) throw fail("body_mismatch");
  }

  // Last: a token refused for another reason doesn't use up its jti.
  if (!(await claimJti(claims.jti))) throw fail("replayed");

  const idempotencyKey = req.headers.get("idempotency-key")?.trim().slice(0, 128) || undefined;
  return {
    kind: "admin",
    source: "token",
    adminId: claims.sub,
    email: claims.email,
    perms: new Set(claims.perms),
    requestId: claims.rid ?? null,
    ...(claims.reason?.trim() ? { reason: claims.reason.trim() } : {}),
    ...(idempotencyKey ? { idempotencyKey } : {}),
    ...(claims.ipSubject && claims.approvalId
      ? { ipReveal: { subject: claims.ipSubject, approvalId: claims.approvalId } }
      : {}),
    ...(claims.credits
      ? {
          creditAdjust: {
            limit: claims.credits.limit,
            dailyLimit: claims.credits.dailyLimit,
            ...(claims.approvalId && claims.credits.approvedDelta !== undefined
              ? { approval: { id: claims.approvalId, delta: claims.credits.approvedDelta } }
              : {}),
          },
        }
      : {}),
  };
}

function fail(failure: AdminTokenFailure): AdminTokenError {
  // The failure kind only: never the token or its claims.
  log.warn({ failure }, "admin token refused");
  return new AdminTokenError(failure);
}
