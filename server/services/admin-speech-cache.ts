import "server-only";
import type { Prisma } from "@/server/db/generated/client";
import { db } from "@/server/db/client";
import { ApiError, Errors } from "@/server/http/errors";
import { errInfo, log } from "@/server/log";
import { getStorageProvider } from "@/server/storage";
import { NATURAL_VOICES } from "@/lib/speech/voices";
import {
  adminAuditData,
  requireAdminPermission,
  type AdminActor,
  type AdminCaller,
} from "@/server/admin/actor";

/**
 * Backoffice Step 6.5 (`ADMIN_CONSOLE.md` §17): manage the shared read-aloud
 * audio cache (`speech_cache`).
 *
 * - Rows hold no text and responses never include any text.
 * - Deleting an entry removes the private MP3 from storage **first**, then
 *   deletes the `speech_cache` row and writes `ADMIN_DELETE_SPEECH_CACHE` to
 *   `audit_logs`. If storage deletion fails, the row stays so the admin can
 *   retry; once deleted, the next play synthesizes fresh audio.
 */

export const ADMIN_SPEECH_CACHE_PAGE = 50;
const KEY_PATTERN = /^[a-zA-Z0-9_-]{1,128}$/;
const TX_OPTIONS = { maxWait: 10_000, timeout: 15_000 };

export interface AdminSpeechCacheItem {
  key: string;
  voiceId: string;
  modelId: string;
  seconds: number;
  bytes: number;
  createdAt: string;
  lastUsedAt: string;
}

export interface AdminSpeechCacheTotals {
  entries: number;
  bytes: number;
  seconds: number;
}

export interface AdminSpeechCacheList {
  items: AdminSpeechCacheItem[];
  nextCursor: string | null;
  totals: AdminSpeechCacheTotals;
}

function requireReason(admin: AdminActor): string | null {
  const reason = admin.reason?.trim() ?? "";
  if (admin.source === "token" && reason.length < 3) {
    throw Errors.badRequest("A reason is required (at least 3 characters)", "reason_required");
  }
  return reason || null;
}

/** Resolves `"Voice 25"` (customer-facing label) or a voice id to a filter string. */
function resolveVoiceFilter(raw: string): string {
  const trimmed = raw.trim();
  const match = /^voice\s+#?(\d+)$/i.exec(trimmed);
  if (match) {
    const idx = Number(match[1]) - 1;
    if (idx >= 0 && idx < NATURAL_VOICES.length) {
      return NATURAL_VOICES[idx]!.id;
    }
  }
  return trimmed;
}

function buildWhere(query: {
  key?: string;
  voice?: string;
  model?: string;
}): Prisma.SpeechCacheWhereInput {
  const where: Prisma.SpeechCacheWhereInput = {};
  if (query.key) {
    const k = query.key.trim().toLowerCase();
    where.key = k.length === 64 ? k : { startsWith: k };
  }
  if (query.voice) {
    const voice = resolveVoiceFilter(query.voice);
    where.voiceId = { equals: voice, mode: "insensitive" };
  }
  if (query.model) {
    where.modelId = { equals: query.model.trim(), mode: "insensitive" };
  }
  return where;
}

/**
 * `GET /api/v1/admin/speech-cache?key&voice&model&cursor&limit` (`speech.manage`).
 * Ordered by newest `lastUsedAt` first (`id` tie-breaker), plus live totals
 * across the entire `speech_cache` table.
 */
export async function listAdminSpeechCache(
  caller: AdminCaller,
  query: {
    key?: string;
    voice?: string;
    model?: string;
    cursor?: string;
    limit?: number;
  } = {}
): Promise<AdminSpeechCacheList> {
  requireAdminPermission(caller, "speech.manage");
  const take = Math.min(Math.max(query.limit ?? ADMIN_SPEECH_CACHE_PAGE, 1), 100);
  const where = buildWhere(query);

  let rows;
  try {
    rows = await db.speechCache.findMany({
      where,
      orderBy: [{ lastUsedAt: "desc" }, { id: "desc" }],
      take: take + 1,
      ...(query.cursor ? { cursor: { id: query.cursor }, skip: 1 } : {}),
      select: {
        id: true,
        key: true,
        voiceId: true,
        modelId: true,
        seconds: true,
        bytes: true,
        createdAt: true,
        lastUsedAt: true,
      },
    });
  } catch (err) {
    if ((err as { code?: string })?.code === "P2025") {
      throw Errors.badRequest("Unknown pagination cursor", "invalid_cursor");
    }
    throw err;
  }

  const agg = await db.speechCache.aggregate({
    _count: { _all: true },
    _sum: { bytes: true, seconds: true },
  });

  const page = rows.slice(0, take);
  return {
    items: page.map((r) => ({
      key: r.key,
      voiceId: r.voiceId,
      modelId: r.modelId,
      seconds: Math.round(r.seconds * 100) / 100,
      bytes: r.bytes,
      createdAt: r.createdAt.toISOString(),
      lastUsedAt: r.lastUsedAt.toISOString(),
    })),
    nextCursor: rows.length > take ? page[page.length - 1]!.id : null,
    totals: {
      entries: agg._count._all,
      bytes: Number(agg._sum.bytes ?? 0),
      seconds: Math.round(Number(agg._sum.seconds ?? 0) * 100) / 100,
    },
  };
}

