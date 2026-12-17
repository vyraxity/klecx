import { route } from "@/server/http/route";
import { adminJobRunsDto, adminJobRunsQuerySchema } from "@/lib/schemas/admin";
import { listAdminJobRuns } from "@/server/services/admin-jobs";

/** Backoffice Step 6.4: a job's run history (newest first; `job_runs` keeps 30 days). */
export const GET = route({
  admin: "jobs.read",
  query: adminJobRunsQuerySchema,
  response: adminJobRunsDto,
  handler: ({ admin, params, query }) => listAdminJobRuns(admin, String(params.job ?? ""), query),
});
