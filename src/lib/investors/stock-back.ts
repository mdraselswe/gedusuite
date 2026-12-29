import { prisma } from "@/lib/prisma";
import { variantCostMap } from "@/lib/inventory";
import { round2 } from "@/lib/money";
import { stockFixes, type StockFix } from "./stock-found";

/** Stock put right by hand, at what the goods cost: the same price the loss was booked at. */
export type PricedFix = StockFix & { amount: number };

export async function loadStockFixes(workspaceId: string): Promise<PricedFix[]> {
  const fixes = stockFixes(
    await prisma.stockAdjustment.findMany({
      where: { workspaceId, type: { in: ["LOST", "DAMAGED", "CORRECTION"] } },
      select: { id: true, productVariantId: true, type: true, delta: true, date: true, createdAt: true },
    }),
  );
  if (!fixes.length) return [];
  const cost = await variantCostMap(workspaceId);
  return fixes.map((f) => ({ ...f, amount: round2(f.quantity * (cost.get(f.variantId) ?? 0)) }));
}

/** What the chosen ones come to, as far as was known on a day. */
export const stockBackLater = <F extends PricedFix>(fixes: readonly F[], asOf: string, pick: (f: F) => boolean) =>
  round2(fixes.filter((f) => f.day <= asOf && pick(f)).reduce((s, f) => s + f.amount, 0));

/**
 * Losses undone since somebody else's money first went to work. The shop's own
 * profit still shows them as lost, and before that it is left as it was.
 */
export async function stockBackSinceInvestors(workspaceId: string, upTo = "9999-12-31"): Promise<number> {
  const first = await prisma.investorTxn.findFirst({
    where: { workspaceId, type: "CAPITAL_IN" }, orderBy: { createdAt: "asc" }, select: { createdAt: true },
  });
  if (!first) return 0;
  return stockBackLater(await loadStockFixes(workspaceId), upTo, (f) => !!f.lost && f.createdAt > first.createdAt);
}
