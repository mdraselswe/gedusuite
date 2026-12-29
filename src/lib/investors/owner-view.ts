import { Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  businessCapitalSummary,
  partnerBalances,
  rollUpBalances,
  totalBusinessProfit,
  treasuryBalance,
  type BusinessCapitalSummary,
  type BusinessProfit,
  type PartnerBalance,
  type PartnerLedgerInput,
} from "@/lib/finance";
import { round2 } from "@/lib/money";
import { ZERO, fromPaisa, maxPaisa, sumPaisa } from "./paisa";
import { exitDue, heldTotal, loadPool, type PoolView } from "./pool-data";
import { heldIn } from "./gate";
import { PoolRefused } from "./pool-change";
import { totalDebt, waivedUpTo } from "./debt-view";
import { batchCash, batchShareAtMost, loadBatches } from "./batch-data";
import { stockBackSinceInvestors } from "./stock-back";

/**
 * What the owners may call theirs once somebody else's money is in the till.
 *
 * finance.ts knows nothing about investors and stays that way. With no investor
 * money every function here hands back its figures untouched.
 */

const INVESTOR = "investor:";
/** An owner with no Partner of their own: their share money is a deposit too. */
const OWNER = "owner:";
/** Batch investors' money buys their own goods and nothing else, so it is no deposit beside the others. */
const POOLED = { contract: { kind: { not: "BATCH_MUDARABA" as const } } };

/** Whether anybody but the partners has ever put money to work here. */
async function anyoneElsesCapital(workspaceId: string): Promise<boolean> {
  const [investor, owner] = await Promise.all([
    prisma.investorTxn.findFirst({ where: { workspaceId, type: "CAPITAL_IN", ...POOLED }, select: { id: true } }),
    prisma.treasuryEntry.findFirst({ where: { workspaceId, shareEventId: { not: null }, partnerTxnId: null }, select: { id: true } }),
  ]);
  return !!investor || !!owner;
}

/**
 * Partner balances with the investors as depositors beside them, so what the
 * treasury spends comes out of everybody's deposit and not the partners' alone.
 */
export async function balancesWithInvestors(
  workspaceId: string,
  /** Walk the ledger even with no investors: for the test that compares the two. */
  always = false,
): Promise<{ partners: Map<string, PartnerBalance>; investors: PartnerBalance[]; owners: PartnerBalance[] }> {
  if (!always && !(await anyoneElsesCapital(workspaceId))) {
    return { partners: await partnerBalances(workspaceId), investors: [], owners: [] };
  }
  const all = rollUpBalances(await ledger(workspaceId));
  const investors = [...all.values()].filter((b) => b.partnerId.startsWith(INVESTOR));
  const owners = [...all.values()].filter((b) => b.partnerId.startsWith(OWNER));
  for (const b of [...investors, ...owners]) all.delete(b.partnerId);
  return { partners: all, investors, owners };
}

