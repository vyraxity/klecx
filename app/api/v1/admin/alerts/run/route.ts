import { route } from "@/server/http/route";
import { adminAlertRunDto } from "@/lib/schemas/admin";
import { runAlertChecks } from "@/server/monitoring/alerts";

/** Step 10.2: run the alert checks now (a drill, or after a fix). Also hourly (Step 10.3). */
export const POST = route({
  admin: "alerts.manage",
  response: adminAlertRunDto,
  handler: () => runAlertChecks(),
});
