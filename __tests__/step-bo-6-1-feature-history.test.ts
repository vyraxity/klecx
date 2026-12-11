/**
 * @jest-environment node
 *
 * Backoffice Step 6.1 — read-only feature switch history (`GET /api/v1/admin/features/history`):
 * - returns `FEATURE_PAUSED` / `FEATURE_RESUMED` rows from `audit_logs`, newest first;
 * - filters by switch `key` and paginates with `limit` + `cursor`;
 * - strips unlisted metadata keys and ignores non-feature audit rows;
 * - enforces `features.read` on both the service and the HTTP route;
 * - refuses invalid switch keys with 422.
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { listFeatureFlagHistory, setFeatureFlag } from "@/server/flags";
import { GET as getFeatureHistory } from "@/app/api/v1/admin/features/history/route";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { AdminActor } from "@/server/admin/actor";

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo61-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = `${Date.now().toString().slice(-7)}_${Math.random().toString(36).slice(2, 6)}`;
const adminId = `adm_bo61_${sfx}`;
const adminEmail = `ops_${sfx}@vyraxity.example`;

function makeAdmin(perms: string[]): AdminActor {
  return {
    kind: "admin",
    source: "token",
    adminId,
    email: adminEmail,
    perms: new Set(perms),
    requestId: `req_bo61_${sfx}`,
  };
}

async function callHistory(query = "", perms: string[] = ["features.read"]) {
  const pathWithQuery = `/api/v1/admin/features/history${query}`;
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method: "GET",
    path: pathWithQuery,
    perms,
    adminId,
    email: adminEmail,
  });
  const req = new NextRequest(`http://localhost:3000${pathWithQuery}`, {
    method: "GET",
    headers: { authorization: `Backoffice ${token}` },
  });
  return getFeatureHistory(req, { params: Promise.resolve({}) });
}

beforeAll(() => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.featureFlag.deleteMany({ where: { updatedByAdminId: adminId } });
  await db.auditLog.deleteMany({ where: { adminId } });
});

beforeEach(() => {
  resetInMemoryRateLimits();
});

describe("Backoffice Step 6.1 — listFeatureFlagHistory & GET /api/v1/admin/features/history", () => {
  test("returns FEATURE_PAUSED / FEATURE_RESUMED entries newest first, filtered by key and paginated", async () => {
    const manager = makeAdmin(["features.read", "features.manage"]);
    // Far in the future, so rows other suites write "now" (shared database) never sort ahead of these.
    const baseTime = new Date("2099-01-01T10:00:00.000Z");

    // Seed controlled rows (plus an unrelated audit action and an unknown targetId that must be excluded).
    const r1 = await db.auditLog.create({
      data: {
        actorType: "ADMIN",
        adminId,
        adminEmail,
        action: "FEATURE_PAUSED",
        targetId: "ai",
        metadata: {
          reason: `outage_${sfx}`,
          backofficeRequestId: `req_1_${sfx}`,
          secret: "must-not-leak",
        },
        createdAt: new Date(baseTime.getTime() + 1_000),
      },
    });
    const r2 = await db.auditLog.create({
      data: {
        actorType: "ADMIN",
        adminId,
        adminEmail,
        action: "FEATURE_PAUSED",
        targetId: "signups",
        metadata: {
          reason: `spam_${sfx}`,
          backofficeRequestId: `req_2_${sfx}`,
        },
        createdAt: new Date(baseTime.getTime() + 2_000),
      },
    });
    const r3 = await db.auditLog.create({
      data: {
        actorType: "ADMIN",
        adminId,
        adminEmail,
        action: "FEATURE_RESUMED",
        targetId: "ai",
        metadata: {
          reason: `recovered_${sfx}`,
          backofficeRequestId: `req_3_${sfx}`,
        },
        createdAt: new Date(baseTime.getTime() + 3_000),
      },
    });
    await db.auditLog.create({
      data: {
        actorType: "ADMIN",
        adminId,
        adminEmail,
        action: "USER_SUSPENDED",
        targetId: "ai",
        metadata: { reason: "unrelated action" },
        createdAt: new Date(baseTime.getTime() + 4_000),
      },
    });

    // Filter by key = ai through the HTTP route.
    const aiRes = await callHistory("?key=ai&limit=10");
    expect(aiRes.status).toBe(200);
    const aiBody = (await aiRes.json()) as {
      data: {
        items: Array<{
          id: string;
          key: string;
          action: string;
          reason: string | null;
          byAdminId: string | null;
          byAdminEmail: string | null;
          byUserId: string | null;
          backofficeRequestId: string | null;
          createdAt: string;
        }>;
        nextCursor: string | null;
      };
    };
    const oursAi = aiBody.data.items.filter((i) => i.byAdminId === adminId);
    expect(oursAi.map((i) => i.id)).toEqual([r3.id, r1.id]);
    expect(oursAi[0]).toMatchObject({
      key: "ai",
      action: "FEATURE_RESUMED",
      reason: `recovered_${sfx}`,
      byAdminId: adminId,
      byAdminEmail: adminEmail,
      byUserId: null,
      backofficeRequestId: `req_3_${sfx}`,
    });
    // Allow-list DTO never leaks arbitrary metadata keys like `secret`.
    expect(JSON.stringify(aiBody)).not.toContain("must-not-leak");

    // Cursor pagination across pages of size 1.
    const page1 = await listFeatureFlagHistory(manager, { key: "ai", limit: 1 });
    expect(page1.items).toHaveLength(1);
    expect(page1.items[0]!.id).toBe(r3.id);
    expect(page1.nextCursor).toBeTruthy();

    const page2 = await listFeatureFlagHistory(manager, {
      key: "ai",
      limit: 1,
      cursor: page1.nextCursor!,
    });
    expect(page2.items[0]!.id).toBe(r1.id);

    // Unfiltered returns both `ai` and `signups` (and never `USER_SUSPENDED`).
    const allRes = await callHistory("?limit=50");
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { data: { items: Array<{ id: string; byAdminId: string | null }> } };
    const oursAll = allBody.data.items.filter((i) => i.byAdminId === adminId);
    expect(oursAll.map((i) => i.id)).toEqual([r3.id, r2.id, r1.id]);
  });

  test("records entries written by setFeatureFlag()", async () => {
    const manager = makeAdmin(["features.read", "features.manage"]);
    await setFeatureFlag(manager, "documentReview", { enabled: false, reason: `test_pause_${sfx}` });
    await setFeatureFlag(manager, "documentReview", { enabled: true, reason: `test_resume_${sfx}` });

    const history = await listFeatureFlagHistory(manager, { key: "documentReview", limit: 10 });
    const ours = history.items.filter((i) => i.byAdminId === adminId);
    expect(ours.slice(0, 2).map((i) => ({ action: i.action, reason: i.reason }))).toEqual([
      { action: "FEATURE_RESUMED", reason: `test_resume_${sfx}` },
      { action: "FEATURE_PAUSED", reason: `test_pause_${sfx}` },
    ]);
  });

  test("refuses callers without features.read (service and route)", async () => {
    const noPerm = makeAdmin(["metrics.read"]);
    await expect(listFeatureFlagHistory(noPerm)).rejects.toMatchObject({
      status: 403,
      code: "admin_permission_missing",
    });
    const res = await callHistory("", ["metrics.read"]);
    expect(res.status).toBe(403);
  });

  test("refuses an unknown switch key with 422", async () => {
    const res = await callHistory("?key=nonexistent");
    expect(res.status).toBe(422);
  });
});
