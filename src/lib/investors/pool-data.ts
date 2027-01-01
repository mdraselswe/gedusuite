import type { InvestmentContract, InvestmentPool, PoolPeriod, PoolPeriodShare, Prisma } from "@prisma/client";
import { prisma } from "@/lib/prisma";
import {
  operatingExpenses,
  paidNotDeposited,
  supplierDueTotal,
  treasuryBalance,
} from "@/lib/finance";
import { inventoryValue, variantStockMap, variantCostMap } from "@/lib/inventory";
import {
  amountOutstanding,
  bankedSoFar,
  deliveryCostCharged,
} from "@/lib/order-cash";
import { computeOrderTotals, orderNetProfit } from "@/lib/orders";
import { recognizedInPeriod } from "@/lib/amortize";
import { outsideShare } from "@/lib/outside-parcels";
import { dhakaDayEnd, dhakaDayKey, dhakaDayStart, dhakaToday } from "@/lib/dhaka-time";
import { variantFullName } from "@/lib/variants";
import { round2 } from "@/lib/money";
import { DEFAULT_POOL, addDays, daysBetween } from "./contract-rules";
import { ZERO, fromPaisa, maxPaisa, sumPaisa, toPaisa } from "./paisa";
import { poolEntitlements, standing, type ContractMoney, type Era, type EraPart } from "./entitlement";
import { judgeOrder, poolProfit, salaryFor, type PoolOrder, type PoolProfit, type TagKind, type TaggedLine } from "./pool-profit";
import { poolStanding, valuationLines, type OwnersMoney, type PoolStanding, type ValuationInput } from "./pool-valuation";
import { poolReconcile, type Reconciliation } from "./pool-reconcile";
import { batchShare, loadBatches } from "./batch-data";
import { withDeliveredDays } from "./delivered-day";
import { loadTaggedGoods, piecesUsed } from "./tagged-goods";
import { loadStockFixes, stockBackLater } from "./stock-back";

/**
 * Reading the shop's own books into the investor engine.
 *
 * Nothing here decides anything about money: every figure comes from the
 * function the rest of the app already uses, and the rules are in the pure
 * files beside this one.
 */

export type PoolSettings = typeof DEFAULT_POOL;

export function poolSettingsOf(raw: unknown): PoolSettings {
  const o = (raw ?? {}) as Partial<PoolSettings>;
  return { ...DEFAULT_POOL, ...o };
}

type Tag = {
  entity: string; entityId: string; kind: TagKind; marketPrice: number | null;
  /** The entry this one puts right; `kind` is already that entry's. */
  fixesId?: string | null;
};

/**
 * A correction counts as what it corrects: an expense typed as 5,000 for 500
 * gives 4,500 back to the profit it was taken from. One that names no entry
 * says nothing about whose money it was, so it still has to be explained.
 */
function resolveCorrections(tags: Tag[], amounts: ReadonlyMap<string, number>): Tag[] {
  return tags.flatMap((t) => {
    if (t.kind !== "CORRECTION") return [t];
    const was = tags.find((x) => x.entity === t.entity && x.entityId === t.fixesId && x.kind !== "CORRECTION");
    const [whole, back] = [amounts.get(t.fixesId ?? ""), amounts.get(t.entityId)];
    if (!was || whole === undefined || back === undefined) return [];
    // The overpaid part is the first to come back.
    const over = was.marketPrice === null ? 0 : Math.max(0, round2(whole - was.marketPrice));
    return [{ ...t, kind: was.kind, marketPrice: was.marketPrice === null ? null : round2(back - Math.min(over, back)) }];
  });
}
type HandEntry = {
  id: string;
  day: string;
  type: "IN" | "OUT";
  amount: number;
  source: string;
  /** Written after the pool opened, so it has to say what it was. */
  sincePool: boolean;
};

export type Books = Awaited<ReturnType<typeof readBooks>>;

