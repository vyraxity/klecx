/**
 * @jest-environment node
 *
 * Backoffice Step 4.6 — collaborator-limit grace periods (`ADMIN_CONSOLE.md` §8):
 * - `extendGrace()` and `countPlanLimitSuspendedCollaborators()` in `server/services/member-limits.ts`;
 * - `listMemberLimitGraces()`, `adminExtendMemberLimitGrace()`, `adminRestoreMemberLimit()` in
 *   `server/services/admin-member-limits.ts`;
 * - `GET /api/v1/admin/member-limit-graces`,
 *   `POST /api/v1/admin/users/:id/member-limit-grace/extend`,
 *   `POST /api/v1/admin/users/:id/member-limit-grace/restore`.
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ApiError } from "@/server/http/errors";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import type { AdminActor } from "@/server/admin/actor";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import {
  countPlanLimitSuspendedCollaborators,
  extendGrace,
  enforceMemberLimit,
  restoreWithinLimit,
  startOverLimitGrace,
} from "@/server/services/member-limits";
import {
  adminExtendMemberLimitGrace,
  adminRestoreMemberLimit,
  listMemberLimitGraces,
} from "@/server/services/admin-member-limits";
import { GET as listRoute } from "@/app/api/v1/admin/member-limit-graces/route";
import { POST as extendRoute } from "@/app/api/v1/admin/users/[id]/member-limit-grace/extend/route";
import { POST as restoreRoute } from "@/app/api/v1/admin/users/[id]/member-limit-grace/restore/route";

jest.mock("../server/email/send", () => {
  const actual = jest.requireActual("../server/email/send");
  return { ...actual, sendEmail: jest.fn(async () => ({ success: true, id: "mock" })) };
});

const DAY_MS = 24 * 60 * 60 * 1000;
const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo46-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };

const sfx = `${Date.now().toString().slice(-6)}_${Math.random().toString(36).slice(2, 6)}`;
const ownerActiveId = `bo46_owner_act_${sfx}`;
const ownerEnforcedId = `bo46_owner_enf_${sfx}`;
const ownerDeletedId = `bo46_owner_del_${sfx}`;
const ownerNoGraceId = `bo46_owner_none_${sfx}`;
const member1Id = `bo46_m1_${sfx}`;
const member2Id = `bo46_m2_${sfx}`;
const member3Id = `bo46_m3_${sfx}`;
const memberDeletedId = `bo46_mdel_${sfx}`;

const allUserIds = [
  ownerActiveId,
  ownerEnforcedId,
  ownerDeletedId,
  ownerNoGraceId,
  member1Id,
  member2Id,
  member3Id,
  memberDeletedId,
];

function makeAdmin(perms: string[], extras: Partial<AdminActor> = {}): AdminActor {
  return {
    kind: "admin",
    source: "token",
    adminId: `adm_bo46_${sfx}`,
    email: "support@backoffice.example.com",
    perms: new Set(perms),
    requestId: `req_bo46_${sfx}`,
    ...extras,
  };
}

beforeAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;

  await db.user.createMany({
    data: [
      { id: ownerActiveId, email: `active.${sfx}@example.com`, name: "Active Owner", emailVerified: true },
      { id: ownerEnforcedId, email: `enforced.${sfx}@example.com`, name: "Enforced Owner", emailVerified: true },
      { id: ownerDeletedId, email: `deleted.${sfx}@example.com`, name: "Deleted Owner", emailVerified: true, deletedAt: new Date() },
      { id: ownerNoGraceId, email: `nograce.${sfx}@example.com`, name: "No Grace Owner", emailVerified: true },
      { id: member1Id, email: `m1.${sfx}@example.com`, name: "Member One", emailVerified: true },
      { id: member2Id, email: `m2.${sfx}@example.com`, name: "Member Two", emailVerified: true },
      { id: member3Id, email: `m3.${sfx}@example.com`, name: "Member Three", emailVerified: true },
      { id: memberDeletedId, email: `mdel.${sfx}@example.com`, name: "Deleted Member", emailVerified: true, deletedAt: new Date() },
    ],
  });

  // Active grace owner: FREE plan (limit 2), 3 active collaborators in one workspace.
  const wsActive = await db.workspace.create({
    data: { id: `bo46_ws_act_${sfx}`, ownerId: ownerActiveId, title: "Active Grace Workspace" },
  });
  await db.workspaceMember.createMany({
    data: [
      { workspaceId: wsActive.id, userId: member1Id, role: "EDITOR", invitedById: ownerActiveId },
      { workspaceId: wsActive.id, userId: member2Id, role: "EDITOR", invitedById: ownerActiveId },
      { workspaceId: wsActive.id, userId: member3Id, role: "VIEWER", invitedById: ownerActiveId },
      // Suspended because their own account was deleted — must NOT count as PLAN_LIMIT suspended.
      { workspaceId: wsActive.id, userId: memberDeletedId, role: "VIEWER", invitedById: ownerActiveId, suspendedAt: new Date(), suspendedReason: "account_deleted" },
    ],
  });
  await startOverLimitGrace(ownerActiveId, 2);

  // Enforced grace owner: workspace + project with 3 collaborators, grace already ended and enforced.
  const wsEnf = await db.workspace.create({
    data: { id: `bo46_ws_enf_${sfx}`, ownerId: ownerEnforcedId, title: "Enforced Grace Workspace" },
  });
  const projEnf = await db.project.create({
    data: { id: `bo46_proj_enf_${sfx}`, ownerId: ownerEnforcedId, name: "Enforced Grace Project" },
  });
  await db.workspaceMember.createMany({
    data: [
      { workspaceId: wsEnf.id, userId: member1Id, role: "EDITOR", invitedById: ownerEnforcedId, createdAt: new Date(Date.now() - 30_000) },
      { workspaceId: wsEnf.id, userId: member2Id, role: "EDITOR", invitedById: ownerEnforcedId, createdAt: new Date(Date.now() - 20_000) },
      { workspaceId: wsEnf.id, userId: member3Id, role: "VIEWER", invitedById: ownerEnforcedId, createdAt: new Date(Date.now() - 10_000) },
    ],
  });
  // member3 is also in the project — should still count as 1 distinct suspended person.
  await db.projectMember.create({
    data: { projectId: projEnf.id, userId: member3Id, role: "VIEWER", invitedById: ownerEnforcedId, createdAt: new Date(Date.now() - 10_000) },
  });
  const past = new Date(Date.now() - 2 * DAY_MS);
  await db.memberLimitGrace.create({
    data: { ownerId: ownerEnforcedId, limit: 2, graceEndsAt: past, enforcedAt: new Date(Date.now() - DAY_MS) },
  });
  await enforceMemberLimit(ownerEnforcedId);
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.auditLog.deleteMany({ where: { targetId: { in: allUserIds } } });
  await db.notification.deleteMany({ where: { userId: { in: allUserIds } } });
  await db.memberLimitGrace.deleteMany({ where: { ownerId: { in: allUserIds } } });
  await db.workspace.deleteMany({ where: { ownerId: { in: allUserIds } } });
  await db.project.deleteMany({ where: { ownerId: { in: allUserIds } } });
  await db.subscription.deleteMany({ where: { userId: { in: allUserIds } } });
  await db.user.deleteMany({ where: { id: { in: allUserIds } } });
});

beforeEach(() => {
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
});

describe("Backoffice Step 4.6 — extendGrace() & countPlanLimitSuspendedCollaborators()", () => {
  it("counts distinct PLAN_LIMIT suspended people and ignores account_deleted suspensions", async () => {
    expect(await countPlanLimitSuspendedCollaborators(ownerActiveId)).toBe(0);
    expect(await countPlanLimitSuspendedCollaborators(ownerEnforcedId)).toBe(1);
  });

  it("extends an active grace period by the requested days", async () => {
    const before = await db.memberLimitGrace.findUniqueOrThrow({ where: { ownerId: ownerActiveId } });
    const res = await extendGrace(ownerActiveId, 7);
    expect(res.daysAdded).toBe(7);
    expect(res.previousGraceEndsAt.getTime()).toBe(before.graceEndsAt.getTime());
    expect(res.graceEndsAt.getTime() - before.graceEndsAt.getTime()).toBe(7 * DAY_MS);
  });

  it("extends an overdue unenforced grace from now so the owner gets the full days", async () => {
    const now = new Date();
    const past = new Date(now.getTime() - 3 * DAY_MS);
    await db.memberLimitGrace.upsert({
      where: { ownerId: ownerNoGraceId },
      create: { ownerId: ownerNoGraceId, limit: 2, graceEndsAt: past, enforcedAt: null },
      update: { graceEndsAt: past, enforcedAt: null },
    });
    try {
      const res = await extendGrace(ownerNoGraceId, 10, now);
      expect(res.graceEndsAt.getTime()).toBe(now.getTime() + 10 * DAY_MS);
    } finally {
      await db.memberLimitGrace.deleteMany({ where: { ownerId: ownerNoGraceId } });
    }
  });

  it("rejects invalid days, missing grace, and already-enforced grace", async () => {
    await expect(extendGrace(ownerActiveId, 0)).rejects.toMatchObject({ status: 422 });
    await expect(extendGrace(ownerActiveId, 31)).rejects.toMatchObject({ status: 422 });
    await expect(extendGrace(ownerActiveId, 2.5)).rejects.toMatchObject({ status: 422 });
    await expect(extendGrace(ownerNoGraceId, 5)).rejects.toMatchObject({ status: 404 });
    await expect(extendGrace(ownerEnforcedId, 5)).rejects.toMatchObject({
      status: 409,
      code: "grace_already_enforced",
    });
  });
});

describe("Backoffice Step 4.6 — admin-member-limits service", () => {
  it("lists active and enforced graces with counts and PII gating", async () => {
    const noPii = await listMemberLimitGraces(makeAdmin(["users.read"]));
    expect(noPii.hasPii).toBe(false);
    expect(noPii.counts.active).toBeGreaterThanOrEqual(1);
    expect(noPii.counts.enforced).toBeGreaterThanOrEqual(1);
    const activeRow = noPii.items.find((i) => i.ownerId === ownerActiveId);
    expect(activeRow).toBeDefined();
    expect(activeRow!.ownerName).toBeNull();
    expect(activeRow!.ownerEmailMasked).toBe(true);
    expect(activeRow!.ownerEmail).not.toContain(ownerActiveId);
    expect(activeRow!.collaborators).toBe(3);
    expect(activeRow!.limit).toBe(2);
    expect(activeRow!.suspendedMembersCount).toBe(0);
    expect(activeRow!.state).toBe("active");

    const withPii = await listMemberLimitGraces(makeAdmin(["users.read", "users.pii"]), { state: "enforced" });
    expect(withPii.hasPii).toBe(true);
    const enfRow = withPii.items.find((i) => i.ownerId === ownerEnforcedId);
    expect(enfRow).toBeDefined();
    expect(enfRow!.ownerName).toBe("Enforced Owner");
    expect(enfRow!.ownerEmail).toBe(`enforced.${sfx}@example.com`);
    expect(enfRow!.ownerEmailMasked).toBe(false);
    expect(enfRow!.suspendedMembersCount).toBe(1);
    expect(enfRow!.state).toBe("enforced");
    expect(withPii.items.every((i) => i.state === "enforced")).toBe(true);
  });

  it("refuses list without users.read and writes without collaborators.manage", async () => {
    await expect(listMemberLimitGraces(makeAdmin([]))).rejects.toBeInstanceOf(ApiError);
    await expect(
      adminExtendMemberLimitGrace(makeAdmin(["users.read"]), ownerActiveId, { days: 5, reason: "help" })
    ).rejects.toMatchObject({ status: 403, code: "admin_permission_missing" });
    await expect(
      adminRestoreMemberLimit(makeAdmin(["users.read"]), ownerEnforcedId, { reason: "help" })
    ).rejects.toMatchObject({ status: 403, code: "admin_permission_missing" });
  });

  it("extends grace via adminExtendMemberLimitGrace and writes an audit row", async () => {
    const res = await adminExtendMemberLimitGrace(
      makeAdmin(["collaborators.manage"], { reason: "token reason fallback" }),
      ownerActiveId,
      { days: 5 }
    );
    expect(res.daysAdded).toBe(5);
    const audit = await db.auditLog.findFirst({
      where: { targetId: ownerActiveId, action: "ADMIN_EXTEND_MEMBER_LIMIT_GRACE" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorType).toBe("ADMIN");
    expect((audit!.metadata as Record<string, unknown>).reason).toBe("token reason fallback");
    expect((audit!.metadata as Record<string, unknown>).days).toBe(5);
  });

  it("refuses extend/restore without a reason, for deleted accounts, or for unknown users", async () => {
    const mgr = makeAdmin(["collaborators.manage"]);
    await expect(adminExtendMemberLimitGrace(mgr, ownerActiveId, { days: 5 })).rejects.toMatchObject({ status: 422 });
    await expect(adminExtendMemberLimitGrace(mgr, ownerDeletedId, { days: 5, reason: "test reason" })).rejects.toMatchObject({
      status: 409,
      code: "account_deleted",
    });
    await expect(adminExtendMemberLimitGrace(mgr, "nonexistent_user", { days: 5, reason: "test reason" })).rejects.toMatchObject({
      status: 404,
    });
    await expect(adminRestoreMemberLimit(mgr, ownerDeletedId, { reason: "test reason" })).rejects.toMatchObject({
      status: 409,
      code: "account_deleted",
    });
    await expect(adminRestoreMemberLimit(mgr, ownerNoGraceId, { reason: "test reason" })).rejects.toMatchObject({
      status: 404,
    });
  });

  it("restores suspended members within the owner's plan limit via restoreWithinLimit() and writes an audit row", async () => {
    // Upgrade ownerEnforcedId to PRO (limit 3) so restoreWithinLimit() brings member3 back.
    await db.subscription.upsert({
      where: { userId: ownerEnforcedId },
      create: {
        userId: ownerEnforcedId,
        plan: "PRO",
        interval: "month",
        status: "ACTIVE",
        currentPeriodEnd: new Date(Date.now() + 30 * DAY_MS),
      },
      update: { plan: "PRO", interval: "month", status: "ACTIVE", currentPeriodEnd: new Date(Date.now() + 30 * DAY_MS) },
    });

    const res = await adminRestoreMemberLimit(
      makeAdmin(["collaborators.manage"]),
      ownerEnforcedId,
      { reason: "Owner upgraded; restore suspended collaborator" }
    );
    expect(res.ownerId).toBe(ownerEnforcedId);
    // member3 had 2 suspended rows (1 workspace + 1 project).
    expect(res.restoredCount).toBe(2);
    expect(await countPlanLimitSuspendedCollaborators(ownerEnforcedId)).toBe(0);
    expect(await db.memberLimitGrace.findUnique({ where: { ownerId: ownerEnforcedId } })).toBeNull();

    const audit = await db.auditLog.findFirst({
      where: { targetId: ownerEnforcedId, action: "ADMIN_RESTORE_MEMBER_LIMIT" },
      orderBy: { createdAt: "desc" },
    });
    expect(audit).not.toBeNull();
    expect(audit!.actorType).toBe("ADMIN");
    expect((audit!.metadata as Record<string, unknown>).restoredCount).toBe(2);
  });
});

describe("Backoffice Step 4.6 — admin HTTP routes", () => {
  it("serves GET /api/v1/admin/member-limit-graces and rejects missing token / wrong audience / wrong permission", async () => {
    const noToken = await listRoute(new NextRequest("http://localhost:3000/api/v1/admin/member-limit-graces"), {
      params: Promise.resolve({}),
    });
    expect(noToken.status).toBe(401);

    const wrongAudToken = await signTestAdminToken({
      key,
      audience: "klecx-production",
      method: "GET",
      path: "/api/v1/admin/member-limit-graces",
      perms: ["users.read"],
    });
    const wrongAud = await listRoute(
      new NextRequest("http://localhost:3000/api/v1/admin/member-limit-graces", {
        headers: { authorization: `Backoffice ${wrongAudToken}` },
      }),
      { params: Promise.resolve({}) }
    );
    expect(wrongAud.status).toBe(401);

    const noPermToken = await signTestAdminToken({
      key,
      audience: AUDIENCE,
      method: "GET",
      path: "/api/v1/admin/member-limit-graces",
      perms: ["support.read"],
    });
    const noPerm = await listRoute(
      new NextRequest("http://localhost:3000/api/v1/admin/member-limit-graces", {
        headers: { authorization: `Backoffice ${noPermToken}` },
      }),
      { params: Promise.resolve({}) }
    );
    expect(noPerm.status).toBe(403);

    const okToken = await signTestAdminToken({
      key,
      audience: AUDIENCE,
      method: "GET",
      path: "/api/v1/admin/member-limit-graces?state=active",
      perms: ["users.read", "users.pii"],
    });
    const okRes = await listRoute(
      new NextRequest("http://localhost:3000/api/v1/admin/member-limit-graces?state=active", {
        headers: { authorization: `Backoffice ${okToken}` },
      }),
      { params: Promise.resolve({}) }
    );
    expect(okRes.status).toBe(200);
    const json = await okRes.json();
    expect(json.data.items.some((i: { ownerId: string }) => i.ownerId === ownerActiveId)).toBe(true);
  });

  it("serves POST extend and POST restore through signed tokens", async () => {
    const extendPath = `/api/v1/admin/users/${ownerActiveId}/member-limit-grace/extend`;
    const extendBody = JSON.stringify({ days: 3, reason: "HTTP route extension" });
    const extendToken = await signTestAdminToken({
      key,
      audience: AUDIENCE,
      method: "POST",
      path: extendPath,
      body: extendBody,
      perms: ["collaborators.manage"],
    });
    const extendRes = await extendRoute(
      new NextRequest(`http://localhost:3000${extendPath}`, {
        method: "POST",
        headers: { authorization: `Backoffice ${extendToken}`, "content-type": "application/json" },
        body: extendBody,
      }),
      { params: Promise.resolve({ id: ownerActiveId }) }
    );
    expect(extendRes.status).toBe(200);
    expect((await extendRes.json()).data.daysAdded).toBe(3);

    const restorePath = `/api/v1/admin/users/${ownerActiveId}/member-limit-grace/restore`;
    const restoreBody = JSON.stringify({ reason: "HTTP route restore" });
    const restoreToken = await signTestAdminToken({
      key,
      audience: AUDIENCE,
      method: "POST",
      path: restorePath,
      body: restoreBody,
      perms: ["collaborators.manage"],
    });
    const restoreRes = await restoreRoute(
      new NextRequest(`http://localhost:3000${restorePath}`, {
        method: "POST",
        headers: { authorization: `Backoffice ${restoreToken}`, "content-type": "application/json" },
        body: restoreBody,
      }),
      { params: Promise.resolve({ id: ownerActiveId }) }
    );
    // The grace is still running and the owner is still over the limit:
    // restoring would delete the grace row and nobody would ever be suspended.
    expect(restoreRes.status).toBe(409);
    expect((await restoreRes.json()).error.code).toBe("grace_active");
    expect(await db.memberLimitGrace.findUnique({ where: { ownerId: ownerActiveId } })).not.toBeNull();
  });
});

describe("Backoffice Step 4.6 — review fixes", () => {
  it("doesn't overwrite a grace the enforcement job claimed after the read (409 grace_changed)", async () => {
    const real = await db.memberLimitGrace.findUnique({ where: { ownerId: ownerActiveId } });
    const stale = { ...real!, graceEndsAt: new Date(real!.graceEndsAt.getTime() - DAY_MS) };
    const spy = jest.spyOn(db.memberLimitGrace, "findUnique").mockResolvedValueOnce(stale as never);
    try {
      await expect(extendGrace(ownerActiveId, 3)).rejects.toMatchObject({ status: 409, code: "grace_changed" });
    } finally {
      spy.mockRestore();
    }
    const after = await db.memberLimitGrace.findUnique({ where: { ownerId: ownerActiveId } });
    expect(after!.graceEndsAt.getTime()).toBe(real!.graceEndsAt.getTime());
  });

  it("a retried extend with the same Idempotency-Key adds the days once", async () => {
    const admin = makeAdmin(["collaborators.manage"], { idempotencyKey: `idem_bo46_${sfx}` });
    const first = await adminExtendMemberLimitGrace(admin, ownerActiveId, { days: 4, reason: "retried request" });
    const second = await adminExtendMemberLimitGrace(admin, ownerActiveId, { days: 4, reason: "retried request" });
    expect(second).toEqual(first);
    const row = await db.memberLimitGrace.findUnique({ where: { ownerId: ownerActiveId } });
    expect(row!.graceEndsAt.toISOString()).toBe(first.graceEndsAt);
    expect(
      await db.auditLog.count({
        where: { targetId: ownerActiveId, action: "ADMIN_EXTEND_MEMBER_LIMIT_GRACE", metadata: { path: ["idempotencyKey"], equals: `idem_bo46_${sfx}` } },
      })
    ).toBe(1);
  });

  it("restoreWithinLimit() never lifts an account-deletion suspension", async () => {
    const ws = await db.workspace.create({
      data: { id: `bo46_ws_none_${sfx}`, ownerId: ownerNoGraceId, title: "No Grace Workspace" },
    });
    await db.workspaceMember.create({
      data: { workspaceId: ws.id, userId: memberDeletedId, role: "VIEWER", invitedById: ownerNoGraceId, suspendedAt: new Date(), suspendedReason: "account_deleted" },
    });
    expect(await countPlanLimitSuspendedCollaborators(ownerNoGraceId)).toBe(0);
    const { restoredCount } = await restoreWithinLimit(ownerNoGraceId, 3);
    expect(restoredCount).toBe(0);
    const row = await db.workspaceMember.findFirst({ where: { workspaceId: ws.id, userId: memberDeletedId } });
    expect(row!.suspendedAt).not.toBeNull();
    expect(row!.suspendedReason).toBe("account_deleted");
  });
});
