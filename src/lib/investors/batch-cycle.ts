import { prisma } from "@/lib/prisma";
import { dhakaDayKey } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";
import { batchAt, capitalIn, goodsAt, partOf, spentOnGoods, type Batches } from "./batch-data";
import { ZERO, fromPaisa, toPaisa } from "./paisa";
import { judgeOrder } from "./pool-profit";
import { settle, type TermsRow } from "./settlement";
import type { ContractForCycle, SettlementSnapshot, cycleFigures } from "./pool-write";

/** Closing a batch contract's cycles, and what stands in the way of it (ফেজ ১২). */

/** Its figures as of a day, in the shape every other contract's come in. */
export function batchCycle(
  b: Batches, c: ContractForCycle, day: string, o: { payoutDay: boolean; terms: TermsRow; extra?: bigint },
): ReturnType<typeof cycleFigures> {
  const at = batchAt(b, c.id, day, day, { extra: o.extra });
  const now = batchAt(b, c.id, b.today, b.today, { extra: o.extra });
  const last = c.settlements[c.settlements.length - 1] ?? null;
  const previous = last ? toPaisa(last.entitled.toString()) : ZERO;
  const s = settle({
    total: at.total, previousTotal: previous, undrawn: at.undrawn, undrawnNow: now.undrawn, mode: o.terms.payoutMode, isPayoutDay: o.payoutDay,
  });
  const orders = new Map<string, { id: string; profit: bigint; state: string }>();
  for (const g of at.goods) {
    for (const x of g.result.orders) {
      const mine = partOf(b, c.id, g.purchaseId, x.profit);
      orders.set(x.id, { id: x.id, state: x.state, profit: (orders.get(x.id)?.profit ?? ZERO) + mine });
    }
  }
  const snapshot: SettlementSnapshot = {
    payable: fromPaisa(s.payable), capital: fromPaisa(at.left), undrawn: fromPaisa(at.undrawn),
    periods: [{
      batch: true, from: c.startDay!, to: day, capital: fromPaisa(at.capital), totalCapital: fromPaisa(at.capital),
      rateBps: at.rate.bps, rateOf: at.rate.of, profit: fromPaisa(at.profit),
      lines: at.lines.filter((l) => l.amount !== ZERO).map((l) => ({ key: l.key, amount: fromPaisa(l.amount) })),
      orders: [...orders.values()].map((x) => ({ ...x, profit: fromPaisa(x.profit) })),
      runningOrders: at.running.size,
      goods: at.goods.map((g) => {
        const p = b.purchases.find((x) => x.id === g.purchaseId)!;
        const { sold, onWay, lost, given, left } = g.result;
        return {
          purchaseId: p.id, name: b.names.get(p.id) ?? "", day: dhakaDayKey(p.date), unitCost: Number(p.unitCost.toString()),
          amount: fromPaisa(g.amount), bought: p.quantity, sold, onWay, lost, given, left,
        };
      }),
    }],
  };
  return {
    poolProfit: at.profit, poolProfitChange: at.profit - (last ? toPaisa(last.poolProfit.toString()) : ZERO),
    entitled: at.total, previousEntitled: previous, ...s, taken: at.taken, value: at.value, snapshot,
  };
}

/** Everything standing in the way of using the figures. Empty means go. */
export async function batchProblems(b: Batches, contractId: string, day = b.today): Promise<{ key: string; message: string; items?: string[] }[]> {
  const out: { key: string; message: string; items?: string[] }[] = [];
  const mine = b.lots.filter((l) => l.contractId === contractId).map((l) => b.purchases.find((p) => p.id === l.purchaseId)!);
  const { short } = goodsAt(b, day);
  const missing = mine.filter((p) => short.has(p.productVariantId));
  if (missing.length) {
    out.push({
      key: "short", message: "এই পণ্যগুলো যত কেনা হয়েছে তার চেয়ে বেশি বের হয়েছে। আগে স্টক মিলিয়ে নিন:",
      items: [...new Set(missing.map((p) => b.names.get(p.id) ?? ""))],
    });
  }
  const { running } = batchAt(b, contractId, day);
  const undated = b.orders.filter((o) => running.has(o.id) && judgeOrder(o, day, b.badDebtDays).state === "NEEDS_DATE");
  if (undated.length) out.push({ key: "needsDate", message: `${undated.length}টি অর্ডার কবে ডেলিভারি হয়েছে জানা নেই, তারিখ দিন।` });
  const links = b.costs.filter((c) => c.contractId === contractId && c.entityId);
  if (links.length) {
    const sources = await costSources(b.workspaceId, null);
    const bad = links.filter((l) => (sources.find((s) => s.entity === l.entity && s.id === l.entityId)?.left ?? -1) < 0);
    if (bad.length) {
      out.push({ key: "costs", message: "চালানে ধরা এই খরচগুলোর আসল এন্ট্রি মুছে গেছে বা কমে গেছে। খরচটা সরিয়ে আবার যোগ করুন:", items: bad.map((l) => `${l.day} · ${l.note} · ${Number(l.amount).toFixed(2)}`) });
    }
  }
  return out;
}

export const COST_ENTITIES = ["BOOST", "INTERNAL_PURCHASE", "TREASURY"] as const;
export type CostSource = { entity: (typeof COST_ENTITIES)[number]; id: string; day: string; label: string; amount: number; /** Not yet charged to any batch. */ left: number };

