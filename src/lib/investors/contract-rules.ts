import { FULL_BPS, ZERO, maxPaisa } from "./paisa";
import type { Rate } from "./entitlement";

/** What a contract may and may not say, and when its cycles fall. */

export const CONTRACT_KINDS = [
  "BATCH_MUDARABA",
  "POOL_MUDARABA",
  "MUSHARAKA",
  "MURABAHA",
  "QARD",
  "SHARE",
] as const;
export type ContractKind = (typeof CONTRACT_KINDS)[number];
/** The kinds that share in profit and loss. */
export type InvestmentKind = "BATCH_MUDARABA" | "POOL_MUDARABA" | "MUSHARAKA";

export const PAYOUT_MODES = ["PAY_EACH", "ACCUMULATE", "REINVEST"] as const;
export type PayoutMode = (typeof PAYOUT_MODES)[number];

export const DEFAULT_TERMS = {
  settlementEveryDays: 90,
  payoutMode: "PAY_EACH" as PayoutMode,
  payoutEveryDays: 365,
  lockInDays: 180,
  exitNoticeDays: 60,
  exitPayWithinDays: 90,
  exitRoute: "CASH_OR_SELL" as "CASH_OR_SELL" | "FIXED_INSTALMENTS",
  shareToleranceBps: 100,
  disputeDays: 7,
};
export type TermSettings = typeof DEFAULT_TERMS;

/** The settings every investor in the pool shares. */
export const DEFAULT_POOL = {
  badDebtDays: 60,
  ownerSalaryMonthly: 0,
  equipmentSpreadMin: 5000,
  equipmentSpreadMonths: 24,
};

export type ContractInput = {
  kind: InvestmentKind;
  capital: bigint;
  /** Needed for musharaka, whose rate is judged against the share of capital. */
  totalCapital?: bigint;
  profitShareOfOwnBps?: number | null;
  profitShareOfTotalBps?: number | null;
  investorWorks?: boolean;
  startDay: string;
  endDay: string;
  terms: TermSettings;
};

export type RuleBreak = { field: string; message: string };

const whole = (n: number, min: number, max: number) =>
  Number.isInteger(n) && n >= min && n <= max;

/** Everything section ১ forbids, plus the ranges in ৩.১৫. Empty means fine. */
export function validateContract(c: ContractInput): RuleBreak[] {
  const out: RuleBreak[] = [];
  const add = (field: string, message: string) => out.push({ field, message });
  const own = c.profitShareOfOwnBps ?? null;
  const total = c.profitShareOfTotalBps ?? null;

  if (c.capital <= ZERO) add("capital", "মূলধন শূন্যের বেশি হতে হবে");
  if (c.kind === "MUSHARAKA") {
    if (own !== null) add("profitShareOfOwnBps", "মুশারাকায় হার লিখতে হয় মোট লাভের কত ভাগ হিসেবে");
    if (total === null || !whole(total, 0, FULL_BPS)) {
      add("profitShareOfTotalBps", "লাভের হার ০% থেকে ১০০% এর মধ্যে দিন");
    } else if (!c.investorWorks && c.totalCapital !== undefined && c.totalCapital > ZERO) {
      // A sleeping partner may take less than their capital's share, not more.
      if (BigInt(total) * c.totalCapital > c.capital * BigInt(FULL_BPS)) {
        add(
          "profitShareOfTotalBps",
          "যিনি কাজ করবেন না, তাঁর লাভের হার মূলধনের অংশের চেয়ে বেশি হতে পারে না",
        );
      }
    }
  } else {
    if (total !== null) {
      add("profitShareOfTotalBps", "মুদারাবায় হার লিখতে হয় নিজের অংশের লাভের কত ভাগ হিসেবে");
    }
    if (own === null || !whole(own, 0, FULL_BPS)) {
      add("profitShareOfOwnBps", "লাভের হার ০% থেকে ১০০% এর মধ্যে দিন");
    }
  }

  if (dayNumber(c.endDay) <= dayNumber(c.startDay)) {
    add("endDay", "শেষের তারিখ শুরুর তারিখের পরে হতে হবে");
  }
  out.push(...validateTerms(c.terms));
  return out;
}