/**
 * `DELETE /api/v1/admin/speech-cache/:key` (`speech.manage`).
 * Deletes the private audio file from storage **first**, then deletes the
 * `speech_cache` row and writes `ADMIN_DELETE_SPEECH_CACHE` to `audit_logs`.
 */
export async function deleteAdminSpeechCache(
  caller: AdminCaller,
  rawKey: string
): Promise<{ deleted: true; key: string }> {
  const admin = requireAdminPermission(caller, "speech.manage");
  requireReason(admin);

  const key = rawKey.trim();
  if (!KEY_PATTERN.test(key)) {
    throw Errors.badRequest("Invalid speech cache key", "invalid_cache_key");
  }

  // A retry of a delete that already went through answers the first result,
  // even if a new play has cached the same clip again since (it isn't deleted twice).
  if (await earlierDelete(admin, key)) {
    return { deleted: true, key };
  }

  const existing = await db.speechCache.findUnique({
    where: { key },
    select: {
      id: true,
      key: true,
      voiceId: true,
      modelId: true,
      seconds: true,
      bytes: true,
      storageId: true,
    },
  });

  if (!existing) {
    throw new ApiError(404, "speech_cache_not_found", "Speech cache entry not found");
  }

  // Delete the audio file from storage FIRST (Cloudinary stores audio as resourceType "video").
  const storage = getStorageProvider();
  let fileDeleted = false;
  try {
    fileDeleted = await storage.delete(existing.storageId, {
      resourceType: "video",
      isPublic: false,
    });
    // MockStorageProvider returns false when the asset is already absent ("not found"),
    // whereas CloudinaryStorageProvider returns true for both "ok" and "not found".
    if (!fileDeleted) {
      const stillPresent = await storage.head(existing.storageId, {
        resourceType: "video",
        isPublic: false,
      });
      if (stillPresent === null) {
        fileDeleted = true;
      }
    }
  } catch (err) {
    log.error(
      { admin: "speech-cache-delete", key: existing.key, err: errInfo(err) },
      "failed to delete speech cache audio from storage"
    );
    throw new ApiError(
      502,
      "storage_delete_failed",
      "Could not delete the cached audio file from storage"
    );
  }

  if (!fileDeleted) {
    log.error(
      { admin: "speech-cache-delete", key: existing.key },
      "storage provider refused to delete speech cache audio"
    );
    throw new ApiError(
      502,
      "storage_delete_failed",
      "Could not delete the cached audio file from storage"
    );
  }

  await db.$transaction(
    [
      db.speechCache.deleteMany({ where: { id: existing.id } }),
      db.auditLog.create({
        data: adminAuditData(admin, "ADMIN_DELETE_SPEECH_CACHE", existing.key, {
          key: existing.key,
          voiceId: existing.voiceId,
          modelId: existing.modelId,
          bytes: existing.bytes,
          seconds: Math.round(existing.seconds * 100) / 100,
        }),
      }),
    ],
    TX_OPTIONS
  );

  return { deleted: true, key: existing.key };
}

async function earlierDelete(admin: AdminActor, key: string): Promise<boolean> {
  if (!admin.idempotencyKey) return false;
  const row = await db.auditLog.findFirst({
    where: {
      action: "ADMIN_DELETE_SPEECH_CACHE",
      targetId: key,
      adminId: admin.adminId,
      metadata: { path: ["idempotencyKey"], equals: admin.idempotencyKey },
    },
    select: { id: true },
  });
  return row !== null;
}
