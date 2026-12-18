import { ImageResponse } from "next/og";
import { BRAND, markDataUri } from "@/lib/brand/mark";
import { THEME_COLORS } from "@/lib/theme";
import { parseSplashImageId, splashMarkPixels } from "@/lib/pwa/splash";

/**
 * Mobile Step M5: an iOS startup image (`apple-touch-startup-image`), e.g.
 * `/splash/1179x2556-dark`: the mark centred on the theme's background, the
 * same as our own logo screen (components/pwa/app-splash.tsx). Only the sizes
 * the root layout lists are drawn (`allSplashImages()`); anything else is a 404.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const image = parseSplashImageId((await params).id);
  if (!image) return new Response("Not found", { status: 404 });

  const mark = splashMarkPixels(image);
  const color = image.scheme === "dark" ? BRAND.accentDark : BRAND.accentLight;
  return new ImageResponse(
    (
      <div
        style={{
          width: "100%",
          height: "100%",
          display: "flex",
          alignItems: "center",
          justifyContent: "center",
          backgroundColor: THEME_COLORS[image.scheme],
        }}
      >
        {/* eslint-disable-next-line @next/next/no-img-element -- next/og draws plain <img> */}
        <img src={markDataUri({ color })} width={mark} height={mark} alt="" />
      </div>
    ),
    {
      width: image.width,
      height: image.height,
      // Changes only with the brand; a deploy clears the CDN copy.
      headers: { "cache-control": "public, max-age=604800, s-maxage=31536000" },
    }
  );
}