/** The rows partnerBalances reads, and the investors' capital in the same shape. */
async function ledger(workspaceId: string): Promise<PartnerLedgerInput> {
  const [txns, purchases, internals, boosts, investorTxns, shareMoney] = await Promise.all([
    prisma.partnerTxn.findMany({
      where: { workspaceId },
      select: {
        partnerId: true, type: true, amount: true, purpose: true, date: true, distributionId: true,
        treasuryEntry: { select: { id: true } },
      },
    }),
    prisma.purchase.findMany({
      where: { workspaceId, OR: [{ paidFromTreasury: true }, { paidByPartnerId: { not: null } }] },
      select: { paidByPartnerId: true, paidFromTreasury: true, unitCost: true, quantity: true, date: true },
    }),
    prisma.internalPurchase.findMany({
      where: { workspaceId, OR: [{ paidFromTreasury: true }, { paidByPartnerId: { not: null } }] },
      select: { paidByPartnerId: true, paidFromTreasury: true, cost: true, quantity: true, date: true },
    }),
    prisma.boostDailySpend.findMany({
      where: { workspaceId, OR: [{ paidFromTreasury: true }, { paidByPartnerId: { not: null } }] },
      select: { paidByPartnerId: true, paidFromTreasury: true, amount: true, date: true },
    }),
    prisma.investorTxn.findMany({
      where: { workspaceId, type: { in: ["CAPITAL_IN", "CAPITAL_RETURN", "EXIT_PAID"] }, ...POOLED },
      orderBy: [{ date: "asc" }, { createdAt: "asc" }],
      select: { contractId: true, type: true, amount: true, date: true, via: true },
    }),
    prisma.treasuryEntry.findMany({
      where: { workspaceId, shareEventId: { not: null }, partnerTxnId: null },
      orderBy: { date: "asc" },
      select: { type: true, amount: true, date: true, shareEvent: { select: { fromId: true, toId: true } } },
    }),
  ]);

  const spend = [
    ...purchases.map((p) => ({ ...p, kind: "PRODUCT" as const, amount: Number(p.unitCost) * p.quantity })),
    ...internals.map((p) => ({ ...p, kind: "INTERNAL" as const, amount: Number(p.cost) * p.quantity })),
    ...boosts.map((p) => ({ ...p, kind: "BOOST" as const, amount: Number(p.amount) })),
  ];
  const inside = new Map<string, number>();
  return {
    txns: [
      ...txns.map((r) => {
        const beyond =
          r.type === "WITHDRAWAL" && r.distributionId != null && (r.purpose?.includes("beyond profit") ?? false);
        return {
          partnerId: r.partnerId, type: r.type, amount: Number(r.amount), date: r.date,
          fromDistribution: beyond ? false : r.distributionId != null,
          movedTreasury: beyond ? true : r.treasuryEntry != null,
        };
      }),
      ...investorTxns.map((t) => {
        const was = inside.get(t.contractId) ?? 0;
        // Leaving pays out profit as well; only the capital was ever a deposit.
        const amount = t.type === "CAPITAL_IN" ? Number(t.amount) : Math.min(was, Number(t.amount));
        inside.set(t.contractId, round2(t.type === "CAPITAL_IN" ? was + amount : was - amount));
        return {
          partnerId: INVESTOR + t.contractId,
          type: t.type === "CAPITAL_IN" ? ("DEPOSIT_TO_TREASURY" as const) : ("WITHDRAWAL" as const),
          amount: round2(amount), date: t.date, fromDistribution: false, movedTreasury: true,
        };
      }),
      ...shareMoney.map((t) => {
        const id = OWNER + (t.shareEvent!.toId ?? t.shareEvent!.fromId);
        const was = inside.get(id) ?? 0;
        // Selling back for more than was paid in is a price, not a deposit returned.
        const amount = t.type === "IN" ? Number(t.amount) : Math.min(was, Number(t.amount));
        inside.set(id, round2(t.type === "IN" ? was + amount : was - amount));
        return {
          partnerId: id, type: t.type === "IN" ? ("DEPOSIT_TO_TREASURY" as const) : ("WITHDRAWAL" as const),
          amount: round2(amount), date: t.date, fromDistribution: false, movedTreasury: true,
        };
      }),
    ],
    partnerSpend: spend
      .filter((s) => s.paidByPartnerId && !s.paidFromTreasury)
      .map((s) => ({ partnerId: s.paidByPartnerId!, amount: s.amount, kind: s.kind })),
    treasurySpend: spend.filter((s) => s.paidFromTreasury).map((s) => ({ at: s.date, amount: s.amount })),
  };
}

export type OwnersCapital = BusinessCapitalSummary & {
  /** Investors' capital put in and not taken back. */
  investorInvested: number;
  /** How much of what the treasury has bought was bought with it. */
  investorSpend: number;
  /** Interest-free loans still to be paid back. */
  loans: number;
};

