"use client";

import * as React from "react";
import { useQueryClient } from "@tanstack/react-query";
import { MARK_PATH, MARK_STROKE, MARK_VIEWBOX } from "@/lib/brand/mark";
import { SPLASH_MARK_CSS_PX, SPLASH_MAX_MS } from "@/lib/pwa/splash";

/**
 * Set once the logo screen has been dismissed in this document, so moving
 * around the app later (or back into it from sign-in) never shows it again.
 */
let finishedInThisDocument = false;

/** For tests: forget that the logo screen was shown. */
export function resetAppSplashForTesting(): void {
  finishedInThisDocument = false;
}

/**
 * Mobile Step M5: the logo screen of the installed app. Rendered with the
 * app shell's first HTML (app/(app)/layout.tsx) and shown only in the
 * installed app (`.app-splash` in app/globals.css: `display-mode` media
 * queries, so browser tabs never see it and nothing waits for script). It
 * covers the shell while it hydrates and loads its first data, then fades out:
 * two frames after mount (the pages' first queries have started) once no query
 * is fetching, and after `SPLASH_MAX_MS` at most. The mark and its size are
 * those of the iOS startup images (app/splash), so they read as one screen.
 * Purely decorative: hidden from screen readers, never takes focus.
 */
export function AppSplash() {
  const queryClient = useQueryClient();
  // On hydration this is false on both sides; a later mount (client navigation
  // into the app) starts hidden.
  const [hidden, setHidden] = React.useState(
    () => typeof window !== "undefined" && finishedInThisDocument
  );

  React.useEffect(() => {
    if (hidden) return;
    let done = false;
    let checking = false;
    const finish = () => {
      if (done) return;
      done = true;
      finishedInThisDocument = true;
      setHidden(true);
    };
    const check = () => {
      if (checking && queryClient.isFetching() === 0) finish();
    };

    const unsubscribe = queryClient.getQueryCache().subscribe(check);
    let frame = requestAnimationFrame(() => {
      frame = requestAnimationFrame(() => {
        checking = true;
        check();
      });
    });
    const timer = window.setTimeout(finish, SPLASH_MAX_MS);

    return () => {
      unsubscribe();
      cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [hidden, queryClient]);

  return (
    <div
      className="app-splash"
      data-state={hidden ? "hidden" : "visible"}
      data-testid="app-splash"
      aria-hidden="true"
    >
      <svg
        viewBox={MARK_VIEWBOX}
        width={SPLASH_MARK_CSS_PX}
        height={SPLASH_MARK_CSS_PX}
        fill="none"
        xmlns="http://www.w3.org/2000/svg"
        focusable="false"
      >
        <path
          d={MARK_PATH}
          stroke="currentColor"
          strokeWidth={MARK_STROKE}
          strokeLinecap="square"
          strokeLinejoin="miter"
        />
      </svg>
    </div>
  );
}
