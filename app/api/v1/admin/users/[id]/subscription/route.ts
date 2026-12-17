import { route } from "@/server/http/route";
import { adminUserSubscriptionDto } from "@/lib/schemas/admin";
import { getAdminUserSubscription } from "@/server/services/admin-subscriptions";

/**
 * Backoffice Step 5.1: the person's subscription, effective plan, refund check
 * (with the policy's numbers), recorded refund approvals and the plan catalog
 * for the change-plan preview. Read-only.
 */
export const GET = route({
  admin: "billing.read",
  response: adminUserSubscriptionDto,
  handler: ({ admin, params }) => getAdminUserSubscription(admin, String(params.id ?? "")),
});