/** businessCapitalSummary, with investors' money told apart from the owners'. */
export async function ownersCapital(workspaceId: string): Promise<OwnersCapital> {
  const [found, { partners, investors, owners }, debt, goods, batch] = await Promise.all([
    businessCapitalSummary(workspaceId),
    balancesWithInvestors(workspaceId),
    totalDebt(workspaceId),
    prisma.investmentLot.aggregate({ where: { workspaceId }, _sum: { amount: true } }),
    prisma.investmentContract.findMany({ where: { workspaceId, kind: "BATCH_MUDARABA", startDay: { not: null } }, select: { txns: true } }),
  ]);
  // A purchase with no source written down counts as the partners' own money.
  // These were bought with an investor's, and the lot says so.
  const batchSpend = Number(goods._sum.amount ?? 0);
  const batchIn = round2(batch.reduce((n, c) => {
    const sum = (...types: string[]) => c.txns.filter((t) => types.includes(t.type)).reduce((x, t) => x + Number(t.amount), 0);
    return n + Math.max(0, sum("CAPITAL_IN") - sum("CAPITAL_RETURN", "EXIT_PAID"));
  }, 0));
  // Instalments already paid come off what suppliers are owed; a loan is owed
  // to nobody that figure knows about.
  const s = {
    ...found, loans: debt.qard, supplierDue: round2(found.supplierDue + debt.beyondSuppliers - debt.qard),
    businessHoldings: round2(found.businessHoldings - debt.beyondSuppliers),
    capitalSpend: round2(found.capitalSpend - batchSpend), totalRemaining: round2(found.totalRemaining + batchSpend),
  };
  if (investors.length + owners.length === 0) return { ...s, investorInvested: batchIn, investorSpend: batchSpend };
  const sum = (rows: Iterable<PartnerBalance>, key: "treasuryCapitalSpend" | "treasuryCapitalRemaining" | "netCapital" | "depositedToTreasury") =>
    round2([...rows].reduce((n, b) => n + b[key], 0));
  const everyOwner = [...partners.values(), ...owners];
  const theirs = sum(everyOwner, "treasuryCapitalSpend");
  const investorSpend = sum(investors, "treasuryCapitalSpend");
  const moved = round2(theirs - s.treasuryCapitalSpend);
  return {
    ...s,
    totalInvested: round2(s.totalInvested + sum(owners, "depositedToTreasury")),
    netInvested: round2(s.netInvested + sum(owners, "netCapital")),
    treasuryCapitalSpend: theirs,
    partnerCashInTreasury: sum(everyOwner, "treasuryCapitalRemaining"),
    capitalSpend: round2(s.capitalSpend + moved),
    totalRemaining: round2(s.totalRemaining + sum(owners, "netCapital") - moved),
    salesFundedSpend: round2(Math.max(0, s.treasuryFundedSpend - theirs - investorSpend)),
    investorInvested: round2(sum(investors, "netCapital") + batchIn),
    investorSpend: round2(investorSpend + batchSpend),
  };
}

/** What everyone who has left the pool was entitled to in the end. */
async function closedPoolsShare(workspaceId: string): Promise<number> {
  const rows = await prisma.investmentContract.findMany({
    where: { workspaceId, pool: { openKey: null }, frozenEntitled: { not: null } },
    select: { frozenEntitled: true },
  });
  return round2(rows.reduce((s, c) => s + Number(c.frozenEntitled), 0));
}

/**
 * Profit that stopped being anybody's to draw when somebody new became an
 * owner: kept in the company as part of its price, or, below zero, a loss the
 * old owners took with them.
 */
async function settledBefore(workspaceId: string): Promise<number> {
  const r = await prisma.shareEvent.aggregate({ where: { workspaceId, status: "CONFIRMED" }, _sum: { settledTotal: true } });
  return Number(r._sum.settledTotal ?? 0);
}

export type OwnersProfit = {
  profit: BusinessProfit;
  /** The investors' part of everything the business has made or lost. */
  investorShare: number;
  /** Debt lenders let go of: the business's gain, though no sale made it. */
  waived: number;
  /** Goods booked as lost and found again since investors came in: that loss never was. */
  found: number;
  /** What is left of the owners' part. The same as before with no investors. */
  distributable: number;
  /** The hard stop while a pool is open: the owners' undrawn profit. Null without one. */
  limit: number | null;
};

