/**
 * @jest-environment node
 *
 * Backoffice Step 6.4 — background jobs for the admin console (`ADMIN_CONSOLE.md` §22).
 * - `GET /api/v1/admin/jobs` (`jobs.read`): every job with its group, last run
 *   (counts as `[{ name, value }]`), last success, lease and state;
 * - `GET /api/v1/admin/jobs/:job/runs` (`jobs.read`): history, newest first, cursor;
 * - `POST /api/v1/admin/jobs/:job/run` (`jobs.run`): runs `runJob()` under the
 *   lease (SKIPPED while another run holds it), recorded in `job_runs`,
 *   audited `ADMIN_RUN_JOB`; erasing jobs need `confirm`; a retry with the
 *   same Idempotency-Key doesn't run again.
 */
import path from "path";
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { RouteHandler } from "@/server/http/route";
import { acquireJobLock, releaseJobLock } from "@/server/jobs/runner";
import { listAdminJobs } from "@/server/services/admin-jobs";
import { JOB_NAMES, jobOverdueMs } from "@/lib/jobs/schedules";
import type { AdminActor } from "@/server/admin/actor";

const AUDIENCE = "klecx-local";
const key = newTestSigningKey("bo64-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const ALL = [...ADMIN_PERMISSIONS];
const MIN = 60_000;
const DAY = 24 * 60 * MIN;
const runIds: string[] = [];

function handler(pattern: string, method: string): RouteHandler<Record<string, string>> {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  return require(path.join(process.cwd(), "app", pattern.replace(/:(\w+)/g, "[$1]"), "route.ts"))[method];
}

async function call(
  method: "GET" | "POST",
  pattern: string,
  params: Record<string, string>,
  opts: { query?: string; body?: unknown; perms?: string[]; reason?: string | null; idem?: string } = {}
) {
  const urlPath = pattern.replace(/:(\w+)/g, (_m, n: string) => params[n]!) + (opts.query ? `?${opts.query}` : "");
  const raw = opts.body === undefined ? "" : JSON.stringify(opts.body);
  const token = await signTestAdminToken({
    key,
    audience: AUDIENCE,
    method,
    path: urlPath,
    body: method === "GET" ? undefined : raw,
    perms: opts.perms ?? ALL,
    adminId: "adm_bo64",
    email: "ops@vyraxity.example",
    ...(opts.reason === null ? {} : { reason: opts.reason ?? "checking after a fix" }),
  });
  const res = await handler(pattern, method)(
    new NextRequest(`http://localhost:3000${urlPath}`, {
      method,
      headers: {
        authorization: `Backoffice ${token}`,
        "content-type": "application/json",
        "idempotency-key": opts.idem ?? `idem-${Math.random()}`,
      },
      ...(raw ? { body: raw } : {}),
    }),
    { params: Promise.resolve(params) }
  );
  const json = (await res.json()) as { data?: unknown; error?: { code: string } };
  return { status: res.status, data: json.data as Record<string, any>, code: json.error?.code };
}

const list = (perms?: string[]) => call("GET", "/api/v1/admin/jobs", {}, { perms });
const runs = (job: string, query = "", perms?: string[]) => call("GET", "/api/v1/admin/jobs/:job/runs", { job }, { query, perms });
const runNow = (job: string, opts: { body?: unknown; perms?: string[]; reason?: string | null; idem?: string } = {}) =>
  call("POST", "/api/v1/admin/jobs/:job/run", { job }, { body: opts.body ?? {}, ...opts });

async function seedRun(job: string, data: { status: string; startedAt: Date; finishedAt?: Date; result?: object; errorCode?: string }) {
  const row = await db.jobRun.create({ data: { job, ...data } });
  runIds.push(row.id);
  return row.id;
}

beforeAll(() => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [key.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
});

beforeEach(() => {
  resetInMemoryRateLimits();
  jest.spyOn(console, "info").mockImplementation(() => {});
  jest.spyOn(console, "warn").mockImplementation(() => {});
  jest.spyOn(console, "error").mockImplementation(() => {});
});

afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  await db.auditLog.deleteMany({ where: { adminId: "adm_bo64" } });
  await db.jobRun.deleteMany({ where: { id: { in: runIds } } });
});

