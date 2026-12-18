/**
 * Mobile Step M6: keeps the browser's `beforeinstallprompt` event, which
 * Chrome and Edge fire once, early, and which must be kept to show the
 * install dialog later (`components/pwa/install-prompt.tsx`).
 *
 * `listenForInstallPrompt()` is called by the service worker registration in
 * the root layout, so the event is caught on any page, before the app shell
 * mounts.
 */

export interface BeforeInstallPromptEvent extends Event {
  prompt: () => Promise<void>;
  userChoice: Promise<{ outcome: "accepted" | "dismissed"; platform?: string }>;
}

let deferred: BeforeInstallPromptEvent | null = null;
let installed = false;
let listening = false;
const listeners = new Set<() => void>();

function emit() {
  for (const listener of listeners) listener();
}

export function listenForInstallPrompt(): void {
  if (listening || typeof window === "undefined") return;
  listening = true;
  window.addEventListener("beforeinstallprompt", (event) => {
    // Keep Chrome's own mini-infobar away; we offer it at a better moment.
    event.preventDefault();
    deferred = event as BeforeInstallPromptEvent;
    emit();
  });
  window.addEventListener("appinstalled", () => {
    deferred = null;
    installed = true;
    emit();
  });
}

export function getDeferredInstallPrompt(): BeforeInstallPromptEvent | null {
  return deferred;
}

export function wasInstalledThisSession(): boolean {
  return installed;
}

/** A prompt can be shown once; after that the browser needs a new event. */
export function consumeDeferredInstallPrompt(): BeforeInstallPromptEvent | null {
  const event = deferred;
  deferred = null;
  if (event) emit();
  return event;
}

export function subscribeInstallPrompt(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Tests only. */
export function resetInstallPromptForTesting(): void {
  deferred = null;
  installed = false;
  listening = false;
  listeners.clear();
}