/** Everything the pool needs from the database, read once. */
export async function readBooks(workspaceId: string, pool: InvestmentPool | null, today = dhakaToday()) {
  const since = pool ? { gt: pool.createdAt } : undefined;
  const [
    orderRows, dates, tagRows, hand, treasury, unbanked, stock, supplierDue, lifetime,
    purchases, outside, investorTxns, exits, payouts, waived, batches,
  ] = await Promise.all([
    prisma.order.findMany({
      where: { workspaceId },
      include: {
        items: { include: { returns: true } },
        treasuryEntry: { select: { type: true, amount: true, date: true } },
      },
    }),
    prisma.badDebtDate.findMany({ where: { workspaceId } }),
    prisma.poolEntryTag.findMany({ where: { workspaceId } }),
    prisma.treasuryEntry.findMany({
      where: {
        workspaceId, partnerTxnId: null, orderId: null, purchaseId: null, internalPurchaseId: null,
        distributionId: null, boostSpendId: null, courierPayoutId: null, investorTxnId: null, shareEventId: null, debtTxnId: null,
      },
      select: { id: true, type: true, amount: true, source: true, date: true, createdAt: true },
    }),
    treasuryBalance(workspaceId),
    paidNotDeposited(workspaceId),
    inventoryValue(workspaceId),
    supplierDueTotal(workspaceId),
    operatingExpenses(workspaceId, null),
    prisma.purchase.findMany({
      where: { workspaceId },
      select: { id: true, unitCost: true, quantity: true, date: true, createdAt: true, paidFromTreasury: true, paidByPartnerId: true, onCredit: true },
    }),
    prisma.outsideParcel.findMany({
      where: { workspaceId, inTreasury: true },
      select: { codAmount: true, deliveryCharge: true },
    }),
    prisma.investorTxn.findMany({ where: { workspaceId } }),
    prisma.investorExit.findMany({ where: { workspaceId } }),
    prisma.treasuryEntry.findMany({
      where: { workspaceId, courierPayoutId: { not: null } },
      select: { type: true, amount: true },
    }),
    prisma.debtTxn.findMany({ where: { workspaceId, type: "WAIVED" }, select: { day: true, amount: true } }),
    loadBatches(workspaceId, today),
  ]);

  // Partner-funded spending and hand-written expenses since the pool opened are
  // the business's debt to that partner, not capital (৩.১০).
  const [internals, boosts, partnerTxns, distributions, events] = await Promise.all([
    prisma.internalPurchase.findMany({
      where: { workspaceId },
      select: { id: true, itemName: true, category: true, cost: true, quantity: true, date: true, createdAt: true, spreadMonths: true, paidFromTreasury: true, paidByPartnerId: true, onCredit: true },
    }),
    prisma.boostDailySpend.findMany({
      where: { workspaceId },
      select: { id: true, amount: true, date: true, createdAt: true, paidFromTreasury: true, paidByPartnerId: true },
    }),
    since
      ? prisma.partnerTxn.findMany({
          where: { workspaceId, createdAt: since, type: { in: ["EXPENSE", "WITHDRAWAL"] } },
          select: { id: true, type: true, partnerId: true, amount: true, distributionId: true, treasuryEntry: { select: { id: true } } },
        })
      : Promise.resolve([]),
    since
      ? prisma.profitDistribution.findMany({ where: { workspaceId, createdAt: since }, select: { totalAmount: true } })
      : Promise.resolve([]),
    pool ? prisma.ownerCapitalEvent.findMany({ where: { workspaceId, poolId: pool.id } }) : Promise.resolve([]),
  ]);

  const tagged = (entity: string) => tagRows.filter((t) => t.entity === entity).map((t) => t.entityId);
  const [partnerCosts, stockLosses, unitCosts, fixes] = await Promise.all([
    prisma.partnerTxn.findMany({
      where: { workspaceId, id: { in: tagged("PARTNER_TXN") }, type: "EXPENSE" },
      select: { id: true, amount: true, date: true },
    }),
    prisma.stockAdjustment.findMany({
      where: { workspaceId, id: { in: tagged("STOCK_ADJUSTMENT") }, type: { in: ["DAMAGED", "LOST", "GIFT"] } },
      select: { id: true, delta: true, date: true, productVariantId: true },
    }),
    variantCostMap(workspaceId),
    loadStockFixes(workspaceId),
  ]);

  const orders = await withDeliveredDays(workspaceId, orderRows, new Map(dates.map((d) => [d.orderId, d.day])));
  const afterPool = (r: { createdAt: Date }) => !!pool && r.createdAt > pool.createdAt;
  const tags = resolveCorrections(
    tagRows.map((t) => ({
      entity: t.entity, entityId: t.entityId, kind: t.kind as TagKind, fixesId: t.fixesId,
      marketPrice: t.marketPrice === null ? null : Number(t.marketPrice),
    })),
    new Map(hand.filter(afterPool).map((e) => [e.id, Number(e.amount)])),
  );
  const taggedGoods = await loadTaggedGoods(workspaceId, tagged("PURCHASE"), new Map(dates.map((d) => [d.orderId, d.day])));

  const partnerDue = new Map<string, number>();
  const owe = (id: string | null, amount: number) => {
    if (id) partnerDue.set(id, round2((partnerDue.get(id) ?? 0) + amount));
  };
  const cost = (p: { unitCost?: Prisma.Decimal; cost?: Prisma.Decimal; quantity: number }) =>
    round2(Number(p.unitCost ?? p.cost) * p.quantity);
  for (const p of purchases) if (afterPool(p) && !p.paidFromTreasury) owe(p.paidByPartnerId, cost(p));
  for (const p of internals) if (afterPool(p) && !p.paidFromTreasury) owe(p.paidByPartnerId, cost(p));
  for (const b of boosts) if (afterPool(b) && !b.paidFromTreasury) owe(b.paidByPartnerId, Number(b.amount));
  const eventTxns = new Set(events.map((e) => e.partnerTxnId).filter(Boolean));
  for (const t of partnerTxns) {
    if (t.type === "EXPENSE") owe(t.partnerId, Number(t.amount));
    else if (!t.distributionId && t.treasuryEntry && !eventTxns.has(t.id)) owe(t.partnerId, -Number(t.amount));
  }
  for (const e of events) if (e.kind === "DUE_TO_CAPITAL") owe(e.partnerId, -Number(e.amount));

  // Bought with a batch investor's money, and that is written on the lot.
  const batchGoods = new Set(batches?.lots.map((l) => l.purchaseId));
  const nobodyPaid = [
    ...purchases.filter((p) => afterPool(p) && !batchGoods.has(p.id) && !p.paidFromTreasury && !p.paidByPartnerId && !p.onCredit).map(cost),
    ...internals.filter((p) => afterPool(p) && !p.paidFromTreasury && !p.paidByPartnerId && !p.onCredit).map(cost),
    ...boosts.filter((b) => afterPool(b) && !b.paidFromTreasury && !b.paidByPartnerId).map((b) => Number(b.amount)),
  ];

  const signed = (r: { type: string; amount: Prisma.Decimal }) => (r.type === "IN" ? 1 : -1) * Number(r.amount);
  return {
    workspaceId, pool, today, orders, tags, taggedGoods, partnerCosts,
    stockLosses: stockLosses.map((a) => ({
      id: a.id, date: a.date, amount: round2(Math.abs(Math.min(0, a.delta)) * (unitCosts.get(a.productVariantId) ?? 0)),
    })), purchases, internals, boosts, investorTxns, exits, events,
    treasury, unbanked, stock, supplierDue, lifetime, waived, batches,
    hand: hand.map((e): HandEntry => ({
      id: e.id, day: dhakaDayKey(e.date), type: e.type, amount: Number(e.amount), source: e.source, sincePool: afterPool(e),
    })),
    /** Stock put right by hand, at cost. */
    stockFixes: fixes.map((f) => ({ ...f, sincePool: afterPool(f) })),
    outside: round2(outside.reduce((s, o) => s + outsideShare(o), 0)),
    courierDifference: round2(payouts.reduce((s, r) => s + signed(r), 0)),
    distributed: round2(distributions.reduce((s, d) => s + Number(d.totalAmount), 0)),
    partnerDue,
    nobodyPaid: { count: nobodyPaid.length, amount: round2(nobodyPaid.reduce((s, x) => s + x, 0)) },
  };
}

