import "server-only";
import { db } from "@/server/db/client";
import { Errors } from "@/server/http/errors";
import { log, errInfo } from "@/server/log";
import { adminAuditData, markAdminWriteUnchanged, requireAdminPermission, type AdminCaller } from "@/server/admin/actor";
import { getEntitlements } from "@/server/billing/entitlements";
import { getRefundEligibilityForUser } from "@/server/billing/refunds";
import { supportScreenshotLinks } from "@/server/services/support-screenshots";
import { maskEmailForAdmin } from "@/server/services/admin-users";
import { SUPPORT_SCREENSHOT_RETENTION_DAYS, isSupportScreenshotMime } from "@/lib/support/screenshots";
import type { Prisma, TicketStatus } from "@/server/db/generated/client";

/**
 * Backoffice Step 4.5 — support tickets for the backoffice's Support inbox
 * (`ADMIN_CONSOLE.md` §11).
 *
 * - `listAdminSupportTickets()` (`support.read`): the inbox, by status, topic
 *   or person; no message text (the ticket page has it).
 * - `getAdminSupportTicket()` (`support.read`): the ticket as the person wrote
 *   it **to support** (guide A4's exception), its screenshots as short-lived
 *   signed links, the person's plan and subscription status and, for billing
 *   requests, today's refund check.
 * - `setAdminSupportTicketStatus()` (`support.manage`): Open / In progress /
 *   Resolved / Closed. The person sees it in Settings → Support
 *   (`GET /api/v1/me/support-tickets`). Audited `ADMIN_SET_TICKET_STATUS`.
 *
 * The email the person typed is shown only with `users.pii` (masked otherwise).
 */

export const ADMIN_TICKETS_PAGE = 50;
/** Screenshot links for the backoffice live 10 minutes (the support email's live 7 days). */
export const ADMIN_SCREENSHOT_LINK_SECONDS = 10 * 60;
const DAY_MS = 24 * 60 * 60 * 1000;

export const TICKET_STATUSES = ["OPEN", "IN_PROGRESS", "RESOLVED", "CLOSED"] as const satisfies readonly TicketStatus[];

const FORMAT_BY_MIME = { "image/png": "png", "image/jpeg": "jpeg", "image/webp": "webp" } as const;

/** What the support form's diagnostics may hold (`lib/support/diagnostics.ts`); anything else is dropped. */
const DIAGNOSTIC_STRINGS = ["appVersion", "build", "clientTimestamp", "userAgent", "language", "screen", "timeZone"] as const;

export function pickDiagnostics(raw: Prisma.JsonValue | null) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const src = raw as Record<string, unknown>;
  const out: Record<string, string | boolean | null> = {};
  for (const k of DIAGNOSTIC_STRINGS) {
    const v = src[k];
    out[k] = typeof v === "string" ? v.slice(0, 300) : null;
  }
  out.hasActiveSession = typeof src.hasActiveSession === "boolean" ? src.hasActiveSession : null;
  return out as {
    [K in (typeof DIAGNOSTIC_STRINGS)[number]]: string | null;
  } & { hasActiveSession: boolean | null };
}

function emailFor(email: string, pii: boolean) {
  return { email: pii ? email : maskEmailForAdmin(email), emailMasked: !pii };
}

// ── List ───────────────────────────────────────────────────────────────────

export async function listAdminSupportTickets(
  caller: AdminCaller,
  query: {
    status?: TicketStatus;
    topic?: string;
    userId?: string;
    order?: "oldest" | "newest";
    cursor?: string;
    limit?: number;
  } = {}
) {
  const admin = requireAdminPermission(caller, "support.read");
  const pii = admin.perms.has("users.pii");
  const take = Math.min(Math.max(query.limit ?? ADMIN_TICKETS_PAGE, 1), 100);
  const dir = query.order === "newest" ? "desc" : "asc";

  const where: Prisma.SupportTicketWhereInput = {
    ...(query.status ? { status: query.status } : {}),
    ...(query.topic ? { topic: query.topic } : {}),
    ...(query.userId ? { userId: query.userId } : {}),
  };

  if (query.cursor) {
    const at = await db.supportTicket.findFirst({ where: { id: query.cursor, ...where }, select: { id: true } });
    if (!at) throw Errors.badRequest("Unknown cursor", "invalid_cursor");
  }

  // Counts per status for the same topic / person (the inbox's tabs).
  const countWhere: Prisma.SupportTicketWhereInput = {
    ...(query.topic ? { topic: query.topic } : {}),
    ...(query.userId ? { userId: query.userId } : {}),
  };
  const [rows, grouped] = await Promise.all([
    db.supportTicket.findMany({
      where,
      orderBy: [{ createdAt: dir }, { id: dir }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        topic: true,
        status: true,
        createdAt: true,
        userId: true,
        email: true,
        _count: { select: { attachments: true } },
      },
    }),
    db.supportTicket.groupBy({ by: ["status"], where: countWhere, _count: { _all: true } }),
  ]);

  const page = rows.slice(0, take);
  const counts = Object.fromEntries(TICKET_STATUSES.map((s) => [s, 0])) as Record<TicketStatus, number>;
  for (const g of grouped) counts[g.status] = g._count._all;

  return {
    items: page.map((t) => ({
      id: t.id,
      topic: t.topic,
      status: t.status,
      createdAt: t.createdAt.toISOString(),
      userId: t.userId,
      ...emailFor(t.email, pii),
      screenshotCount: t._count.attachments,
    })),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    counts,
  };
}

