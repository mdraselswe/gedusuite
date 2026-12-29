import { dhakaDayKey } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";
import { computeOrderTotals, orderNetProfit } from "@/lib/orders";
import { allocateOrderLines } from "@/lib/product-report";
import { STOCK_CONSUMING_STATUSES } from "@/lib/inventory";
import { fifo, type StockMove } from "./lot-fifo";
import { stockFixes } from "./stock-found";
import { ZERO, splitPaisa, sumPaisa, toPaisa } from "./paisa";
import { judgeOrder, type PoolOrder } from "./pool-profit";

/**
 * What one purchase earned (৩.৫).
 *
 * An order's money is shared among its lines by the app's own
 * `allocateOrderLines`; only the price of the goods is different here: what
 * that very purchase cost, not the average of all of them. Packaging is taken
 * off as well, which the business's own books do when the bags are bought.
 */

type Num = { toString(): string } | number;
type Allocatable = Parameters<typeof allocateOrderLines>[0];
export type LotOrder = Omit<PoolOrder & Allocatable, "items" | "gifts"> & {
  createdAt: Date;
  items: (Allocatable["items"][number] & PoolOrder["items"][number] & { id: string; productVariantId: string; quantity: number; unitPrice: Num; returns: { quantity: number; receivedAt: Date | null }[] })[];
  gifts: { id: string; productVariantId: string | null; quantity: number }[];
};
export type LotPurchase = { id: string; productVariantId: string; quantity: number; unitCost: Num; date: Date; createdAt: Date };
export type LotAdjustment = { id: string; productVariantId: string; type: string; delta: number; reason: string | null; date: Date; createdAt: Date };

const giftKey = (id: string) => `gift:${id}`;
const adjKey = (id: string) => `adj:${id}`;

/** The shop's rows as goods moving on and off the shelf, the way `variantStockMap` counts them. */
export function stockMoves(rows: {
  purchases: readonly LotPurchase[]; orders: readonly LotOrder[]; adjustments: readonly LotAdjustment[]; variants: ReadonlySet<string>;
}): StockMove[] {
  const out: StockMove[] = [];
  for (const p of rows.purchases) {
    out.push({ kind: "IN", purchaseId: p.id, day: dhakaDayKey(p.date), order: p.createdAt.getTime(), variantId: p.productVariantId, quantity: p.quantity });
  }
  /** Lines of parcels that came back, by the moment they did. */
  const parcels: { at: number; variantId: string; key: string }[] = [];
  for (const o of rows.orders) {
    const day = dhakaDayKey(o.date);
    const cancelled = o.status === "CANCELLED";
    if (!cancelled && !(STOCK_CONSUMING_STATUSES as readonly string[]).includes(o.status)) continue;
    const back = cancelled && o.returnLeg !== "IN_TRANSIT" ? (o.returnLegAt ? dhakaDayKey(o.returnLegAt) : day) : null;
    const pieces = [
      ...o.items.map((i) => ({ key: i.id, variantId: i.productVariantId, quantity: i.quantity, returns: i.returns })),
      ...o.gifts.map((g) => ({ key: giftKey(g.id), variantId: g.productVariantId ?? "", quantity: g.quantity, returns: [] as { quantity: number; receivedAt: Date | null }[] })),
    ];
    for (const { returns, ...p } of pieces) {
      if (!rows.variants.has(p.variantId)) continue;
      const base = { ...p, order: o.createdAt.getTime() };
      out.push({ kind: "OUT", ...base, day });
      if (back) {
        out.push({ kind: "BACK", ...base, day: back < day ? day : back });
        if (o.returnLegAt) parcels.push({ at: o.returnLegAt.getTime(), variantId: p.variantId, key: p.key });
      } else if (!cancelled) {
        for (const r of returns) {
          if (!r.receivedAt) continue;
          const on = dhakaDayKey(r.receivedAt);
          out.push({ kind: "BACK", ...base, quantity: r.quantity, day: on < day ? day : on });
        }
      }
    }
  }
  // Found again after being written off: back to the very purchase it was lost from.
  const foundOf = new Map<string, number>();
  for (const f of stockFixes(rows.adjustments)) {
    if (!f.lost || f.quantity <= 0 || !rows.variants.has(f.variantId)) continue;
    foundOf.set(f.id, (foundOf.get(f.id) ?? 0) + f.quantity);
    out.push({ kind: "BACK", key: adjKey(f.lost.id), day: f.day, order: f.createdAt.getTime(), variantId: f.variantId, quantity: f.quantity });
  }
  for (const a of rows.adjustments) {
    if (!rows.variants.has(a.productVariantId)) continue;
    const base = { day: dhakaDayKey(a.date), order: a.createdAt.getTime(), variantId: a.productVariantId, quantity: Math.abs(a.delta) };
    // Counted up by hand: on the shelf, but nobody's batch.
    if (a.delta > 0) out.push({ kind: "IN", purchaseId: adjKey(a.id), ...base, quantity: a.delta - (foundOf.get(a.id) ?? 0) });
    else {
      // Written off as the parcel was booked back in: that parcel's own pieces.
      const parcel = / — order /.test(a.reason ?? "")
        ? parcels.find((x) => x.variantId === a.productVariantId && Math.abs(x.at - a.date.getTime()) < 60_000)
        : undefined;
      out.push({ kind: "OUT", key: adjKey(a.id), from: parcel?.key, ...base });
    }
  }
  return out;
}

