/**
 * Image generation switch (text-only launch, owner decided 2026-11-20).
 *
 * Since 2026-12-16 it is the feature switch `imageGeneration` (`lib/features/flags.ts`),
 * **off by default**: on only once an admin turns it on in the backoffice's Feature
 * switches (`PUT /api/v1/admin/features/imageGeneration { enabled: true }`), and
 * `DISABLED_FEATURES` can still keep it off on a deployment. It replaced the
 * build-time variable `NEXT_PUBLIC_IMAGE_GENERATION_ENABLED`. While off:
 * - the server refuses image generations and image regenerations (403 `image_generation_disabled`);
 * - entitlements drop the image model and the `images` feature for every plan;
 * - the composer has no image mode, image starters are hidden, image responses can't be regenerated;
 * - marketing, pricing, FAQ and help copy don't mention image generation.
 *
 * Read the state with `isFeatureOn("imageGeneration")` on the server and
 * `useFeatureFlags().imageGeneration` in the browser (the root layout passes the
 * server's states to the browser, so pages render right before any fetch).
 * Turn it on only once Creem has approved the store with the Customer Credits
 * and Moderation API integration image products need (see CLAUDE.md).
 */

/** Plan feature message keys without the image one while image generation is off. */
export function visiblePlanFeatures(featureKeys: readonly string[], imagesOn: boolean): string[] {
  return imagesOn
    ? [...featureKeys]
    : featureKeys.filter((key) => !key.endsWith(".features.images"));
}
