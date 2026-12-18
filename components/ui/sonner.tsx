"use client";

import { useTheme } from "@/components/providers/theme-provider";
import { Toaster as Sonner, type ToasterProps } from "sonner";

/*
 * Mobile step M1: keep toasts clear of the notch and the home bar (the viewport
 * is `viewport-fit=cover`). Sonner's own gaps (24 px, 16 px under 600 px wide)
 * plus the safe-area insets; the insets are 0 on devices without them.
 */
const inset = (edge: "top" | "right" | "bottom" | "left", px: number) =>
  `calc(${px}px + env(safe-area-inset-${edge}, 0px))`;
const TOAST_OFFSET = {
  top: inset("top", 24),
  right: inset("right", 24),
  bottom: inset("bottom", 24),
  left: inset("left", 24),
};
const TOAST_MOBILE_OFFSET = {
  top: inset("top", 16),
  right: inset("right", 16),
  bottom: inset("bottom", 16),
  left: inset("left", 16),
};

function Toaster({ ...props }: ToasterProps) {
  const { theme = "system" } = useTheme();

  return (
    <Sonner
      theme={theme as ToasterProps["theme"]}
      className="toaster group"
      offset={TOAST_OFFSET}
      mobileOffset={TOAST_MOBILE_OFFSET}
      toastOptions={{
        classNames: {
          toast:
            "group toast group-[.toaster]:bg-surface group-[.toaster]:text-fg group-[.toaster]:border-border group-[.toaster]:shadow-lg",
          description: "group-[.toast]:text-muted",
          actionButton:
            "group-[.toast]:bg-accent group-[.toast]:text-accent-fg",
          cancelButton:
            "group-[.toast]:bg-surface-2 group-[.toast]:text-muted",
        },
      }}
      {...props}
    />
  );
}

export { Toaster };
