import "server-only";
import { log, errInfo } from "@/server/log";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import type { Prisma } from "../db/generated/client";

export type ReserveContext = {
  generationId: string;
  actorId?: string | null;
  estimated?: boolean;
  /**
   * Runs inside the reservation transaction after the account row has been
   * locked (FOR UPDATE) and debited, before the ledger entry is written.
   * Throwing rolls the reservation back. Because every reservation on the
   * account waits on that lock, checks made here see all earlier reservations.
   */
  guard?: (tx: Prisma.TransactionClient) => Promise<void>;
};

export type BalanceResult = {
  planBalance: number;
  topupBalance: number;
};

/**
 * Throws 403 when nothing may spend the account's credits:
 * - `billing_frozen`: its owner has a DISPUTED subscription (chargeback, Step 8.1);
 * - `credits_frozen`: an admin froze the account (Step 8.6, abuse operations).
 */
export async function assertAccountNotFrozen(accountId: string): Promise<void> {
  const account = await db.creditAccount.findUnique({
    where: { id: accountId },
    select: { frozenAt: true, user: { select: { subscription: { select: { status: true } } } } },
  });
  if (account?.frozenAt) {
    throw Errors.forbidden("Generation is paused for this account", "credits_frozen");
  }
  if (account?.user.subscription?.status === "DISPUTED") {
    throw Errors.forbidden(
      "Generation is paused for this account while a payment dispute is open",
      "billing_frozen"
    );
  }
}

/**
 * Pre-10.6 fix: the 402 for a reservation the balance can't cover, with the
 * amount it needed and the balance (`details.needed`, `details.balance`).
 */
export function insufficientCredits(needed: number, balance: number): ApiError {
  return new ApiError(402, "insufficient_credits", "Not enough credits", {
    needed,
    balance: Math.max(0, balance),
  });
}

/**
 * Atomic hold: one statement, so two concurrent requests cannot both pass the check.
 * If idempotencyKey was already used, returns the existing state without deducting again.
 */
export async function reserve(
  accountId: string,
  n: number,
  key: string,
  ctx: ReserveContext
): Promise<BalanceResult> {
  if (n <= 0) {
    throw Errors.badRequest("Reservation amount must be greater than 0");
  }

  // Idempotency check before transaction
  const existing = await db.creditLedger.findUnique({
    where: { idempotencyKey: key },
  });
  if (existing) {
    return {
      planBalance: existing.planAfter,
      topupBalance: existing.topupAfter,
    };
  }

  // Step 8.4: the allowance of the current period (monthly Free, yearly months,
  // expiry of an ended plan) before anything is spent. Loaded lazily: grants.ts
  // imports this module. A failure here never blocks the reservation.
  try {
    const { ensureCurrentGrant } = await import("@/server/billing/grants");
    await ensureCurrentGrant(accountId);
  } catch (e) {
    log.error({ credits: "ensure_current_grant", accountId, err: errInfo(e) });
  }

  // Step 8.1: a disputed subscription (chargeback) freezes the account's credits.
  await assertAccountNotFrozen(accountId);

  try {
    return await db.$transaction(async (tx) => {
      // Re-check idempotency within transaction in case of concurrent attempt
      const innerExisting = await tx.creditLedger.findUnique({
        where: { idempotencyKey: key },
      });
      if (innerExisting) {
        return {
          planBalance: innerExisting.planAfter,
          topupBalance: innerExisting.topupAfter,
        };
      }

      const rows = await tx.$queryRaw<{
        plan_balance: number;
        topup_balance: number;
        plan_before: number;
        topup_before: number;
      }[]>`
        WITH prev AS (
          SELECT id, plan_balance, topup_balance
          FROM credit_accounts
          WHERE id = ${accountId} AND plan_balance + topup_balance >= ${n}
          FOR UPDATE
        )
        UPDATE credit_accounts ca SET
          plan_balance  = ca.plan_balance  - LEAST(ca.plan_balance, ${n}),
          topup_balance = ca.topup_balance - (${n} - LEAST(ca.plan_balance, ${n})),
          updated_at = now()
        FROM prev
        WHERE ca.id = prev.id
        RETURNING
          ca.plan_balance,
          ca.topup_balance,
          prev.plan_balance AS plan_before,
          prev.topup_balance AS topup_before
      `;

      const row = rows[0];
      if (!row) {
        // Pre-10.6 fix: say what was needed and what is left, so the person
        // sees "needs about N, you have M" (only shown for their own account;
        // a workspace member gets the owner-neutral message instead).
        const account = await tx.creditAccount.findUnique({
          where: { id: accountId },
          select: { planBalance: true, topupBalance: true },
        });
        throw insufficientCredits(n, account ? account.planBalance + account.topupBalance : 0);
      }

      if (ctx.guard) {
        await ctx.guard(tx);
      }

      const planDelta = row.plan_balance - row.plan_before;
      const topupDelta = row.topup_balance - row.topup_before;

      await tx.creditLedger.create({
        data: {
          accountId,
          type: "RESERVE",
          planDelta,
          topupDelta,
          planAfter: row.plan_balance,
          topupAfter: row.topup_balance,
          generationId: ctx.generationId,
          actorId: ctx.actorId ?? null,
          estimated: ctx.estimated ?? true,
          reason: "ai.reservation",
          idempotencyKey: key,
        },
      });

      return {
        planBalance: row.plan_balance,
        topupBalance: row.topup_balance,
      };
    }, { timeout: 15000, maxWait: 10000 });
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    // On race condition unique violation on idempotency_key, return existing ledger row
    if (
      err?.code === "P2002" ||
      err?.message?.includes("credit_ledger_idempotency_key_key")
    ) {
      const recorded = await db.creditLedger.findUnique({
        where: { idempotencyKey: key },
      });
      if (recorded) {
        return {
          planBalance: recorded.planAfter,
          topupBalance: recorded.topupAfter,
        };
      }
    }
    throw error;
  }
}

