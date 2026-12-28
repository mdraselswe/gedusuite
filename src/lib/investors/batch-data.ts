import type { InvestmentContract, InvestmentCostLink, InvestmentLot, InvestorTxn } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import { dhakaToday } from "@/lib/dhaka-time";
import { variantFullName } from "@/lib/variants";
import { DEFAULT_POOL, rateOf } from "./contract-rules";
import { withDeliveredDays } from "./delivered-day";
import { poolEntitlements, standing, type Rate } from "./entitlement";
import { LOT_LINES, lotResults, lotSum, stockMoves, type LotAdjustment, type LotOrder, type LotPurchase, type LotResult } from "./lot-profit";
import type { StockMove } from "./lot-fifo";
import { ZERO, maxPaisa, splitPaisa, sumPaisa, toPaisa } from "./paisa";

/**
 * Contracts on a single batch of goods (ফেজ ১২): what each investor's own
 * goods have earned. The rest of the business is not theirs, good or bad.
 */

export type BatchContract = InvestmentContract & {
  txns: InvestorTxn[];
  /** The day it was closed for good, once it has been. */
  endedDay: string | null;
};
export type Batches = {
  workspaceId: string;
  today: string;
  badDebtDays: number;
  contracts: BatchContract[];
  lots: InvestmentLot[];
  costs: InvestmentCostLink[];
  /** The purchases with investors' money in them, and only those. */
  purchases: LotPurchase[];
  orders: LotOrder[];
  adjustments: LotAdjustment[];
  moves: StockMove[];
  /** What each of those purchases was of. */
  names: Map<string, string>;
  cache: Map<string, ReturnType<typeof lotResults>>;
};

/** Null where there is none, and then nothing else in the app changes at all. */
export async function loadBatches(workspaceId: string, today = dhakaToday()): Promise<Batches | null> {
  const rows = await prisma.investmentContract.findMany({
    where: { workspaceId, kind: "BATCH_MUDARABA", startDay: { not: null } },
    orderBy: { createdAt: "asc" }, include: { txns: true, exits: { where: { valueDay: { not: null } } } },
  });
  if (!rows.length) return null;
  const [lots, costs, pool, ws] = await Promise.all([
    prisma.investmentLot.findMany({ where: { workspaceId }, orderBy: [{ createdAt: "asc" }, { id: "asc" }] }),
    prisma.investmentCostLink.findMany({ where: { workspaceId }, orderBy: { createdAt: "asc" } }),
    prisma.investmentPool.findUnique({ where: { openKey: workspaceId }, select: { badDebtDays: true } }),
    prisma.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { poolSettings: true } }),
  ]);
  const mine = new Set(lots.map((l) => l.purchaseId));
  const found = await prisma.purchase.findMany({ where: { workspaceId, id: { in: [...mine] } }, select: { id: true, productVariantId: true, productVariant: { select: { attributes: true, product: { select: { name: true } } } } } });
  const variants = [...new Set(found.map((p) => p.productVariantId))];
  const inVariant = { workspaceId, productVariantId: { in: variants } };
  const [purchases, orders, adjustments, dates] = variants.length
    ? await Promise.all([
        prisma.purchase.findMany({ where: inVariant, select: { id: true, productVariantId: true, quantity: true, unitCost: true, date: true, createdAt: true } }),
        prisma.order.findMany({
          where: { workspaceId, OR: [{ items: { some: { productVariantId: { in: variants } } } }, { gifts: { some: { productVariantId: { in: variants } } } }] },
          include: {
            items: { include: { returns: true } }, gifts: { select: { id: true, productVariantId: true, quantity: true } },
            treasuryEntry: { select: { type: true, amount: true, date: true } },
          },
        }),
        prisma.stockAdjustment.findMany({ where: inVariant }),
        prisma.badDebtDate.findMany({ where: { workspaceId } }),
      ])
    : [[], [], [], []];
  const dated = await withDeliveredDays(workspaceId, orders, new Map(dates.map((d) => [d.orderId, d.day])));
  return {
    workspaceId, today, lots, costs, orders: dated, adjustments,
    badDebtDays: pool?.badDebtDays ?? { ...DEFAULT_POOL, ...((ws.poolSettings ?? {}) as Partial<typeof DEFAULT_POOL>) }.badDebtDays,
    contracts: rows.map(({ exits, ...c }) => ({ ...c, endedDay: c.frozenEntitled === null ? null : (exits[0]?.valueDay ?? c.closedDay) })),
    purchases: purchases.filter((p) => mine.has(p.id)),
    moves: stockMoves({ purchases, orders: dated, adjustments, variants: new Set(variants) }),
    names: new Map(found.map((p) => [p.id, variantFullName(p.productVariant.product.name, p.productVariant.attributes)])),
    cache: new Map(),
  };
}

const paisa = (v: { toString(): string }) => toPaisa(v.toString());

export function goodsAt(b: Batches, asOf: string, to = asOf) {
  const key = `${asOf}|${to}`;
  if (!b.cache.has(key)) b.cache.set(key, lotResults({ ...b, asOf, to }));
  return b.cache.get(key)!;
}

/** One contract's part of something that belongs to a whole purchase. */
export function partOf(b: Batches, contractId: string, purchaseId: string, whole: bigint): bigint {
  const all = b.lots.filter((l) => l.purchaseId === purchaseId);
  const i = all.findIndex((l) => l.contractId === contractId);
  return i < 0 ? ZERO : splitPaisa(whole, all.map((l) => paisa(l.amount)))[i];
}