describe("permissions", () => {
  test("each route needs its permission", async () => {
    expect((await list(["jobs.run"])).code).toBe("admin_permission_missing");
    expect((await runs("prune-job-runs", "", ["jobs.run"])).code).toBe("admin_permission_missing");
    expect((await runNow("prune-job-runs", { perms: ["jobs.read"] })).code).toBe("admin_permission_missing");
  });

  test("an unknown job is 404", async () => {
    expect((await runs("not-a-job")).status).toBe(404);
    expect((await runNow("not-a-job")).status).toBe(404);
  });
});

describe("GET /api/v1/admin/jobs", () => {
  test("lists every job with its group, interval and erasing flag", async () => {
    const res = await list(["jobs.read"]);
    expect(res.status).toBe(200);
    expect(res.data.items.map((j: { job: string }) => j.job)).toEqual(JOB_NAMES);
    const purge = res.data.items.find((j: { job: string }) => j.job === "purge-deleted");
    expect(purge).toMatchObject({ group: "daily", intervalMinutes: 1440, erasesData: true });
    const reap = res.data.items.find((j: { job: string }) => j.job === "reap-generations");
    expect(reap).toMatchObject({ group: "frequent", intervalMinutes: 5, erasesData: false });
    expect(res.data.thresholds).toEqual({ stuckMinutes: expect.any(Number), overdueIntervals: expect.any(Number) });
  });

  test("states: failed, stuck, overdue and ok, with counts as a list", async () => {
    // Far in the future, so these rows are each job's latest whatever other tests wrote.
    const at = new Date(Date.now() + 3 * 365 * DAY);
    // Not the jobs of Step 10.3's alert test, which seeds its own rows at the same time.
    await seedRun("purge-support-screenshots", {
      status: "FAILED",
      errorCode: "boom",
      startedAt: new Date(at.getTime() - 60 * MIN),
      finishedAt: new Date(at.getTime() - 59 * MIN),
      result: { deleted: 2, failed: 1, messages: 3, "bad key": 9, nested: { x: 1 } },
    });
    await seedRun("record-ai-costs", { status: "RUNNING", startedAt: new Date(at.getTime() - 20 * MIN) });
    await seedRun("refresh-credit-periods", {
      status: "SUCCEEDED",
      startedAt: new Date(at.getTime() - 4 * DAY),
      finishedAt: new Date(at.getTime() - 4 * DAY + MIN),
    });
    await seedRun("rollup-costs", {
      status: "SUCCEEDED",
      startedAt: new Date(at.getTime() - 10 * MIN),
      finishedAt: new Date(at.getTime() - 10 * MIN + 1500),
      result: { days: 2, more: true },
    });

    const admin = { kind: "admin", source: "token", perms: new Set(["jobs.read"]), adminId: "adm_bo64", email: "ops@vyraxity.example", requestId: null } as unknown as AdminActor;
    const out = await listAdminJobs(admin, at);
    const by = (job: string) => out.items.find((j) => j.job === job)!;

    expect(by("purge-support-screenshots")).toMatchObject({
      state: "failed",
      lastRun: { status: "FAILED", errorCode: "boom", durationMs: 60_000, more: false },
    });
    // Only well-formed counter names, numbers and booleans; a counter called "messages" is data, not a key.
    expect(by("purge-support-screenshots").lastRun!.counts).toEqual([
      { name: "deleted", value: 2 },
      { name: "failed", value: 1 },
      { name: "messages", value: 3 },
    ]);
    expect(by("record-ai-costs").state).toBe("stuck");
    expect(by("refresh-credit-periods").state).toBe("overdue");
    expect(by("refresh-credit-periods").overdueAt).toBe(
      new Date(at.getTime() - 4 * DAY + jobOverdueMs("refresh-credit-periods", out.thresholds.overdueIntervals)).toISOString()
    );
    expect(by("rollup-costs")).toMatchObject({
      state: "ok",
      lastRun: { status: "SUCCEEDED", counts: [{ name: "days", value: 2 }], more: true, durationMs: 1500 },
    });
  });

  test("a held lease shows the job as running", async () => {
    const holder = `bo64-${Math.random()}`;
    expect(await acquireJobLock("expire-invites-shares", holder, 60_000)).toBe(true);
    try {
      const res = await list();
      const job = res.data.items.find((j: { job: string }) => j.job === "expire-invites-shares");
      expect(job.state).toBe("running");
      expect(job.leaseUntil).not.toBeNull();
    } finally {
      await releaseJobLock("expire-invites-shares", holder);
    }
  });
});