export const LOT_LINES = ["batchSales", "batchOrderCosts", "batchUnpaid", "batchPackaging", "batchGoods", "batchLost"] as const;
export type LotLine = (typeof LOT_LINES)[number];
type Lines = Record<LotLine, bigint>;
const none = (): Lines => ({ batchSales: ZERO, batchOrderCosts: ZERO, batchUnpaid: ZERO, batchPackaging: ZERO, batchGoods: ZERO, batchLost: ZERO });
export const lotSum = (l: Lines) => sumPaisa(LOT_LINES.map((k) => l[k]));

export type LotResult = {
  /** From orders that are finished, and pieces lost. */
  lines: Lines;
  /** What the orders still running would add if they end well. */
  coming: bigint;
  sold: number; onWay: number; lost: number;
  /** Given away, or taken off by hand: the business pays the lot what they cost. */
  given: number;
  left: number;
  orders: { id: string; profit: bigint; state: "REALISED" | "BAD_DEBT" }[];
  running: Set<string>;
};

/** Shares of one order's money, purchase by purchase. */
function orderParts(o: LotOrder, profit: bigint, taken: (key: string) => Map<string, number>, went: (key: string) => Map<string, number>, unitCost: (id: string) => bigint) {
  const cancelled = o.status === "CANCELLED";
  // Cancelling asks what was used, so what is written there was.
  const packed = toPaisa(o.packagingCost.toString());
  let weights: bigint[];
  let [sales, before, unpaid] = [ZERO, profit, ZERO];
  if (cancelled) {
    const by = (price: boolean) => o.items.map((i) => BigInt(i.quantity) * (price ? toPaisa(i.unitPrice.toString()) : BigInt(1)));
    weights = sumPaisa(by(true)) > ZERO ? by(true) : by(false);
  } else {
    const lines = allocateOrderLines(o);
    const mine = o.items.map((i) => lines.get(i.id)!);
    weights = mine.map((l) => BigInt(Math.max(0, Math.round(l.share * 1e12))));
    sales = toPaisa(round2(mine.reduce((s, l) => s + l.revenue, 0)));
    const whole = toPaisa(computeOrderTotals(o).netProfit);
    before = whole + toPaisa(round2(mine.reduce((s, l) => s + l.cogs, 0)));
    unpaid = profit - whole;
  }
  const out = new Map<string, { lines: Lines; pieces: number }>();
  if (!o.items.length || sumPaisa(weights) === ZERO) return out;
  const [byLineSales, byLine, byLineUnpaid, byLinePack] = [sales, before, unpaid, packed].map((x) => splitPaisa(x, weights));
  o.items.forEach((item, i) => {
    const kept = [...taken(item.id)].filter(([, n]) => n > 0);
    const from = !cancelled && kept.length ? kept : [...went(item.id)].filter(([, n]) => n > 0);
    if (!from.length) return;
    const pieces = from.map(([, n]) => BigInt(n));
    const [s, b, u, p] = [byLineSales[i], byLine[i], byLineUnpaid[i], byLinePack[i]].map((x) => splitPaisa(x, pieces));
    from.forEach(([id, n], j) => {
      const was = out.get(id) ?? { lines: none(), pieces: 0 };
      const gone = !cancelled && kept.length ? n : 0;
      was.lines.batchSales += s[j];
      was.lines.batchOrderCosts += b[j] - s[j];
      was.lines.batchUnpaid += u[j];
      was.lines.batchPackaging -= p[j];
      was.lines.batchGoods -= BigInt(gone) * unitCost(id);
      was.pieces += gone;
      out.set(id, was);
    });
  });
  return out;
}

