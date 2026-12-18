"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { Serwist } from "@serwist/window";
import { SW_SCOPE, SW_URL } from "@/lib/pwa/sw-policy";
import { listenForInstallPrompt } from "@/lib/pwa/install-event";

/** How often an open tab asks whether a new version was deployed (on focus). */
export const SW_UPDATE_CHECK_MS = 30 * 60 * 1000;

const UPDATE_TOAST_ID = "klecx-new-version";

/**
 * Production builds only: the dev server rebuilds on every change, and a
 * cached build there would only confuse.
 */
export function serviceWorkerEnabled(): boolean {
  return (
    process.env.NODE_ENV === "production" &&
    typeof window !== "undefined" &&
    "serviceWorker" in window.navigator
  );
}

/**
 * Mobile Step M6: registers the service worker (`app/sw.ts`) on every page
 * (root layout) and offers a new version: "A new version of Klecx is
 * available — Reload". Reloading tells the waiting worker to take over, then
 * reloads once it controls the page. Also starts listening for the install
 * prompt (`lib/pwa/install-event.ts`).
 */
export function ServiceWorkerRegistration(): null {
  const t = useTranslations("Pwa");
  const tRef = React.useRef(t);
  React.useEffect(() => {
    tRef.current = t;
  }, [t]);

  React.useEffect(() => {
    listenForInstallPrompt();
    if (!serviceWorkerEnabled()) return;

    const serwist = new Serwist(SW_URL, { scope: SW_SCOPE, type: "classic" });
    let reloading = false;

    const offerReload = () => {
      toast(tRef.current("updateReady"), {
        id: UPDATE_TOAST_ID,
        duration: Infinity,
        action: {
          label: tRef.current("reload"),
          onClick: () => {
            serwist.addEventListener("controlling", () => {
              if (reloading) return;
              reloading = true;
              window.location.reload();
            });
            serwist.messageSkipWaiting();
          },
        },
      });
    };
    serwist.addEventListener("waiting", offerReload);

    let lastCheck = Date.now();
    const checkForUpdate = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastCheck < SW_UPDATE_CHECK_MS) return;
      lastCheck = Date.now();
      void serwist.update().catch(() => {});
    };
    document.addEventListener("visibilitychange", checkForUpdate);

    void serwist.register().catch(() => {
      // No worker (private mode, blocked storage): Klecx works as before.
    });

    return () => {
      serwist.removeEventListener("waiting", offerReload);
      document.removeEventListener("visibilitychange", checkForUpdate);
    };
  }, []);

  return null;
}
