"use client";

import * as React from "react";
import { useRouter } from "next/navigation";
import { isInstalledApp } from "@/lib/pwa/display-mode";
import { INSTALLED_APP_START_URL } from "@/lib/pwa/start";

/**
 * Mobile Step M3, on the landing page only: the installed app never shows
 * the marketing page. It goes to the workspaces, and the proxy sends a
 * signed-out person on to sign-in.
 *
 * The manifest's `start_url` already opens the workspaces; this covers what
 * it can't: iPhones before iOS 16.4 (they open the page the person was on
 * when they added Klecx to the home screen) and links to `/` inside the app
 * (the logo on the sign-in page, "Back home" on error pages).
 * Browser tabs are never redirected.
 */
export function InstalledAppStart(): null {
  const router = useRouter();

  React.useEffect(() => {
    if (isInstalledApp()) router.replace(INSTALLED_APP_START_URL);
  }, [router]);

  return null;
}
