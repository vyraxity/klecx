import "server-only";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import { adminAuditData, requireAdminPermission, type AdminActor, type AdminCaller } from "@/server/admin/actor";
import { adjust } from "@/server/services/credits";
import {
  getUsageByMember,
  getUsageSummary,
  getUsageTimeseries,
  listCreditHistory,
  ALLOWANCE_GRANT_REASONS,
} from "@/server/services/usage";
import { previewGrantForUser, type GrantDecision } from "@/server/billing/grants";
import { getEntitlements } from "@/server/billing/entitlements";
import { PLANS, type PlanKey } from "@/server/billing/plans";
import {
  CREDIT_ADJUST_HARD_LIMIT,
  type AdminCreditCategory,
} from "@/lib/schemas/admin/credits";
import type { CreditHistoryType } from "@/lib/usage/types";

/**
 * Backoffice Step 5.2 — a person's credits from the backoffice
 * (`ADMIN_CONSOLE.md` §3, §7, §16).
 *
 * Reads (`credits.read`) change nothing: no lazy grant (the next grant is only
 * previewed with `decideGrant()`), no workspace titles, and member names only
 * with `users.pii`. The adjustment (`credits.adjust`) runs `adjust()` with
 * the four-eyes rule of guide A3 checked again here (defence in depth): an
 * adjustment above the admin's limit (the token's `credits` claim, the
 * backoffice's role limits), above their daily limit, or above
 * `CREDIT_ADJUST_HARD_LIMIT` for anyone, runs only with an approval the token
 * carries (`approvalId` + the exact approved `delta`).
 */

const DAY_MS = 86_400_000;
/** Audit action of an admin adjustment (also read back for the daily limit). */
export const ADMIN_ADJUST_CREDITS = "ADMIN_ADJUST_CREDITS";
/** Ledger reason prefix: the person's history shows "Adjustment"; the code says why. */
export const ADMIN_ADJUST_LEDGER_REASON = "admin_adjust";
/**
 * The dev-cookie path (local only, until Backoffice Step 7.2) has every
 * permission but no backoffice roles: it may adjust up to the hard limit.
 */
export const DEV_COOKIE_CREDIT_LIMIT = CREDIT_ADJUST_HARD_LIMIT;
const RECENT_LEDGER_ROWS = 20;

async function requireUser(userId: string) {
  const user = await db.user.findUnique({ where: { id: userId }, select: { id: true, deletedAt: true } });
  if (!user) throw Errors.notFound("User");
  return user;
}

// ── reads ───────────────────────────────────────────────────────────────────

function explainGrant(decision: GrantDecision, resetsAt: Date | null, allowancePlan: PlanKey): string {
  const when = resetsAt ? resetsAt.toISOString().slice(0, 10) : null;
  switch (decision.kind) {
    case "free_monthly":
      return `A new Free month has started: the next time the person uses Klecx, their plan balance is set to ${decision.amount} credits.`;
    case "yearly_monthly":
      return `A new month of the yearly ${decision.plan} plan has started: the next time the person uses Klecx, their plan balance is set to ${decision.amount} credits.`;
    case "plan_ended":
      return `The paid plan (${decision.previousPlan}) has ended: the next time the person uses Klecx, leftover plan credits expire and the Free allowance starts (100 credits, or 0 if this Free period's credits were already given).`;
    case "stamp":
      return "The current balance will be recorded as this period's Free allowance (an account from before allowances were tracked).";
    case "none":
    default:
      if (allowancePlan === "FREE") {
        return when
          ? `Nothing is due now. The Free allowance renews on ${when} (the sign-up day of the month), if the email is verified.`
          : "Nothing is due now.";
      }
      return when
        ? `Nothing is due now. The plan's credits are next set on ${when} (renewal, or the next month of a yearly plan); monthly renewals are granted when Creem's payment webhook arrives.`
        : "Nothing is due now. The next allowance comes with the renewal's payment webhook from Creem.";
  }
}

function grantAmount(decision: GrantDecision): number | null {
  if (decision.kind === "free_monthly" || decision.kind === "yearly_monthly") return decision.amount;
  return null;
}

