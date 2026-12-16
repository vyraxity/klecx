import "server-only";
import { z } from "zod";
import { FEATURE_KEYS, isFeatureKey, type FeatureKey } from "@/lib/features/flags";

/** Backoffice Step 2.1: one public key the backoffice may sign admin tokens with. */
const backofficePublicJwkSchema = z
  .object({
    kty: z.literal("OKP"),
    crv: z.literal("Ed25519"),
    x: z.string().min(40).max(64),
    kid: z.string().min(1).max(128),
    alg: z.literal("EdDSA").optional(),
    use: z.literal("sig").optional(),
  })
  .strict();
const backofficePublicKeysSchema = z
  .array(backofficePublicJwkSchema)
  .min(1)
  .max(5)
  .refine((keys) => new Set(keys.map((k) => k.kid)).size === keys.length);
export type BackofficePublicJwk = z.infer<typeof backofficePublicJwkSchema>;

const emptyToUndefined = <T extends z.ZodTypeAny>(schema: T) =>
  z.preprocess((v) => (v === "" ? undefined : v), schema);

export const envSchema = z
  .object({
    NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
    APP_URL: z.string().url(), // replaces DOMAIN
    DATABASE_URL: z.string().url(),
    BETTER_AUTH_SECRET: z.string().min(32),
    GEMINI_API_KEY: z.string().min(10),
    // Step 10.4: "fake" = the deterministic test provider (`server/ai/providers/fake.ts`):
    // no AI network calls, for end-to-end and load tests. Refused in production.
    AI_PROVIDER: emptyToUndefined(z.enum(["gemini", "fake"]).optional()),
    // Step 10.4: end-to-end/load test mode (`server/testing/e2e.ts`): test inbox instead of
    // emails, fake Creem, in-memory rate limits, fake AI allowed in a production build.
    // Never on a hosted deployment: refused whenever VERCEL is set.
    E2E_TEST_MODE: emptyToUndefined(z.enum(["true", "false"]).default("false")).transform((v) => v === "true"),
    /** Set by Vercel on every deployment; only read to refuse test mode there. */
    VERCEL: emptyToUndefined(z.string().optional()),
    // Fallbacks = the models the credits are priced for (lib/ai/model-catalog.ts; owner,
    // 2026-11-24/28). Fast & Efficient = economy, Standard Reasoning = standard.
    GEMINI_TEXT_MODEL: z.string().default("gemini-3.1-flash-lite"),
    GEMINI_TEXT_MODEL_ECONOMY: z.string().default("gemini-3.1-flash-lite"),
    GEMINI_TEXT_MODEL_STANDARD: z.string().default("gemini-3.8-flash"),
    // Image generation is off until an admin turns on the `imageGeneration` feature switch; same model as .env.example.
    GEMINI_IMAGE_MODEL: z.string().default("gemini-nano-banana-2.1"),
    AI_TRANSCRIBE_MODEL: emptyToUndefined(z.string().optional()),
    /** Step 9.4: the natural-voice read-aloud model (text-to-speech). */
    GEMINI_TTS_MODEL: z.string().default("gemini-3.8-flash-lite-tts"),
    RESEND_API_KEY: z.string().startsWith("re_"),
    EMAIL_FROM: z.string().min(3),
    SUPPORT_EMAIL: emptyToUndefined(z.string().min(3).optional()),
    PRIVACY_EMAIL: emptyToUndefined(z.string().min(3).optional()),
    ABUSE_EMAIL: emptyToUndefined(z.string().min(3).optional()),
    LEGAL_EMAIL: emptyToUndefined(z.string().min(3).optional()),
    BILLING_EMAIL: emptyToUndefined(z.string().min(3).optional()),
    // Step 10.2: monitoring alerts (provider errors, costs, webhooks…). Defaults to BILLING_EMAIL.
    ALERTS_EMAIL: emptyToUndefined(z.string().min(3).optional()),
    // Step 10.3: the bearer secret the scheduler sends to /api/cron/<job>. Unset: every job call is refused.
    CRON_SECRET: emptyToUndefined(z.string().min(32).optional()),
    // Step 10.1: security reports (security.txt). Defaults to SUPPORT_EMAIL.
    SECURITY_EMAIL: emptyToUndefined(z.string().min(3).optional()),
    COMPANY_LEGAL_NAME: emptyToUndefined(z.string().min(1).optional()),
    COMPANY_ADDRESS: emptyToUndefined(z.string().min(1).optional()),
    COMPANY_COUNTRY: emptyToUndefined(z.string().min(2).optional()),
    COMPANY_REG_NUMBER: emptyToUndefined(z.string().min(1).optional()),
    COMPANY_WEBSITE: emptyToUndefined(z.string().url().optional()),
    SOCIAL_X_URL: emptyToUndefined(z.string().url().optional()),
    SOCIAL_GITHUB_URL: emptyToUndefined(z.string().url().optional()),
    STATUS_PAGE_URL: emptyToUndefined(z.string().url().optional()),
    // Step 10.6: features switched off for this deployment, comma-separated keys from
    // `FEATURE_KEYS` (e.g. "webSearch,voiceInput"); "ai" is the kill switch. Unknown keys are refused.
    DISABLED_FEATURES: emptyToUndefined(z.string().optional()).transform((v, ctx): FeatureKey[] => {
      const keys = (v ?? "").split(",").map((k) => k.trim()).filter(Boolean);
      const unknown = keys.filter((k) => !isFeatureKey(k));
      if (unknown.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `unknown feature(s) ${unknown.join(", ")}; known: ${FEATURE_KEYS.join(", ")}`,
        });
        return z.NEVER;
      }
      return [...new Set(keys)] as FeatureKey[];
    }),
    // Backoffice Step 2.1: public Ed25519 keys (JSON array of JWKs with `kid`) that may sign
    // admin tokens, and this deployment's audience. Unset: every /api/v1/admin/* call is 401.
    BACKOFFICE_PUBLIC_KEYS: emptyToUndefined(z.string().optional()).transform((v, ctx): BackofficePublicJwk[] | undefined => {
      if (v === undefined) return undefined;
      let parsed: unknown;
      try {
        parsed = JSON.parse(v);
      } catch {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: "must be a JSON array of public JWKs" });
        return z.NEVER;
      }
      const result = backofficePublicKeysSchema.safeParse(parsed);
      if (!result.success) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: "must be a JSON array of Ed25519 public JWKs (kty OKP, crv Ed25519, x, kid; never the private part d), with distinct kids",
        });
        return z.NEVER;
      }
      return result.data;
    }),
    BACKOFFICE_AUDIENCE: emptyToUndefined(z.enum(["klecx-local", "klecx-preview", "klecx-production"]).optional()),
    BILLING_ENABLED: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    // Step 8.2 — billing provider. Test mode: CREEM_API_BASE=https://test-api.creem.io with a test key.
    BILLING_PROVIDER: emptyToUndefined(z.enum(["creem"]).optional()),
    CREEM_API_KEY: emptyToUndefined(z.string().min(10).optional()),
    CREEM_API_BASE: emptyToUndefined(z.string().url().optional()),
    CREEM_WEBHOOK_SECRET: emptyToUndefined(z.string().min(8).optional()),
    CREEM_PRODUCT_LITE_MONTH: emptyToUndefined(z.string().startsWith("prod_").optional()),
    CREEM_PRODUCT_LITE_YEAR: emptyToUndefined(z.string().startsWith("prod_").optional()),
    CREEM_PRODUCT_STANDARD_MONTH: emptyToUndefined(z.string().startsWith("prod_").optional()),
    CREEM_PRODUCT_STANDARD_YEAR: emptyToUndefined(z.string().startsWith("prod_").optional()),
    CREEM_PRODUCT_PRO_MONTH: emptyToUndefined(z.string().startsWith("prod_").optional()),
    CREEM_PRODUCT_PRO_YEAR: emptyToUndefined(z.string().startsWith("prod_").optional()),
    GITHUB_CLIENT_ID: z.string().optional(),
    GITHUB_CLIENT_SECRET: z.string().optional(),
    GOOGLE_CLIENT_ID: z.string().optional(),
    GOOGLE_CLIENT_SECRET: z.string().optional(),
    UPSTASH_REDIS_REST_URL: emptyToUndefined(z.string().url().optional()),
    UPSTASH_REDIS_REST_TOKEN: emptyToUndefined(z.string().min(1).optional()),
    CLOUDINARY_CLOUD_NAME: emptyToUndefined(z.string().optional()),
    CLOUDINARY_API_KEY: emptyToUndefined(z.string().optional()),
    CLOUDINARY_API_SECRET: emptyToUndefined(z.string().optional()),
    CLOUDINARY_UPLOAD_FOLDER: z.string().default("klecx/dev"),
    // The Cloudinary account's folder mode. Unset: asked once from Cloudinary's Admin API.
    // "dynamic" (newer accounts): Media Library folders come from `asset_folder`, not from
    // slashes in the public id, so uploads also send `asset_folder`.
    CLOUDINARY_FOLDER_MODE: emptyToUndefined(z.enum(["fixed", "dynamic"]).optional()),
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: emptyToUndefined(z.string().optional()),
    TRUST_PROXY: z
      .enum(["true", "false"])
      .default("false")
      .transform((v) => v === "true"),
    DEV_DEFAULT_PLAN: emptyToUndefined(
      z.enum(["FREE", "LITE", "STANDARD", "PRO"]).optional()
    ),
  })
  .superRefine((data, ctx) => {
    if (data.E2E_TEST_MODE && data.VERCEL) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["E2E_TEST_MODE"],
        message: "E2E_TEST_MODE is for CI and local test runs; it is refused on Vercel deployments",
      });
    }
    if (data.AI_PROVIDER === "fake" && (data.VERCEL || (data.NODE_ENV === "production" && !data.E2E_TEST_MODE))) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["AI_PROVIDER"],
        message: 'AI_PROVIDER="fake" is for tests only: refused in production (except a local E2E_TEST_MODE build) and on Vercel',
      });
    }
    const hasRedisUrl = Boolean(data.UPSTASH_REDIS_REST_URL);
    const hasRedisToken = Boolean(data.UPSTASH_REDIS_REST_TOKEN);

    if (hasRedisUrl !== hasRedisToken) {
      if (!hasRedisUrl) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["UPSTASH_REDIS_REST_URL"],
          message:
            "UPSTASH_REDIS_REST_URL is required when UPSTASH_REDIS_REST_TOKEN is set",
        });
      }
      if (!hasRedisToken) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["UPSTASH_REDIS_REST_TOKEN"],
          message:
            "UPSTASH_REDIS_REST_TOKEN is required when UPSTASH_REDIS_REST_URL is set",
        });
      }
      return;
    }

    // A local end-to-end run of a production build uses the in-memory limiter.
    if (data.NODE_ENV === "production" && !data.E2E_TEST_MODE) {
      if (!hasRedisUrl) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["UPSTASH_REDIS_REST_URL"],
          message: "UPSTASH_REDIS_REST_URL is required in production",
        });
      }
      if (!hasRedisToken) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["UPSTASH_REDIS_REST_TOKEN"],
          message: "UPSTASH_REDIS_REST_TOKEN is required in production",
        });
      }

      // Billing on in production needs the provider, its key, the webhook secret
      // (Step 8.3) and every product (Step 8.2).
      if (data.BILLING_ENABLED) {
        const requiredForBilling: Array<keyof typeof data> = [
          "BILLING_PROVIDER",
          "CREEM_API_KEY",
          "CREEM_API_BASE",
          "CREEM_WEBHOOK_SECRET",
          "CREEM_PRODUCT_LITE_MONTH",
          "CREEM_PRODUCT_LITE_YEAR",
          "CREEM_PRODUCT_STANDARD_MONTH",
          "CREEM_PRODUCT_STANDARD_YEAR",
          "CREEM_PRODUCT_PRO_MONTH",
          "CREEM_PRODUCT_PRO_YEAR",
        ];
        for (const field of requiredForBilling) {
          if (!data[field]) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [field],
              message: `${String(field)} is required in production when BILLING_ENABLED=true`,
            });
          }
        }
      }

      const requiredInProd: Array<keyof typeof data> = [
        "SUPPORT_EMAIL",
        "PRIVACY_EMAIL",
        "ABUSE_EMAIL",
        "COMPANY_LEGAL_NAME",
        "COMPANY_ADDRESS",
        "COMPANY_COUNTRY",
      ];
      for (const field of requiredInProd) {
        if (!data[field]) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [field],
            message: `${String(field)} is required in production`,
          });
        }
      }
    }

    const hasCloudinaryName = Boolean(data.CLOUDINARY_CLOUD_NAME);
    const hasCloudinaryKey = Boolean(data.CLOUDINARY_API_KEY);
    const hasCloudinarySecret = Boolean(data.CLOUDINARY_API_SECRET);
    if (
      (hasCloudinaryName || hasCloudinaryKey || hasCloudinarySecret) &&
      !(hasCloudinaryName && hasCloudinaryKey && hasCloudinarySecret)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["CLOUDINARY_CLOUD_NAME"],
        message:
          "CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, and CLOUDINARY_API_SECRET must all be set together",
      });
    }
  })
  .transform((data) => {
    const supportEmail = data.SUPPORT_EMAIL || "support@example.test";
    const privacyEmail = data.PRIVACY_EMAIL || "privacy@example.test";
    const abuseEmail = data.ABUSE_EMAIL || "abuse@example.test";
    const legalEmail = data.LEGAL_EMAIL || supportEmail;
    const billingEmail = data.BILLING_EMAIL || supportEmail;
    const alertsEmail = data.ALERTS_EMAIL || billingEmail;
    const securityEmail = data.SECURITY_EMAIL || supportEmail;

    return {
      ...data,
      SUPPORT_EMAIL: supportEmail,
      PRIVACY_EMAIL: privacyEmail,
      ABUSE_EMAIL: abuseEmail,
      LEGAL_EMAIL: legalEmail,
      BILLING_EMAIL: billingEmail,
      ALERTS_EMAIL: alertsEmail,
      SECURITY_EMAIL: securityEmail,
      COMPANY_LEGAL_NAME: data.COMPANY_LEGAL_NAME || "Vyraxity",
      COMPANY_ADDRESS: data.COMPANY_ADDRESS || "Lagos, Nigeria",
      COMPANY_COUNTRY: data.COMPANY_COUNTRY || "NG",
      COMPANY_WEBSITE: data.COMPANY_WEBSITE || "https://vyraxity.com",
    };
  });

