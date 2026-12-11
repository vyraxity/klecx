import "server-only";
import { db } from "@/server/db/client";
import { log, errInfo } from "@/server/log";
import { recordAiCost } from "@/server/monitoring/cost-records";
import type { JobResult } from "./runner";

const BATCH = 200;

/**
 * Backoffice Step 3.1 — `record-ai-costs` (5-minute group).
 * Safety net that finds finished `generations` without a matching
 * `ai_cost_records` row (e.g. if inline recording failed after settlement)
 * and writes them in batches. Idempotent.
 */
export async function recordMissingAiCosts(limit: number = BATCH): Promise<JobResult> {
  const missing = await db.$queryRaw<{ id: string }[]>`
    SELECT g.id
    FROM generations g
    LEFT JOIN ai_cost_records c ON c.id = g.id
    WHERE g.status IN ('COMPLETED', 'FAILED', 'CANCELLED')
      AND c.id IS NULL
    ORDER BY g.created_at ASC
    LIMIT ${limit}
  `;

  let recorded = 0;
  let failed = 0;
  for (const row of missing) {
    try {
      const saved = await recordAiCost(row.id);
      if (saved) recorded++;
    } catch (err) {
      failed++;
      log.error(
        { job: "record-ai-costs", generationId: row.id, err: errInfo(err) },
        "could not record AI cost"
      );
    }
  }

  return {
    found: missing.length,
    recorded,
    failed,
    more: missing.length === limit,
  };
}
