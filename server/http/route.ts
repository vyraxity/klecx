import "server-only";
import { NextRequest, NextResponse } from "next/server";
import { z, ZodTypeAny } from "zod";
import { ApiError, Errors } from "./errors";
import { limit, type RateLimitPolicy } from "./rate-limit";
import { getActor, type Actor } from "@/server/auth/session";
import { env } from "@/server/env";
import { log, errInfo } from "@/server/log";
import { captureServerError } from "@/server/monitoring/sentry";
import {
  MAX_JSON_BODY_BYTES,
  isAllowedRequestOrigin,
  sanitizeJsonStrings,
} from "@/lib/security/input";
import { DELETED_USER_NAME, localizeDeletedUserNames } from "@/lib/users/deleted-user";
import type { AdminPermission } from "@/lib/admin/permissions";
import { devCookieAdmin, type AdminActor } from "@/server/admin/actor";
import { hasAdminToken, verifyAdminToken } from "./admin-token";
import { checkAdminWriteAudited } from "@/server/admin/audit-check";

/** `admin:` value for a route any valid backoffice token may call (`GET /api/v1/admin/meta`). */
export const ANY_ADMIN = "any" as const;
export type AdminRequirement = AdminPermission | typeof ANY_ADMIN;

export type Ctx<B, Q, P, A extends AdminRequirement | undefined = undefined> = {
  req: NextRequest;
  /** The signed-in Klecx account. Not set on admin routes (`admin:`), which use `admin`. */
  actor: Actor;
  /** Backoffice Step 2.1: the verified admin, on routes declared with `admin:`. */
  admin: A extends AdminRequirement ? AdminActor : undefined;
  body: B;
  query: Q;
  params: P;
  requestId: string;
};

/** A route handler; admin routes carry the permission they need (read by the coverage tests). */
export type RouteHandler<P> = ((
  req: NextRequest,
  context?: { params?: Promise<P> | P }
) => Promise<Response>) & {
  adminPermission?: AdminRequirement;
  /** The answer's allow-list, when the route declares one (the privacy test reads it). */
  responseSchema?: ZodTypeAny;
};

/** Backoffice Step 2.1: the admin route answer when the permission is missing. */
export function adminPermissionMissing(permission: AdminPermission) {
  return new ApiError(403, "admin_permission_missing", "Admin permission missing", { permission });
}

/**
 * Who calls an admin route: a valid backoffice token (with any other
 * `Authorization` header refused), or, outside production and without a
 * token, a signed-in Klecx account with `role = ADMIN` (until Backoffice Step 7.2).
 */
async function resolveAdmin(req: NextRequest, rawBody: string, permission: AdminRequirement): Promise<AdminActor> {
  let admin: AdminActor | null;
  if (hasAdminToken(req) || env.NODE_ENV === "production") {
    admin = await verifyAdminToken(req, rawBody);
  } else {
    const actor = await getActor(req, { disableCookieCache: true });
    if (!actor) throw Errors.unauthorized();
    if (!isAllowedRequestOrigin(req, env.APP_URL)) {
      throw Errors.forbidden("Cross-site request refused", "origin_mismatch");
    }
    admin = devCookieAdmin(actor);
    if (!admin) throw Errors.forbidden("Admin role required");
  }
  if (permission !== ANY_ADMIN && !admin.perms.has(permission)) throw adminPermissionMissing(permission);
  return admin;
}

export function clearResponseAuthCookies(res: NextResponse) {
  const cookieNames = [
    "better-auth.session_token",
    "__Secure-better-auth.session_token",
    "better-auth.session_data",
    "__Secure-better-auth.session_data",
    "better-auth.dont_remember",
    "__Secure-better-auth.dont_remember",
  ];
  for (const name of cookieNames) {
    res.cookies.delete(name);
    res.cookies.set(name, "", {
      maxAge: 0,
      path: "/",
      expires: new Date(0),
    });
  }
}

/** Requests slower than this are logged as warnings (streams log when they start answering). */
const SLOW_REQUEST_MS = 10_000;

const UUIDISH = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** `/api/v1/workspaces/0196…/members/u_12` → `/api/v1/workspaces/:id/members/:id`. */
export function routePattern(pathname: string): string {
  return pathname
    .split("/")
    .map((seg, i, all) => {
      if (!seg || i < 3) return seg;
      if (UUIDISH.test(seg) || /\d/.test(seg) || (seg.length > 20 && /^[\w-]+$/.test(seg))) return ":id";
      return all[i - 1] === "linked-accounts" || all[i - 1] === "s" ? ":id" : seg;
    })
    .join("/");
}

