"use client";

import { useId, useState } from "react";

/**
 * "Ask for one short string, validate it, apply or clear" — the form inside a
 * toolbar menu (link address, word goal, image caption). A blank submit means
 * "clear". The menu around it closes on Escape and focuses the field on open.
 */
export function InputForm({
  fieldLabel,
  placeholder,
  inputMode,
  initialValue,
  validate,
  onApply,
  onClear,
  clearLabel,
  done,
}: {
  fieldLabel: string;
  placeholder?: string;
  inputMode?: "url" | "numeric" | "text";
  initialValue: string;
  /** Returns an error message, or null when the (non-blank) value is fine. */
  validate?: (value: string) => string | null;
  onApply: (value: string) => void;
  /** Left out when there's nothing to clear; a blank submit then just closes. */
  onClear?: () => void;
  clearLabel?: string;
  /** Closes the menu and returns to the page. */
  done: () => void;
}) {
  const [value, setValue] = useState(initialValue);
  const [error, setError] = useState<string | null>(null);
  const fieldId = useId();
  const errorId = useId();

  const submit = () => {
    const trimmed = value.trim();
    const problem = trimmed === "" ? null : (validate?.(trimmed) ?? null);
    if (problem) {
      setError(problem);
      document.getElementById(fieldId)?.focus();
      return;
    }
    if (trimmed === "") onClear?.();
    else onApply(trimmed);
    done();
  };

  return (
    <form
      noValidate
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
      className="flex flex-col gap-1.5 p-0.5"
    >
      <label htmlFor={fieldId} className="text-xs text-muted">
        {fieldLabel}
      </label>
      <input
        id={fieldId}
        type="text"
        inputMode={inputMode}
        autoComplete="off"
        spellCheck={false}
        value={value}
        placeholder={placeholder}
        onChange={(e) => {
          setValue(e.target.value);
          if (error) setError(null);
        }}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : undefined}
        className="w-full rounded-md border border-foreground/15 bg-transparent px-2 py-1 text-sm text-foreground outline-none placeholder:text-muted focus:ring-2 focus:ring-[var(--folio-attr-sibling)] pointer-coarse:text-base"
      />
      {error && (
        <p id={errorId} role="alert" className="text-xs text-foreground">
          {error}
        </p>
      )}
      <div className="flex items-center justify-end gap-1">
        {onClear && clearLabel && (
          <button
            type="button"
            onClick={() => {
              onClear();
              done();
            }}
            className="mr-auto min-h-9 rounded-md px-2 text-xs text-muted transition hover:text-foreground"
          >
            {clearLabel}
          </button>
        )}
        <button
          type="button"
          onClick={done}
          className="min-h-9 rounded-md px-2 text-xs text-muted transition hover:text-foreground"
        >
          Cancel
        </button>
        <button
          type="submit"
          className="min-h-9 rounded-md bg-chip px-3 text-xs font-medium text-foreground transition hover:brightness-95"
        >
          Apply
        </button>
      </div>
    </form>
  );
}
