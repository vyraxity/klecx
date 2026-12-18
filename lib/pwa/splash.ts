/**
 * Mobile Step M5: the splash screen of the installed app.
 *
 * - **iPhone / iPad** show a white screen while an installed web app starts,
 *   unless the page lists an `apple-touch-startup-image` for the exact screen
 *   size, orientation and pixel ratio. `startupImages()` lists one per device
 *   below, in both orientations and both colour schemes, for the root
 *   layout's `appleWebApp.startupImage`; `/splash/<id>` draws them
 *   (`app/splash/[id]/route.tsx`).
 * - **Android** draws its own splash from the manifest (`background_color` and
 *   the 512 px icon); `app/manifest.ts` adds maskable icons for it.
 * - **Our own logo screen** (`components/pwa/app-splash.tsx`) covers the app
 *   shell, in the installed app only, until it is ready.
 *
 * All three show the same mark on the theme's background (`lib/brand/mark.ts`,
 * `THEME_COLORS`), at the same size (`SPLASH_MARK_CSS_PX`), so they read as one
 * screen.
 */

/** The mark's width and height on every splash, in CSS pixels. */
export const SPLASH_MARK_CSS_PX = 88;

/** Our logo screen is removed after this long at most, ready or not. */
export const SPLASH_MAX_MS = 2000;

export type SplashScheme = "light" | "dark";
export type SplashOrientation = "portrait" | "landscape";

/** A screen in portrait: CSS width × height and the device pixel ratio. */
export interface SplashDevice {
  width: number;
  height: number;
  ratio: number;
  /** For people reading the list; never shown. */
  devices: string;
}

/**
 * Every iPhone and iPad screen that can add a web app to the Home Screen and
 * run iOS / iPadOS 16 or later (plus the older sizes still in use). A device
 * missing here gets a white screen at start, nothing worse.
 */
export const SPLASH_DEVICES: readonly SplashDevice[] = [
  { width: 440, height: 956, ratio: 3, devices: "iPhone 16 Pro Max, 17 Pro Max" },
  { width: 402, height: 874, ratio: 3, devices: "iPhone 16 Pro, 17, 17 Pro" },
  { width: 430, height: 932, ratio: 3, devices: "iPhone 14 Pro Max, 15 Plus, 15 Pro Max, 16 Plus" },
  { width: 393, height: 852, ratio: 3, devices: "iPhone 14 Pro, 15, 15 Pro, 16" },
  { width: 428, height: 926, ratio: 3, devices: "iPhone 12 Pro Max, 13 Pro Max, 14 Plus" },
  { width: 390, height: 844, ratio: 3, devices: "iPhone 12, 12 Pro, 13, 13 Pro, 14, 16e" },
  { width: 375, height: 812, ratio: 3, devices: "iPhone X, XS, 11 Pro, 12 mini, 13 mini" },
  { width: 414, height: 896, ratio: 3, devices: "iPhone XS Max, 11 Pro Max" },
  { width: 414, height: 896, ratio: 2, devices: "iPhone XR, 11" },
  { width: 414, height: 736, ratio: 3, devices: "iPhone 8 Plus" },
  { width: 375, height: 667, ratio: 2, devices: "iPhone 8, SE (2nd and 3rd generation)" },
  { width: 1032, height: 1376, ratio: 2, devices: "iPad Pro 13-inch (M4)" },
  { width: 1024, height: 1366, ratio: 2, devices: "iPad Pro 12.9-inch, iPad Air 13-inch" },
  { width: 834, height: 1210, ratio: 2, devices: "iPad Pro 11-inch (M4)" },
  { width: 834, height: 1194, ratio: 2, devices: "iPad Pro 11-inch" },
  { width: 820, height: 1180, ratio: 2, devices: "iPad Air 10.9-inch, iPad (10th generation)" },
  { width: 834, height: 1112, ratio: 2, devices: "iPad Air (3rd generation)" },
  { width: 810, height: 1080, ratio: 2, devices: "iPad 10.2-inch" },
  { width: 768, height: 1024, ratio: 2, devices: "iPad mini (5th generation), iPad 9.7-inch" },
  { width: 744, height: 1133, ratio: 2, devices: "iPad mini (6th generation and later)" },
];

