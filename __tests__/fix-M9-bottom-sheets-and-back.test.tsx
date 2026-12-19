/**
 * MOBILE_UPGRADE.md M9: dialogs are bottom sheets on phones, the composer's
 * menus can be bottom sheets, and on phones / touch screens the browser's
 * Back closes dialogs, sheets (the drawer) and sheet popovers before it
 * leaves the page.
 */
import React from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Sheet, SheetContent, SheetDescription, SheetTitle } from "@/components/ui/sheet";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import {
  OVERLAY_HISTORY_KEY,
  closesOnBack,
  overlayDepth,
  resetOverlayHistoryForTesting,
} from "@/lib/layout/back-to-close";
import { keyboardInset } from "@/lib/layout/keyboard-inset";
import { PHONE_TOP_CLASSES } from "@/lib/layout/phone-sheet";
import { PHONE_LAYOUT_QUERY } from "@/lib/layout/phone-layout";
import fs from "node:fs";
import path from "node:path";

jest.mock("next-intl", () => ({
  useTranslations: (namespace?: string) =>
    jest.requireActual("../test-utils/next-intl").createTranslator(namespace),
}));

let phone = true;
const realMatchMedia = window.matchMedia;

function mockMatchMedia() {
  window.matchMedia = ((query: string) => ({
    matches: query === PHONE_LAYOUT_QUERY ? phone : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
}

/** What the router would see: a popstate listener registered like Next.js's. */
const routerPopState = jest.fn();
let backSpy: jest.SpyInstance;

beforeEach(() => {
  phone = true;
  mockMatchMedia();
  resetOverlayHistoryForTesting();
  window.history.replaceState({ __NA: true, tree: "page" }, "");
  routerPopState.mockClear();
  window.addEventListener("popstate", routerPopState);
  backSpy = jest.spyOn(window.history, "back").mockImplementation(() => {});
});

afterEach(() => {
  window.removeEventListener("popstate", routerPopState);
  backSpy.mockRestore();
  window.matchMedia = realMatchMedia;
});

/** Simulates the browser going back to an entry with this state. */
function goBackTo(state: unknown) {
  act(() => {
    window.history.replaceState(state, "");
    window.dispatchEvent(new PopStateEvent("popstate", { state }));
  });
}

function UncontrolledDialog({ label = "Open" }: { label?: string }) {
  return (
    <Dialog>
      <DialogTrigger>{label}</DialogTrigger>
      <DialogContent>
        <DialogTitle>Rename</DialogTitle>
        <DialogDescription>Give it a name</DialogDescription>
        <DialogFooter data-testid="footer">
          <button type="button">Save</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

describe("Back closes overlays on phones", () => {
  it("adds a history entry when a dialog opens and closes it on Back, without telling the router", () => {
    render(<UncontrolledDialog />);
    fireEvent.click(screen.getByText("Open"));
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    const state = window.history.state as Record<string, unknown>;
    expect(overlayDepth(state)).toBe(1);
    // The router's own keys are kept, so the entry stays the router's.
    expect(state.__NA).toBe(true);
    expect(state.tree).toBe("page");

    goBackTo({ __NA: true, tree: "page" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(routerPopState).not.toHaveBeenCalled();
    expect(backSpy).not.toHaveBeenCalled();
  });

  it("closes only the overlays above the entry Back lands on", () => {
    function Nested() {
      const [inner, setInner] = React.useState(false);
      return (
        <Dialog defaultOpen>
          <DialogContent>
            <DialogTitle>Outer</DialogTitle>
            <DialogDescription>Outer dialog</DialogDescription>
            <button type="button" onClick={() => setInner(true)}>
              Delete
            </button>
            <AlertDialog open={inner} onOpenChange={setInner}>
              <AlertDialogContent>
                <AlertDialogTitle>Sure?</AlertDialogTitle>
                <AlertDialogDescription>It goes away</AlertDialogDescription>
                <AlertDialogCancel>Cancel</AlertDialogCancel>
              </AlertDialogContent>
            </AlertDialog>
          </DialogContent>
        </Dialog>
      );
    }
    render(<Nested />);
    fireEvent.click(screen.getByText("Delete"));
    expect(overlayDepth(window.history.state)).toBe(2);
    expect(screen.getByRole("alertdialog")).toBeInTheDocument();

    goBackTo({ __NA: true, [OVERLAY_HISTORY_KEY]: 1 });
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    expect(screen.getByText("Outer")).toBeInTheDocument();

    goBackTo({ __NA: true });
    expect(screen.queryByText("Outer")).not.toBeInTheDocument();
    expect(routerPopState).not.toHaveBeenCalled();
  });

  it("calls a controlled sheet's onOpenChange(false), like the drawer's", () => {
    const onOpenChange = jest.fn();
    render(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="left">
          <SheetTitle>Navigation</SheetTitle>
          <SheetDescription>Workspaces</SheetDescription>
        </SheetContent>
      </Sheet>,
    );
    expect(overlayDepth(window.history.state)).toBe(1);
    goBackTo({ __NA: true });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("after closing with its own button, the next Back skips the dialog's old entry", () => {
    render(<UncontrolledDialog />);
    fireEvent.click(screen.getByText("Open"));
    fireEvent.click(screen.getByRole("button", { name: /close/i }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    // No history.back() on close: it could undo a navigation the click started.
    expect(backSpy).not.toHaveBeenCalled();

    // Back lands on the page's own entry (same address): nothing would
    // change, so it goes back once more and the router doesn't hear of it.
    goBackTo({ __NA: true, tree: "page" });
    expect(backSpy).toHaveBeenCalledTimes(1);
    expect(routerPopState).not.toHaveBeenCalled();

    // The next traversal (to the previous page) is the router's.
    goBackTo({ __NA: true, tree: "previous" });
    expect(routerPopState).toHaveBeenCalledTimes(1);
    expect(backSpy).toHaveBeenCalledTimes(1);
  });

  it("leaves a popstate to another address to the router", () => {
    render(<UncontrolledDialog />);
    fireEvent.click(screen.getByText("Open"));
    goBackTo({ __NA: true, [OVERLAY_HISTORY_KEY]: 1 }); // forward/same depth: nothing to close
    expect(routerPopState).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("does nothing on desktop: no entries, Back is the router's", () => {
    phone = false;
    expect(closesOnBack()).toBe(false);
    render(<UncontrolledDialog />);
    fireEvent.click(screen.getByText("Open"));
    expect(overlayDepth(window.history.state)).toBe(0);
    goBackTo({ __NA: true, tree: "previous" });
    expect(routerPopState).toHaveBeenCalledTimes(1);
  });

  it("only popovers shown as phone sheets get an entry", () => {
    render(
      <>
        <Popover>
          <PopoverTrigger>Plain</PopoverTrigger>
          <PopoverContent>Plain menu</PopoverContent>
        </Popover>
        <Popover>
          <PopoverTrigger>Model</PopoverTrigger>
          <PopoverContent phoneSheet data-testid="sheet-menu">
            Models
          </PopoverContent>
        </Popover>
      </>,
    );
    fireEvent.click(screen.getByText("Plain"));
    expect(screen.getByText("Plain menu")).toBeInTheDocument();
    expect(overlayDepth(window.history.state)).toBe(0);
    fireEvent.click(screen.getByText("Plain"));

    fireEvent.click(screen.getByText("Model"));
    expect(screen.getByTestId("sheet-menu")).toHaveAttribute("data-phone-sheet");
    expect(overlayDepth(window.history.state)).toBe(1);
    goBackTo({ __NA: true });
    expect(screen.queryByText("Models")).not.toBeInTheDocument();
  });
});

describe("Bottom sheet layout", () => {
  it("dialogs are bottom sheets below md and centred from md up", () => {
    render(<UncontrolledDialog />);
    fireEvent.click(screen.getByText("Open"));
    const dialog = screen.getByRole("dialog");
    expect(dialog).toHaveAttribute("data-phone-layout", "sheet");
    expect(dialog.className).toContain("bottom-[var(--keyboard-inset,0px)]");
    expect(dialog.className).toContain("rounded-t-2xl");
    expect(dialog.className).toContain("md:top-1/2");
    // The footer stays at the bottom of the sheet while it scrolls.
    expect(screen.getByTestId("footer").className).toContain("max-md:sticky");
  });

  it("the command palette sits near the top on phones (keyboard below)", () => {
    expect(PHONE_TOP_CLASSES).toContain("top-[calc(env(safe-area-inset-top,0px)+0.75rem)]");
    const command = fs.readFileSync(path.join(process.cwd(), "components/ui/command.tsx"), "utf8");
    expect(command).toContain('phoneLayout="top"');
  });

  it("the composer's attach menu, model picker and question queue are phone sheets", () => {
    const composer = fs.readFileSync(path.join(process.cwd(), "components/workspace/composer.tsx"), "utf8");
    expect(composer.match(/phoneSheet/g)?.length).toBe(2);
    const queue = fs.readFileSync(
      path.join(process.cwd(), "components/workspace/question-queue-popover.tsx"),
      "utf8",
    );
    expect(queue).toContain("phoneSheet");
    const css = fs.readFileSync(path.join(process.cwd(), "app/globals.css"), "utf8");
    expect(css).toContain("[data-radix-popper-content-wrapper]:has(> [data-phone-sheet])");
  });

  it("measures the keyboard from the visual viewport, ignoring small changes", () => {
    expect(keyboardInset(844, 844, 0)).toBe(0);
    expect(keyboardInset(844, 500, 0)).toBe(344);
    expect(keyboardInset(844, 500, 100)).toBe(244);
    expect(keyboardInset(844, 800, 0)).toBe(0); // toolbar, not a keyboard
  });
});