/**
 * Every purchase's own result as it stood on a day. `to` leaves later orders,
 * losses and all out of the money, for a stretch that ended before `asOf`.
 */
export function lotResults(input: {
  purchases: readonly LotPurchase[]; orders: readonly LotOrder[]; adjustments: readonly LotAdjustment[]; moves: readonly StockMove[];
  asOf: string; to: string; badDebtDays: number;
}): { lots: Map<string, LotResult>; short: Set<string> } {
  const f = fifo(input.moves.filter((m) => m.day <= input.asOf));
  const cost = new Map(input.purchases.map((p) => [p.id, toPaisa(p.unitCost.toString())]));
  const unitCost = (id: string) => cost.get(id) ?? ZERO;
  const lots = new Map<string, LotResult>(
    input.purchases.map((p) => [p.id, {
      lines: none(), coming: ZERO, sold: 0, onWay: 0, lost: 0, given: 0, left: f.left.get(p.id) ?? 0, orders: [], running: new Set<string>(),
    }]),
  );
  const empty = new Map<string, number>();
  const taken = (key: string) => f.taken.get(key) ?? empty;
  const went = (key: string) => f.went.get(key) ?? empty;

  for (const o of input.orders) {
    const day = dhakaDayKey(o.date);
    if (day > input.asOf) continue;
    for (const g of o.gifts) for (const [id, n] of taken(giftKey(g.id))) if (lots.has(id)) lots.get(id)!.given += n;
    if (!o.items.some((i) => [...went(i.id).keys()].some((id) => lots.has(id)))) continue;
    const v = judgeOrder(o, input.asOf, input.badDebtDays);
    const finished = v.state === "REALISED" || v.state === "BAD_DEBT";
    if (!finished) {
      for (const i of o.items) for (const [id, n] of went(i.id)) {
        const lot = n > 0 ? lots.get(id) : undefined;
        if (!lot) continue;
        lot.running.add(o.id);
        lot.onWay += taken(i.id).get(id) ?? 0;
      }
    }
    if (day > input.to) continue;
    for (const [id, part] of orderParts(o, finished ? v.profit : toPaisa(orderNetProfit(o)), taken, went, unitCost)) {
      const lot = lots.get(id);
      if (!lot) continue;
      if (!finished) {
        lot.coming += lotSum(part.lines);
        continue;
      }
      lot.sold += part.pieces;
      for (const k of LOT_LINES) lot.lines[k] += part.lines[k];
      lot.orders.push({ id: o.id, profit: lotSum(part.lines), state: v.state as "REALISED" });
    }
  }
  for (const a of input.adjustments) {
    if (a.delta >= 0) continue;
    for (const [id, n] of taken(adjKey(a.id))) {
      const lot = lots.get(id);
      if (!lot) continue;
      if (a.type !== "DAMAGED" && a.type !== "LOST") lot.given += n;
      else {
        lot.lost += n;
        if (dhakaDayKey(a.date) <= input.to) lot.lines.batchLost -= BigInt(n) * unitCost(id);
      }
    }
  }
  return { lots, short: f.short };
}
