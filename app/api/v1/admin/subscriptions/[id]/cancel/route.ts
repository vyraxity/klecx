import { route } from "@/server/http/route";
import { adminCancelSubscriptionDto, adminCancelSubscriptionSchema } from "@/lib/schemas/admin";
import { cancelAdminSubscription } from "@/server/services/admin-subscriptions";

/** Backoffice Step 5.1: cancel at the period end, or now; applied here as the webhook would. */
export const POST = route({
  admin: "billing.manage",
  body: adminCancelSubscriptionSchema,
  response: adminCancelSubscriptionDto,
  handler: ({ admin, body, params }) => cancelAdminSubscription(admin, String(params.id ?? ""), body),
});
