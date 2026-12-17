import { route } from "@/server/http/route";
import { adminBillingDriftListDto, adminBillingDriftsQuerySchema } from "@/lib/schemas/admin";
import { listAdminBillingDrifts } from "@/server/services/admin-billing-drifts";

/** Backoffice Step 5.5: subscriptions the daily `reconcile-billing` found out of step with the billing provider. */
export const GET = route({
  admin: "billing.read",
  query: adminBillingDriftsQuerySchema,
  response: adminBillingDriftListDto,
  handler: ({ admin, query }) => listAdminBillingDrifts(admin, query),
});
