import { computeOrderTotals, orderNetProfit, type ProfitableOrder } from "@/lib/orders";
import {
  amountCollected,
  amountOutstanding,
  bankedSoFar,
  depositAmount,
  stillToBank,
} from "@/lib/order-cash";
import { dhakaDayKey } from "@/lib/dhaka-time";
import { round2 } from "@/lib/money";
import type { Prisma } from "@prisma/client";
import { addDays, daysBetween } from "./contract-rules";
import { ZERO, sumPaisa, toPaisa } from "./paisa";

/**
 * What the business earned, the way an investor's share needs it counted.
 *
 * Every figure still comes from the app's own functions — an order earns what
 * `orderNetProfit` says it earned. What is decided here is only WHEN it counts:
 * the shop's own books count an order the day it is taken, and nobody can be
 * paid out of that.
 */

type Money = Prisma.Decimal | number;

export type PoolOrder = Omit<ProfitableOrder, "items"> & {
  id: string;
  date: Date;
  deliveryType: string;
  paymentMethod: string;
  paymentStatus: string;
  amountPaid: Money;
  collectionShortfall: Money;
  cancelledCollected: Money;
  cashInTreasury: boolean;
  returnLeg: string;
  returnLegAt: Date | null;
  treasuryEntry: { type: string; amount: Money; date: Date } | null;
  items: (Omit<ProfitableOrder["items"][number], "returns"> & {
    returns: { quantity: number; refundAmount: Money; receivedAt: Date | null }[];
  })[];
  /** From the parcel's own history, or the day the owner typed. */
  deliveredDay: string | null;
};

export type OrderVerdict = {
  state:
    | "REALISED" // finished: delivered and banked, or cancelled and resolved
    | "BAD_DEBT" // delivered, never paid, waited long enough
    | "RUNNING" // still on its way to being either
    | "NEEDS_DATE"; // unpaid and old, but nobody knows when it was delivered
  /** What it adds to the pool's profit in this state. Running orders add nothing. */
  profit: bigint;
  /** The courier has held the money past the limit. A warning, never a loss. */
  courierLate: boolean;
};

/** Money that truly came in, less what the order cost (৩.৪). */
export function unpaidOrderResult(order: PoolOrder): bigint {
  const totals = computeOrderTotals(order);
  const paid = toPaisa(amountCollected(order, totals));
  const shortfall = toPaisa(totals.collectionShortfall);
  // A shortfall on money that never came at all isn't a second loss.
  const reallyShort = shortfall < paid ? shortfall : paid;
  return (
    toPaisa(totals.netProfit) + shortfall - reallyShort - toPaisa(amountOutstanding(order, totals))
  );
}

/** Where one order stands on a given Dhaka day. */
export function judgeOrder(order: PoolOrder, asOf: string, badDebtDays: number): OrderVerdict {
  const running: OrderVerdict = { state: "RUNNING", profit: ZERO, courierLate: false };
  const later = (d: Date | null | undefined) => !!d && dhakaDayKey(d) > asOf;

  if (order.status === "CANCELLED") {
    if (order.returnLeg === "IN_TRANSIT" || later(order.returnLegAt)) return running;
    return { ...running, state: "REALISED", profit: toPaisa(orderNetProfit(order)) };
  }
  if (order.status !== "DELIVERED") return running;
  if (order.items.some((i) => i.returns.some((r) => !r.receivedAt || later(r.receivedAt)))) {
    return running;
  }

  const totals = computeOrderTotals(order);
  const owed = amountOutstanding(order, totals);
  if (owed <= 0) {
    const deposit = depositAmount(order, totals).net;
    const banked =
      deposit === 0 ||
      (order.cashInTreasury && stillToBank(deposit, bankedSoFar(order.treasuryEntry)) === 0);
    if (!banked || later(order.treasuryEntry?.date)) return running;
    if (deposit === 0 && order.deliveredDay && order.deliveredDay > asOf) return running;
    return { ...running, state: "REALISED", profit: toPaisa(orderNetProfit(order)) };
  }

  // Unpaid. With a courier the customer has usually paid and the courier has
  // not handed it over: that is the courier's debt, not the customer's.
  const since = order.deliveredDay ?? dhakaDayKey(order.date);
  const old = daysBetween(since, asOf) >= badDebtDays;
  if (!old) return running;
  if (order.paymentMethod === "COURIER_COLLECTION") return { ...running, courierLate: true };
  if (!order.deliveredDay) return { ...running, state: "NEEDS_DATE" };
  return { state: "BAD_DEBT", profit: unpaidOrderResult(order), courierLate: false };
}