// ── What the business holds ─────────────────────────────────────────

/** Money an order has brought in, will bring in, or is owed, as the shop counts it. */
function orderMoney(o: PoolOrder, unbanked: Map<string, number>, lost: boolean): number {
  const totals = computeOrderTotals(o);
  let due = 0;
  if (!lost && o.status !== "CANCELLED" && o.paymentStatus !== "PAID") {
    due = amountOutstanding(o, totals);
    if (due > 0 && o.paymentMethod === "COURIER_COLLECTION") {
      due -= deliveryCostCharged(o, totals) + totals.codFeeCost;
    }
  }
  return round2(bankedSoFar(o.treasuryEntry) + (unbanked.get(o.id) ?? 0) + due);
}

export type HoldingsExtra = { debts?: number; batchInvestors?: number };

/** The valuation's lines before anybody's undrawn profit comes off (৩.১০). */
export function grossValuation(b: Books, extra: HoldingsExtra = {}): ValuationInput {
  const days = b.pool?.badDebtDays ?? DEFAULT_POOL.badDebtDays;
  let customerDue = 0;
  for (const o of b.orders) {
    if (o.status === "CANCELLED" || o.paymentStatus === "PAID") continue;
    if (judgeOrder(o, b.today, days).state === "BAD_DEBT") continue;
    const totals = computeOrderTotals(o);
    const due = amountOutstanding(o, totals);
    if (due <= 0) continue;
    customerDue += due - (o.paymentMethod === "COURIER_COLLECTION" ? deliveryCostCharged(o, totals) + totals.codFeeCost : 0);
  }
  const courier = b.unbanked.filter((r) => r.isCourierCollection || r.amount < 0);
  const withPeople = b.unbanked.filter((r) => !(r.isCourierCollection || r.amount < 0));
  return {
    treasury: b.treasury,
    withCourier: round2(courier.reduce((s, r) => s + r.amount, 0)),
    cashNotDeposited: round2(withPeople.reduce((s, r) => s + r.amount, 0)),
    customerDue: round2(customerDue),
    stock: b.stock.value,
    stockComingBack: b.stock.inTransitValue,
    prepaid: b.lifetime.prepaidExpenses,
    supplierDue: b.supplierDue,
    partnerDue: round2([...b.partnerDue.values()].reduce((s, x) => s + x, 0)),
    ownerSalaryDue: ownerSalaryDue(b),
    outsideParcels: b.outside,
    debts: extra.debts ?? 0,
    batchInvestors: extra.batchInvestors ?? 0,
    exitDue: exitDue(b),
    held: heldTotal(b),
  };
}

