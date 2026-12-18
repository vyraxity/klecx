import { route } from "@/server/http/route";
import { adminJobListDto } from "@/lib/schemas/admin";
import { listAdminJobs } from "@/server/services/admin-jobs";

/** Backoffice Step 6.4: every background job with its last run, last success and lease. */
export const GET = route({
  admin: "jobs.read",
  response: adminJobListDto,
  handler: ({ admin }) => listAdminJobs(admin),
});
