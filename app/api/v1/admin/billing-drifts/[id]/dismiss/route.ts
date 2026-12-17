import { route } from "@/server/http/route";
import { adminDismissBillingDriftDto, adminDismissBillingDriftSchema } from "@/lib/schemas/admin";
import { dismissBillingDrift } from "@/server/services/admin-billing-drifts";

/** Backoffice Step 5.5: close a drift without changing the subscription (e.g. fixed by hand, or not worth fixing). */
export const POST = route({
  admin: "billing.manage",
  body: adminDismissBillingDriftSchema,
  response: adminDismissBillingDriftDto,
  handler: ({ admin, body, params }) => dismissBillingDrift(admin, String(params.id ?? ""), body),
});
