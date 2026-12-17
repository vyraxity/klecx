import { route } from "@/server/http/route";
import {
  adminAddBlockedDomainSchema,
  adminBlockedDomainDto,
  adminBlockedDomainListDto,
  adminRemoveBlockedDomainDto,
  adminRemoveBlockedDomainSchema,
} from "@/lib/schemas/admin";
import {
  addBlockedDomain,
  listBlockedDomains,
  removeBlockedDomain,
} from "@/server/services/admin-blocked-domains";

/**
 * Backoffice Step 4.7 (`ADMIN_CONSOLE.md` §10): list, add and remove
 * admin-blocked sign-up email domains (`signups.manage`).
 */
export const GET = route({
  admin: "signups.manage",
  response: adminBlockedDomainListDto,
  handler: ({ admin }) => listBlockedDomains(admin),
});

export const POST = route({
  admin: "signups.manage",
  body: adminAddBlockedDomainSchema,
  response: adminBlockedDomainDto,
  handler: ({ admin, body }) => addBlockedDomain(admin, body),
});

export const DELETE = route({
  admin: "signups.manage",
  body: adminRemoveBlockedDomainSchema,
  response: adminRemoveBlockedDomainDto,
  handler: ({ admin, body }) => removeBlockedDomain(admin, body),
});
