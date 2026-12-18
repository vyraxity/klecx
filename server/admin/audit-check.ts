import "server-only";
import { appendFileSync, mkdirSync } from "node:fs";
import path from "node:path";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { log } from "@/server/log";
import { captureServerError } from "@/server/monitoring/sentry";
import type { AdminActor } from "./actor";

/**
 * Backoffice Step 7.1 — every admin write is audited (guide A7 rule 5).
 *
 * `route({ admin })` calls `checkAdminWriteAudited()` after a successful
 * write through a backoffice token: an `audit_logs` row of that admin must
 * exist with this request's backoffice request id (`rid`), or with its
 * idempotency key (a retried write answers the first result and writes no new
 * row). Without either, any row of that admin written during the request
 * counts.
 *
 * A write that changed nothing (`markAdminWriteUnchanged()`) needs no row.
 *
 * - In tests (`NODE_ENV = test`) a missing row throws, so every test that
 *   calls an admin write route also checks that it is audited.
 * - Elsewhere it never fails the request (the change is already made): it logs
 *   an error and reports it to Sentry, so a forgotten audit row is seen.
 */

export class AdminWriteNotAuditedError extends Error {
  constructor(public route: string) {
    super(`Admin write ${route} wrote no audit_logs row`);
    this.name = "AdminWriteNotAuditedError";
  }
}

/**
 * The smallest UUID v7 for `ms` (audit ids are UUID v7, ordered by time), so
 * the lookup reads the primary key index from that moment on.
 */
export function uuidV7LowerBound(ms: number): string {
  const hex = Math.max(0, Math.floor(ms)).toString(16).padStart(12, "0").slice(-12);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-7000-8000-000000000000`;
}

/** Whether `admin` wrote an `audit_logs` row for this request (started at `startedAt`). */
export async function adminWriteAudited(admin: AdminActor, startedAt: number): Promise<boolean> {
  if (!admin.adminId) return true; // dev-cookie path: not a backoffice write
  const keys: object[] = [];
  if (admin.requestId) keys.push({ metadata: { path: ["backofficeRequestId"], equals: admin.requestId } });
  if (admin.idempotencyKey) keys.push({ metadata: { path: ["idempotencyKey"], equals: admin.idempotencyKey } });
  // A replay of an earlier write finds that write's row, which may be older
  // than this request: with an id or key, look back a day (the idempotency
  // windows are shorter); without one, only this request's own rows count.
  const since = keys.length > 0 ? startedAt - 24 * 60 * 60 * 1000 : startedAt - 5_000;
  const row = await db.auditLog.findFirst({
    where: {
      id: { gte: uuidV7LowerBound(since) },
      actorType: "ADMIN",
      adminId: admin.adminId,
      ...(keys.length > 0 ? { OR: keys } : {}),
    },
    select: { id: true },
  });
  return row !== null;
}

export async function checkAdminWriteAudited(
  admin: AdminActor,
  route: { method: string; path: string; pathname: string; requestId: string },
  startedAt: number
): Promise<void> {
  if (admin.source !== "token") return;
  if (route.method === "GET" || route.method === "HEAD") return;
  if (admin.writeUnchanged) return;
  const audited = await adminWriteAudited(admin, startedAt);
  const name = `${route.method} ${route.path}`;
  if (audited) {
    recordAuditedWrite(`${route.method} ${route.pathname}`);
    return;
  }
  if (env.NODE_ENV === "test") throw new AdminWriteNotAuditedError(name);
  const err = new AdminWriteNotAuditedError(name);
  log.error(
    { requestId: route.requestId, route: name, adminId: admin.adminId, backofficeRequestId: admin.requestId },
    "admin write not audited"
  );
  captureServerError(err, { requestId: route.requestId, route: route.path });
}

/**
 * Tests only: with `ADMIN_AUDIT_RECORD_DIR` set (`npm run check:admin-audit`),
 * each audited write route is appended to a file there, so the script can list
 * the write routes no test called successfully.
 */
function recordAuditedWrite(name: string): void {
  const dir = process.env.ADMIN_AUDIT_RECORD_DIR;
  if (env.NODE_ENV !== "test" || !dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    appendFileSync(path.join(dir, `${process.pid}.txt`), `${name}\n`);
  } catch {
    // A recording problem must not fail the test that called the route.
  }
}