/** Spending already written down, and how much of each line no batch carries yet. */
export async function costSources(workspaceId: string, since: string | null): Promise<CostSource[]> {
  const from = since ? { date: { gte: new Date(new Date(`${since}T00:00:00.000Z`).getTime() - 86_400_000) } } : {};
  const [boosts, internal, treasury, links] = await Promise.all([
    prisma.boostDailySpend.findMany({ where: { workspaceId, ...from }, include: { adSet: { select: { name: true, campaign: { select: { name: true } } } } }, orderBy: { date: "desc" } }),
    prisma.internalPurchase.findMany({ where: { workspaceId, ...from }, orderBy: { date: "desc" } }),
    prisma.treasuryEntry.findMany({
      where: {
        workspaceId, ...from, type: "OUT", partnerTxnId: null, orderId: null, purchaseId: null, internalPurchaseId: null, distributionId: null,
        boostSpendId: null, courierPayoutId: null, investorTxnId: null, shareEventId: null, debtTxnId: null,
      },
      orderBy: { date: "desc" },
    }),
    prisma.investmentCostLink.findMany({ where: { workspaceId, entityId: { not: null } } }),
  ]);
  const rows = [
    ...boosts.map((x) => ({ entity: "BOOST" as const, id: x.id, date: x.date, label: `${x.adSet.campaign.name} · ${x.adSet.name}`, amount: Number(x.amount) })),
    ...internal.map((x) => ({ entity: "INTERNAL_PURCHASE" as const, id: x.id, date: x.date, label: x.itemName, amount: round2(Number(x.cost) * x.quantity) })),
    ...treasury.map((x) => ({ entity: "TREASURY" as const, id: x.id, date: x.date, label: x.source, amount: Number(x.amount) })),
  ];
  return rows
    .map(({ date, ...r }) => ({
      ...r, day: dhakaDayKey(date),
      left: round2(r.amount - links.filter((l) => l.entity === r.entity && l.entityId === r.id).reduce((s, l) => s + Number(l.amount), 0)),
    }))
    .filter((r) => !since || r.day >= since);
}

/** Capital still to be spent on goods. */
export const freeToBuy = (b: Batches, contractId: string) =>
  capitalIn(b.contracts.find((c) => c.id === contractId)!) - spentOnGoods(b, contractId);

/** A purchase nobody has taken a piece from yet, in no closed cycle: a typing mistake can still be undone. */
export async function untouched(b: Batches, purchaseId: string): Promise<boolean> {
  const p = b.purchases.find((x) => x.id === purchaseId);
  if (!p || goodsAt(b, b.today).lots.get(purchaseId)?.left !== p.quantity) return false;
  const ids = b.lots.filter((l) => l.purchaseId === purchaseId).map((l) => l.contractId);
  if (b.contracts.some((c) => ids.includes(c.id) && c.status !== "ACTIVE")) return false;
  return (await prisma.investmentSettlement.count({ where: { contractId: { in: ids }, asOfDay: { gte: dhakaDayKey(p.date) } } })) === 0;
}

/** Everything the contract's page shows about its goods. */
export async function batchScreen(b: Batches, contractId: string) {
  const v = batchAt(b, contractId);
  const c = v.contract;
  const [problems, sources, settled, others] = await Promise.all([
    batchProblems(b, contractId), costSources(b.workspaceId, c.startDay),
    prisma.investmentSettlement.aggregate({ where: { contractId }, _max: { asOfDay: true } }),
    prisma.investmentContract.findMany({
      where: { workspaceId: b.workspaceId, kind: "BATCH_MUDARABA", status: "ACTIVE", id: { not: contractId } }, select: { id: true, number: true, investor: { select: { name: true } } },
    }),
  ]);
  const open = (day: string) => !settled._max.asOfDay || day > settled._max.asOfDay;
  return {
    capital: fromPaisa(v.capital), free: fromPaisa(freeToBuy(b, contractId)), profit: fromPaisa(v.profit),
    lines: v.lines.filter((l) => l.amount !== ZERO).map((l) => ({ key: l.key, amount: fromPaisa(l.amount) })),
    running: v.running.size, problems: problems.map((p) => p.message + (p.items ? ` ${p.items.slice(0, 5).join("; ")}` : "")),
    goods: await Promise.all(v.goods.map(async (g) => {
      const p = b.purchases.find((x) => x.id === g.purchaseId)!;
      const { sold, onWay, lost, given, left } = g.result;
      return {
        purchaseId: p.id, name: b.names.get(p.id) ?? "", day: dhakaDayKey(p.date), unitCost: Number(p.unitCost.toString()), amount: fromPaisa(g.amount),
        shared: b.lots.filter((l) => l.purchaseId === p.id).length > 1, bought: p.quantity, sold, onWay, lost, given, left, removable: await untouched(b, p.id),
      };
    })),
    costs: b.costs.filter((x) => x.contractId === contractId).map((x) => ({ id: x.id, kind: x.kind, day: x.day, amount: Number(x.amount), note: x.note, removable: c.status === "ACTIVE" && open(x.day) })),
    sources: sources.filter((s) => s.left > 0),
    others: others.map((o) => ({ id: o.id, label: `${o.number} · ${o.investor.name}`, free: fromPaisa(freeToBuy(b, o.id)) })).filter((o) => o.free > 0),
  };
}
export type BatchScreen = Awaited<ReturnType<typeof batchScreen>>;
