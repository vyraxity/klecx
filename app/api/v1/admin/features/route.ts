import { route } from "@/server/http/route";
import { adminFeatureListDto } from "@/lib/schemas/admin";
import { listFeatureFlags } from "@/server/flags";

/** Step 10.6: every feature switch, its state and where the state comes from. */
export const GET = route({
  admin: "features.read",
  response: adminFeatureListDto,
  handler: ({ admin }) => listFeatureFlags(admin),
});
