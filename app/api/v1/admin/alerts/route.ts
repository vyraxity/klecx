import { route } from "@/server/http/route";
import { adminAlertInboxDto, adminAlertListQuery } from "@/lib/schemas/admin";
import { listAdminAlerts } from "@/server/services/admin-alerts";

/** Step 10.2 / Backoffice Step 6.3: the alerts inbox (open, acknowledged, snoozed, cleared), last seen first. */
export const GET = route({
  admin: "alerts.read",
  query: adminAlertListQuery,
  response: adminAlertInboxDto,
  handler: ({ admin, query }) => listAdminAlerts(admin, query),
});
