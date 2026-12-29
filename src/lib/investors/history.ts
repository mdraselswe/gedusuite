import { ZERO, fromPaisa, sumPaisa, toPaisa } from "./paisa";

/**
 * One investor's story: when what happened, and what they were owed after it.
 *
 * Built from the money that moved and the cycles that were closed, never kept
 * separately, so it cannot drift from the figures it tells. A cycle still
 * running isn't in it: that number can change, and what somebody is owed can't.
 */

export type HistoryTxn = {
  id: string;
  contractId: string;
  type: string;
  via: string;
  amount: number | string | { toString(): string };
  day: string;
  createdAt: Date;
  note?: string | null;
};
export type HistorySettlement = {
  id: string;
  contractId: string;
  asOfDay: string;
  createdAt: Date;
  refilled: number | string | { toString(): string };
  profitPart: number | string | { toString(): string };
  lossPart: number | string | { toString(): string };
};
export type HistoryExit = {
  id: string;
  contractId: string;
  noticeDay: string;
  valueDay: string | null;
  value: number | string | { toString(): string } | null;
  finalisedDay: string | null;
  finalAdjustment: number | string | { toString(): string } | null;
  createdAt: Date;
};
export type HistoryContract = {
  id: string;
  startDay: string | null;
  closedDay: string | null;
};

/** A debt is not an investment: it is told here, and never moves what they are owed as one. */
export type HistoryDebt = {
  id: string;
  stockedDay: string | null;
  amount: { toString(): string };
  createdAt: Date;
  txns: { id: string; type: string; amount: { toString(): string }; day: string; createdAt: Date; note: string | null }[];
};

export const HISTORY_EVENTS = {
  CONTRACT_START: "চুক্তি শুরু",
  HELD_IN: "আমানত হিসেবে জমা",
  HELD_RETURNED: "আমানত ফেরত",
  CAPITAL_IN: "মূলধন জমা",
  LOSS: "লস",
  REFILL: "লস পূরণ",
  PROFIT: "লাভ",
  PROFIT_PAID: "লাভ দেওয়া হলো",
  PROFIT_ADVANCE: "অগ্রিম দেওয়া হলো",
  PROFIT_REINVESTED: "লাভ মূলধনে যোগ",
  CAPITAL_RETURN: "মূলধন ফেরত",
  EXIT_NOTICE: "বের হওয়ার নোটিশ",
  EXIT_VALUE: "বের হওয়ার মূল্যায়ন",
  EXIT_ADJUST: "শেষ সমন্বয়",
  EXIT_PAID: "পাওনা শোধ",
  CONTRACT_END: "চুক্তি শেষ",
  DEBT_RECEIVED: "ধার নেওয়া হলো",
  DEBT_GOODS: "বাকিতে মাল কেনা হলো",
  DEBT_REPAID: "দেনা শোধ",
  DEBT_WAIVED: "দেনায় ছাড়",
} as const;
export type HistoryEvent = keyof typeof HISTORY_EVENTS;

/** What the "only show" box offers, on the screen and on paper. */
export const HISTORY_FILTERS: Record<string, HistoryEvent[]> = {
  all: [],
  profit: ["PROFIT", "REFILL"],
  loss: ["LOSS"],
  money: ["CAPITAL_IN", "PROFIT_PAID", "PROFIT_ADVANCE", "CAPITAL_RETURN", "EXIT_PAID", "HELD_IN", "HELD_RETURNED", "PROFIT_REINVESTED", "DEBT_RECEIVED", "DEBT_REPAID"],
  debt: ["DEBT_RECEIVED", "DEBT_GOODS", "DEBT_REPAID", "DEBT_WAIVED"],
};
export const FILTER_LABEL: Record<string, string> = { all: "সব ঘটনা", profit: "শুধু লাভ", loss: "শুধু লস", money: "শুধু টাকা দেওয়া-নেওয়া", debt: "শুধু দেনা" };

export type HistoryRow = {
  key: string;
  day: string;
  event: HistoryEvent;
  contractId: string;
  /** Signed, as it reads: money given to them is minus. Null where there is none. */
  amount: number | null;
  /** How far it moves what they are owed; not always the amount. */
  change: number;
  owed: number;
  settlementId?: string;
  note?: string | null;
};

type Draft = Omit<HistoryRow, "owed" | "amount" | "change"> & {
  amount: bigint | null;
  change: bigint;
  rank: number;
  at: number;
};

const big = (v: { toString(): string } | number | string) => toPaisa(String(v));

