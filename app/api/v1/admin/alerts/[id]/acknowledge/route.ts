import { route } from "@/server/http/route";
import { adminAcknowledgeAlertDto, adminAcknowledgeAlertSchema } from "@/lib/schemas/admin";
import { acknowledgeAlert } from "@/server/services/admin-alerts";

/** Backoffice Step 6.3: acknowledge a firing alert (no more emails for this incident). */
export const POST = route({
  admin: "alerts.manage",
  body: adminAcknowledgeAlertSchema,
  response: adminAcknowledgeAlertDto,
  handler: ({ admin, body, params }) => acknowledgeAlert(admin, String(params.id ?? ""), body),
});