const txnSum = (b: Books, pick: (t: Books["investorTxns"][number]) => boolean) =>
  round2(b.investorTxns.filter(pick).reduce((s, t) => s + Number(t.amount), 0));

/** Investor money in the till that isn't working yet, by contract or in all. */
export function heldTotal(b: Books, contractId?: string): number {
  const mine = (t: Books["investorTxns"][number]) => !contractId || t.contractId === contractId;
  return round2(
    txnSum(b, (t) => mine(t) && t.type === "HELD_IN") -
      txnSum(b, (t) => mine(t) && t.type === "HELD_RETURNED") -
      txnSum(b, (t) => mine(t) && t.type === "CAPITAL_IN" && t.via === "HELD"),
  );
}

/** Settled and still owed to investors who have left the pool. */
export function exitDue(b: Books, contractId?: string): number {
  return round2(
    b.exits
      .filter((e) => e.value !== null && e.partialAmount === null && e.route !== "SELL_DOWN" && e.status !== "CANCELLED")
      .filter((e) => !contractId || e.contractId === contractId)
      .reduce(
        (s, e) =>
          s + Number(e.value) + Number(e.finalAdjustment ?? 0) -
          txnSum(b, (t) => t.exitId === e.id && t.type === "EXIT_PAID"),
        0,
      ),
  );
}

function ownerSalaryDue(b: Books): number {
  if (!b.pool) return 0;
  const days = daysBetween(b.pool.startDay, b.today);
  const paid = b.hand
    .filter((h) => h.sincePool && b.tags.some((t) => t.entity === "TREASURY" && t.entityId === h.id && t.kind === "OWNER_SALARY"))
    .reduce((s, h) => s + (h.type === "OUT" ? h.amount : -h.amount), 0);
  return round2(fromPaisa(salaryFor(Number(b.pool.ownerSalaryMonthly), days)) - paid);
}

/** Goods whose cost has already been charged to an order's profit. */
function chargedGoods(o: PoolOrder): number {
  if (o.status === "PENDING") return 0;
  return o.status === "CANCELLED" ? Number(o.giftCost) : computeOrderTotals(o).cogs + Number(o.giftCost);
}