export function buildHistory(input: {
  contracts: readonly HistoryContract[];
  txns: readonly HistoryTxn[];
  settlements: readonly HistorySettlement[];
  exits?: readonly HistoryExit[];
  debts?: readonly HistoryDebt[];
}): HistoryRow[] {
  const out: Draft[] = [];
  const add = (
    row: Pick<Draft, "key" | "day" | "event" | "contractId" | "rank"> & Partial<Draft>,
    amount: bigint | null,
    change = ZERO,
  ) => out.push({ at: 0, ...row, amount, change });

  for (const c of input.contracts) {
    if (c.startDay) {
      add({ key: `start:${c.id}`, day: c.startDay, event: "CONTRACT_START", contractId: c.id, rank: 0 }, null);
    }
    if (c.closedDay) {
      add({ key: `end:${c.id}`, day: c.closedDay, event: "CONTRACT_END", contractId: c.id, rank: 9 }, null);
    }
  }
  for (const s of input.settlements) {
    const base = { day: s.asOfDay, contractId: s.contractId, settlementId: s.id, at: s.createdAt.getTime() };
    const loss = big(s.lossPart);
    const refill = big(s.refilled);
    const profit = big(s.profitPart);
    if (loss !== ZERO) add({ ...base, key: `loss:${s.id}`, event: "LOSS", rank: 2 }, loss, loss);
    if (refill !== ZERO) add({ ...base, key: `refill:${s.id}`, event: "REFILL", rank: 2 }, refill, refill);
    if (profit !== ZERO) add({ ...base, key: `profit:${s.id}`, event: "PROFIT", rank: 3 }, profit, profit);
  }
  for (const t of input.txns) {
    const amount = big(t.amount);
    const base = {
      key: `txn:${t.id}`,
      day: t.day,
      event: t.type as HistoryEvent,
      contractId: t.contractId,
      note: t.via === "HELD" ? FROM_HELD : t.note,
      at: t.createdAt.getTime(),
    };
    switch (t.type) {
      case "CAPITAL_IN":
        add({ ...base, rank: 1 }, amount, amount);
        break;
      case "HELD_IN":
        add({ ...base, rank: 0 }, amount);
        break;
      case "HELD_RETURNED":
        add({ ...base, rank: 5 }, -amount);
        break;
      case "PROFIT_REINVESTED":
        add({ ...base, rank: 5 }, amount);
        break;
      default:
        add({ ...base, rank: 5 }, -amount, -amount);
    }
  }
  for (const e of input.exits ?? []) {
    const base = { contractId: e.contractId, at: e.createdAt.getTime() };
    add({ ...base, key: `notice:${e.id}`, day: e.noticeDay, event: "EXIT_NOTICE", rank: 0 }, null);
    if (e.valueDay && e.value != null) {
      add({ ...base, key: `value:${e.id}`, day: e.valueDay, event: "EXIT_VALUE", rank: 4 }, big(e.value));
    }
    if (e.finalisedDay && e.finalAdjustment != null && big(e.finalAdjustment) !== ZERO) {
      const adj = big(e.finalAdjustment);
      add({ ...base, key: `adjust:${e.id}`, day: e.finalisedDay, event: "EXIT_ADJUST", rank: 4 }, adj, adj);
    }
  }

  for (const d of input.debts ?? []) {
    if (d.stockedDay) add({ key: `debt:${d.id}`, day: d.stockedDay, event: "DEBT_GOODS", contractId: d.id, rank: 1, at: d.createdAt.getTime() }, big(d.amount));
    for (const t of d.txns) {
      const amount = big(t.amount);
      add({ key: `debt:${t.id}`, day: t.day, event: `DEBT_${t.type}` as HistoryEvent, contractId: d.id, rank: 5, at: t.createdAt.getTime(), note: t.note }, t.type === "RECEIVED" ? amount : -amount);
    }
  }

  out.sort(
    (a, b) =>
      a.day.localeCompare(b.day) || a.rank - b.rank || a.at - b.at || a.key.localeCompare(b.key),
  );
  return withBalance(out);
}

function withBalance(rows: readonly Draft[]): HistoryRow[] {
  let owed = ZERO;
  return rows.map(({ rank: _rank, at: _at, amount, change, ...r }) => {
    owed += change;
    return {
      ...r,
      amount: amount === null ? null : fromPaisa(amount),
      change: fromPaisa(change),
      owed: fromPaisa(owed),
    };
  });
}

export type HistoryFilter = {
  from?: string;
  to?: string;
  contractIds?: readonly string[];
  events?: readonly HistoryEvent[];
};

/**
 * A slice, with what was owed going in and coming out.
 *
 * The balances are over the chosen contracts and dates whatever events are
 * picked: "only losses" hides rows, it doesn't pretend the payments never were.
 */
export function sliceHistory(rows: readonly HistoryRow[], f: HistoryFilter) {
  const mine = rows.filter((r) => !f.contractIds?.length || f.contractIds.includes(r.contractId));
  let owed = ZERO;
  let opening = ZERO;
  const shown: HistoryRow[] = [];
  for (const r of mine) {
    if (f.to && r.day > f.to) break;
    owed += toPaisa(r.change);
    if (f.from && r.day < f.from) opening = owed;
    else if (!f.events?.length || f.events.includes(r.event)) shown.push({ ...r, owed: fromPaisa(owed) });
  }
  return { opening: fromPaisa(opening), rows: shown, closing: fromPaisa(owed) };
}

/** ৩.৯-এর সারাংশ. Debts are never in here: they are not an investment. */
export function summarise(rows: readonly HistoryRow[]) {
  const of = (...events: HistoryEvent[]) =>
    sumPaisa(rows.filter((r) => events.includes(r.event)).map((r) => toPaisa(r.amount ?? 0)));
  const put = of("CAPITAL_IN");
  const profit = of("PROFIT");
  const refilled = of("REFILL");
  const loss = of("LOSS");
  return {
    deposited: fromPaisa(put),
    held: fromPaisa(
      of("HELD_IN", "HELD_RETURNED") -
        sumPaisa(rows.filter((r) => r.event === "CAPITAL_IN" && r.note === FROM_HELD).map((r) => toPaisa(r.amount ?? 0))),
    ),
    /** New profit only. A loss made good again is not profit twice. */
    profit: fromPaisa(profit),
    refilled: fromPaisa(refilled),
    loss: fromPaisa(loss),
    net: fromPaisa(profit + refilled + loss + of("EXIT_ADJUST")),
    received: fromPaisa(-of("PROFIT_PAID", "PROFIT_ADVANCE", "CAPITAL_RETURN", "EXIT_PAID")),
    owed: rows.length ? rows[rows.length - 1].owed : 0,
  };
}

/** The note a deposit carries when it came out of money already being held. */
export const FROM_HELD = "আমানত থেকে";