function payloadTooLarge() {
  return new ApiError(413, "payload_too_large", "Request body is too large", {
    maxBytes: MAX_JSON_BODY_BYTES,
  });
}

export function route<
  B extends ZodTypeAny = z.ZodUndefined,
  Q extends ZodTypeAny = z.ZodUndefined,
  P = Record<string, string>,
  const A extends AdminRequirement | undefined = undefined,
>(opts: {
  auth?: "required" | "optional"; // default "required"
  disableCookieCache?: boolean;
  /**
   * Backoffice Step 2.1: an admin route (`/api/v1/admin/*`). Requires a valid
   * `Authorization: Backoffice <jwt>` carrying this permission (no cookie
   * session, no origin check); the handler gets `admin`, not `actor`.
   * `ANY_ADMIN` = any valid token. List the route in `server/admin/routes.ts`.
   */
  admin?: A;
  /**
   * The answer's allow-list (admin routes must declare one, Backoffice guide
   * A4): the handler's result is parsed with it, so keys it doesn't list are dropped.
   */
  response?: ZodTypeAny;
  body?: B;
  query?: Q;
  rateLimit?: {
    policy: RateLimitPolicy;
    key: (c: Ctx<z.infer<B>, z.infer<Q>, P, A>) => string;
  };
  handler: (c: Ctx<z.infer<B>, z.infer<Q>, P, A>) => Promise<unknown | Response>;
}): RouteHandler<P> {
  const handlerFn = async (
    req: NextRequest,
    context?: { params?: Promise<P> | P }
  ): Promise<Response> => {
    const requestId = req.headers.get("x-request-id") ?? crypto.randomUUID();
    const started = Date.now();
    // Step 10.2: the path pattern, not the URL (ids and query strings stay out of the logs).
    const path = routePattern(req.nextUrl.pathname);
    let userId: string | undefined;
    let admin: AdminActor | undefined;
    const done = (res: Response) => {
      const ms = Date.now() - started;
      const line = {
        requestId,
        method: req.method,
        path,
        status: res.status,
        ms,
        ...(userId ? { userId } : {}),
        ...(admin ? { adminId: admin.adminId ?? "dev-cookie", ...(admin.requestId ? { backofficeRequestId: admin.requestId } : {}) } : {}),
      };
      if (res.status >= 500) log.error(line, "request failed");
      else if (ms > SLOW_REQUEST_MS) log.warn(line, "slow request");
      else log.info(line, "request");
      return res;
    };
    try {
      let actor: Actor | null = null;
      // Admin routes read the body first: the token signs its hash.
      let adminRawBody: string | undefined;
      if (opts.admin) {
        adminRawBody = req.method === "GET" || req.method === "HEAD" ? "" : await readRawBody(req);
        admin = await resolveAdmin(req, adminRawBody, opts.admin);
        userId = admin.userId;
      } else {
        // Step 10.1: a cookie-authenticated change must come from our own origin.
        if (!isAllowedRequestOrigin(req, env.APP_URL)) {
          throw Errors.forbidden("Cross-site request refused", "origin_mismatch");
        }

        actor = await getActor(req, { disableCookieCache: opts.disableCookieCache }); // session cookie OR Bearer token
        userId = actor?.userId;
        if ((opts.auth ?? "required") === "required" && !actor) {
          throw Errors.unauthorized();
        }
      }

      let parsedBody: z.infer<B> = undefined as z.infer<B>;
      if (opts.body) {
        let rawJson: unknown = {};
        // Step 10.1: JSON bodies are capped at 1 MB (uploads never carry the file).
        const declared = Number(req.headers.get("content-length") ?? "0");
        if (declared > MAX_JSON_BODY_BYTES) throw payloadTooLarge();
        if (adminRawBody !== undefined || typeof req.text === "function") {
          const rawText = adminRawBody ?? (await req.text());
          if (Buffer.byteLength(rawText, "utf8") > MAX_JSON_BODY_BYTES) {
            throw payloadTooLarge();
          }
          if (rawText.trim().length > 0) {
            try {
              rawJson = JSON.parse(rawText);
            } catch {
              throw Errors.badRequest("Malformed JSON");
            }
          }
        } else {
          rawJson = await req.json().catch(() => ({}));
        }
        // NUL and other control characters never reach a service.
        const bodyResult = opts.body.safeParse(sanitizeJsonStrings(rawJson));
        if (!bodyResult.success) {
          throw Errors.validation(bodyResult.error.flatten());
        }
        parsedBody = bodyResult.data as z.infer<B>;
      }

      let parsedQuery: z.infer<Q> = undefined as z.infer<Q>;
      if (opts.query) {
        const rawQuery = sanitizeJsonStrings(
          Object.fromEntries(req.nextUrl.searchParams)
        );
        const queryResult = opts.query.safeParse(rawQuery);
        if (!queryResult.success) {
          throw Errors.validation(queryResult.error.flatten());
        }
        parsedQuery = queryResult.data as z.infer<Q>;
      }

      const resolvedParams = context?.params
        ? await context.params
        : ({} as P);

      const ctx = {
        req,
        actor: actor as Actor,
        admin: admin as Ctx<z.infer<B>, z.infer<Q>, P, A>["admin"],
        body: parsedBody,
        query: parsedQuery,
        params: resolvedParams,
        requestId,
      } satisfies Ctx<z.infer<B>, z.infer<Q>, P, A>;

      if (opts.rateLimit) {
        await limit(opts.rateLimit.policy, opts.rateLimit.key(ctx));
      } else if (admin) {
        await limit("admin:default", admin.adminId ?? `dev:${admin.userId}`);
      } else if (actor) {
        await limit("api:default", actor.userId);
      }

      const out = await opts.handler(ctx);

      // Backoffice Step 7.1: a successful admin write must have written its
      // audit row (A7 rule 5). Throws only in tests; logs and reports elsewhere.
      if (admin && (!(out instanceof Response) || out.ok)) {
        await checkAdminWriteAudited(admin, { method: req.method, path, pathname: req.nextUrl.pathname, requestId }, started);
      }

      if (out instanceof Response) {
        out.headers.set("x-request-id", requestId);
        return done(out);
      }

      const data = opts.response ? opts.response.parse(out) : out;
      return done(
        NextResponse.json(
          // Admin answers are English (the backoffice is English only).
          { data: opts.admin ? data : await localizeDeletedUsers(data) },
          { headers: { "x-request-id": requestId } }
        )
      );
    } catch (e) {
      const err =
        e instanceof ApiError
          ? e
          : new ApiError(500, "internal_error", "Something went wrong");

      if (!(e instanceof ApiError)) {
        log.error({ requestId, path, err: errInfo(e) }, "unhandled error");
        captureServerError(e, { requestId, userId, route: path });
      }

      const headers: Record<string, string> = { "x-request-id": requestId };
      if (
        err.status === 429 &&
        err.details &&
        typeof err.details === "object" &&
        "retryAfter" in err.details &&
        typeof (err.details as { retryAfter?: unknown }).retryAfter === "number"
      ) {
        headers["Retry-After"] = String(
          (err.details as { retryAfter: number }).retryAfter
        );
      }

      const res = NextResponse.json(
        {
          error: {
            code: err.code,
            message: err.message,
            ...(err.details !== undefined ? { details: err.details } : {}),
            requestId,
          },
        },
        { status: err.status, headers }
      );

      if (err.status === 401 && !opts.admin) {
        clearResponseAuthCookies(res);
      }

      return done(res);
    }
  };
  return Object.assign(handlerFn, {
    ...(opts.admin ? { adminPermission: opts.admin as AdminRequirement } : {}),
    ...(opts.response ? { responseSchema: opts.response } : {}),
  });
}

/** The body as received, capped like JSON bodies (admin routes: the token signs its hash). */
async function readRawBody(req: NextRequest): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > MAX_JSON_BODY_BYTES) throw payloadTooLarge();
  const raw = typeof req.text === "function" ? await req.text() : "";
  if (Buffer.byteLength(raw, "utf8") > MAX_JSON_BODY_BYTES) throw payloadTooLarge();
  return raw;
}

/**
 * An erased account's stored name is English ("Deleted user"); show it in
 * the viewer's language. The locale lookup only runs when the answer
 * contains that name.
 */
async function localizeDeletedUsers<T>(out: T): Promise<T> {
  if (out === null || typeof out !== "object") return out;
  let text: string | undefined;
  try {
    text = JSON.stringify(out);
  } catch {
    return out;
  }
  if (!text?.includes(`"${DELETED_USER_NAME}"`)) return out;
  try {
    const { getTranslations } = await import("next-intl/server");
    const t = await getTranslations("User");
    return localizeDeletedUserNames(out, t("deletedUser"));
  } catch {
    return out;
  }
}
