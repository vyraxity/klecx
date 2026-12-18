import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminActor, type AdminCaller } from "@/server/admin/actor";
import { getMonitoringThresholds } from "@/server/monitoring/thresholds";
import { runJob } from "@/server/jobs/registry";
import type { JobRunOutcome } from "@/server/jobs/runner";
import {
  JOB_GROUPS,
  JOB_NAMES,
  JOB_SCHEDULES,
  isErasingJob,
  isJobName,
  jobOverdueMs,
  type JobName,
} from "@/lib/jobs/schedules";

/**
 * Backoffice Step 6.4 — background jobs for the admin console
 * (`ADMIN_CONSOLE.md` §22): the list with each job's last run, last success
 * and lease (`jobs.read`), a job's run history (`jobs.read`) and "Run now"
 * (`jobs.run`), which calls `runJob()` directly — the same lease and
 * `job_runs` row as the scheduler, without the cron secret.
 *
 * Runs hold counts only (`runner.ts`): they're sent as `[{ name, value }]`,
 * never as an open object, so a counter's name can't look like a field.
 */

const DAY_MS = 24 * 60 * 60_000;
export const ADMIN_JOB_RUNS_PAGE = 30;

type Count = { name: string; value: number | boolean };
const COUNT_NAME = /^[A-Za-z][A-Za-z0-9_]{0,40}$/;

/** A run's result as a list of counters (numbers and booleans only); `more` apart. */
function countsOf(result: unknown): { counts: Count[]; more: boolean } {
  const counts: Count[] = [];
  let more = false;
  if (result && typeof result === "object" && !Array.isArray(result)) {
    for (const [name, value] of Object.entries(result as Record<string, unknown>)) {
      if (!COUNT_NAME.test(name)) continue;
      if (name === "more") {
        more = value === true;
        continue;
      }
      if ((typeof value === "number" && Number.isFinite(value)) || typeof value === "boolean") counts.push({ name, value });
    }
  }
  // Stored as jsonb, which doesn't keep the job's key order: sort for a stable list.
  counts.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return { counts, more };
}

type RunRow = {
  id: string;
  status: string;
  startedAt: Date;
  finishedAt: Date | null;
  result: unknown;
  errorCode: string | null;
};

function runView(r: RunRow) {
  const { counts, more } = countsOf(r.result);
  const status = (["RUNNING", "SUCCEEDED", "FAILED", "SKIPPED"] as const).find((s) => s === r.status) ?? "FAILED";
  return {
    id: r.id,
    status,
    startedAt: r.startedAt.toISOString(),
    finishedAt: r.finishedAt?.toISOString() ?? null,
    durationMs: r.finishedAt ? r.finishedAt.getTime() - r.startedAt.getTime() : null,
    counts,
    more,
    errorCode: r.errorCode,
  };
}

function requireJob(name: string): JobName {
  if (!isJobName(name)) throw Errors.notFound("Job");
  return name;
}

/** `GET /api/v1/admin/jobs` (`jobs.read`): every job with its state. */
export async function listAdminJobs(caller: AdminCaller, now: Date = new Date()) {
  requireAdminPermission(caller, "jobs.read");
  const { thresholds } = await getMonitoringThresholds();
  const stuckBefore = new Date(now.getTime() - thresholds.jobStuckMinutes * 60_000);
  const dayAgo = new Date(now.getTime() - DAY_MS);

  const [latest, successes, stuck, failures, locks] = await Promise.all([
    db.$queryRaw<(RunRow & { job: string })[]>`
      SELECT DISTINCT ON (job) id, job, status, started_at AS "startedAt", finished_at AS "finishedAt", result, error_code AS "errorCode"
      FROM job_runs ORDER BY job, started_at DESC`,
    db.jobRun.groupBy({ by: ["job"], where: { status: "SUCCEEDED" }, _max: { startedAt: true } }),
    db.jobRun.groupBy({
      by: ["job"],
      where: { status: "RUNNING", startedAt: { lt: stuckBefore, gte: dayAgo } },
      _count: { _all: true },
    }),
    db.jobRun.groupBy({ by: ["job"], where: { status: "FAILED", startedAt: { gte: dayAgo } }, _count: { _all: true } }),
    db.jobLock.findMany({ where: { lockedUntil: { gt: now } }, select: { job: true, lockedUntil: true } }),
  ]);

  const latestBy = new Map(latest.map((r) => [r.job, r]));
  const successBy = new Map(successes.map((r) => [r.job, r._max.startedAt]));
  const stuckBy = new Set(stuck.map((r) => r.job));
  const failedBy = new Map(failures.map((r) => [r.job, r._count._all]));
  const leaseBy = new Map(locks.map((l) => [l.job, l.lockedUntil]));

  const items = JOB_NAMES.map((job) => {
    const last = latestBy.get(job) ?? null;
    const lastSuccess = successBy.get(job) ?? null;
    const lease = leaseBy.get(job) ?? null;
    const overdueAt = lastSuccess ? new Date(lastSuccess.getTime() + jobOverdueMs(job, thresholds.jobOverdueIntervals)) : null;
    const state = lease
      ? ("running" as const)
      : stuckBy.has(job)
        ? ("stuck" as const)
        : last?.status === "FAILED"
          ? ("failed" as const)
          : overdueAt && now > overdueAt
            ? ("overdue" as const)
            : !last
              ? ("never_run" as const)
              : ("ok" as const);
    const group = JOB_SCHEDULES[job];
    return {
      job,
      group,
      intervalMinutes: JOB_GROUPS[group],
      erasesData: isErasingJob(job),
      state,
      lastRun: last ? runView(last) : null,
      lastSuccessAt: lastSuccess?.toISOString() ?? null,
      failedLast24h: failedBy.get(job) ?? 0,
      leaseUntil: lease?.toISOString() ?? null,
      overdueAt: overdueAt?.toISOString() ?? null,
    };
  });

  return {
    items,
    thresholds: { stuckMinutes: thresholds.jobStuckMinutes, overdueIntervals: thresholds.jobOverdueIntervals },
    checkedAt: now.toISOString(),
  };
}