/**
 * Running totals that let the shelf be checked against the ledger later.
 * Lifetime figures, compared with what they were at the start: correcting an
 * old purchase then moves both sides together.
 */
export function flows(b: Books) {
  const days = b.pool?.badDebtDays ?? DEFAULT_POOL.badDebtDays;
  const unbanked = new Map(b.unbanked.map((r) => [r.orderId, r.amount]));
  let drift = 0;
  let pending = 0;
  let charged = 0;
  for (const o of b.orders) {
    const verdict = judgeOrder(o, b.today, days);
    const lost = verdict.state === "BAD_DEBT";
    const money = orderMoney(o, unbanked, lost);
    if (o.status === "PENDING") {
      pending += money;
      continue;
    }
    const goods = chargedGoods(o);
    charged += goods;
    drift += money - ((lost ? fromPaisa(verdict.profit) : orderNetProfit(o)) + goods);
  }
  return {
    purchases: round2(b.purchases.reduce((s, p) => s + Number(p.unitCost) * p.quantity, 0)),
    charged: round2(charged),
    stockLoss: b.lifetime.stockLoss,
    stock: round2(b.stock.value + b.stock.inTransitValue),
    drift: round2(drift),
    pending: round2(pending),
    courierDifference: round2(b.courierDifference - b.outside),
  };
}
export type Flows = ReturnType<typeof flows>;

// ── The pool ────────────────────────────────────────────────────────

export type LoadedPeriod = PoolPeriod & { shares: PoolPeriodShare[] };
export type LoadedPool = InvestmentPool & { periods: LoadedPeriod[]; contracts: InvestmentContract[] };

export async function openPool(workspaceId: string): Promise<LoadedPool | null> {
  return prisma.investmentPool.findUnique({
    where: { openKey: workspaceId },
    include: { periods: { orderBy: { seq: "asc" }, include: { shares: { orderBy: { id: "asc" } } } }, contracts: true },
  });
}

const PROFIT_OUT = ["PROFIT_PAID", "PROFIT_ADVANCE"];
const dec = (v: Prisma.Decimal | number) => toPaisa(v.toString());

function taggedLines(b: Books, from: string | null, to: string, asOf: string): TaggedLine[] {
  const inside = (day: string) => (!from || day >= from) && day <= to;
  const out: TaggedLine[] = [];
  for (const t of b.tags) {
    const push = (amount: number, direction: "IN" | "OUT" = "OUT", marketPrice = t.marketPrice) =>
      out.push({ kind: t.kind, amount: round2(amount), direction, marketPrice });
    if (t.entity === "TREASURY") {
      const e = b.hand.find((h) => h.id === t.entityId);
      if (!e || !e.sincePool || !inside(e.day)) continue;
      if (t.kind === "OWNER_COST" || t.kind === "RELATED_PARTY") {
        // Not in the shop's own expenses, so there is nothing to give back:
        // the cost first, then the owners' part of it.
        out.push({ kind: "EXPENSE", amount: e.amount, direction: e.type });
      }
      push(e.amount, e.type);
    } else if (t.entity === "INTERNAL_PURCHASE") {
      const p = b.internals.find((x) => x.id === t.entityId);
      if (!p) continue;
      const whole = Number(p.cost) * p.quantity;
      const used = recognizedInPeriod(
        { date: p.date, amount: whole, spreadMonths: p.spreadMonths },
        { from: from ? dhakaDayStart(from) : new Date(0), to: dhakaDayEnd(to) },
      );
      if (used > 0 && whole > 0) push(used, "OUT", t.marketPrice === null ? null : round2((t.marketPrice * used) / whole));
    } else if (t.entity === "PURCHASE") {
      const p = b.purchases.find((x) => x.id === t.entityId);
      if (!p || !b.taggedGoods) continue;
      const days = b.pool?.badDebtDays ?? DEFAULT_POOL.badDebtDays;
      const upTo = (day: string) => piecesUsed(b.taggedGoods!, p.id, day, asOf, days);
      const used = upTo(to) - (from ? upTo(addDays(from, -1)) : 0);
      if (used > 0) push(Number(p.unitCost) * used, "OUT", t.marketPrice === null ? null : round2((t.marketPrice * used) / p.quantity));
    } else if (t.entity === "BOOST") {
      const s = b.boosts.find((x) => x.id === t.entityId);
      if (s && inside(dhakaDayKey(s.date))) push(Number(s.amount));
    } else {
      const list = t.entity === "PARTNER_TXN" ? b.partnerCosts : b.stockLosses;
      const x = list.find((r) => r.id === t.entityId);
      if (x && inside(dhakaDayKey(x.date))) {
        push(Number(x.amount));
        // Found again: whoever bore it alone is the one who gets it back.
        const back = t.entity === "STOCK_ADJUSTMENT" ? stockBackLater(b.stockFixes, asOf, (f) => f.lost?.id === x.id) : 0;
        if (back) push(Math.abs(back), back > 0 ? "IN" : "OUT");
      }
    }
  }
  return out;
}

