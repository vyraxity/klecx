import { ImageResponse } from "next/og";
import { MASKABLE_ICON, markDataUri } from "@/lib/brand/mark";
import { MASKABLE_ICON_SIZES } from "@/lib/pwa/splash";

/**
 * Mobile Step M5: the maskable app icons (`/maskable-icon/192`, `/512`) the
 * manifest lists with `purpose: "maskable"`. Android crops them into its own
 * shape (and draws its start-up splash from the 512 px one), so the tile is
 * full-bleed and the mark sits in the safe zone (`MASKABLE_ICON`). A route of
 * its own, not an `app/icon.tsx` size, because Next.js would also list every
 * size of that file as a browser-tab icon.
 */
export async function GET(_req: Request, { params }: { params: Promise<{ size: string }> }) {
  const px = Number((await params).size);
  if (!(MASKABLE_ICON_SIZES as readonly number[]).includes(px)) {
    return new Response("Not found", { status: 404 });
  }
  return new ImageResponse(
    (

      // eslint-disable-next-line @next/next/no-img-element -- next/og draws plain <img>
      <img src={markDataUri(MASKABLE_ICON)} width={px} height={px} alt="" />
    ),
    {
      width: px,
      height: px,
      // Changes only with the brand; a deploy clears the CDN copy.
      headers: { "cache-control": "public, max-age=604800, s-maxage=31536000" },
    }
  );
}