/**
 * Settles a reservation against actual credit consumption.
 * Refunds unused reserved credits or charges extra up to remaining balance.
 */
export async function settle(
  accountId: string,
  generationId: string,
  actualCredits: number,
  key?: string
): Promise<BalanceResult> {
  const idempotencyKey = key ?? `settle:${generationId}`;

  const existing = await db.creditLedger.findUnique({
    where: { idempotencyKey },
  });
  if (existing) {
    return {
      planBalance: existing.planAfter,
      topupBalance: existing.topupAfter,
    };
  }

  if (actualCredits < 0) {
    throw Errors.badRequest("Actual credits cannot be negative");
  }

  try {
    return await db.$transaction(async (tx) => {
      const innerExisting = await tx.creditLedger.findUnique({
        where: { idempotencyKey },
      });
      if (innerExisting) {
        return {
          planBalance: innerExisting.planAfter,
          topupBalance: innerExisting.topupAfter,
        };
      }

      const reservation = await tx.creditLedger.findFirst({
        where: { accountId, generationId, type: "RESERVE" },
      });
      if (!reservation) {
        throw Errors.notFound("Reservation");
      }

      const alreadyFinalized = await tx.creditLedger.findFirst({
        where: {
          accountId,
          generationId,
          type: { in: ["SETTLE", "RELEASE"] },
        },
      });
      if (alreadyFinalized) {
        throw Errors.conflict("Generation has already been settled or released");
      }

      const reservedTotal = -(reservation.planDelta + reservation.topupDelta);
      const diff = reservedTotal - actualCredits;

      let planDelta = 0;
      let topupDelta = 0;
      let planBalance = 0;
      let topupBalance = 0;

      if (diff > 0) {
        // Refund unused reserved credits.
        // If topup credits were used in reservation, refund topup first.
        const topupRefund = Math.min(diff, -reservation.topupDelta);
        const planRefund = diff - topupRefund;

        const rows = await tx.$queryRaw<{
          plan_balance: number;
          topup_balance: number;
        }[]>`
          UPDATE credit_accounts SET
            plan_balance  = plan_balance  + ${planRefund},
            topup_balance = topup_balance + ${topupRefund},
            updated_at = now()
          WHERE id = ${accountId}
          RETURNING plan_balance, topup_balance
        `;
        const row = rows[0];
        if (!row) throw Errors.notFound("CreditAccount");

        planDelta = planRefund;
        topupDelta = topupRefund;
        planBalance = row.plan_balance;
        topupBalance = row.topup_balance;
      } else if (diff < 0) {
        // Extra credits needed: charge up to what's left
        const extra = -diff;
        const rows = await tx.$queryRaw<{
          plan_balance: number;
          topup_balance: number;
          plan_before: number;
          topup_before: number;
        }[]>`
          WITH prev AS (
            SELECT id, plan_balance, topup_balance
            FROM credit_accounts
            WHERE id = ${accountId}
            FOR UPDATE
          )
          UPDATE credit_accounts ca SET
            plan_balance  = ca.plan_balance  - LEAST(ca.plan_balance, ${extra}),
            topup_balance = ca.topup_balance - LEAST(ca.topup_balance, ${extra} - LEAST(ca.plan_balance, ${extra})),
            updated_at = now()
          FROM prev
          WHERE ca.id = prev.id
          RETURNING
            ca.plan_balance,
            ca.topup_balance,
            prev.plan_balance AS plan_before,
            prev.topup_balance AS topup_before
        `;
        const row = rows[0];
        if (!row) throw Errors.notFound("CreditAccount");

        planDelta = row.plan_balance - row.plan_before;
        topupDelta = row.topup_balance - row.topup_before;
        planBalance = row.plan_balance;
        topupBalance = row.topup_balance;
      } else {
        // diff === 0
        const acc = await tx.creditAccount.findUnique({
          where: { id: accountId },
        });
        if (!acc) throw Errors.notFound("CreditAccount");
        planBalance = acc.planBalance;
        topupBalance = acc.topupBalance;
      }

      await tx.creditLedger.create({
        data: {
          accountId,
          type: "SETTLE",
          planDelta,
          topupDelta,
          planAfter: planBalance,
          topupAfter: topupBalance,
          generationId,
          actorId: reservation.actorId,
          reason: "ai.settle",
          idempotencyKey,
        },
      });

      return { planBalance, topupBalance };
    });
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (
      err?.code === "P2002" ||
      err?.message?.includes("credit_ledger_idempotency_key_key")
    ) {
      const recorded = await db.creditLedger.findUnique({
        where: { idempotencyKey },
      });
      if (recorded) {
        return {
          planBalance: recorded.planAfter,
          topupBalance: recorded.topupAfter,
        };
      }
    }
    throw error;
  }
}

