/**
 * Which tools stay in the editor's toolbar when there isn't room for all of
 * them. Pure arithmetic over measured widths; the measuring is in
 * components/EditorToolbar.tsx.
 */

/** A tool's place in the row. `rank` 0 always stays; otherwise the highest
 *  rank moves into the ⋯ menu first. */
export type Unit = { id: string; group: number; rank: number };

/** Space between two neighbours in the row (Tailwind gap-1). */
const GAP = 4;
/** The hairline between groups, with its margins. */
const DIVIDER = 13;

const rowWidth = (units: Unit[], widths: ReadonlyMap<string, number>): number => {
  const dividers = Math.max(0, new Set(units.map((u) => u.group)).size - 1);
  const items = units.reduce((sum, u) => sum + (widths.get(u.id) ?? 0), 0);
  return items + GAP * Math.max(0, units.length - 1 + dividers) + DIVIDER * dividers;
};

/** Ids of the tools to move into ⋯ so the rest fit in `available` pixels. */
export function toolsToTuck(units: Unit[], widths: ReadonlyMap<string, number>, available: number): string[] {
  let shown = units;
  const tucked: string[] = [];
  while (rowWidth(shown, widths) > available) {
    const next = shown.reduce((a, b) => (b.rank > a.rank ? b : a));
    if (next.rank === 0) break;
    shown = shown.filter((u) => u !== next);
    tucked.push(next.id);
  }
  return tucked;
}
