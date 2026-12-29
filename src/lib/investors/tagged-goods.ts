import { prisma } from "@/lib/prisma";
import { dhakaDayKey } from "@/lib/dhaka-time";
import { withDeliveredDays } from "./delivered-day";
import { fifo } from "./lot-fifo";
import { stockMoves, type LotAdjustment, type LotOrder } from "./lot-profit";
import type { StockMove } from "./lot-fifo";
import { judgeOrder } from "./pool-profit";

/**
 * Goods bought from the owner or a relative cost the pool too much only as
 * they are sold, oldest first, so what was overpaid comes back the same way.
 */
export type TaggedGoods = { orders: LotOrder[]; adjustments: LotAdjustment[]; moves: StockMove[] };

/** Null when no purchase is marked, which is nearly always. */
export async function loadTaggedGoods(workspaceId: string, purchaseIds: readonly string[], dates: ReadonlyMap<string, string>): Promise<TaggedGoods | null> {
  if (!purchaseIds.length) return null;
  const found = await prisma.purchase.findMany({ where: { workspaceId, id: { in: [...purchaseIds] } }, select: { productVariantId: true } });
  const variants = [...new Set(found.map((p) => p.productVariantId))];
  if (!variants.length) return null;
  const inVariant = { workspaceId, productVariantId: { in: variants } };
  const [purchases, orders, adjustments] = await Promise.all([
    prisma.purchase.findMany({ where: inVariant, select: { id: true, productVariantId: true, quantity: true, unitCost: true, date: true, createdAt: true } }),
    prisma.order.findMany({
      where: { workspaceId, OR: [{ items: { some: { productVariantId: { in: variants } } } }, { gifts: { some: { productVariantId: { in: variants } } } }] },
      include: {
        items: { include: { returns: true } }, gifts: { select: { id: true, productVariantId: true, quantity: true } },
        treasuryEntry: { select: { type: true, amount: true, date: true } },
      },
    }),
    prisma.stockAdjustment.findMany({ where: inVariant }),
  ]);
  const dated: LotOrder[] = await withDeliveredDays(workspaceId, orders, new Map(dates));
  return { orders: dated, adjustments, moves: stockMoves({ purchases, orders: dated, adjustments, variants: new Set(variants) }) };
}

/** Pieces of a purchase whose cost had reached the profit by a day, as things stand on `asOf`. */
export function piecesUsed(g: TaggedGoods, purchaseId: string, to: string, asOf: string, badDebtDays: number): number {
  const { taken } = fifo(g.moves.filter((m) => m.day <= asOf));
  const from = (key: string) => taken.get(key)?.get(purchaseId) ?? 0;
  let n = 0;
  for (const o of g.orders) {
    if (dhakaDayKey(o.date) > to) continue;
    const { state } = judgeOrder(o, asOf, badDebtDays);
    if (state !== "REALISED" && state !== "BAD_DEBT") continue;
    for (const i of o.items) n += from(i.id);
    for (const x of o.gifts) n += from(`gift:${x.id}`);
  }
  for (const a of g.adjustments) if (a.delta < 0 && a.type !== "CORRECTION" && dhakaDayKey(a.date) <= to) n += from(`adj:${a.id}`);
  return n;
}