/**
 * Fully releases a reservation back to the account.
 */
export async function release(
  accountId: string,
  generationId: string,
  key?: string
): Promise<BalanceResult> {
  const idempotencyKey = key ?? `release:${generationId}`;

  const existing = await db.creditLedger.findUnique({
    where: { idempotencyKey },
  });
  if (existing) {
    return {
      planBalance: existing.planAfter,
      topupBalance: existing.topupAfter,
    };
  }

  try {
    return await db.$transaction(async (tx) => {
      const innerExisting = await tx.creditLedger.findUnique({
        where: { idempotencyKey },
      });
      if (innerExisting) {
        return {
          planBalance: innerExisting.planAfter,
          topupBalance: innerExisting.topupAfter,
        };
      }

      const reservation = await tx.creditLedger.findFirst({
        where: { accountId, generationId, type: "RESERVE" },
      });
      if (!reservation) {
        throw Errors.notFound("Reservation");
      }

      const alreadyFinalized = await tx.creditLedger.findFirst({
        where: {
          accountId,
          generationId,
          type: { in: ["SETTLE", "RELEASE"] },
        },
      });
      if (alreadyFinalized) {
        throw Errors.conflict("Generation has already been settled or released");
      }

      const planRefund = -reservation.planDelta;
      const topupRefund = -reservation.topupDelta;

      const rows = await tx.$queryRaw<{
        plan_balance: number;
        topup_balance: number;
      }[]>`
        UPDATE credit_accounts SET
          plan_balance  = plan_balance  + ${planRefund},
          topup_balance = topup_balance + ${topupRefund},
          updated_at = now()
        WHERE id = ${accountId}
        RETURNING plan_balance, topup_balance
      `;
      const row = rows[0];
      if (!row) throw Errors.notFound("CreditAccount");

      await tx.creditLedger.create({
        data: {
          accountId,
          type: "RELEASE",
          planDelta: planRefund,
          topupDelta: topupRefund,
          planAfter: row.plan_balance,
          topupAfter: row.topup_balance,
          generationId,
          actorId: reservation.actorId,
          reason: "ai.release",
          idempotencyKey,
        },
      });

      return {
        planBalance: row.plan_balance,
        topupBalance: row.topup_balance,
      };
    });
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (
      err?.code === "P2002" ||
      err?.message?.includes("credit_ledger_idempotency_key_key")
    ) {
      const recorded = await db.creditLedger.findUnique({
        where: { idempotencyKey },
      });
      if (recorded) {
        return {
          planBalance: recorded.planAfter,
          topupBalance: recorded.topupAfter,
        };
      }
    }
    throw error;
  }
}