/** `GET /api/v1/admin/jobs/:job/runs?cursor&limit` (`jobs.read`): newest first, 30 days kept. */
export async function listAdminJobRuns(caller: AdminCaller, jobName: string, query: { cursor?: string; limit?: number } = {}) {
  requireAdminPermission(caller, "jobs.read");
  const job = requireJob(jobName);
  const take = query.limit ?? ADMIN_JOB_RUNS_PAGE;
  if (query.cursor) {
    const at = await db.jobRun.findFirst({ where: { id: query.cursor, job }, select: { id: true } });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
  }
  const rows = await db.jobRun.findMany({
    where: { job },
    orderBy: [{ startedAt: "desc" }, { id: "desc" }],
    take: take + 1,
    ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
    select: { id: true, status: true, startedAt: true, finishedAt: true, result: true, errorCode: true },
  });
  const page = rows.slice(0, take);
  return {
    job,
    items: page.map(runView),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
  };
}

function outcomeView(job: JobName, o: JobRunOutcome, replayed: boolean) {
  const { counts, more } = countsOf(o.result);
  return {
    job,
    status: o.status,
    runId: o.runId ?? null,
    counts,
    more,
    errorCode: o.errorCode ?? null,
    durationMs: o.ms,
    replayed,
  };
}

/** A retry with the same Idempotency-Key answers the first run instead of running again. */
async function earlierRun(admin: AdminActor, job: JobName) {
  if (!admin.idempotencyKey) return null;
  const row = await db.auditLog.findFirst({
    where: { action: "ADMIN_RUN_JOB", targetId: job, metadata: { path: ["idempotencyKey"], equals: admin.idempotencyKey } },
    select: { metadata: true },
  });
  const m = row?.metadata as Record<string, unknown> | null | undefined;
  if (!m) return null;
  const status = m.status === "SUCCEEDED" || m.status === "FAILED" || m.status === "SKIPPED" ? m.status : null;
  if (!status) return null;
  const outcome: JobRunOutcome = {
    job,
    status,
    ...(typeof m.runId === "string" ? { runId: m.runId } : {}),
    ...(m.result && typeof m.result === "object" ? { result: m.result as JobRunOutcome["result"] } : {}),
    ...(typeof m.errorCode === "string" ? { errorCode: m.errorCode } : {}),
    ms: typeof m.durationMs === "number" ? m.durationMs : 0,
  };
  return outcomeView(job, outcome, true);
}

/**
 * `POST /api/v1/admin/jobs/:job/run { confirm? }` (`jobs.run`): runs the job
 * now under its lease (SKIPPED when a run is in progress), records the run in
 * `job_runs` like the scheduler, audits `ADMIN_RUN_JOB` with the counts.
 * Jobs that erase data (`ERASING_JOBS`) need `confirm` = the job's name; the
 * backoffice asks for step-up first. Every run needs the token's reason.
 */
export async function runAdminJob(caller: AdminCaller, jobName: string, input: { confirm?: string } = {}) {
  const admin = requireAdminPermission(caller, "jobs.run");
  const job = requireJob(jobName);
  if (admin.source === "token" && !admin.reason?.trim()) {
    throw Errors.badRequest("A reason is required", "reason_required");
  }
  if (isErasingJob(job) && input.confirm !== job) {
    throw Errors.badRequest("This job erases data: confirm with its name", "confirmation_required");
  }
  const replay = await earlierRun(admin, job);
  if (replay) return replay;

  const outcome = await runJob(job, new Date());
  await db.auditLog.create({
    data: adminAuditData(admin, "ADMIN_RUN_JOB", job, {
      job,
      status: outcome.status,
      ...(outcome.runId ? { runId: outcome.runId } : {}),
      ...(outcome.result ? { result: outcome.result } : {}),
      ...(outcome.errorCode ? { errorCode: outcome.errorCode } : {}),
      durationMs: outcome.ms,
    }),
  });
  return outcomeView(job, outcome, false);
}
