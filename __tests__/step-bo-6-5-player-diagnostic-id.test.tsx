/**
 * @jest-environment jsdom
 *
 * Backoffice Step 6.5 — Read-aloud player "Copy diagnostic id":
 * - Natural-voice playback exposes "Copy diagnostic id" in the player dock and
 *   copies the current segment's 64-char `speech_cache.key`.
 * - When a natural-voice segment fails and falls back to the browser voice,
 *   both the fallback toast action and the dock button copy the failed
 *   segment's diagnostic id.
 */
import React from "react";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { ReadAloudButton } from "@/components/speech/read-aloud-button";
import { ReadAloudDock } from "@/components/speech/read-aloud-dock";
import { resetReadAloudForTesting } from "@/lib/speech/player-store";

jest.mock("next-intl", () => jest.requireActual("../test-utils/next-intl").nextIntlMock);
jest.mock("sonner", () => ({
  toast: {
    info: jest.fn(),
    error: jest.fn(),
    success: jest.fn(),
  },
}));

const KEY_0 = "a".repeat(64);
const KEY_1 = "b".repeat(64);
const writeText = jest.fn(async (_v: string) => undefined);

beforeAll(() => {
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText },
    configurable: true,
  });
  (window as unknown as { speechSynthesis: unknown }).speechSynthesis = {
    speak: jest.fn(),
    cancel: jest.fn(),
    pause: jest.fn(),
    resume: jest.fn(),
    paused: false,
    getVoices: () => [],
  };
  (window as unknown as { SpeechSynthesisUtterance: unknown }).SpeechSynthesisUtterance = class {
    rate = 1;
    lang = "";
    constructor(public text: string) {}
  };
  (global as unknown as { Audio: unknown }).Audio = class {
    src = "";
    playbackRate = 1;
    paused = false;
    onended: (() => void) | null = null;
    onerror: (() => void) | null = null;
    async play() {
      this.paused = false;
    }
    pause() {
      this.paused = true;
    }
    removeAttribute() {
      this.src = "";
    }
  };
});

afterEach(() => {
  act(() => resetReadAloudForTesting());
  jest.clearAllMocks();
});

function Page() {
  return (
    <>
      <ReadAloudButton target={{ type: "ANNOTATION_MESSAGE", id: "m_bo65" }} />
      <ReadAloudDock />
    </>
  );
}

describe("Backoffice Step 6.5 — read-aloud player Copy diagnostic id", () => {
  it("copies the active natural-voice segment key from the player bar", async () => {
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/api/v1/speech")) {
        return new Response(
          JSON.stringify({
            data: {
              provider: "natural",
              voiceId: "Achird",
              speed: 1,
              truncated: false,
              segments: [
                { index: 0, text: "First natural part.", chars: 19, cached: true, key: KEY_0 },
                { index: 1, text: "Second natural part.", chars: 20, cached: true, key: KEY_1 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({ data: { url: "https://mock.storage.local/clip.mp3", key: KEY_0 } }),
        { status: 200, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));
    const player = await screen.findByRole("group", { name: "Read-aloud player" });
    const copyBtn = await within(player).findByRole("button", { name: "Copy diagnostic id" });
    expect(copyBtn).toHaveAttribute("data-diagnostic-id", KEY_0);

    fireEvent.click(copyBtn);
    await waitFor(() => expect(writeText).toHaveBeenCalledWith(KEY_0));
    expect(toast.success).toHaveBeenCalledWith("Diagnostic id copied");
  });

  it("includes Copy diagnostic id in the fallback toast and player bar when a natural-voice segment fails", async () => {
    global.fetch = jest.fn(async (url: RequestInfo | URL) => {
      if (String(url).endsWith("/api/v1/speech")) {
        return new Response(
          JSON.stringify({
            data: {
              provider: "natural",
              voiceId: "Achird",
              speed: 1,
              truncated: false,
              segments: [
                { index: 0, text: "Broken cached part.", chars: 19, cached: true, key: KEY_0 },
              ],
            },
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }
      return new Response(
        JSON.stringify({
          error: { code: "speech_unavailable", message: "Natural voices unavailable", requestId: "req_seg_fail" },
        }),
        { status: 503, headers: { "content-type": "application/json" } }
      );
    }) as unknown as typeof fetch;

    render(<Page />);
    fireEvent.click(screen.getByRole("button", { name: "Read aloud" }));

    await waitFor(() =>
      expect(toast.info).toHaveBeenCalledWith(
        expect.stringContaining("Natural voices aren't available"),
        expect.objectContaining({
          description: `Diagnostic id: ${KEY_0.slice(0, 12)}…`,
          action: expect.objectContaining({ label: "Copy diagnostic id" }),
        })
      )
    );

    // Invoking the toast's "Copy diagnostic id" action copies the full 64-char cache key.
    const toastCall = (toast.info as jest.Mock).mock.calls[0]!;
    await act(async () => {
      toastCall[1].action.onClick();
    });
    expect(writeText).toHaveBeenCalledWith(KEY_0);

    // The dock button also remains available while browser fallback continues reading.
    const player = await screen.findByRole("group", { name: "Read-aloud player" });
    const copyBtn = within(player).getByRole("button", { name: "Copy diagnostic id" });
    expect(copyBtn).toHaveAttribute("data-diagnostic-id", KEY_0);
  });
});
