import { route } from "@/server/http/route";
import { adminChangePlanDto, adminChangePlanSchema } from "@/lib/schemas/admin";
import { changeAdminSubscriptionPlan } from "@/server/services/admin-subscriptions";

/** Backoffice Step 5.1: change plan or interval (up or down) with the chosen proration and credits. */
export const POST = route({
  admin: "billing.manage",
  body: adminChangePlanSchema,
  response: adminChangePlanDto,
  handler: ({ admin, body, params }) => changeAdminSubscriptionPlan(admin, String(params.id ?? ""), body),
});
