import { z } from "zod";
import { route } from "@/server/http/route";
import { ADMIN_LIMIT_KINDS, adminLimitHitsDto } from "@/lib/schemas/admin";
import { listAdminLimitHits } from "@/server/services/admin-limit-hits";

const isoDate = z
  .string()
  .max(40)
  .refine((v) => !Number.isNaN(Date.parse(v)), "Invalid date");

/**
 * Backoffice Step 6.2 — per-person plan-limit hits (`usage_limit_hits`).
 * `from`/`to` are dates or ISO timestamps (UTC, `to` excluded, ≤ 92 days);
 * default: the last 7 full days plus today (same range contract as `/metrics`).
 */
export const GET = route({
  admin: "metrics.read",
  query: z.object({
    from: isoDate.optional(),
    to: isoDate.optional(),
    userId: z.string().trim().min(1).max(128).optional(),
    kind: z.enum(ADMIN_LIMIT_KINDS).optional(),
    cursor: z.string().trim().min(1).max(128).optional(),
    limit: z.coerce.number().int().min(1).max(100).optional(),
  }),
  response: adminLimitHitsDto,
  handler: ({ admin, query }) =>
    listAdminLimitHits(admin, {
      from: query.from ? new Date(query.from) : undefined,
      to: query.to ? new Date(query.to) : undefined,
      userId: query.userId,
      kind: query.kind,
      cursor: query.cursor,
      limit: query.limit,
    }),
});
