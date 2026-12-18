import { route } from "@/server/http/route";
import { adminSnoozeAlertDto, adminSnoozeAlertSchema } from "@/lib/schemas/admin";
import { snoozeAlert } from "@/server/services/admin-alerts";

/** Backoffice Step 6.3: snooze an alert's emails for up to 72 hours. */
export const POST = route({
  admin: "alerts.manage",
  body: adminSnoozeAlertSchema,
  response: adminSnoozeAlertDto,
  handler: ({ admin, body, params }) => snoozeAlert(admin, String(params.id ?? ""), body),
});
