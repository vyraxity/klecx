import { route } from "@/server/http/route";
import { adminAlertRunDto } from "@/lib/schemas/admin";
import { runAlertChecksAsAdmin } from "@/server/services/admin-alerts";

/** Step 10.2: run the alert checks now (a drill, or after a fix). Also hourly (Step 10.3). Audited (Backoffice Step 6.3). */
export const POST = route({
  admin: "alerts.manage",
  response: adminAlertRunDto,
  handler: ({ admin }) => runAlertChecksAsAdmin(admin),
});