// ── Detail ─────────────────────────────────────────────────────────────────

async function personSummary(userId: string) {
  const user = await db.user.findUnique({
    where: { id: userId },
    select: { id: true, deletedAt: true, suspendedAt: true, subscription: { select: { plan: true, status: true, cancelAtPeriodEnd: true, currentPeriodEnd: true } } },
  });
  if (!user) return null;
  const { plan } = await getEntitlements(userId);
  return {
    id: user.id,
    deleted: user.deletedAt !== null,
    suspended: user.suspendedAt !== null,
    effectivePlan: plan,
    subscription: user.subscription
      ? {
          plan: user.subscription.plan,
          status: user.subscription.status,
          cancelAtPeriodEnd: user.subscription.cancelAtPeriodEnd,
          currentPeriodEnd: user.subscription.currentPeriodEnd?.toISOString() ?? null,
        }
      : null,
  };
}

async function refundCheck(userId: string) {
  try {
    const r = await getRefundEligibilityForUser(userId);
    if (!r) return null;
    return {
      eligible: r.eligible,
      rule: r.rule,
      creditsUsedPct: r.creditsUsedPct,
      daysSincePayment: r.daysSincePayment,
      paymentNumber: r.paymentNumber,
      previousRefunds: r.previousRefunds,
      paidAt: r.paidAt?.toISOString() ?? null,
    };
  } catch (err) {
    log.error({ err: errInfo(err) }, "[AdminSupport] Refund eligibility failed");
    return null;
  }
}

export async function getAdminSupportTicket(caller: AdminCaller, ticketId: string) {
  const admin = requireAdminPermission(caller, "support.read");
  const pii = admin.perms.has("users.pii");
  const ticket = await db.supportTicket.findUnique({
    where: { id: ticketId },
    select: {
      id: true,
      topic: true,
      status: true,
      createdAt: true,
      userId: true,
      email: true,
      message: true,
      diagnostics: true,
      attachments: {
        select: { id: true, providerId: true, mime: true, bytes: true, width: true, height: true, createdAt: true },
        orderBy: { createdAt: "asc" },
      },
    },
  });
  if (!ticket) throw Errors.notFound("Support ticket");

  const shots = ticket.attachments.filter((a) => isSupportScreenshotMime(a.mime));
  const expiresAt = new Date(Date.now() + ADMIN_SCREENSHOT_LINK_SECONDS * 1000).toISOString();
  let urls: (string | null)[] = shots.map(() => null);
  try {
    urls = await supportScreenshotLinks(
      shots.map((a) => ({ providerId: a.providerId, format: FORMAT_BY_MIME[a.mime as keyof typeof FORMAT_BY_MIME] })),
      { expiresInSeconds: ADMIN_SCREENSHOT_LINK_SECONDS }
    );
  } catch (err) {
    log.error({ err: errInfo(err) }, "[AdminSupport] Screenshot links failed");
  }

  const [person, refund] = await Promise.all([
    ticket.userId ? personSummary(ticket.userId) : Promise.resolve(null),
    ticket.userId && ticket.topic === "billing" ? refundCheck(ticket.userId) : Promise.resolve(null),
  ]);

  return {
    id: ticket.id,
    topic: ticket.topic,
    status: ticket.status,
    createdAt: ticket.createdAt.toISOString(),
    userId: ticket.userId,
    ...emailFor(ticket.email, pii),
    message: ticket.message,
    diagnostics: pickDiagnostics(ticket.diagnostics),
    screenshots: shots.map((a, i) => ({
      id: a.id,
      mime: a.mime,
      bytes: a.bytes,
      width: a.width,
      height: a.height,
      url: urls[i] ?? null,
    })),
    screenshotLinksExpireAt: shots.length > 0 ? expiresAt : null,
    screenshotsDeleteAfter: new Date(ticket.createdAt.getTime() + SUPPORT_SCREENSHOT_RETENTION_DAYS * DAY_MS).toISOString(),
    person,
    refund,
  };
}

// ── Status ─────────────────────────────────────────────────────────────────

export async function setAdminSupportTicketStatus(
  caller: AdminCaller,
  ticketId: string,
  input: { status: TicketStatus }
): Promise<{ id: string; status: TicketStatus; previousStatus: TicketStatus; changed: boolean }> {
  const admin = requireAdminPermission(caller, "support.manage");
  const ticket = await db.supportTicket.findUnique({ where: { id: ticketId }, select: { id: true, status: true, userId: true } });
  if (!ticket) throw Errors.notFound("Support ticket");
  if (ticket.status === input.status) {
    markAdminWriteUnchanged(admin);
    return { id: ticket.id, status: ticket.status, previousStatus: ticket.status, changed: false };
  }
  // Only from the status just read, so two staff members changing it at once can't both "win" silently.
  await db.$transaction(async (tx) => {
    const updated = await tx.supportTicket.updateMany({
      where: { id: ticketId, status: ticket.status },
      data: { status: input.status },
    });
    if (updated.count === 0) throw Errors.conflict("The ticket changed meanwhile; reload it", "ticket_changed");
    await tx.auditLog.create({
      data: adminAuditData(admin, "ADMIN_SET_TICKET_STATUS", ticket.userId, {
        ticketId,
        previousStatus: ticket.status,
        status: input.status,
      }),
    });
  });
  return { id: ticket.id, status: input.status, previousStatus: ticket.status, changed: true };
}