/** Profit still the owners' to hand out (৩.৪). */
export async function ownersDistributable(workspaceId: string, given?: PoolView | null): Promise<OwnersProfit> {
  const [profit, view, pools, settled, waived, batches, found] = await Promise.all([
    totalBusinessProfit(workspaceId),
    given === undefined ? loadPool(workspaceId) : given,
    closedPoolsShare(workspaceId),
    settledBefore(workspaceId),
    waivedUpTo(workspaceId),
    loadBatches(workspaceId),
    stockBackSinceInvestors(workspaceId),
  ]);
  const closed = round2(pools + fromPaisa(batchShareAtMost(batches)));
  if (!view) {
    return {
      profit, investorShare: closed, waived, found, limit: null,
      distributable: closed || settled || waived || found ? round2(profit.distributableProfit + waived + found - closed - settled) : profit.distributableProfit,
    };
  }
  // Whichever is more: what has been earned on finished orders, or what it will
  // be if the running ones finish. The owners don't get to spend the difference.
  const shares = [...view.standing.contracts].map(([id, c]) => maxPaisa(c.total, view.accrued.get(id) ?? ZERO));
  const investorShare = round2(fromPaisa(sumPaisa(shares)) + closed);
  const limit = fromPaisa(view.standing.owners.undrawn);
  return {
    profit, investorShare, waived, found, limit,
    distributable: Math.min(round2(profit.distributableProfit + waived + found - investorShare - settled), limit),
  };
}

export type Earmark = {
  undrawn: number; exitDue: number; held: number;
  /** Batch investors' own cash: money not yet spent on goods, and what sales have brought back. */
  batch: number;
  total: number;
};

/** How much of the till is already an investor's: owed, or only being held. */
export async function investorEarmark(workspaceId: string, given?: PoolView | null): Promise<Earmark> {
  const view = given === undefined ? await loadPool(workspaceId) : given;
  const undrawn = view ? fromPaisa(sumPaisa([...view.standing.contracts.values()].map((c) => c.undrawn))) : 0;
  let due = view ? exitDue(view.books) : 0;
  let held = view ? heldTotal(view.books) : 0;
  if (!view) {
    const [exits, inTrust] = await Promise.all([
      prisma.investorExit.findMany({
        where: { workspaceId, value: { not: null }, partialAmount: null, status: { not: "CANCELLED" } },
        select: { value: true, finalAdjustment: true, route: true, txns: { where: { type: "EXIT_PAID" }, select: { amount: true } } },
      }),
      prisma.$transaction((tx) => heldIn(tx, workspaceId)),
    ]);
    due = exits
      .filter((e) => e.route !== "SELL_DOWN")
      .reduce((s, e) => s + Number(e.value) + Number(e.finalAdjustment ?? 0) - e.txns.reduce((n, t) => n + Number(t.amount), 0), 0);
    held = inTrust;
  }
  due = round2(due);
  const batch = fromPaisa(batchCash(view ? view.books.batches : await loadBatches(workspaceId)));
  return { undrawn, exitDue: due, held, batch, total: round2(undrawn + due + held + batch) };
}

/**
 * Everything a decision about the pool was worked out from. Read again inside
 * the transaction: if it moved in between, the decision was about old figures.
 */
export async function poolStamp(tx: Prisma.TransactionClient, workspaceId: string): Promise<string> {
  const { investorsEnabled } = await tx.workspace.findUniqueOrThrow({ where: { id: workspaceId }, select: { investorsEnabled: true } });
  // The shop's own books: an order put right in between changes a profit too.
  const books = investorsEnabled ? await booksPrint(tx, workspaceId) : "";
  const [pool, period, txns, settlements, given, events, exits, shares, debts, lots, costs] = await Promise.all([
    tx.investmentPool.findUnique({ where: { openKey: workspaceId }, select: { id: true } }),
    tx.poolPeriod.aggregate({ where: { workspaceId, pool: { openKey: workspaceId } }, _max: { seq: true } }),
    tx.investorTxn.aggregate({ where: { workspaceId }, _count: true, _sum: { amount: true } }),
    tx.investmentSettlement.count({ where: { workspaceId } }),
    tx.profitDistribution.aggregate({ where: { workspaceId }, _count: true, _sum: { totalAmount: true } }),
    tx.ownerCapitalEvent.count({ where: { workspaceId } }),
    tx.investorExit.count({ where: { workspaceId, value: { not: null } } }),
    tx.shareEvent.count({ where: { workspaceId, status: "CONFIRMED" } }),
    tx.debt.findMany({ where: { workspaceId, status: { in: ["OPEN", "CLOSED"] } }, select: { id: true, _count: { select: { txns: true } } }, orderBy: { id: "asc" } }),
    tx.investmentLot.aggregate({ where: { workspaceId }, _count: true, _sum: { amount: true } }),
    tx.investmentCostLink.aggregate({ where: { workspaceId }, _count: true, _sum: { amount: true } }),
  ]);
  return [
    pool?.id, period._max.seq, txns._count, txns._sum.amount, settlements, given._count, given._sum.totalAmount, events, exits, shares,
    debts.map((d) => `${d.id}:${d._count.txns}`).join(","), lots._count, lots._sum.amount, costs._count, costs._sum.amount, books,
  ].join("|");
}