type DbClient = Prisma.TransactionClient | typeof db;

function isLedgerKeyConflict(error: unknown): boolean {
  const err = error as { code?: string; message?: string };
  return err?.code === "P2002" || Boolean(err?.message?.includes("credit_ledger_idempotency_key_key"));
}

/**
 * `grantPlan` inside the caller's transaction (Step 8.3: the webhook handler
 * grants in the same transaction as the subscription update). Locks the account
 * row, so a second call with the same key waits and then returns the recorded state.
 */
export async function grantPlanInTx(
  tx: Prisma.TransactionClient,
  accountId: string,
  amount: number,
  reason: string,
  key: string,
  options: { expireReason?: string } = {}
): Promise<BalanceResult & { granted: boolean }> {
  if (amount < 0) {
    throw Errors.badRequest("Grant amount cannot be negative");
  }

  const rows = await tx.$queryRaw<{
    id: string;
    plan_balance: number;
    topup_balance: number;
  }[]>`
    SELECT id, plan_balance, topup_balance
    FROM credit_accounts
    WHERE id = ${accountId}
    FOR UPDATE
  `;
  const current = rows[0];
  if (!current) throw Errors.notFound("CreditAccount");

  const existing = await tx.creditLedger.findUnique({ where: { idempotencyKey: key } });
  if (existing) {
    return { planBalance: existing.planAfter, topupBalance: existing.topupAfter, granted: false };
  }

  // Expire leftovers if any plan balance remained
  if (current.plan_balance > 0) {
    await tx.creditLedger.create({
      data: {
        accountId,
        type: "EXPIRE",
        planDelta: -current.plan_balance,
        topupDelta: 0,
        planAfter: 0,
        topupAfter: current.topup_balance,
        reason: options.expireReason ?? "monthly_reset",
        idempotencyKey: `${key}:expire`,
      },
    });
  }

  const updated = await tx.$queryRaw<{
    plan_balance: number;
    topup_balance: number;
  }[]>`
    UPDATE credit_accounts SET
      plan_balance = ${amount},
      updated_at = now()
    WHERE id = ${accountId}
    RETURNING plan_balance, topup_balance
  `;
  const updatedRow = updated[0];
  if (!updatedRow) throw Errors.notFound("CreditAccount");

  await tx.creditLedger.create({
    data: {
      accountId,
      type: "GRANT",
      planDelta: amount,
      topupDelta: 0,
      planAfter: updatedRow.plan_balance,
      topupAfter: updatedRow.topup_balance,
      reason,
      idempotencyKey: key,
    },
  });

  return { planBalance: updatedRow.plan_balance, topupBalance: updatedRow.topup_balance, granted: true };
}

/**
 * Grants plan allowance: sets planBalance = amount after writing an EXPIRE entry for any leftover plan credits.
 */
export async function grantPlan(
  accountId: string,
  amount: number,
  reason: string,
  key: string
): Promise<BalanceResult> {
  if (amount < 0) {
    throw Errors.badRequest("Grant amount cannot be negative");
  }

  const existing = await db.creditLedger.findUnique({
    where: { idempotencyKey: key },
  });
  if (existing) {
    return {
      planBalance: existing.planAfter,
      topupBalance: existing.topupAfter,
    };
  }

  try {
    const { planBalance, topupBalance } = await db.$transaction((tx) =>
      grantPlanInTx(tx, accountId, amount, reason, key)
    );
    return { planBalance, topupBalance };
  } catch (error: unknown) {
    if (isLedgerKeyConflict(error)) {
      const recorded = await db.creditLedger.findUnique({
        where: { idempotencyKey: key },
      });
      if (recorded) {
        return {
          planBalance: recorded.planAfter,
          topupBalance: recorded.topupAfter,
        };
      }
    }
    throw error;
  }
}

/**
 * Adds `amount` plan credits on top of the current balance (Step 8.5: an
 * upgrade mid-period adds the difference between the two plans' allowances).
 * Unlike `grantPlanInTx` nothing expires. Idempotent by `key`.
 */
