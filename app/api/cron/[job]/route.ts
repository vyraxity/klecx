import { route } from "@/server/http/route";
import { authorizeCron } from "@/server/jobs/auth";
import { Errors } from "@/server/http/errors";
import { isJobName, runJob } from "@/server/jobs/registry";

/**
 * Step 10.3: runs one background job. Called by the scheduler with
 * `Authorization: Bearer <CRON_SECRET>` (GitHub Actions today, Vercel Cron
 * later: it sends the same header and uses GET). No session; `proxy.ts`
 * leaves `/api/cron` alone. 200 when the job ran or was skipped (another run
 * holds its lock), 500 when it failed (so the scheduler shows a failed run).
 */
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function parseCronDay(raw: string | null, label: string): Date | undefined {
  if (!raw) return undefined;
  if (!DAY_RE.test(raw)) throw Errors.badRequest(`Invalid ${label} date`, "invalid_range");
  const d = new Date(`${raw}T00:00:00.000Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== raw) {
    throw Errors.badRequest(`Invalid ${label} date`, "invalid_range");
  }
  return d;
}

const handler = route({
  auth: "optional",
  handler: async ({ req, params }) => {
    authorizeCron(req.headers.get("authorization"));
    const job = String(params.job ?? "");
    if (!isJobName(job)) throw Errors.notFound("Job");
    let opts: Parameters<typeof runJob>[2];
    if (job === "rollup-costs") {
      const sp = req.nextUrl.searchParams;
      const backfill = sp.get("backfill") === "1" || sp.get("backfill") === "true";
      const from = parseCronDay(sp.get("from"), "from");
      const to = parseCronDay(sp.get("to"), "to");
      if (backfill || from || to) {
        opts = { rollup: { backfill, from, to } };
      }
    }
    const outcome = await runJob(job, new Date(), opts);
    return Response.json(
      { data: outcome },
      { status: outcome.status === "FAILED" ? 500 : 200, headers: { "cache-control": "no-store" } }
    );
  },
});

export const GET = handler;
export const POST = handler;
