import { route } from "@/server/http/route";
import { adminFeatureHistoryDto, adminFeatureHistoryQuerySchema } from "@/lib/schemas/admin";
import { listFeatureFlagHistory } from "@/server/flags";

/**
 * Backoffice Step 6.1: history of feature switch pauses and resumes from
 * `audit_logs` (`FEATURE_PAUSED` / `FEATURE_RESUMED`), newest first.
 */
export const GET = route({
  admin: "features.read",
  query: adminFeatureHistoryQuerySchema,
  response: adminFeatureHistoryDto,
  handler: ({ admin, query }) => listFeatureFlagHistory(admin, query),
});