export async function addPlanCreditsInTx(
  tx: Prisma.TransactionClient,
  accountId: string,
  amount: number,
  reason: string,
  key: string
): Promise<BalanceResult & { granted: boolean }> {
  const rows = await tx.$queryRaw<{ plan_balance: number; topup_balance: number }[]>`
    SELECT plan_balance, topup_balance FROM credit_accounts WHERE id = ${accountId} FOR UPDATE
  `;
  const current = rows[0];
  if (!current) throw Errors.notFound("CreditAccount");
  const existing = await tx.creditLedger.findUnique({ where: { idempotencyKey: key } });
  if (existing) return { planBalance: existing.planAfter, topupBalance: existing.topupAfter, granted: false };
  const add = Math.max(0, Math.floor(amount));
  const updated = await tx.$queryRaw<{ plan_balance: number; topup_balance: number }[]>`
    UPDATE credit_accounts SET plan_balance = plan_balance + ${add}, updated_at = now()
    WHERE id = ${accountId}
    RETURNING plan_balance, topup_balance
  `;
  const row = updated[0];
  if (!row) throw Errors.notFound("CreditAccount");
  await tx.creditLedger.create({
    data: {
      accountId,
      type: "GRANT",
      planDelta: add,
      topupDelta: 0,
      planAfter: row.plan_balance,
      topupAfter: row.topup_balance,
      reason,
      idempotencyKey: key,
    },
  });
  return { planBalance: row.plan_balance, topupBalance: row.topup_balance, granted: true };
}

/**
 * Takes back up to `amount` plan credits after a refund (Step 8.3), never more
 * than the plan balance: the balance floors at 0 and top-up credits are not
 * touched. Writes a `REFUND` ledger entry (also when nothing was left to take,
 * so the refund is on record). Idempotent by `key`.
 */
export async function refundPlanCreditsInTx(
  tx: Prisma.TransactionClient,
  accountId: string,
  amount: number,
  reason: string,
  key: string
): Promise<BalanceResult & { removed: number }> {
  const rows = await tx.$queryRaw<{ plan_balance: number; topup_balance: number }[]>`
    SELECT plan_balance, topup_balance
    FROM credit_accounts
    WHERE id = ${accountId}
    FOR UPDATE
  `;
  const current = rows[0];
  if (!current) throw Errors.notFound("CreditAccount");

  const existing = await tx.creditLedger.findUnique({ where: { idempotencyKey: key } });
  if (existing) {
    return { planBalance: existing.planAfter, topupBalance: existing.topupAfter, removed: -existing.planDelta };
  }

  const removed = Math.max(0, Math.min(Math.floor(amount), current.plan_balance));
  const updated = await tx.$queryRaw<{ plan_balance: number; topup_balance: number }[]>`
    UPDATE credit_accounts SET
      plan_balance = plan_balance - ${removed},
      updated_at = now()
    WHERE id = ${accountId}
    RETURNING plan_balance, topup_balance
  `;
  const row = updated[0];
  if (!row) throw Errors.notFound("CreditAccount");

  await tx.creditLedger.create({
    data: {
      accountId,
      type: "REFUND",
      planDelta: -removed,
      topupDelta: 0,
      planAfter: row.plan_balance,
      topupAfter: row.topup_balance,
      reason,
      idempotencyKey: key,
    },
  });
  return { planBalance: row.plan_balance, topupBalance: row.topup_balance, removed };
}

/** The credit account of `userId`, created (empty) when missing. */
export async function ensureCreditAccountInTx(client: DbClient, userId: string): Promise<{ id: string }> {
  const found = await client.creditAccount.findUnique({ where: { userId }, select: { id: true } });
  if (found) return found;
  return client.creditAccount.upsert({
    where: { userId },
    update: {},
    create: { userId },
    select: { id: true },
  });
}

/**
 * Grants topup allowance (adds amount to topupBalance).
 */