export function validateEnv(input: Record<string, unknown> = process.env) {
  const isNextProductionBuildPhase =
    input === process.env &&
    process.env.NEXT_PHASE === "phase-production-build" &&
    !input.UPSTASH_REDIS_REST_URL &&
    !input.UPSTASH_REDIS_REST_TOKEN;

  const rawEnv = {
    ...input,
    // During `next build` (static page data collection), allow local builds without
    // Redis credentials to validate as development unless Redis vars are supplied.
    // At production runtime (`next start` / serverless invocation), NODE_ENV="production"
    // strictly requires both UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN.
    NODE_ENV: isNextProductionBuildPhase ? "development" : input.NODE_ENV,
    APP_URL: input.APP_URL || input.DOMAIN,
    BETTER_AUTH_SECRET: input.BETTER_AUTH_SECRET || input.AUTH_SECRET,
    GEMINI_TEXT_MODEL:
      input.GEMINI_TEXT_MODEL || input.GEMINI_TEXT_MODEL_ECONOMY || undefined,
    GEMINI_TEXT_MODEL_ECONOMY:
      input.GEMINI_TEXT_MODEL_ECONOMY || input.GEMINI_TEXT_MODEL || undefined,
    GEMINI_TEXT_MODEL_STANDARD: input.GEMINI_TEXT_MODEL_STANDARD || undefined,
    GEMINI_IMAGE_MODEL: input.GEMINI_IMAGE_MODEL || undefined,
    SUPPORT_EMAIL: input.SUPPORT_EMAIL || undefined,
    PRIVACY_EMAIL: input.PRIVACY_EMAIL || undefined,
    ABUSE_EMAIL: input.ABUSE_EMAIL || undefined,
    LEGAL_EMAIL: input.LEGAL_EMAIL || undefined,
    BILLING_EMAIL: input.BILLING_EMAIL || undefined,
    ALERTS_EMAIL: input.ALERTS_EMAIL || undefined,
    SECURITY_EMAIL: input.SECURITY_EMAIL || undefined,
    COMPANY_LEGAL_NAME: input.COMPANY_LEGAL_NAME || undefined,
    COMPANY_ADDRESS: input.COMPANY_ADDRESS || undefined,
    COMPANY_COUNTRY: input.COMPANY_COUNTRY || undefined,
    COMPANY_REG_NUMBER: input.COMPANY_REG_NUMBER || undefined,
    COMPANY_WEBSITE: input.COMPANY_WEBSITE || undefined,
    SOCIAL_X_URL: input.SOCIAL_X_URL || undefined,
    SOCIAL_GITHUB_URL: input.SOCIAL_GITHUB_URL || undefined,
    STATUS_PAGE_URL: input.STATUS_PAGE_URL || undefined,
    BILLING_ENABLED:
      input.BILLING_ENABLED === undefined || input.BILLING_ENABLED === ""
        ? undefined
        : typeof input.BILLING_ENABLED === "boolean"
          ? String(input.BILLING_ENABLED)
          : input.BILLING_ENABLED,
    UPSTASH_REDIS_REST_URL: input.UPSTASH_REDIS_REST_URL || undefined,
    UPSTASH_REDIS_REST_TOKEN: input.UPSTASH_REDIS_REST_TOKEN || undefined,
    CLOUDINARY_CLOUD_NAME: input.CLOUDINARY_CLOUD_NAME || undefined,
    CLOUDINARY_API_KEY: input.CLOUDINARY_API_KEY || undefined,
    CLOUDINARY_API_SECRET: input.CLOUDINARY_API_SECRET || undefined,
    CLOUDINARY_UPLOAD_FOLDER: input.CLOUDINARY_UPLOAD_FOLDER || "klecx/dev",
    NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME:
      input.NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME ||
      input.CLOUDINARY_CLOUD_NAME ||
      undefined,
    TRUST_PROXY:
      input.TRUST_PROXY === undefined || input.TRUST_PROXY === ""
        ? undefined
        : typeof input.TRUST_PROXY === "boolean"
          ? String(input.TRUST_PROXY)
          : input.TRUST_PROXY,
    DEV_DEFAULT_PLAN: input.DEV_DEFAULT_PLAN || undefined,
  };

  const parsed = envSchema.safeParse(rawEnv);

  if (!parsed.success) {
    const formattedErrors = Object.entries(parsed.error.flatten().fieldErrors)
      .map(([key, errors]) => `  - ${key}: ${errors?.join(", ")}`)
      .join("\n");
    console.error(`❌ Invalid environment variables:\n${formattedErrors}\n`);
    throw new Error(`Invalid environment variables:\n${formattedErrors}`);
  }

  return parsed.data;
}

export const env = validateEnv();