/** Balance, frozen state, current allowance, the next grant explained, and the last non-usage ledger rows. */
export async function getAdminUserCredits(caller: AdminCaller, userId: string) {
  requireAdminPermission(caller, "credits.read");
  await requireUser(userId);
  const [account, entitlements, preview] = await Promise.all([
    db.creditAccount.findUnique({
      where: { userId },
      select: {
        id: true,
        planBalance: true,
        topupBalance: true,
        allowancePlan: true,
        allowanceKey: true,
        frozenAt: true,
        frozenReason: true,
      },
    }),
    getEntitlements(userId),
    previewGrantForUser(userId),
  ]);

  const recent = account
    ? await db.creditLedger.findMany({
        where: { accountId: account.id, type: { in: ["GRANT", "EXPIRE", "REFUND", "ADJUST"] } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: RECENT_LEDGER_ROWS,
        select: {
          id: true,
          createdAt: true,
          type: true,
          reason: true,
          planDelta: true,
          topupDelta: true,
          planAfter: true,
          topupAfter: true,
        },
      })
    : [];
  const allowanceGrant = account?.allowanceKey
    ? await db.creditLedger.findUnique({
        where: { idempotencyKey: account.allowanceKey },
        select: { createdAt: true },
      })
    : account
      ? await db.creditLedger.findFirst({
          where: { accountId: account.id, type: "GRANT", reason: { in: [...ALLOWANCE_GRANT_REASONS] } },
          orderBy: { createdAt: "desc" },
          select: { createdAt: true },
        })
      : null;

  const allowancePlan = (account?.allowancePlan ?? "FREE") as PlanKey;
  const decision: GrantDecision = preview?.decision ?? { kind: "none" };
  const resetsAt = preview?.resetsAt ?? null;
  const plan = account?.planBalance ?? 0;
  const topup = account?.topupBalance ?? 0;
  return {
    userId,
    hasAccount: account !== null,
    balance: { plan, topup, total: plan + topup },
    frozen: account?.frozenAt ? { at: account.frozenAt.toISOString(), reason: account.frozenReason } : null,
    effectivePlan: entitlements.plan,
    allowance: {
      plan: allowancePlan,
      credits: PLANS[allowancePlan]?.credits ?? 0,
      key: account?.allowanceKey ?? null,
      since: allowanceGrant?.createdAt.toISOString() ?? null,
    },
    nextGrant: {
      kind: decision.kind,
      amount: grantAmount(decision),
      resetsAt: resetsAt?.toISOString() ?? null,
      explanation: account
        ? explainGrant(decision, resetsAt, allowancePlan)
        : "This person has no credit account yet (it is created with their first allowance).",
    },
    recent: recent.map((r) => ({
      id: r.id,
      at: r.createdAt.toISOString(),
      type: r.type,
      reason: r.reason,
      planDelta: r.planDelta,
      topupDelta: r.topupDelta,
      planAfter: r.planAfter,
      topupAfter: r.topupAfter,
    })),
  };
}

/** The person's credit history (what they see in Settings → Usage), without workspace titles or names. */
export async function listAdminCreditHistory(
  caller: AdminCaller,
  userId: string,
  query: { cursor?: string; type?: CreditHistoryType; limit?: number }
) {
  requireAdminPermission(caller, "credits.read");
  await requireUser(userId);
  const hasAccount = await db.creditAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!hasAccount) return { entries: [], nextCursor: null };
  const { entries, nextCursor } = await listCreditHistory(userId, {
    cursor: query.cursor,
    type: query.type,
    limit: query.limit,
    withNames: false,
  });
  return {
    entries: entries.map((e) => ({
      id: e.id,
      at: e.at,
      type: e.type,
      label: e.label,
      amount: e.amount,
      balanceAfter: e.balanceAfter,
      modelKey: e.modelKey,
      byOther: e.byOther,
    })),
    nextCursor,
  };
}

/** Settings → Usage's summary for that person (read-only: the next grant is only previewed). */
export async function getAdminUsageSummary(caller: AdminCaller, userId: string, period: "current" | "prev") {
  requireAdminPermission(caller, "credits.read");
  await requireUser(userId);
  const hasAccount = await db.creditAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!hasAccount) throw Errors.notFound("Credit account");
  const s = await getUsageSummary(userId, period, { readOnly: true });
  return {
    ...s,
    byKind: Object.entries(s.byKind).map(([kind, credits]) => ({ kind, credits })),
  };
}

export async function getAdminUsageTimeseries(
  caller: AdminCaller,
  userId: string,
  query: { from?: string; to?: string }
) {
  requireAdminPermission(caller, "credits.read");
  await requireUser(userId);
  const hasAccount = await db.creditAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!hasAccount) throw Errors.notFound("Credit account");
  const to = query.to ? new Date(`${query.to}T00:00:00Z`) : new Date();
  const from = query.from ? new Date(`${query.from}T00:00:00Z`) : new Date(to.getTime() - 29 * DAY_MS);
  return { points: await getUsageTimeseries(userId, from, to) };
}

/** People whose AI calls this person paid for in the period; names only with `users.pii`. */
export async function getAdminUsageByMember(caller: AdminCaller, userId: string, period: "current" | "prev") {
  const admin = requireAdminPermission(caller, "credits.read");
  await requireUser(userId);
  const hasAccount = await db.creditAccount.findUnique({ where: { userId }, select: { id: true } });
  if (!hasAccount) return { members: [] };
  const pii = admin.perms.has("users.pii");
  const rows = await getUsageByMember(userId, period);
  return {
    members: rows.map((r) => ({
      userId: r.userId,
      name: pii ? r.name : null,
      username: pii ? r.username : null,
      isAccountOwner: r.isYou,
      prompts: r.prompts,
      asks: r.asks,
      other: r.other,
      total: r.total,
    })),
  };
}

// ── adjustment ──────────────────────────────────────────────────────────────

function startOfUtcDay(d: Date): Date {
  return new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate()));
}

