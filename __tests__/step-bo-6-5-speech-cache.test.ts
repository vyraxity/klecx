/**
 * @jest-environment node
 *
 * Backoffice Step 6.5 — Read-aloud cache (`ADMIN_CONSOLE.md` §17):
 * - `GET /api/v1/admin/speech-cache?key&voice&model&cursor&limit` (`speech.manage`)
 * - `DELETE /api/v1/admin/speech-cache/:key` (`speech.manage`, file first, then row)
 * - Deleting an entry removes the MP3 from storage first, then the row, audits
 *   `ADMIN_DELETE_SPEECH_CACHE`, and makes the next play regenerate it.
 * - If storage deletion fails, the row stays intact so the admin can retry.
 * - Responses and audit rows never contain text.
 */
import { NextRequest } from "next/server";
import { db } from "@/server/db/client";
import { env } from "@/server/env";
import { createAccountWithFreeGrant } from "@/server/services/credits";
import { setUserPlanOverride, clearUserPlanOverrides } from "@/server/billing/plans";
import { setStorageProvider } from "@/server/storage";
import { MockStorageProvider } from "@/server/storage/mock";
import { setNaturalSpeechProviderForTesting } from "@/server/speech/gemini-tts";
import type { SpeechProvider } from "@/server/speech/provider";
import { pcmToWav } from "@/server/speech/wav";
import { prepareReadAloud, synthesizeReadAloudSegment } from "@/server/services/speech";
import {
  deleteAdminSpeechCache,
  listAdminSpeechCache,
} from "@/server/services/admin-speech-cache";
import { GET as listRoute } from "@/app/api/v1/admin/speech-cache/route";
import { DELETE as deleteRoute } from "@/app/api/v1/admin/speech-cache/[key]/route";
import { resetInMemoryRateLimits } from "@/server/http/rate-limit";
import { resetAdminJtisForTesting } from "@/server/http/admin-token";
import { newTestSigningKey, signTestAdminToken } from "@/server/testing/admin-token";
import type { Actor } from "@/server/auth/session";
import type { AdminActor } from "@/server/admin/actor";

const AUDIENCE = "klecx-local";
const testKey = newTestSigningKey("bo65-key");
const mutableEnv = env as { -readonly [K in keyof typeof env]: (typeof env)[K] };
const sfx = `${Date.now()}`.slice(-7);
const user = { id: `bo65_u_${sfx}`, email: `bo65_u_${sfx}@example.com` };
const wsId = `bo65_ws_${sfx}`;
let docId = "";
let doc2Id = "";
const modelTag = `fake-tts-bo65-${sfx}`;

let synthCalls = 0;
const fakeSpeechProvider: SpeechProvider = {
  id: "natural",
  modelId: modelTag,
  listVoices: () => [],
  async synthesize({ text }) {
    synthCalls++;
    const seconds = 2;
    const audio = pcmToWav(Buffer.alloc(24_000 * 2 * seconds));
    return { audio, mime: "audio/wav", usage: { chars: text.length, audioSeconds: seconds } };
  },
};

const mockStorage = new MockStorageProvider();

function makeAdmin(overrides: Partial<AdminActor> = {}): AdminActor {
  return {
    kind: "admin",
    source: "token",
    adminId: `adm_bo65_${sfx}`,
    email: "ops@vyraxity.example",
    perms: new Set(["speech.manage"]),
    requestId: `req_bo65_${sfx}`,
    reason: "Wrong pronunciation reported by listener",
    idempotencyKey: `idem_bo65_${sfx}`,
    ...overrides,
  };
}

const actor = (): Actor => ({
  userId: user.id,
  email: user.email,
  role: "USER",
  sessionId: `sess_${user.id}`,
});

async function cleanup() {
  await db.speechCache.deleteMany({ where: { modelId: { in: [modelTag, `${modelTag}-alt`] } } });
  await db.auditLog.deleteMany({ where: { adminId: `adm_bo65_${sfx}` } });
  await db.generation.deleteMany({ where: { actorId: user.id } });
  await db.workspace.deleteMany({ where: { id: wsId } });
  await db.creditAccount.deleteMany({ where: { userId: user.id } });
  await db.userPreference.deleteMany({ where: { userId: user.id } });
  await db.user.deleteMany({ where: { id: user.id } });
}