export function validateTerms(t: TermSettings): RuleBreak[] {
  const out: RuleBreak[] = [];
  const range = (field: keyof TermSettings, min: number, max: number, label: string) => {
    if (!whole(t[field] as number, min, max)) {
      out.push({ field, message: `${label}: ${min} থেকে ${max} এর মধ্যে পূর্ণসংখ্যা দিন` });
    }
  };
  range("settlementEveryDays", 7, 366, "কত দিন পর পর হিসাব");
  range("lockInDays", 0, 3660, "যত দিন টাকা তোলা যাবে না");
  range("exitNoticeDays", 0, 366, "কত দিন আগে জানাতে হবে");
  range("exitPayWithinDays", 1, 1830, "কত দিনে শোধ");
  range("shareToleranceBps", 0, 500, "অংশ বদলের সীমা");
  range("disputeDays", 1, 30, "আপত্তির সময়");
  if (!PAYOUT_MODES.includes(t.payoutMode)) {
    out.push({ field: "payoutMode", message: "লাভ দেওয়ার ধরন বাছুন" });
  }
  if (t.payoutMode === "ACCUMULATE" && !whole(t.payoutEveryDays, t.settlementEveryDays, 3660)) {
    out.push({
      field: "payoutEveryDays",
      message: "জমা লাভ দেওয়ার সময় হিসাবের চক্রের সমান বা বেশি হতে হবে",
    });
  }
  return out;
}

export function rateOf(c: {
  profitShareOfOwnBps?: number | null;
  profitShareOfTotalBps?: number | null;
}): Rate {
  if (c.profitShareOfOwnBps != null && c.profitShareOfTotalBps == null) {
    return { of: "OWN", bps: c.profitShareOfOwnBps };
  }
  if (c.profitShareOfTotalBps != null && c.profitShareOfOwnBps == null) {
    return { of: "TOTAL", bps: c.profitShareOfTotalBps };
  }
  throw new Error("A contract carries exactly one profit rate");
}

// ── Days ────────────────────────────────────────────────────────────
//
// A cycle falls on a day, not at a moment, so days are "YYYY-MM-DD" strings
// (the Dhaka day) and the arithmetic is on whole days. No time zone can move
// one to the day before.

const DAY_MS = 86_400_000;

export function dayNumber(day: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!m) throw new Error(`Not a day: ${day}`);
  const ms = Date.UTC(+m[1], +m[2] - 1, +m[3]);
  if (new Date(ms).toISOString().slice(0, 10) !== day) throw new Error(`Not a day: ${day}`);
  return ms / DAY_MS;
}

/** Which ways out a contract's own words allow. Selling to somebody else, or taking shares, has papers of its own. */
export const routeInContract = (inContract: string, route: string) =>
  ["TRANSFER", "SHARES", "CASH", inContract === "FIXED_INSTALMENTS" ? "INSTALMENTS" : "SELL_DOWN"].includes(route);

export function addDays(day: string, days: number): string {
  return new Date((dayNumber(day) + days) * DAY_MS).toISOString().slice(0, 10);
}

export const daysBetween = (from: string, to: string) => dayNumber(to) - dayNumber(from);

/** Every settlement day: start + n × days, with a short last one on the end day. */
export function cycleDates(start: string, end: string, everyDays: number): string[] {
  if (!whole(everyDays, 1, 3660)) throw new Error("A cycle is a whole number of days");
  const length = daysBetween(start, end);
  if (length <= 0) throw new Error("The end has to come after the start");
  const out: string[] = [];
  for (let d = everyDays; d < length; d += everyDays) out.push(addDays(start, d));
  out.push(end);
  return out;
}

/**
 * What to hand over at the end of a cycle.
 *
 * PAY_EACH pays what has built up. ACCUMULATE holds it until its own payout
 * day. REINVEST never pays by itself: it becomes capital, with consent. A cycle
 * that follows an overpayment pays nothing and asks for nothing back.
 */
export function payoutDue(
  mode: PayoutMode,
  entitled: bigint,
  paid: bigint,
  isPayoutDay = mode === "PAY_EACH",
): bigint {
  if (!isPayoutDay || mode === "REINVEST") return ZERO;
  return maxPaisa(entitled - paid, ZERO);
}
