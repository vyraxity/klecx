import { route } from "@/server/http/route";
import { adminSubscriptionListDto, adminSubscriptionsQuerySchema } from "@/lib/schemas/admin";
import { listAdminSubscriptions } from "@/server/services/admin-subscriptions";

/** Backoffice Step 5.1: subscriptions by status, newest change first (Billing → Disputes: `status=DISPUTED`). */
export const GET = route({
  admin: "billing.read",
  query: adminSubscriptionsQuerySchema,
  response: adminSubscriptionListDto,
  handler: ({ admin, query }) => listAdminSubscriptions(admin, query),
});