beforeAll(async () => {
  await cleanup();
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = [testKey.publicJwk];
  mutableEnv.BACKOFFICE_AUDIENCE = AUDIENCE;
  setStorageProvider(mockStorage);
  setNaturalSpeechProviderForTesting(fakeSpeechProvider);

  await db.user.create({
    data: { id: user.id, email: user.email, name: "Listener", emailVerified: true },
  });
  await createAccountWithFreeGrant(user.id);
  setUserPlanOverride(user.id, "LITE");

  await db.workspace.create({
    data: { id: wsId, ownerId: user.id, title: "Private workspace title" },
  });
  const resp = await db.response.create({
    data: { workspaceId: wsId, createdById: user.id, prompt: "Explain" },
  });
  const ver1 = await db.responseVersion.create({
    data: {
      responseId: resp.id,
      number: 1,
      modelKey: "text-economy",
      providerModelId: "x",
      promptVersion: "1",
      createdById: user.id,
      content: "Base response",
    },
  });
  const ver2 = await db.responseVersion.create({
    data: {
      responseId: resp.id,
      number: 2,
      modelKey: "text-economy",
      providerModelId: "x",
      promptVersion: "1",
      createdById: user.id,
      content: "Second base response",
    },
  });
  const d1 = await db.document.create({
    data: {
      workspaceId: wsId,
      versionId: ver1.id,
      title: "Doc 1",
      format: "md",
      createdById: user.id,
      currentRevision: 1,
    },
  });
  docId = d1.id;
  await db.documentRevision.create({
    data: {
      documentId: docId,
      revision: 1,
      content: "Secret text about distributed consensus that must never appear in admin responses.",
    },
  });

  const d2 = await db.document.create({
    data: {
      workspaceId: wsId,
      versionId: ver2.id,
      title: "Doc 2",
      format: "md",
      createdById: user.id,
      currentRevision: 1,
    },
  });
  doc2Id = d2.id;
  await db.documentRevision.create({
    data: {
      documentId: doc2Id,
      revision: 1,
      content: "Another confidential note synthesized with Zephyr.",
    },
  });
});

afterAll(async () => {
  mutableEnv.BACKOFFICE_PUBLIC_KEYS = undefined;
  mutableEnv.BACKOFFICE_AUDIENCE = undefined;
  clearUserPlanOverrides();
  setNaturalSpeechProviderForTesting(null);
  setStorageProvider(null);
  await cleanup();
});

beforeEach(() => {
  synthCalls = 0;
  resetInMemoryRateLimits();
  resetAdminJtisForTesting();
});

