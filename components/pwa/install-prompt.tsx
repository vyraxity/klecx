"use client";

import * as React from "react";
import { useTranslations } from "next-intl";
import { toast } from "sonner";
import { useGenerationStore } from "@/lib/stores/generation";
import { isInstalledApp } from "@/lib/pwa/display-mode";
import {
  consumeDeferredInstallPrompt,
  getDeferredInstallPrompt,
  listenForInstallPrompt,
  wasInstalledThisSession,
} from "@/lib/pwa/install-event";
import {
  countVisit,
  detectInstallPlatform,
  isInstallOfferDone,
  markInstallOfferDone,
  shouldOfferInstall,
} from "@/lib/pwa/install-prompt";

const INSTALL_TOAST_ID = "klecx-install";

function safeStorage(kind: "localStorage" | "sessionStorage"): Storage | null {
  try {
    return window[kind];
  } catch {
    return null;
  }
}

/**
 * Mobile Step M6: offers to install Klecx right after an answer finishes,
 * from the second visit on (rules in `lib/pwa/install-prompt.ts`). Mounted in
 * the signed-in app shell. Android and desktop Chrome get "Install", which
 * opens the browser's own install dialog; iPhones get a one-time "Add to Home
 * Screen" hint. Dismissing remembers the answer in this browser.
 */
export function InstallPrompt(): null {
  const t = useTranslations("Pwa");
  const visitsRef = React.useRef(0);
  const offeredRef = React.useRef(false);

  React.useEffect(() => {
    listenForInstallPrompt();
    const local = safeStorage("localStorage");
    const session = safeStorage("sessionStorage");
    if (local && session) visitsRef.current = countVisit(local, session);
  }, []);

  const offer = React.useCallback(() => {
    const local = safeStorage("localStorage");
    if (!local || offeredRef.current) return;
    const platform = detectInstallPlatform({
      userAgent: navigator.userAgent,
      maxTouchPoints: navigator.maxTouchPoints ?? 0,
      hasDeferredPrompt: getDeferredInstallPrompt() !== null,
    });
    const state = {
      platform,
      installed: isInstalledApp() || wasInstalledThisSession(),
      visits: visitsRef.current,
      done: isInstallOfferDone(local),
    };
    if (!shouldOfferInstall(state)) return;
    offeredRef.current = true;
    const remember = () => markInstallOfferDone(local);

    if (platform === "ios") {
      // Shown once, whatever the person does with it.
      remember();
      toast(t("iosTitle"), {
        id: INSTALL_TOAST_ID,
        description: t("iosBody"),
        duration: 20_000,
        action: { label: t("gotIt"), onClick: () => {} },
      });
      return;
    }

    toast(t("installTitle"), {
      id: INSTALL_TOAST_ID,
      description: t("installBody"),
      duration: Infinity,
      action: {
        label: t("install"),
        onClick: () => {
          const event = consumeDeferredInstallPrompt();
          remember();
          if (!event) return;
          void event.prompt().catch(() => {});
        },
      },
      cancel: { label: t("notNow"), onClick: remember },
      onDismiss: remember,
    });
  }, [t]);

  React.useEffect(
    () =>
      useGenerationStore.subscribe((state, previous) => {
        for (const [key, stream] of Object.entries(state.streams)) {
          if (stream.status === "completed" && previous.streams[key]?.status === "streaming") {
            offer();
            return;
          }
        }
      }),
    [offer],
  );

  return null;
}