async function profitBetween(b: Books, from: string | null, to: string, asOf: string, salary: number) {
  const theirs = (negligence: boolean) =>
    batchShare(b.batches, to, asOf, { negligence }) - (from ? batchShare(b.batches, addDays(from, -1), asOf, { negligence }) : ZERO);
  const batchInvestors = theirs(true);
  const range = { from: from ? dhakaDayStart(from) : new Date(0), to: dhakaDayEnd(to) };
  return poolProfit({
    from: from ?? to,
    to,
    asOf,
    badDebtDays: b.pool?.badDebtDays ?? DEFAULT_POOL.badDebtDays,
    ownerSalaryMonthly: salary,
    orders: b.orders.filter((o) => {
      const day = dhakaDayKey(o.date);
      return (!from || day >= from) && day <= to;
    }),
    expenses: await operatingExpenses(b.workspaceId, range),
    tagged: taggedLines(b, from, to, asOf),
    // On the day the loss was booked, like a returned order: it corrects that stretch and no other.
    stockBack: stockBackLater(b.stockFixes, asOf, (f) => !!f.lost && (!from || f.lost.day >= from) && f.lost.day <= to),
    batchInvestors,
    batchNegligence: b.batches?.costs.some((c) => c.kind === "NEGLIGENCE") ? batchInvestors - theirs(false) : ZERO,
    waived: round2(b.waived.filter((w) => (!from || w.day >= from) && w.day <= to).reduce((s, w) => s + Number(w.amount), 0)),
  });
}

/** Everything up to and including a day, finished or not: the old owners' own. */
export async function profitUpTo(b: Books, day: string) {
  return profitBetween(b, null, day, b.today, 0);
}

export type PoolView = {
  pool: LoadedPool;
  asOf: string;
  books: Books;
  periods: { row: LoadedPeriod; profit: PoolProfit }[];
  eras: Era[];
  money: ContractMoney[];
  owners: OwnersMoney;
  standing: PoolStanding;
  /** The running period's parts. */
  parts: EraPart[];
  /** Investors' claims with every order counted, finished or not. */
  accrued: Map<string, bigint>;
  /** The same without orders nobody has confirmed. */
  expected: Map<string, bigint>;
  before: PoolProfit;
};

const NO_PROFIT: PoolProfit = {
  profit: ZERO, accrued: ZERO, expected: ZERO, ownersOnly: ZERO, lines: [], orders: [], runningOrders: 0, needsDate: [], courierLate: [],
};