describe("Backoffice Step 6.5 — speech cache service and regeneration", () => {
  it("lists cache entries with filters, cursor pagination and totals, never exposing text", async () => {
    const prep = await prepareReadAloud(
      actor(),
      { type: "DOCUMENT_REVISION", id: docId },
      { codeOmitted: "Code omitted", voiceId: "Achird" }
    );
    expect(prep.segments[0]?.key).toMatch(/^[0-9a-f]{64}$/);

    const seg1 = await synthesizeReadAloudSegment(
      actor(),
      { type: "DOCUMENT_REVISION", id: docId },
      0,
      { codeOmitted: "Code omitted", voiceId: "Achird" }
    );
    expect(seg1.key).toBe(prep.segments[0]!.key);
    expect(synthCalls).toBe(1);

    const seg2 = await synthesizeReadAloudSegment(
      actor(),
      { type: "DOCUMENT_REVISION", id: doc2Id },
      0,
      { codeOmitted: "Code omitted", voiceId: "Zephyr" }
    );
    expect(synthCalls).toBe(2);

    const admin = makeAdmin();
    const listAll = await listAdminSpeechCache(admin, { model: modelTag });
    expect(listAll.items.map((i) => i.key)).toEqual([seg2.key, seg1.key]);
    expect(listAll.totals.entries).toBeGreaterThanOrEqual(2);
    expect(listAll.totals.bytes).toBeGreaterThan(0);
    expect(listAll.totals.seconds).toBeGreaterThanOrEqual(4);
    expect(JSON.stringify(listAll)).not.toContain("Secret text");
    expect(JSON.stringify(listAll)).not.toContain("confidential");

    // Filter by key prefix, exact key, voice ID, and "Voice 1" customer label (Zephyr = Voice 1).
    const byPrefix = await listAdminSpeechCache(admin, { key: seg1.key.slice(0, 12) });
    expect(byPrefix.items.map((i) => i.key)).toEqual([seg1.key]);

    const byVoiceLabel = await listAdminSpeechCache(admin, { voice: "Voice 1", model: modelTag });
    expect(byVoiceLabel.items.map((i) => i.key)).toEqual([seg2.key]);

    // Cursor pagination (limit 1).
    const page1 = await listAdminSpeechCache(admin, { model: modelTag, limit: 1 });
    expect(page1.items).toHaveLength(1);
    expect(page1.nextCursor).toBeTruthy();
    const page2 = await listAdminSpeechCache(admin, {
      model: modelTag,
      limit: 1,
      cursor: page1.nextCursor!,
    });
    expect(page2.items).toHaveLength(1);
    expect(page2.items[0]!.key).not.toBe(page1.items[0]!.key);
  });

  it("deletes the storage file BEFORE the DB row, audits the deletion, and makes the next play regenerate", async () => {
    const seg = await synthesizeReadAloudSegment(
      actor(),
      { type: "DOCUMENT_REVISION", id: docId },
      0,
      { codeOmitted: "Code omitted", voiceId: "Achird" }
    );
    const row = await db.speechCache.findUniqueOrThrow({ where: { key: seg.key } });
    expect(mockStorage.hasFile(row.storageId)).toBe(true);

    // Track exact order: storage.delete must complete BEFORE db.speechCache row disappears.
    const order: string[] = [];
    const origDelete = mockStorage.delete.bind(mockStorage);
    jest.spyOn(mockStorage, "delete").mockImplementationOnce(async (publicId, opts) => {
      const stillInDb = await db.speechCache.findUnique({ where: { key: seg.key } });
      expect(stillInDb).not.toBeNull();
      order.push("storage.delete");
      return origDelete(publicId, opts);
    });

    const idemKey = `idem_del_${sfx}`;
    const res = await deleteAdminSpeechCache(
      makeAdmin({ idempotencyKey: idemKey, reason: "Garbled audio reported via diagnostic id" }),
      seg.key
    );
    order.push("done");
    expect(order).toEqual(["storage.delete", "done"]);
    expect(res).toEqual({ deleted: true, key: seg.key });
    expect(mockStorage.hasFile(row.storageId)).toBe(false);
    expect(await db.speechCache.findUnique({ where: { key: seg.key } })).toBeNull();

    // Audit row written without any text.
    const audit = await db.auditLog.findFirstOrThrow({
      where: { action: "ADMIN_DELETE_SPEECH_CACHE", targetId: seg.key },
    });
    expect(audit).toMatchObject({
      actorType: "ADMIN",
      adminId: `adm_bo65_${sfx}`,
      metadata: expect.objectContaining({
        key: seg.key,
        voiceId: "Achird",
        modelId: modelTag,
        reason: "Garbled audio reported via diagnostic id",
        idempotencyKey: idemKey,
      }),
    });
    expect(JSON.stringify(audit)).not.toContain("Secret text");

    // Idempotent retry with the same Idempotency-Key answers 200 `{ deleted: true, key }`.
    const replay = await deleteAdminSpeechCache(
      makeAdmin({ idempotencyKey: idemKey, reason: "Garbled audio reported via diagnostic id" }),
      seg.key
    );
    expect(replay).toEqual({ deleted: true, key: seg.key });

    // A fresh request for an unknown key returns 404.
    await expect(
      deleteAdminSpeechCache(makeAdmin({ idempotencyKey: `idem_other_${sfx}` }), seg.key)
    ).rejects.toMatchObject({ status: 404, code: "speech_cache_not_found" });

    // Next play regenerates the clip!
    synthCalls = 0;
    const regenerated = await synthesizeReadAloudSegment(
      actor(),
      { type: "DOCUMENT_REVISION", id: docId },
      0,
      { codeOmitted: "Code omitted", voiceId: "Achird" }
    );
    expect(regenerated.cached).toBe(false);
    expect(synthCalls).toBe(1);
    expect(await db.speechCache.findUnique({ where: { key: seg.key } })).not.toBeNull();

    // A late retry of the first delete (same Idempotency-Key) answers the first result
    // and leaves the freshly cached clip alone.
    const lateReplay = await deleteAdminSpeechCache(
      makeAdmin({ idempotencyKey: idemKey, reason: "Garbled audio reported via diagnostic id" }),
      seg.key
    );
    expect(lateReplay).toEqual({ deleted: true, key: seg.key });
    expect(await db.speechCache.findUnique({ where: { key: seg.key } })).not.toBeNull();
    expect(
      await db.auditLog.count({ where: { action: "ADMIN_DELETE_SPEECH_CACHE", targetId: seg.key } })
    ).toBe(1);
  });

  it("keeps the speech_cache row intact if deleting the storage file fails", async () => {
    const seg = await synthesizeReadAloudSegment(
      actor(),
      { type: "DOCUMENT_REVISION", id: docId },
      0,
      { codeOmitted: "Code omitted", voiceId: "Achird" }
    );
    jest.spyOn(mockStorage, "delete").mockRejectedValueOnce(new Error("cloudinary_down"));

    await expect(
      deleteAdminSpeechCache(makeAdmin({ idempotencyKey: `idem_fail_${sfx}` }), seg.key)
    ).rejects.toMatchObject({ status: 502, code: "storage_delete_failed" });

    // Row is NOT deleted so the admin can retry once storage recovers.
    expect(await db.speechCache.findUnique({ where: { key: seg.key } })).not.toBeNull();
  });

  it("requires a reason on token-authenticated deletes", async () => {
    await expect(
      deleteAdminSpeechCache(makeAdmin({ reason: "" }), "a".repeat(64))
    ).rejects.toMatchObject({ status: 400, code: "reason_required" });
  });
});

