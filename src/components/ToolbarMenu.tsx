"use client";

import { useEffect, type KeyboardEvent, type ReactNode } from "react";
import { useDropdownMenu } from "@/lib/useDropdownMenu";
import { useKeepInViewport } from "@/lib/useKeepInViewport";

/**
 * A dropdown in the editor's toolbar. Picking an item, or pressing Escape,
 * closes it and hands focus back to the page (`returnFocus`), so whatever is
 * typed next lands in the text.
 */
export function ToolbarMenu({
  label,
  trigger,
  triggerClassName,
  disabled,
  form = false,
  align = "left",
  returnFocus,
  children,
}: {
  /** Accessible name + tooltip of the button, and the menu's name. */
  label: string;
  trigger: ReactNode;
  triggerClassName: string;
  disabled?: boolean;
  /** The content is an InputForm rather than a list of choices. */
  form?: boolean;
  /** Which edge of the button the panel lines up with. */
  align?: "left" | "right";
  returnFocus: () => void;
  /** The menu's items. Each calls `done` after acting. */
  children: (done: () => void) => ReactNode;
}) {
  const { open, setOpen, close, rootRef, triggerRef, onTriggerKeyDown, onPanelKeyDown } = useDropdownMenu(returnFocus);
  const panelRef = useKeepInViewport<HTMLDivElement>(open);

  // After useDropdownMenu's own effect, which focuses the first button.
  useEffect(() => {
    if (open && form) focusField(panelRef.current);
  }, [open, form, panelRef]);

  return (
    <div ref={rootRef} className="relative">
      <button
        ref={triggerRef}
        type="button"
        disabled={disabled}
        // Keep the page's selection while the button is clicked.
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => setOpen((o) => !o)}
        onKeyDown={onTriggerKeyDown}
        aria-label={label}
        aria-expanded={open}
        aria-haspopup={form ? "dialog" : "menu"}
        title={label}
        className={`${triggerClassName} aria-expanded:bg-chip`}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={panelRef}
          role={form ? "dialog" : "menu"}
          aria-label={label}
          onKeyDown={(e) => fieldKeepsItsKeys(e) || onPanelKeyDown(e)}
          className={`absolute top-11 z-30 rounded-lg border border-line bg-page p-1.5 shadow-md print:hidden ${
            align === "right" ? "right-0" : "left-0"
          } ${form ? "w-72" : "w-56"}`}
        >
          {children(close)}
        </div>
      )}
    </div>
  );
}

/** Focus a form's text field, ready to type over what's there. */
export const focusField = (panel: HTMLElement | null): void => {
  const field = panel?.querySelector("input");
  field?.focus();
  field?.select();
};

/** Inside a text field only Escape is the menu's; the arrows, Home and End
 *  move the caret. */
export const fieldKeepsItsKeys = (e: KeyboardEvent<HTMLElement>): boolean =>
  (e.target as HTMLElement).tagName === "INPUT" && e.key !== "Escape";

/** A quiet heading over part of a menu. */
export const ToolbarMenuHeading = ({ children }: { children: ReactNode }) => (
  <p className="px-2 pb-1 pt-1.5 text-xs text-muted">{children}</p>
);

/** One choice in a ToolbarMenu. `selected` makes it a radio-style item with a
 *  tick; leave it out for an item that just does something. */
export function ToolbarMenuItem({
  icon,
  selected,
  disabled,
  hint,
  onPick,
  children,
}: {
  icon?: ReactNode;
  selected?: boolean;
  disabled?: boolean;
  /** Small text at the right end. */
  hint?: ReactNode;
  onPick: () => void;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      role={selected === undefined ? "menuitem" : "menuitemradio"}
      aria-checked={selected}
      disabled={disabled}
      onMouseDown={(e) => e.preventDefault()}
      onClick={onPick}
      className="flex min-h-9 w-full items-center gap-2.5 rounded-md px-2 text-left text-sm text-foreground transition hover:bg-chip focus-visible:bg-chip disabled:opacity-50"
    >
      {icon && (
        <span aria-hidden="true" className="flex w-6 shrink-0 justify-center">
          {icon}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint && <span className="text-xs text-muted">{hint}</span>}
      {selected && <span aria-hidden="true">✓</span>}
    </button>
  );
}