export async function grantTopup(
  accountId: string,
  amount: number,
  reason: string,
  key: string
): Promise<BalanceResult> {
  if (amount <= 0) {
    throw Errors.badRequest("Topup grant amount must be greater than 0");
  }

  const existing = await db.creditLedger.findUnique({
    where: { idempotencyKey: key },
  });
  if (existing) {
    return {
      planBalance: existing.planAfter,
      topupBalance: existing.topupAfter,
    };
  }

  try {
    return await db.$transaction(async (tx) => {
      const innerExisting = await tx.creditLedger.findUnique({
        where: { idempotencyKey: key },
      });
      if (innerExisting) {
        return {
          planBalance: innerExisting.planAfter,
          topupBalance: innerExisting.topupAfter,
        };
      }

      const rows = await tx.$queryRaw<{
        plan_balance: number;
        topup_balance: number;
      }[]>`
        UPDATE credit_accounts SET
          topup_balance = topup_balance + ${amount},
          updated_at = now()
        WHERE id = ${accountId}
        RETURNING plan_balance, topup_balance
      `;
      const row = rows[0];
      if (!row) throw Errors.notFound("CreditAccount");

      await tx.creditLedger.create({
        data: {
          accountId,
          type: "GRANT",
          planDelta: 0,
          topupDelta: amount,
          planAfter: row.plan_balance,
          topupAfter: row.topup_balance,
          reason,
          idempotencyKey: key,
        },
      });

      return {
        planBalance: row.plan_balance,
        topupBalance: row.topup_balance,
      };
    });
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (
      err?.code === "P2002" ||
      err?.message?.includes("credit_ledger_idempotency_key_key")
    ) {
      const recorded = await db.creditLedger.findUnique({
        where: { idempotencyKey: key },
      });
      if (recorded) {
        return {
          planBalance: recorded.planAfter,
          topupBalance: recorded.topupAfter,
        };
      }
    }
    throw error;
  }
}

/**
 * Manual credit adjustment (e.g. by an administrator or support).
 */
export async function adjust(
  accountId: string,
  delta: number | { plan?: number; topup?: number },
  reason: string,
  key: string,
  adminId?: string,
  options: {
    /**
     * Backoffice Step 5.2: runs inside the adjustment's transaction once the
     * ledger row exists (not on a replay of `key`), e.g. to write the audit row
     * atomically with the change.
     */
    afterInTx?: (tx: Prisma.TransactionClient, ledgerId: string) => Promise<void>;
  } = {}
): Promise<BalanceResult> {
  const existing = await db.creditLedger.findUnique({
    where: { idempotencyKey: key },
  });
  if (existing) {
    return {
      planBalance: existing.planAfter,
      topupBalance: existing.topupAfter,
    };
  }

  try {
    return await db.$transaction(async (tx) => {
      const innerExisting = await tx.creditLedger.findUnique({
        where: { idempotencyKey: key },
      });
      if (innerExisting) {
        return {
          planBalance: innerExisting.planAfter,
          topupBalance: innerExisting.topupAfter,
        };
      }

      let planDelta = 0;
      let topupDelta = 0;

      if (typeof delta === "number") {
        if (delta >= 0) {
          topupDelta = delta;
        } else {
          // Negative adjustment: deduct from plan then topup
          const needed = -delta;
          const current = await tx.$queryRaw<{
            plan_balance: number;
            topup_balance: number;
          }[]>`
            SELECT plan_balance, topup_balance
            FROM credit_accounts
            WHERE id = ${accountId}
            FOR UPDATE
          `;
          const currentAccount = current[0];
          if (!currentAccount) throw Errors.notFound("CreditAccount");

          if (currentAccount.plan_balance + currentAccount.topup_balance < needed) {
            throw Errors.badRequest("Insufficient credits for adjustment");
          }

          const planDeduct = Math.min(currentAccount.plan_balance, needed);
          const topupDeduct = needed - planDeduct;
          planDelta = -planDeduct;
          topupDelta = -topupDeduct;
        }
      } else {
        planDelta = delta.plan ?? 0;
        topupDelta = delta.topup ?? 0;
      }

      const rows = await tx.$queryRaw<{
        plan_balance: number;
        topup_balance: number;
      }[]>`
        WITH prev AS (
          SELECT id, plan_balance, topup_balance
          FROM credit_accounts
          WHERE id = ${accountId}
            AND plan_balance + ${planDelta} >= 0
            AND topup_balance + ${topupDelta} >= 0
          FOR UPDATE
        )
        UPDATE credit_accounts ca SET
          plan_balance  = ca.plan_balance  + ${planDelta},
          topup_balance = ca.topup_balance + ${topupDelta},
          updated_at = now()
        FROM prev
        WHERE ca.id = prev.id
        RETURNING ca.plan_balance, ca.topup_balance
      `;
      const row = rows[0];
      if (!row) {
        throw Errors.badRequest("Adjustment would result in negative balance");
      }

      const ledger = await tx.creditLedger.create({
        data: {
          accountId,
          type: "ADJUST",
          planDelta,
          topupDelta,
          planAfter: row.plan_balance,
          topupAfter: row.topup_balance,
          actorId: adminId ?? null,
          reason,
          idempotencyKey: key,
        },
        select: { id: true },
      });
      if (options.afterInTx) await options.afterInTx(tx, ledger.id);

      return {
        planBalance: row.plan_balance,
        topupBalance: row.topup_balance,
      };
    });
  } catch (error: unknown) {
    const err = error as { code?: string; message?: string };
    if (
      err?.code === "P2002" ||
      err?.message?.includes("credit_ledger_idempotency_key_key")
    ) {
      const recorded = await db.creditLedger.findUnique({
        where: { idempotencyKey: key },
      });
      if (recorded) {
        return {
          planBalance: recorded.planAfter,
          topupBalance: recorded.topupAfter,
        };
      }
    }
    throw error;
  }
}

