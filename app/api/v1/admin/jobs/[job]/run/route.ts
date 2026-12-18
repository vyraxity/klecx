import { route } from "@/server/http/route";
import { adminRunJobDto, adminRunJobSchema } from "@/lib/schemas/admin";
import { runAdminJob } from "@/server/services/admin-jobs";

/** Backoffice Step 6.4: run a job now (under its lease, recorded like a scheduled run, audited). */
export const POST = route({
  admin: "jobs.run",
  body: adminRunJobSchema,
  response: adminRunJobDto,
  handler: ({ admin, params, body }) => runAdminJob(admin, String(params.job ?? ""), body),
});
