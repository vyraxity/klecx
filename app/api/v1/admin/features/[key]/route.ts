import { route } from "@/server/http/route";
import { Errors } from "@/server/http/errors";
import { adminFeatureStateDto, setFeatureFlagSchema } from "@/lib/schemas/admin";
import { isFeatureKey } from "@/lib/features/flags";
import { setFeatureFlag } from "@/server/flags";

/**
 * Step 10.6: pause (`{ enabled: false, reason }`) or resume (`{ enabled: true }`)
 * a feature without a redeploy. `ai` is the kill switch.
 */
export const PUT = route({
  admin: "features.manage",
  body: setFeatureFlagSchema,
  response: adminFeatureStateDto,
  handler: async ({ admin, body, params }) => {
    const key = params.key as string;
    if (!isFeatureKey(key)) throw Errors.notFound("Feature");
    return setFeatureFlag(admin, key, body);
  },
});