/** The three lists a settlement shows before it can be closed. */
export function badDebts(orders: readonly PoolOrder[], asOf: string, days: number) {
  const out = { lost: [] as string[], needsDate: [] as string[], courierLate: [] as string[] };
  for (const o of orders) {
    const v = judgeOrder(o, asOf, days);
    if (v.state === "BAD_DEBT") out.lost.push(o.id);
    if (v.state === "NEEDS_DATE") out.needsDate.push(o.id);
    if (v.courierLate) out.courierLate.push(o.id);
  }
  return out;
}

// ── Expenses ────────────────────────────────────────────────────────

/** What the owner says a line really was. */
export const TAG_KINDS = [
  "EXPENSE", // a hand-written treasury entry that was a business cost
  "OTHER_INCOME", // …or income
  "OWNER_DRAW", // the owners' own money moving
  "CORRECTION", // puts one wrong hand-written entry right, and counts as that entry did
  "OWNER_SALARY", // paying a salary the contract already counts
  "OWNER_COST", // a personal cost, or a loss from negligence: the owners' alone
  "RELATED_PARTY", // bought from the owner or a relative, with the day's market price
] as const;
export type TagKind = (typeof TAG_KINDS)[number];

export type TaggedLine = {
  kind: TagKind;
  /** Taka that moved, always positive. */
  amount: number;
  direction: "IN" | "OUT";
  /** For RELATED_PARTY: what it would have cost on the open market. */
  marketPrice?: number | null;
};

/** How a tagged line moves the pool's profit, and what the owners bear alone. */
export function tagEffect(line: TaggedLine): { pool: bigint; owners: bigint } {
  const amount = toPaisa(line.amount);
  const back = (x: bigint) => (line.direction === "OUT" ? x : -x);
  switch (line.kind) {
    case "EXPENSE":
      return { pool: line.direction === "OUT" ? -amount : amount, owners: ZERO };
    case "OTHER_INCOME":
      return { pool: line.direction === "IN" ? amount : -amount, owners: ZERO };
    case "OWNER_COST":
      // The business's books already took it off profit; give it back to the
      // pool and count it as something the owners took. Money coming in is
      // the same line put right, so it goes the other way.
      return { pool: back(amount), owners: back(amount) };
    case "RELATED_PARTY": {
      const over = amount - toPaisa(line.marketPrice ?? line.amount);
      return over > ZERO ? { pool: back(over), owners: back(over) } : { pool: ZERO, owners: ZERO };
    }
    default:
      return { pool: ZERO, owners: ZERO };
  }
}

/** A monthly salary over any stretch of days, by the day (365-day year). */
export function salaryFor(monthly: number, days: number): bigint {
  if (days <= 0 || monthly <= 0) return ZERO;
  return toPaisa(round2((monthly * 12 * days) / 365));
}

export type PoolProfitInput = {
  /** First day of the period, and the day everything is judged on. */
  from: string;
  asOf: string;
  /** Last day of the period, when it closed before `asOf`. */
  to?: string;
  badDebtDays: number;
  ownerSalaryMonthly: number;
  /** Orders whose own date falls in the period. */
  orders: readonly PoolOrder[];
  /** `operatingExpenses()` over the same days. */
  expenses: { adSpend: number; internalPurchaseSpend: number; miscExpense: number; stockLoss: number };
  tagged: readonly TaggedLine[];
  /** Profit that belongs to investors of a single batch, taken off first. */
  batchInvestors?: bigint;
  /** How much of that makes good the owners' own negligence: theirs alone to bear. */
  batchNegligence?: bigint;
  /** Debt a lender chose to let go of. */
  waived?: number;
  /** Goods booked as lost in this stretch and since found. */
  stockBack?: number;
};