describe("Backoffice Step 6.5 — HTTP routes and token guards", () => {
  it("enforces speech.manage and audience on GET and DELETE routes", async () => {
    const seg = await synthesizeReadAloudSegment(
      actor(),
      { type: "DOCUMENT_REVISION", id: doc2Id },
      0,
      { codeOmitted: "Code omitted", voiceId: "Zephyr" }
    );

    // Wrong permission -> 403
    const noPermToken = await signTestAdminToken({
      key: testKey,
      audience: AUDIENCE,
      method: "GET",
      path: `/api/v1/admin/speech-cache?key=${seg.key}`,
      perms: ["costs.read"],
    });
    const r403 = await listRoute(
      new NextRequest(`http://localhost:3000/api/v1/admin/speech-cache?key=${seg.key}`, {
        headers: { authorization: `Backoffice ${noPermToken}` },
      }),
      { params: Promise.resolve({}) }
    );
    expect(r403.status).toBe(403);

    // Wrong audience -> 401
    const badAudToken = await signTestAdminToken({
      key: testKey,
      audience: "klecx-production",
      method: "GET",
      path: `/api/v1/admin/speech-cache?key=${seg.key}`,
      perms: ["speech.manage"],
    });
    const r401 = await listRoute(
      new NextRequest(`http://localhost:3000/api/v1/admin/speech-cache?key=${seg.key}`, {
        headers: { authorization: `Backoffice ${badAudToken}` },
      }),
      { params: Promise.resolve({}) }
    );
    expect(r401.status).toBe(401);

    // Authorized GET -> 200
    const getToken = await signTestAdminToken({
      key: testKey,
      audience: AUDIENCE,
      method: "GET",
      path: `/api/v1/admin/speech-cache?key=${seg.key}`,
      perms: ["speech.manage"],
    });
    const r200 = await listRoute(
      new NextRequest(`http://localhost:3000/api/v1/admin/speech-cache?key=${seg.key}`, {
        headers: { authorization: `Backoffice ${getToken}` },
      }),
      { params: Promise.resolve({}) }
    );
    expect(r200.status).toBe(200);
    const listBody = await r200.json();
    expect(listBody.data.items).toHaveLength(1);
    expect(listBody.data.items[0].key).toBe(seg.key);

    // Authorized DELETE -> 200
    const delPath = `/api/v1/admin/speech-cache/${seg.key}`;
    const delToken = await signTestAdminToken({
      key: testKey,
      audience: AUDIENCE,
      method: "DELETE",
      path: delPath,
      perms: ["speech.manage"],
      reason: "Broken audio clip reported by user",
    });
    const delRes = await deleteRoute(
      new NextRequest(`http://localhost:3000${delPath}`, {
        method: "DELETE",
        headers: {
          authorization: `Backoffice ${delToken}`,
          "idempotency-key": `idem_http_${sfx}`,
        },
      }),
      { params: Promise.resolve({ key: seg.key }) }
    );
    expect(delRes.status).toBe(200);
    expect((await delRes.json()).data).toEqual({ deleted: true, key: seg.key });
  });
});
