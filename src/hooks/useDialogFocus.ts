import { useLayoutEffect, useRef } from "react";
import type { KeyboardEvent as ReactKeyboardEvent } from "react";

type DialogFocusOptions = {
  open: boolean;
  onClose: () => void;
  closeEnabled?: boolean;
};

let bodyLockCount = 0;
let previousBodyOverflow = "";

const focusableSelector = [
  "button:not([disabled])",
  "input:not([disabled])",
  "select:not([disabled])",
  "textarea:not([disabled])",
  "a[href]",
  "[tabindex]:not([tabindex='-1'])",
].join(",");

export function useDialogFocus<T extends HTMLElement = HTMLDivElement>({
  open,
  onClose,
  closeEnabled = true,
}: DialogFocusOptions) {
  const dialogRef = useRef<T>(null);
  const closeRef = useRef(onClose);
  const closeEnabledRef = useRef(closeEnabled);
  closeRef.current = onClose;
  closeEnabledRef.current = closeEnabled;

  useLayoutEffect(() => {
    if (!open) return;
    const previousFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;

    if (bodyLockCount === 0) {
      previousBodyOverflow = document.body.style.overflow;
    }
    bodyLockCount += 1;
    document.body.style.overflow = "hidden";

    const initialTarget =
      dialogRef.current?.querySelector<HTMLElement>(
        "[data-autofocus], [autofocus]",
      ) || dialogRef.current;
    initialTarget?.focus();

    return () => {
      bodyLockCount = Math.max(0, bodyLockCount - 1);
      if (bodyLockCount === 0) {
        document.body.style.overflow = previousBodyOverflow;
      }
      if (previousFocus?.isConnected) previousFocus.focus();
    };
  }, [open]);

  const handleDialogKeyDown = (
    event: ReactKeyboardEvent<T>,
  ) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      if (closeEnabledRef.current) closeRef.current();
      return;
    }
    if (event.key !== "Tab" || !dialogRef.current) return;

    const focusable = Array.from(
      dialogRef.current.querySelectorAll<HTMLElement>(focusableSelector),
    ).filter(
      (element) =>
        !element.hasAttribute("hidden") && element.getClientRects().length > 0,
    );
    if (!focusable.length) {
      event.preventDefault();
      dialogRef.current.focus();
      return;
    }

    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    const activeElement = document.activeElement;
    if (!dialogRef.current.contains(activeElement)) {
      event.preventDefault();
      (event.shiftKey ? last : first).focus();
      return;
    }
    if (event.shiftKey && (activeElement === first || activeElement === dialogRef.current)) {
      event.preventDefault();
      last.focus();
    } else if (
      !event.shiftKey &&
      (activeElement === last || activeElement === dialogRef.current)
    ) {
      event.preventDefault();
      first.focus();
    }
  };

  return { dialogRef, handleDialogKeyDown };
}