/** Credits this admin adjusted today (UTC) without an approval, either way. */
export async function adjustedTodayWithoutApproval(adminId: string, now = new Date()): Promise<number> {
  const rows = await db.$queryRaw<{ total: bigint | number | null }[]>`
    SELECT SUM(ABS((metadata->>'delta')::bigint)) AS total
    FROM audit_logs
    WHERE action = ${ADMIN_ADJUST_CREDITS}
      AND admin_id = ${adminId}
      AND created_at >= ${startOfUtcDay(now)}
      AND (metadata->>'approvalId') IS NULL
  `;
  return Number(rows[0]?.total ?? 0);
}

type Limits = { limit: number | null; dailyLimit: number | null; approval: { id: string; delta: number } | null };

function limitsOf(admin: AdminActor): Limits {
  if (admin.source === "dev-cookie") return { limit: DEV_COOKIE_CREDIT_LIMIT, dailyLimit: null, approval: null };
  const c = admin.creditAdjust;
  return { limit: c?.limit ?? null, dailyLimit: c?.dailyLimit ?? null, approval: c?.approval ?? null };
}

/**
 * Adds (`delta` > 0, to the top-up balance, which never expires) or removes
 * (`delta` < 0, plan credits first, never below 0) credits. Idempotent per
 * `Idempotency-Key` (and per approval: an approved adjustment can only ever
 * run once). Audited `ADMIN_ADJUST_CREDITS` in the same transaction as the
 * ledger row, with delta, category, reason and the approval id.
 */
export async function adminAdjustCredits(
  caller: AdminCaller,
  userId: string,
  input: { delta: number; reason: string; category: AdminCreditCategory }
) {
  const admin = requireAdminPermission(caller, "credits.adjust");
  const { delta, category } = input;
  const reason = input.reason.trim();
  const idempotencyKey = admin.idempotencyKey;
  if (!idempotencyKey) throw Errors.badRequest("An Idempotency-Key header is required", "idempotency_key_required");

  const user = await requireUser(userId);
  if (user.deletedAt) throw Errors.conflict("This account is deleted", "account_deleted");
  const account = await db.creditAccount.findUnique({
    where: { userId },
    select: { id: true, planBalance: true, topupBalance: true },
  });
  if (!account) throw Errors.notFound("Credit account");

  // Four eyes (guide A3), checked again on this side.
  const { limit, dailyLimit, approval } = limitsOf(admin);
  const size = Math.abs(delta);
  if (approval) {
    if (approval.delta !== delta) {
      throw Errors.forbidden("The approved change is different from this one", "approval_mismatch");
    }
  } else {
    const usedToday =
      dailyLimit !== null && admin.adminId ? await adjustedTodayWithoutApproval(admin.adminId) : 0;
    const overLimit = limit === null || size > limit || size > CREDIT_ADJUST_HARD_LIMIT;
    const overDaily = dailyLimit !== null && usedToday + size > dailyLimit;
    if (overLimit || overDaily) {
      throw new ApiError(
        403,
        "approval_required",
        "This adjustment needs a second staff member's approval",
        {
          limit,
          dailyLimit,
          usedToday,
          hardLimit: CREDIT_ADJUST_HARD_LIMIT,
          reason: overLimit ? "over_limit" : "over_daily_limit",
        }
      );
    }
  }

  if (delta < 0 && account.planBalance + account.topupBalance < size) {
    throw Errors.conflict("The balance is smaller than the credits to remove", "insufficient_balance", {
      balance: account.planBalance + account.topupBalance,
    });
  }

  const ledgerKey = approval
    ? `admin:approval:${approval.id}`
    : `admin:adjust:${admin.adminId ?? admin.userId ?? "dev"}:${idempotencyKey}`;
  let ledgerId: string | null = null;
  let balance;
  try {
    balance = await adjust(account.id, delta, `${ADMIN_ADJUST_LEDGER_REASON}:${category}`, ledgerKey, undefined, {
      afterInTx: async (tx, id) => {
        ledgerId = id;
        await tx.auditLog.create({
          data: adminAuditData(admin, ADMIN_ADJUST_CREDITS, userId, {
            delta,
            category,
            reason,
            ledgerId: id,
            approvalId: approval?.id ?? null,
            ...(approval ? {} : { limit, dailyLimit }),
          }),
        });
      },
    });
  } catch (err) {
    // `adjust()` refuses a change that would go below 0 (a spend raced us).
    if ((err as { status?: number }).status === 400) {
      throw Errors.conflict("The balance is smaller than the credits to remove", "insufficient_balance");
    }
    throw err;
  }

  const replayed = ledgerId === null;
  if (replayed) {
    const row = await db.creditLedger.findUnique({
      where: { idempotencyKey: ledgerKey },
      select: { id: true, accountId: true },
    });
    if (row && row.accountId !== account.id) {
      throw Errors.conflict("This idempotency key was used for another person", "idempotency_key_reused");
    }
    ledgerId = row?.id ?? null;
  }
  return {
    ledgerId: ledgerId ?? "",
    delta,
    category,
    balance: {
      plan: balance.planBalance,
      topup: balance.topupBalance,
      total: balance.planBalance + balance.topupBalance,
    },
    replayed,
    approvalId: approval?.id ?? null,
  };
}
