/**
 * Step 10.3: the background jobs and how often each runs. The scheduler
 * (`.github/workflows/cron.yml` today; Vercel Cron on Pro later) calls every
 * job of a group at that group's interval. `alerts.ts` uses the intervals to
 * spot overdue jobs, so keep the workflow's cron lines in step with this.
 */
export const JOB_GROUPS = {
  /** Every 5 minutes (GitHub's shortest schedule; runs can start late). */
  frequent: 5,
  hourly: 60,
  daily: 24 * 60,
} as const;

export type JobGroup = keyof typeof JOB_GROUPS;

export const JOB_SCHEDULES = {
  "reap-generations": "frequent",
  "reap-ask-messages": "frequent",
  "send-emails": "frequent",
  "record-ai-costs": "frequent",
  "orphan-attachments": "hourly",
  "expire-ownership-transfers": "hourly",
  "run-alerts": "hourly",
  "rollup-costs": "hourly",
  "expire-invites-shares": "daily",
  "purge-deleted": "daily",
  "delete-accounts": "daily",
  "enforce-member-limits": "daily",
  "refresh-credit-periods": "daily",
  "purge-support-screenshots": "daily",
  "purge-speech-cache": "daily",
  "reconcile-billing": "daily",
  "prune-job-runs": "daily",
} as const satisfies Record<string, JobGroup>;

export type JobName = keyof typeof JOB_SCHEDULES;

export const JOB_NAMES = Object.keys(JOB_SCHEDULES) as JobName[];

export function isJobName(name: string): name is JobName {
  return Object.prototype.hasOwnProperty.call(JOB_SCHEDULES, name);
}

/** Minutes between two runs of a job. */
export function jobIntervalMinutes(name: JobName): number {
  return JOB_GROUPS[JOB_SCHEDULES[name]];
}

/**
 * Backoffice Step 6.4: jobs that erase people's data for good (deleted
 * workspaces/projects past 30 days, deleted accounts past 30 days). Running
 * one by hand from the admin API needs the job's name typed back (`confirm`),
 * and the backoffice asks for step-up first.
 */
export const ERASING_JOBS: readonly JobName[] = ["purge-deleted", "delete-accounts"];

export function isErasingJob(name: JobName): boolean {
  return ERASING_JOBS.includes(name);
}

/**
 * How long a job that has succeeded before may go without a success before it
 * counts as overdue: `intervals` schedule intervals + 30 minutes (scheduler
 * delays). Shared by the `job_overdue` alert and the admin jobs list.
 */
export function jobOverdueMs(name: JobName, intervals: number): number {
  return (jobIntervalMinutes(name) * intervals + 30) * 60_000;
}
