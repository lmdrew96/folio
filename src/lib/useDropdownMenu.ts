"use client";

import { useEffect, useRef, useState, type KeyboardEvent } from "react";

/**
 * Shared open/close + keyboard behavior for the app's small trigger-button
 * dropdowns (Toolbar's swatch/font/line-spacing/export menus, ThemeToggle) —
 * outside-click close, Escape close (returns focus to the trigger), and
 * Up/Down/Home/End roving focus among the panel's buttons. The WAI-ARIA
 * menu-button pattern; each caller keeps its own panel markup, this only
 * supplies the open state, the two refs, and the two keydown handlers to
 * attach (to the trigger `<button>` and the panel container respectively).
 * Closing returns focus to the trigger, or runs `returnFocus` when given — the
 * editor toolbar hands focus back to the page instead.
 */
export function useDropdownMenu(returnFocus?: () => void) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);

  // Scoped to this hook's own panel — stops at a nested `[role="menu"]`
  // boundary so a dropdown nested inside another (e.g. MoreMenu's popovers)
  // only roves its own items, never a further-nested submenu's.
  const panelItems = (): HTMLButtonElement[] => {
    const root = rootRef.current;
    if (!root) return [];
    const panel = root.querySelector<HTMLElement>(':scope > [role="menu"]') ?? root;
    return Array.from(
      panel.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
    ).filter((el) => el !== triggerRef.current && el.closest('[role="menu"]') === panel);
  };

  useEffect(() => {
    if (!open) return;
    const onDoc = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [open]);

  // Moves focus into the panel's first item on open, however it was opened
  // (click or Up/Down on the trigger) — standard menu-button behavior.
  useEffect(() => {
    if (!open) return;
    panelItems()[0]?.focus();
  }, [open]);

  const close = () => {
    setOpen(false);
    if (returnFocus) returnFocus();
    else triggerRef.current?.focus();
  };

  const onTriggerKeyDown = (e: KeyboardEvent<HTMLButtonElement>) => {
    if (!open && (e.key === "ArrowDown" || e.key === "ArrowUp")) {
      e.preventDefault();
      e.stopPropagation();
      setOpen(true);
    }
  };

  const onPanelKeyDown = (e: KeyboardEvent<HTMLElement>) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp" && e.key !== "Home" && e.key !== "End") {
      return;
    }
    const items = panelItems();
    if (items.length === 0) return;
    e.preventDefault();
    e.stopPropagation();
    const current = items.indexOf(document.activeElement as HTMLButtonElement);
    let next: number;
    if (e.key === "Home") next = 0;
    else if (e.key === "End") next = items.length - 1;
    else if (e.key === "ArrowDown") next = current < 0 ? 0 : (current + 1) % items.length;
    else next = current < 0 ? items.length - 1 : (current - 1 + items.length) % items.length;
    items[next]?.focus();
  };

  return { open, setOpen, close, rootRef, triggerRef, onTriggerKeyDown, onPanelKeyDown };
}