/**
 * One short word for every row a profit or a valuation is read from. Most of
 * these tables keep no "changed at", so it is made from the rows themselves.
 */
async function booksPrint(tx: Prisma.TransactionClient, workspaceId: string): Promise<string> {
  const own = [
    "Order", "Purchase", "InternalPurchase", "BoostDailySpend", "StockAdjustment", "PartnerTxn", "TreasuryEntry", "OutsideParcel",
    "PoolEntryTag", "BadDebtDate", "InvestorExit", "InvestmentContract", "ContractTerms",
    // What an investor has agreed or objected to decides what may be paid.
    "SettlementAck",
  ];
  const [ofOrder, ofProduct] = [["OrderItem", "OrderGift"], ["ProductVariant"]];
  const parts = [
    ...own.map((t) => Prisma.sql`SELECT md5(x::text) AS h FROM ${Prisma.raw(`"${t}"`)} x WHERE x."workspaceId" = ${workspaceId}`),
    ...ofOrder.map((t) => Prisma.sql`SELECT md5(x::text) AS h FROM ${Prisma.raw(`"${t}"`)} x JOIN "Order" o ON o.id = x."orderId" WHERE o."workspaceId" = ${workspaceId}`),
    Prisma.sql`SELECT md5(x::text) AS h FROM "Return" x JOIN "OrderItem" i ON i.id = x."orderItemId" JOIN "Order" o ON o.id = i."orderId" WHERE o."workspaceId" = ${workspaceId}`,
    ...ofProduct.map((t) => Prisma.sql`SELECT md5(x::text) AS h FROM ${Prisma.raw(`"${t}"`)} x JOIN "Product" p ON p.id = x."productId" WHERE p."workspaceId" = ${workspaceId}`),
  ];
  const [row] = await tx.$queryRaw<{ h: string | null }[]>(
    Prisma.sql`SELECT md5(string_agg(a.h, '' ORDER BY a.h COLLATE "C")) AS h FROM (${Prisma.join(parts, " UNION ALL ")}) a`,
  );
  return row.h ?? "";
}

/** Refuse a payout to the owners that would be made with investors' money. */
export async function assertOwnersMay(workspaceId: string, amount: number): Promise<{ owners: OwnersProfit; earmark: Earmark }> {
  const view = await loadPool(workspaceId);
  const [owners, earmark, treasury] = await Promise.all([
    ownersDistributable(workspaceId, view),
    investorEarmark(workspaceId, view),
    treasuryBalance(workspaceId),
  ]);
  if (owners.limit !== null && amount > owners.limit) {
    throw new PoolRefused(
      `মালিকদের না-তোলা লাভ আছে ${owners.limit.toFixed(2)}। এর বেশি তুললে সেটা মূলধন তোলা, আর সেটা পুলের পাতা থেকে করতে হবে।`,
    );
  }
  if (earmark.total > 0 && round2(treasury - amount) < earmark.total) {
    throw new PoolRefused(
      `ট্রেজারির ${earmark.total.toFixed(2)} টাকা investor-দের পাওনা বা আমানত। ${amount.toFixed(2)} তুললে থাকবে ${round2(treasury - amount).toFixed(2)}, তাতে হাত পড়বে।`,
    );
  }
  return { owners, earmark };
}