describe("GET /api/v1/admin/jobs/:job/runs", () => {
  test("newest first, with a cursor", async () => {
    const at = new Date(Date.now() + 4 * 365 * DAY);
    const ids = [];
    for (let i = 0; i < 3; i++) {
      ids.push(await seedRun("orphan-attachments", { status: "SUCCEEDED", startedAt: new Date(at.getTime() - i * MIN), finishedAt: new Date(at.getTime() - i * MIN + 10), result: { deleted: i } }));
    }
    const first = await runs("orphan-attachments", "limit=2");
    expect(first.status).toBe(200);
    expect(first.data.items.map((r: { id: string }) => r.id)).toEqual([ids[0], ids[1]]);
    expect(first.data.nextCursor).toBe(ids[1]);
    const second = await runs("orphan-attachments", `limit=2&cursor=${first.data.nextCursor}`);
    expect(second.data.items[0].id).toBe(ids[2]);
    expect((await runs("orphan-attachments", "cursor=nope")).code).toBe("invalid_cursor");
  });
});

describe("POST /api/v1/admin/jobs/:job/run", () => {
  test("runs the job, records the run and audits it", async () => {
    const res = await runNow("prune-job-runs", { perms: ["jobs.run"] });
    expect(res.status).toBe(200);
    expect(res.data).toMatchObject({ job: "prune-job-runs", status: "SUCCEEDED", replayed: false, errorCode: null });
    expect(res.data.counts).toEqual([{ name: "deleted", value: expect.any(Number) }]);
    runIds.push(res.data.runId);
    const row = await db.jobRun.findUnique({ where: { id: res.data.runId } });
    expect(row).toMatchObject({ job: "prune-job-runs", status: "SUCCEEDED" });
    // It shows in the history.
    const history = await runs("prune-job-runs");
    expect(history.data.items.map((r: { id: string }) => r.id)).toContain(res.data.runId);
    const audit = await db.auditLog.findFirst({ where: { action: "ADMIN_RUN_JOB", adminId: "adm_bo64", targetId: "prune-job-runs" } });
    expect(audit).toMatchObject({ actorType: "ADMIN", metadata: { job: "prune-job-runs", status: "SUCCEEDED", runId: res.data.runId, reason: "checking after a fix" } });
  });

  test("a retry with the same Idempotency-Key answers the first run", async () => {
    const idem = `bo64-idem-${Math.random()}`;
    const first = await runNow("prune-job-runs", { idem });
    runIds.push(first.data.runId);
    const again = await runNow("prune-job-runs", { idem });
    expect(again.data).toMatchObject({ runId: first.data.runId, status: first.data.status, replayed: true });
    expect(await db.auditLog.count({ where: { action: "ADMIN_RUN_JOB", metadata: { path: ["idempotencyKey"], equals: idem } } })).toBe(1);
  });

  test("SKIPPED while another run holds the lease", async () => {
    const holder = `bo64-${Math.random()}`;
    expect(await acquireJobLock("expire-invites-shares", holder, 60_000)).toBe(true);
    try {
      const res = await runNow("expire-invites-shares");
      expect(res.data).toMatchObject({ status: "SKIPPED", runId: null, counts: [] });
    } finally {
      await releaseJobLock("expire-invites-shares", holder);
    }
  });

  test("a reason is required", async () => {
    expect((await runNow("prune-job-runs", { reason: null })).code).toBe("reason_required");
  });

  test("erasing jobs need the job's name as confirmation", async () => {
    expect((await runNow("purge-deleted")).code).toBe("confirmation_required");
    expect((await runNow("delete-accounts", { body: { confirm: "purge-deleted" } })).code).toBe("confirmation_required");
    expect(await db.auditLog.count({ where: { action: "ADMIN_RUN_JOB", adminId: "adm_bo64", targetId: { in: ["purge-deleted", "delete-accounts"] } } })).toBe(0);
  });
});
