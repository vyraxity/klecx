"use client";

import * as React from "react";
import * as PopoverPrimitive from "@radix-ui/react-popover";
import { cn } from "@/lib/utils";
import { useCloseOnBack, useOpenState } from "@/lib/layout/back-to-close";

/** Set by a `phoneSheet` PopoverContent while it is shown (see below). */
const PhoneSheetContext = React.createContext<((on: boolean) => void) | null>(null);

/**
 * Radix's Popover root. When its content is a `phoneSheet`, the browser's
 * Back closes it on phones and touch screens (MOBILE_UPGRADE.md M9); other
 * popovers add no history entries.
 */
function Popover({
  open: openProp,
  defaultOpen,
  onOpenChange,
  ...props
}: React.ComponentProps<typeof PopoverPrimitive.Root>) {
  const [open, setOpen] = useOpenState(openProp, defaultOpen, onOpenChange);
  const [phoneSheet, setPhoneSheet] = React.useState(false);
  useCloseOnBack(open, () => setOpen(false), phoneSheet);
  return (
    <PhoneSheetContext.Provider value={setPhoneSheet}>
      <PopoverPrimitive.Root open={open} onOpenChange={setOpen} {...props} />
    </PhoneSheetContext.Provider>
  );
}

const PopoverTrigger = PopoverPrimitive.Trigger;
const PopoverAnchor = PopoverPrimitive.Anchor;

const PopoverContent = React.forwardRef<
  React.ElementRef<typeof PopoverPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof PopoverPrimitive.Content> & {
    /**
     * Below `md`, show the menu as a bottom sheet (full width, above the
     * keyboard and the home bar, 44 px rows) and close it with Back. The
     * rules are in `app/globals.css` ("Popover bottom sheets").
     */
    phoneSheet?: boolean;
  }
>(({ className, align = "center", sideOffset = 4, phoneSheet = false, ...props }, ref) => {
  const setPhoneSheet = React.useContext(PhoneSheetContext);
  React.useEffect(() => {
    if (!phoneSheet || !setPhoneSheet) return;
    setPhoneSheet(true);
    return () => setPhoneSheet(false);
  }, [phoneSheet, setPhoneSheet]);

  return (
    <PopoverPrimitive.Portal>
      <PopoverPrimitive.Content
        ref={ref}
        data-slot="popover-content"
        data-phone-sheet={phoneSheet ? "" : undefined}
        align={align}
        sideOffset={sideOffset}
        className={cn(
          "z-50 w-72 rounded-lg border border-border bg-surface p-4 text-fg shadow-md outline-none",
          className
        )}
        {...props}
      />
    </PopoverPrimitive.Portal>
  );
});
PopoverContent.displayName = PopoverPrimitive.Content.displayName;

export { Popover, PopoverTrigger, PopoverContent, PopoverAnchor };