export const SPLASH_SCHEMES: readonly SplashScheme[] = ["light", "dark"];
export const SPLASH_ORIENTATIONS: readonly SplashOrientation[] = ["portrait", "landscape"];

/** One startup image: its size in image pixels and its colour scheme. */
export interface SplashImage {
  /** Image width and height in pixels (the orientation is already applied). */
  width: number;
  height: number;
  scheme: SplashScheme;
}

/** `/splash/<id>`: `1179x2556-dark`. */
export function splashImageId(image: SplashImage): string {
  return `${image.width}x${image.height}-${image.scheme}`;
}

export function splashImagePath(image: SplashImage): string {
  return `/splash/${splashImageId(image)}`;
}

function imageFor(device: SplashDevice, orientation: SplashOrientation, scheme: SplashScheme): SplashImage {
  const short = device.width * device.ratio;
  const long = device.height * device.ratio;
  return orientation === "portrait"
    ? { width: short, height: long, scheme }
    : { width: long, height: short, scheme };
}

/** The media query iOS matches a startup image against. */
export function splashMedia(
  device: SplashDevice,
  orientation: SplashOrientation,
  scheme: SplashScheme
): string {
  return (
    `screen and (device-width: ${device.width}px) and (device-height: ${device.height}px)` +
    ` and (-webkit-device-pixel-ratio: ${device.ratio})` +
    ` and (orientation: ${orientation})` +
    ` and (prefers-color-scheme: ${scheme})`
  );
}

/** Every image `/splash/<id>` may draw (and nothing else: a request for another size is a 404). */
export function allSplashImages(): SplashImage[] {
  const seen = new Map<string, SplashImage>();
  for (const device of SPLASH_DEVICES) {
    for (const orientation of SPLASH_ORIENTATIONS) {
      for (const scheme of SPLASH_SCHEMES) {
        const image = imageFor(device, orientation, scheme);
        seen.set(splashImageId(image), image);
      }
    }
  }
  return [...seen.values()];
}

/** `appleWebApp.startupImage` for the root layout's metadata. */
export function startupImages(): { url: string; media: string }[] {
  const links: { url: string; media: string }[] = [];
  for (const device of SPLASH_DEVICES) {
    for (const orientation of SPLASH_ORIENTATIONS) {
      for (const scheme of SPLASH_SCHEMES) {
        links.push({
          url: splashImagePath(imageFor(device, orientation, scheme)),
          media: splashMedia(device, orientation, scheme),
        });
      }
    }
  }
  return links;
}

/** Parses `/splash/<id>`; null unless it is one of `allSplashImages()`. */
export function parseSplashImageId(id: string): SplashImage | null {
  const match = /^(\d{3,4})x(\d{3,4})-(light|dark)$/.exec(id);
  if (!match) return null;
  const image: SplashImage = {
    width: Number(match[1]),
    height: Number(match[2]),
    scheme: match[3] as SplashScheme,
  };
  return allSplashImages().some((known) => splashImageId(known) === splashImageId(image))
    ? image
    : null;
}

/** The mark's size in a startup image: `SPLASH_MARK_CSS_PX` at the device's pixel ratio. */
export function splashMarkPixels(image: SplashImage): number {
  const device = SPLASH_DEVICES.find((d) => {
    const short = d.width * d.ratio;
    const long = d.height * d.ratio;
    return (
      (image.width === short && image.height === long) ||
      (image.width === long && image.height === short)
    );
  });
  return SPLASH_MARK_CSS_PX * (device?.ratio ?? 2);
}

/** Sizes of the maskable icons in the manifest (`/maskable-icon/<size>`). */
export const MASKABLE_ICON_SIZES = [192, 512] as const;
