import { dhakaDayKey } from "@/lib/dhaka-time";

/**
 * Stock put right by hand (৩.৫, ৩.১০).
 *
 * Goods written off as lost or damaged and then found again were never a loss,
 * so they come back to whoever bore it, on the day it was booked. Anything else
 * counted up was the owners' all along, and counted down it is theirs again:
 * nobody bought it and no sale made it, so it is capital and never profit.
 */

export type CountRow = { id: string; productVariantId: string; type: string; delta: number; date: Date; createdAt: Date };

export type StockFix = {
  /** The correction, and the day it was made. */
  id: string;
  day: string;
  createdAt: Date;
  variantId: string;
  /** Pieces, below zero when counted down. */
  quantity: number;
  /** The write-off this undoes, or null for the owners' capital. */
  lost: { id: string; day: string } | null;
};

const byDay = (a: CountRow, b: CountRow) =>
  dhakaDayKey(a.date).localeCompare(dhakaDayKey(b.date)) || a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id);

export function stockFixes(rows: readonly CountRow[]): StockFix[] {
  type Loss = { id: string; day: string; open: number; back: number };
  const state = new Map<string, { losses: Loss[]; found: number }>();
  const out: StockFix[] = [];
  for (const r of [...rows].sort(byDay)) {
    if (!state.has(r.productVariantId)) state.set(r.productVariantId, { losses: [], found: 0 });
    const s = state.get(r.productVariantId)!;
    const day = dhakaDayKey(r.date);
    if ((r.type === "LOST" || r.type === "DAMAGED") && r.delta < 0) {
      s.losses.push({ id: r.id, day, open: -r.delta, back: 0 });
      continue;
    }
    if (r.type !== "CORRECTION") continue;
    const say = (quantity: number, lost: StockFix["lost"]) => {
      if (quantity) out.push({ id: r.id, day, createdAt: r.createdAt, variantId: r.productVariantId, quantity, lost });
    };
    let n = Math.abs(r.delta);
    if (r.delta > 0) {
      // The oldest loss still missing is the first to be found.
      for (const l of s.losses) {
        const back = Math.min(n, l.open);
        l.open -= back;
        l.back += back;
        n -= back;
        say(back, { id: l.id, day: l.day });
      }
      s.found += n;
      say(n, null);
      continue;
    }
    // Counted down again: what was found by count goes first, then what was thought to be back.
    const extra = Math.min(n, s.found);
    s.found -= extra;
    n -= extra;
    let owners = extra;
    for (const l of [...s.losses].reverse()) {
      const gone = Math.min(n, l.back);
      l.back -= gone;
      l.open += gone;
      n -= gone;
      say(-gone, { id: l.id, day: l.day });
    }
    owners += n;
    say(-owners, null);
  }
  return out;
}
