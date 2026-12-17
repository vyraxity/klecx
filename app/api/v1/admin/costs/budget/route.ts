import { route } from "@/server/http/route";
import { adminAiBudgetDto } from "@/lib/schemas/admin";
import { aiBudgetUpdateSchema, readAiMonthlyBudget, setAiMonthlyBudget } from "@/server/monitoring/thresholds";

/** Backoffice Step 3.5: read the active monthly AI provider budget stored in `monitoring_settings`. */
export const GET = route({
  admin: "costs.read",
  response: adminAiBudgetDto,
  handler: ({ admin }) => readAiMonthlyBudget(admin),
});

/** Backoffice Step 3.5: sync the monthly AI provider budget from Costs → Budgets (audited). */
export const PUT = route({
  admin: "costs.manage",
  body: aiBudgetUpdateSchema,
  response: adminAiBudgetDto,
  handler: ({ admin, body }) => setAiMonthlyBudget(admin, body),
});
