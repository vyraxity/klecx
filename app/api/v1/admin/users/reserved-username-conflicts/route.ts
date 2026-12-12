import { route } from "@/server/http/route";
import { adminReservedUsernameConflictsDto } from "@/lib/schemas/admin";
import { listReservedUsernameConflicts } from "@/server/services/admin-account-actions";

/** Backoffice Step 4.2: accounts whose username is now reserved for group mentions. */
export const GET = route({
  admin: "users.read",
  response: adminReservedUsernameConflictsDto,
  handler: ({ admin }) => listReservedUsernameConflicts(admin),
});