/** The pool as it stood at the end of a day. */
export async function poolAt(b: Books, pool: LoadedPool, asOf: string): Promise<PoolView> {
  const rows = pool.periods.filter((p) => p.seq === 1 || p.fromDay <= addDays(asOf, 1));
  const [before, ...profits] = await Promise.all([
    profitUpTo(b, pool.startDay),
    ...rows.map((r) => {
      const to = r.toDay && r.toDay < asOf ? r.toDay : asOf;
      return r.fromDay > to ? Promise.resolve(NO_PROFIT) : profitBetween(b, r.fromDay, to, asOf, Number(pool.ownerSalaryMonthly));
    }),
  ]);
  const contract = new Map(pool.contracts.map((c) => [c.id, c]));
  const partsOf = (r: LoadedPeriod): EraPart[] =>
    r.shares.map((s) => ({
      contractId: s.contractId,
      capital: dec(s.capital),
      rate: s.rateOfTotal ? { of: "TOTAL", bps: s.rateBps } : { of: "OWN", bps: s.rateBps },
    }));
  const eras: Era[] = rows.map((r, i) => ({
    profit: profits[i].profit,
    ownersCapital: dec(r.ownersCapital),
    parts: partsOf(r),
    kept: (rows[i + 1]?.shares ?? [])
      .filter((s) => dec(s.keepDen) > ZERO)
      .map((s) => ({ contractId: s.contractId, num: dec(s.keepNum), den: dec(s.keepDen) })),
  }));

  const last = new Map<string, { row: LoadedPeriod; share: PoolPeriodShare }>();
  for (const row of rows) for (const share of row.shares) last.set(share.contractId, { row, share });
  const money: ContractMoney[] = [...last].map(([contractId, { row, share }]) => {
    const c = contract.get(contractId)!;
    const paid = b.investorTxns.filter(
      (t) => t.contractId === contractId && t.periodId === row.id && PROFIT_OUT.includes(t.type) && !t.exitId,
    );
    return {
      contractId,
      capital: dec(share.base),
      taken: dec(share.taken) + sumPaisa(paid.map((t) => dec(t.amount))),
      finalised: dec(share.finalised),
      frozen: c.frozenEntitled === null || !leftBy(row, rows) ? undefined : dec(c.frozenEntitled),
      stopsAtCapital: c.kind !== "MUSHARAKA" || !!c.overLossConsent,
    };
  });

  const event = (kind: string) => sumPaisa(b.events.filter((e) => e.kind === kind).map((e) => dec(e.amount)));
  const drawn = b.hand
    .filter((h) => h.sincePool && b.tags.some((t) => t.entity === "TREASURY" && t.entityId === h.id && t.kind === "OWNER_DRAW"))
    .reduce((s, h) => s + (h.type === "OUT" ? h.amount : -h.amount), 0);
  const owners: OwnersMoney = {
    capital:
      dec(pool.periods[0].ownersBase) + event("IN") + event("DUE_TO_CAPITAL") + event("CAPITALISE") - event("OUT") +
      toPaisa(stockBackLater(b.stockFixes, asOf, (f) => f.sincePool && !f.lost)),
    taken:
      toPaisa(b.distributed) + toPaisa(round2(drawn)) + event("CAPITALISE") +
      before.ownersOnly + sumPaisa(profits.map((p) => p.ownersOnly)),
    before: before.accrued - dec(pool.profitBefore),
  };
  // A running order counts whole in `accrued`, which the reconciliation needs.
  // What a batch investor will take of it is not the pool's to share.
  const coming = rows.map((r) => {
    const to = r.toDay && r.toDay < asOf ? r.toDay : asOf;
    if (!b.batches || r.fromDay > to) return ZERO;
    const upTo = (day: string) => batchShare(b.batches, day, asOf, { accrued: true }) - batchShare(b.batches, day, asOf);
    return upTo(to) - upTo(addDays(r.fromDay, -1));
  });
  const claims = (count: "accrued" | "expected") =>
    new Map([...poolEntitlements(eras.map((e, i) => ({ ...e, profit: profits[i][count] - coming[i] })), money).contracts].map(([id, c]) => [id, c.total]));
  return {
    pool, asOf, books: b, before,
    periods: rows.map((row, i) => ({ row, profit: profits[i] })),
    eras, money, owners,
    standing: poolStanding(eras, money, owners),
    parts: partsOf(rows[rows.length - 1]),
    accrued: claims("accrued"),
    expected: claims("expected"),
  };
}

/**
 * The most that may be handed over before a cycle closes: profit not yet drawn,
 * or what it will be if the running orders end well, those nobody has confirmed
 * aside. Never their capital, which
 * only leaves by the exit rules.
 */
export function advanceRoom(v: PoolView, contractId: string): bigint {
  const at = v.standing.contracts.get(contractId);
  const m = v.money.find((x) => x.contractId === contractId);
  if (!at || !m) return ZERO;
  const coming = maxPaisa((v.expected.get(contractId) ?? at.total) - at.total, ZERO);
  return standing(m, at.entitled + coming).undrawn;
}

/** Frozen only counts once the contract is out of the periods being looked at. */
const leftBy = (row: LoadedPeriod, rows: LoadedPeriod[]) => rows[rows.length - 1].id !== row.id;