/**
 * Computes daily credit consumption for an account based on RESERVE and SETTLE deltas.
 */
export async function getDailyUsage(
  accountId: string,
  client: Prisma.TransactionClient | typeof db = db
): Promise<number> {
  // RELEASE gives back a failed or cancelled reservation, so it counts too.
  const rows = await client.$queryRaw<{ total: bigint | number | null }[]>`
    SELECT COALESCE(SUM(-(plan_delta + topup_delta)), 0) AS total
    FROM credit_ledger
    WHERE account_id = ${accountId}
      AND type IN ('RESERVE', 'SETTLE', 'RELEASE')
      AND created_at >= date_trunc('day', now())
  `;
  const row = rows[0];
  return Number(row?.total ?? 0);
}

/**
 * Reservations on the account that are still open (no SETTLE or RELEASE yet),
 * i.e. AI calls running right now. Reservations older than `staleAfterMs` are
 * ignored: a call that crashed without releasing must not block forever.
 */
export async function countOpenReservations(
  accountId: string,
  staleAfterMs: number,
  client: Prisma.TransactionClient | typeof db = db
): Promise<number> {
  const since = new Date(Date.now() - staleAfterMs);
  const rows = await client.$queryRaw<{ open: bigint | number }[]>`
    SELECT COUNT(*) AS open
    FROM credit_ledger r
    WHERE r.account_id = ${accountId}
      AND r.type = 'RESERVE'
      AND r.created_at >= ${since}
      AND NOT EXISTS (
        SELECT 1 FROM credit_ledger s
        WHERE s.account_id = r.account_id
          AND s.generation_id = r.generation_id
          AND s.type IN ('SETTLE', 'RELEASE')
      )
  `;
  return Number(rows[0]?.open ?? 0);
}

/**
 * Creates credit account on user sign-up with 100 free credits.
 */
export async function createAccountWithFreeGrant(userId: string) {
  const key = `signup:${userId}`;

  return db.$transaction(async (tx) => {
    let account = await tx.creditAccount.findUnique({
      where: { userId },
    });

    if (!account) {
      account = await tx.creditAccount.create({
        data: {
          userId,
          planBalance: 100,
          topupBalance: 0,
          // The signup grant is the first Free period's allowance: the first
          // ensureCurrentGrant() stamps that period's key (Step 8.4).
          allowancePlan: "FREE",
        },
      });

      await tx.creditLedger.create({
        data: {
          accountId: account.id,
          type: "GRANT",
          planDelta: 100,
          topupDelta: 0,
          planAfter: 100,
          topupAfter: 0,
          reason: "monthly_free",
          idempotencyKey: key,
        },
      });
    }

    return account;
  });
}

/**
 * Retrieves credit account by user ID.
 */
export async function getAccountByUserId(userId: string) {
  return db.creditAccount.findUnique({
    where: { userId },
  });
}

/**
 * Retrieves credit account by account ID.
 */
export async function getAccount(accountId: string) {
  return db.creditAccount.findUnique({
    where: { id: accountId },
  });
}
