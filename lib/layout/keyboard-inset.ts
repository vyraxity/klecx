"use client";

import * as React from "react";

/**
 * `--keyboard-inset` on `<html>`: how much of the bottom of the layout
 * viewport the on-screen keyboard covers, so bottom sheets can sit above it
 * (MOBILE_UPGRADE.md M9). Android Chrome already shrinks the page for the
 * keyboard (`interactive-widget=resizes-content`, M1), so the value stays 0
 * there; iOS Safari overlays the keyboard and only shrinks the visual
 * viewport, which is what this measures. Active only while a sheet is open.
 */

const VAR = "--keyboard-inset";
let users = 0;
let detach: (() => void) | null = null;

export function keyboardInset(
  layoutHeight: number,
  visualHeight: number,
  visualOffsetTop: number,
): number {
  const inset = Math.round(layoutHeight - visualHeight - visualOffsetTop);
  // Pinch-zoom and toolbar changes move a few pixels; a keyboard is far taller.
  return inset > 80 ? inset : 0;
}

function attach(): () => void {
  const vv = window.visualViewport;
  const root = document.documentElement;
  if (!vv) return () => {};
  const update = () => {
    root.style.setProperty(
      VAR,
      `${keyboardInset(window.innerHeight, vv.height, vv.offsetTop)}px`,
    );
  };
  update();
  vv.addEventListener("resize", update);
  vv.addEventListener("scroll", update);
  return () => {
    vv.removeEventListener("resize", update);
    vv.removeEventListener("scroll", update);
    root.style.removeProperty(VAR);
  };
}

export function useKeyboardInset(active = true): void {
  React.useEffect(() => {
    if (!active || typeof window === "undefined") return;
    users += 1;
    if (users === 1) detach = attach();
    return () => {
      users -= 1;
      if (users === 0) {
        detach?.();
        detach = null;
      }
    };
  }, [active]);
}