export async function loadPool(workspaceId: string, asOf?: string): Promise<PoolView | null> {
  const pool = await openPool(workspaceId);
  if (!pool) return null;
  const books = await readBooks(workspaceId, pool);
  return poolAt(books, pool, asOf ?? books.today);
}

/** Orders, counts and entries that have to be put right before figures are used. */
export type OpenQuestions = {
  untagged: HandEntry[];
  needsDate: string[];
  courierLate: string[];
  nobodyPaid: Books["nobodyPaid"];
};

export function openQuestions(v: PoolView): OpenQuestions {
  const all = [v.before, ...v.periods.map((p) => p.profit)];
  return {
    untagged: v.books.hand.filter((h) => h.sincePool && !v.books.tags.some((t) => t.entity === "TREASURY" && t.entityId === h.id)),
    needsDate: all.flatMap((p) => p.needsDate),
    courierLate: all.flatMap((p) => p.courierLate),
    nobodyPaid: v.books.nobodyPaid,
  };
}

/** The shelf and the till against the ledger, today (৩.১০, ধাপ ৩). */
export function reconcileNow(v: PoolView, extra: HoldingsExtra = {}): Reconciliation {
  const b = v.books;
  const start = (v.pool.periods[0].valuation as { flows?: Flows }).flows!;
  const now = flows(b);
  const expectedStock =
    start.stock + (now.purchases - start.purchases) - (now.charged - start.charged) - (now.stockLoss - start.stockLoss) +
    stockBackLater(b.stockFixes, b.today, (f) => f.sincePool);
  // Counted in full on the shelf's side, but only a finished order is profit.
  const running = sumPaisa(
    v.periods.map((p) => p.profit.accrued - p.profit.profit),
  );
  const pendingProfit = b.orders
    .filter((o) => o.status === "PENDING" && dhakaDayKey(o.date) > v.pool.startDay)
    .reduce((s, o) => s + orderNetProfit(o), 0);
  const { total } = valuationLines(grossValuation(b, extra));
  return poolReconcile({
    ledger: v.standing.assets,
    actual: total,
    causes: [
      { key: "runningOrders", amount: running - toPaisa(round2(pendingProfit)) },
      { key: "pendingOrders", amount: toPaisa(round2(now.pending - start.pending)) },
      { key: "stock", amount: toPaisa(round2(now.stock - expectedStock)) },
      { key: "courierPayouts", amount: toPaisa(round2(now.courierDifference - start.courierDifference)) },
      { key: "orderDrift", amount: toPaisa(round2(now.drift - start.drift)) },
    ],
  });
}

/**
 * The owners' capital a new ratio is measured by. What a courier paid short or
 * over, old orders that don't add up, and the shelf's average cost moving away
 * from what sold goods were charged at, are in nobody's profit, so the ledger
 * still has them as the owners' while the shop doesn't. Somebody putting money
 * in buys a share of what is there. Orders on their way are left out: their
 * profit goes to those who were in when they were taken.
 */
export function ownersThere(v: PoolView): bigint {
  const gaps = reconcileNow(v).causes.filter((c) => ["courierPayouts", "orderDrift", "stock"].includes(c.key));
  return v.standing.owners.capital + sumPaisa(gaps.map((c) => c.amount));
}

/** What stops the valuation being used, that the database can see for itself. */
export async function valuationFacts(b: Books) {
  const [stock, costs, variants] = await Promise.all([
    variantStockMap(b.workspaceId),
    variantCostMap(b.workspaceId),
    prisma.productVariant.findMany({
      where: { product: { workspaceId: b.workspaceId } },
      select: { id: true, attributes: true, product: { select: { name: true } } },
    }),
  ]);
  const name = new Map(variants.map((v) => [v.id, variantFullName(v.product.name, v.attributes)]));
  const list = (pick: (id: string, n: number) => boolean) =>
    [...stock].filter(([id, n]) => name.has(id) && pick(id, n)).map(([id]) => name.get(id)!);
  return {
    pendingOrders: b.orders.filter((o) => o.status === "PENDING").length,
    negativeStock: list((_, n) => n < 0),
    noCost: list((id, n) => n > 0 && !(costs.get(id)! > 0)),
    shelf: [...stock]
      .filter(([id, n]) => name.has(id) && n !== 0)
      .map(([id, n]) => ({ id, name: name.get(id)!, count: n, cost: costs.get(id) ?? 0 })),
  };
}
