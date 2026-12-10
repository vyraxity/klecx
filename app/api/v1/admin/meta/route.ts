import { route, ANY_ADMIN } from "@/server/http/route";
import { adminMetaDto } from "@/lib/schemas/admin";
import { ADMIN_PERMISSIONS } from "@/lib/admin/permissions";
import { ADMIN_ROUTES } from "@/server/admin/routes";
import { env } from "@/server/env";

/**
 * Backoffice Step 2.1: what this Klecx is (its audience and deployed commit)
 * and every admin route with the permission it needs. Any valid backoffice
 * token may read it; the backoffice's connection page and contract test use it.
 */
export const GET = route({
  admin: ANY_ADMIN,
  response: adminMetaDto,
  handler: async () => ({
    environment: env.BACKOFFICE_AUDIENCE ?? "unconfigured",
    version: process.env.VERCEL_GIT_COMMIT_SHA || null,
    permissions: [...ADMIN_PERMISSIONS],
    routes: ADMIN_ROUTES.map((r) => ({ ...r })),
  }),
});
