import { z } from "zod";

/**
 * Backoffice Step 6.4 — background jobs (`server/services/admin-jobs.ts`,
 * `ADMIN_CONSOLE.md` §22). Inputs and the allow-listed answers. A run's
 * result is sent as `counts: [{ name, value }]` (the job's own counters, never
 * ids or content), so a counter's name is data, not a response key.
 */

const iso = z.string();
const runStatus = z.enum(["RUNNING", "SUCCEEDED", "FAILED", "SKIPPED"]);

// ── Inputs ─────────────────────────────────────────────────────────────────

/** `GET /api/v1/admin/jobs/:job/runs?cursor&limit`. */
export const adminJobRunsQuerySchema = z.object({
  cursor: z.string().trim().min(1).max(64).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
});

/** `POST /api/v1/admin/jobs/:job/run`. `confirm` = the job's name, required for jobs that erase data. */
export const adminRunJobSchema = z
  .object({ confirm: z.string().trim().max(64).optional() })
  .strict();

// ── Answers ────────────────────────────────────────────────────────────────

const jobCountDto = z.object({ name: z.string(), value: z.union([z.number(), z.boolean()]) });

const adminJobRunDto = z.object({
  id: z.string(),
  status: runStatus,
  startedAt: iso,
  finishedAt: iso.nullable(),
  durationMs: z.number().nullable(),
  counts: z.array(jobCountDto),
  /** Stopped early with work left (`more: true`): the next run carries on. */
  more: z.boolean(),
  errorCode: z.string().nullable(),
});

const adminJobDto = z.object({
  job: z.string(),
  group: z.enum(["frequent", "hourly", "daily"]),
  intervalMinutes: z.number(),
  erasesData: z.boolean(),
  /**
   * `running` (lease held), `stuck` (a run still RUNNING past the threshold),
   * `failed` (the last run failed), `overdue` (no success for the overdue
   * threshold), `never_run`, `ok`. The most urgent one wins.
   */
  state: z.enum(["running", "stuck", "failed", "overdue", "never_run", "ok"]),
  lastRun: adminJobRunDto.nullable(),
  lastSuccessAt: iso.nullable(),
  /** Failed runs in the last 24 hours. */
  failedLast24h: z.number(),
  /** When the current lease ends (null = not running). */
  leaseUntil: iso.nullable(),
  /** When the job counts as overdue from the last success (null = it never succeeded). */
  overdueAt: iso.nullable(),
});

/** `GET /api/v1/admin/jobs`. */
export const adminJobListDto = z.object({
  items: z.array(adminJobDto),
  thresholds: z.object({ stuckMinutes: z.number(), overdueIntervals: z.number() }),
  checkedAt: iso,
});

/** `GET /api/v1/admin/jobs/:job/runs`. */
export const adminJobRunsDto = z.object({
  job: z.string(),
  items: z.array(adminJobRunDto),
  nextCursor: z.string().nullable(),
});

/** `POST /api/v1/admin/jobs/:job/run`. */
export const adminRunJobDto = z.object({
  job: z.string(),
  /** SKIPPED = another run holds the lease; nothing ran and no run row was written. */
  status: z.enum(["SUCCEEDED", "FAILED", "SKIPPED"]),
  runId: z.string().nullable(),
  counts: z.array(jobCountDto),
  more: z.boolean(),
  errorCode: z.string().nullable(),
  durationMs: z.number(),
  /** True when this answers a retry of an earlier request (same Idempotency-Key): nothing ran again. */
  replayed: z.boolean(),
});
