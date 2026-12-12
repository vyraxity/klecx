import { route } from "@/server/http/route";
import { Errors } from "@/server/http/errors";
import {
  adminRemoveSignInMethodDto,
  adminRemoveSignInMethodSchema,
  adminSignInMethodParamSchema,
} from "@/lib/schemas/admin";
import { adminRemoveSignInMethod } from "@/server/services/admin-access-recovery";

/**
 * Backoffice Step 4.3: removes a sign-in method (`google`, `github` or
 * `credential` = the password). The last one only with `sendPasswordLink`.
 */
export const DELETE = route({
  admin: "users.security",
  body: adminRemoveSignInMethodSchema,
  response: adminRemoveSignInMethodDto,
  handler: ({ admin, body, params }) => {
    const provider = adminSignInMethodParamSchema.safeParse(params.provider);
    if (!provider.success) throw Errors.notFound("Sign-in method");
    return adminRemoveSignInMethod(admin, params.id as string, provider.data, body);
  },
});