export const capitalIn = (c: BatchContract, asOf?: string) => sumPaisa(c.txns.filter((t) => t.type === "CAPITAL_IN" && (!asOf || t.day <= asOf)).map((t) => paisa(t.amount)));
export const spentOnGoods = (b: Batches, contractId: string) => sumPaisa(b.lots.filter((l) => l.contractId === contractId).map((l) => paisa(l.amount)));

export type BatchView = {
  contract: BatchContract;
  rate: Rate;
  capital: bigint;
  taken: bigint;
  /** Their goods' result on finished orders, and with the running ones too. */
  profit: bigint;
  accruedProfit: bigint;
  /** What they are entitled to out of it, in the same two ways. */
  total: bigint;
  accrued: bigint;
  /** Capital less any loss, undrawn profit, and the two together. */
  left: bigint;
  undrawn: bigint;
  value: bigint;
  lines: { key: string; amount: bigint }[];
  goods: { purchaseId: string; amount: bigint; result: LotResult }[];
  running: Set<string>;
};

/** How a contract stood at the end of a day, whatever it has come to since. */
export function batchAt(b: Batches, contractId: string, asOf = b.today, to = asOf, o: { extra?: bigint; negligence?: boolean } = {}): BatchView {
  const contract = b.contracts.find((c) => c.id === contractId)!;
  const { lots } = goodsAt(b, asOf, to);
  const goods = b.lots.filter((l) => l.contractId === contractId).map((l) => ({ purchaseId: l.purchaseId, amount: paisa(l.amount), result: lots.get(l.purchaseId)! }));
  const part = (id: string, v: bigint) => partOf(b, contractId, id, v);
  const cost = (kind: string) => sumPaisa(b.costs.filter((c) => c.contractId === contractId && c.kind === kind && c.day <= to).map((c) => paisa(c.amount)));
  const lines = [
    ...LOT_LINES.map((key) => ({ key: key as string, amount: sumPaisa(goods.map((g) => part(g.purchaseId, g.result.lines[key]))) })),
    { key: "batchCosts", amount: -cost("COST") },
    { key: "batchNegligence", amount: o.negligence === false ? ZERO : cost("NEGLIGENCE") },
    { key: "batchLeftover", amount: o.extra ?? ZERO },
  ];
  const profit = sumPaisa(lines.map((l) => l.amount));
  const accruedProfit = profit + sumPaisa(goods.map((g) => part(g.purchaseId, g.result.coming)));
  const rate = rateOf(contract);
  const capital = capitalIn(contract, asOf);
  const taken = sumPaisa(contract.txns.filter((t) => ["PROFIT_PAID", "PROFIT_ADVANCE"].includes(t.type) && t.day <= asOf).map((t) => paisa(t.amount)));
  const entitledTo = (made: bigint) => {
    if (capital === ZERO) return ZERO;
    const era = { profit: made, ownersCapital: ZERO, parts: [{ contractId, capital, rate }] };
    return poolEntitlements([era], [{ contractId, capital, taken, stopsAtCapital: true }]).contracts.get(contractId)!.total;
  };
  const ended = contract.endedDay && contract.endedDay <= asOf && contract.endedDay <= to;
  const total = ended ? paisa(contract.frozenEntitled!) : entitledTo(profit);
  const s = standing({ capital, taken }, total);
  return {
    contract, rate, capital, taken, profit, accruedProfit, total, accrued: ended ? total : entitledTo(accruedProfit),
    left: s.capital, undrawn: s.undrawn, value: maxPaisa(s.capital + s.undrawn, ZERO), lines, goods,
    running: new Set(goods.flatMap((g) => [...g.result.running])),
  };
}

const each = (b: Batches | null, pick: (c: BatchContract) => bigint) => sumPaisa((b?.contracts ?? []).map(pick));

/** Everything batch investors have earned or lost on goods dealt with up to a day. */
export const batchShare = (b: Batches | null, to: string, asOf: string, o: { negligence?: boolean; accrued?: boolean } = {}) =>
  each(b, (c) => (c.startDay! > to ? ZERO : batchAt(b!, c.id, asOf, to, o)[o.accrued ? "accrued" : "total"]));

/** The same, or what it will be if every running order ends well: whichever is more. */
export const batchShareAtMost = (b: Batches | null) =>
  each(b, (c) => {
    const v = batchAt(b!, c.id);
    return maxPaisa(v.total, v.accrued);
  });

/** What they could ask for today. Once ended it is an exit's debt instead. */
export const batchClaims = (b: Batches | null) => each(b, (c) => (c.status === "ACTIVE" ? batchAt(b!, c.id).value : ZERO));

/** The part of that which is cash in the till, not goods on the shelf or the road. */
export const batchCash = (b: Batches | null, except: readonly string[] = []) =>
  each(b, (c) => {
    if (c.status !== "ACTIVE" || except.includes(c.id)) return ZERO;
    const v = batchAt(b!, c.id);
    const unit = new Map(b!.purchases.map((p) => [p.id, paisa(p.unitCost)]));
    const stuck = sumPaisa(v.goods.map((g) => partOf(b!, c.id, g.purchaseId, BigInt(g.result.left + g.result.onWay) * unit.get(g.purchaseId)!)));
    return maxPaisa(v.value - stuck, ZERO);
  });