export type PoolProfit = {
  profit: bigint;
  /** The same with every order counted, finished or not. */
  accrued: bigint;
  /** The same less what orders nobody has confirmed yet might make. */
  expected: bigint;
  /** Costs only the owners bear: a draw in all but name. */
  ownersOnly: bigint;
  lines: { key: string; amount: bigint }[];
  orders: { id: string; profit: bigint; state: "REALISED" | "BAD_DEBT" }[];
  runningOrders: number;
  needsDate: string[];
  courierLate: string[];
};

/** One ratio period's profit or loss, line by line. */
export function poolProfit(input: PoolProfitInput): PoolProfit {
  const counted: PoolProfit["orders"] = [];
  const needsDate: string[] = [];
  const courierLate: string[] = [];
  let runningOrders = 0;
  let everyOrder = ZERO;
  let unconfirmed = ZERO;
  for (const o of input.orders) {
    const v = judgeOrder(o, input.asOf, input.badDebtDays);
    if (v.state === "REALISED" || v.state === "BAD_DEBT") {
      counted.push({ id: o.id, profit: v.profit, state: v.state });
      everyOrder += v.profit;
    } else {
      runningOrders += 1;
      const coming = toPaisa(orderNetProfit(o));
      everyOrder += coming;
      if (o.status === "PENDING" && coming > ZERO) unconfirmed += coming;
      if (v.state === "NEEDS_DATE") needsDate.push(o.id);
      if (v.courierLate) courierLate.push(o.id);
    }
  }
  const effects = input.tagged.map((line) => ({ line, ...tagEffect(line) }));
  const ofKind = (...kinds: TagKind[]) =>
    sumPaisa(effects.filter((e) => kinds.includes(e.line.kind)).map((e) => e.pool));

  const orderLines = [
    {
      key: "orders",
      amount: sumPaisa(counted.filter((o) => o.state === "REALISED").map((o) => o.profit)),
    },
    {
      key: "badDebts",
      amount: sumPaisa(counted.filter((o) => o.state === "BAD_DEBT").map((o) => o.profit)),
    },
  ];
  const costLines = [
    { key: "adSpend", amount: -toPaisa(input.expenses.adSpend) },
    { key: "internalPurchases", amount: -toPaisa(input.expenses.internalPurchaseSpend) },
    { key: "miscExpense", amount: -toPaisa(input.expenses.miscExpense) },
    { key: "stockLoss", amount: -toPaisa(input.expenses.stockLoss) },
    { key: "stockBack", amount: toPaisa(input.stockBack ?? 0) },
    { key: "handWrittenExpense", amount: ofKind("EXPENSE") },
    { key: "otherIncome", amount: ofKind("OTHER_INCOME") },
    { key: "debtWaived", amount: toPaisa(input.waived ?? 0) },
    { key: "ownerCostsAddedBack", amount: ofKind("OWNER_COST") },
    { key: "relatedPartyAddedBack", amount: ofKind("RELATED_PARTY") },
    {
      key: "ownerSalary",
      amount: -salaryFor(input.ownerSalaryMonthly, daysBetween(input.from, addDays(input.to ?? input.asOf, 1))),
    },
    { key: "batchInvestors", amount: -(input.batchInvestors ?? ZERO) },
    { key: "batchNegligenceAddedBack", amount: input.batchNegligence ?? ZERO },
  ];
  const costs = sumPaisa(costLines.map((l) => l.amount));
  return {
    profit: sumPaisa(orderLines.map((l) => l.amount)) + costs,
    accrued: everyOrder + costs,
    expected: everyOrder - unconfirmed + costs,
    ownersOnly: sumPaisa(effects.map((e) => e.owners)) + (input.batchNegligence ?? ZERO),
    lines: [...orderLines, ...costLines].filter((l) => l.key === "orders" || l.amount !== ZERO),
    orders: counted,
    runningOrders,
    needsDate,
    courierLate,
  };
}
