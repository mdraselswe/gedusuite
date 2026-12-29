import { FULL_BPS, ZERO, maxPaisa, mulDiv, sumPaisa, toPaisa } from "./paisa";
import {
  poolEntitlements,
  standing,
  type ContractMoney,
  type ContractResult,
  type Era,
  type EraPart,
  type Rate,
} from "./entitlement";

/** What the business is worth on the books, and how that divides (৩.১০). */

export const VALUATION_LINES = [
  { key: "treasury", sign: 1 },
  { key: "withCourier", sign: 1 },
  { key: "cashNotDeposited", sign: 1 },
  { key: "customerDue", sign: 1 },
  { key: "stock", sign: 1 },
  { key: "stockComingBack", sign: 1 },
  { key: "prepaid", sign: 1 },
  { key: "supplierDue", sign: -1 },
  { key: "partnerDue", sign: -1 },
  { key: "ownerSalaryDue", sign: -1 },
  { key: "outsideParcels", sign: -1 },
  { key: "debts", sign: -1 },
  { key: "batchInvestors", sign: -1 },
  { key: "exitDue", sign: -1 },
  { key: "held", sign: -1 },
  { key: "investorUndrawn", sign: -1 },
  { key: "ownersUndrawn", sign: -1 },
] as const;
export type ValuationKey = (typeof VALUATION_LINES)[number]["key"];

/** Magnitudes in taka; the sign belongs to the line, not to whoever fills it in. */
export type ValuationInput = Partial<Record<ValuationKey, number>>;

export type ValuationLine = { key: ValuationKey; amount: bigint };

export function valuationLines(input: ValuationInput): { lines: ValuationLine[]; total: bigint } {
  const lines = VALUATION_LINES.flatMap(({ key, sign }) => {
    const amount = toPaisa(input[key] ?? 0) * BigInt(sign);
    return amount === ZERO ? [] : [{ key, amount }];
  });
  return { lines, total: sumPaisa(lines.map((l) => l.amount)) };
}

export type ValuationFacts = {
  pendingOrders: number;
  negativeStock: string[];
  noCost: string[];
  /** Null until somebody has counted. */
  stockCountMatches: boolean | null;
  treasuryMatches: boolean | null;
  ownersCapital: bigint;
};

export type Blocker = { key: string; message: string; items?: string[] };

/** Reasons the figure can't be trusted yet. An empty list lets it be used. */
export function valuationBlockers(f: ValuationFacts): Blocker[] {
  const out: Blocker[] = [];
  if (f.pendingOrders > 0) {
    out.push({
      key: "pending",
      message: `${f.pendingOrders}টি অর্ডার এখনো Pending। আগে নিশ্চিত বা বাতিল করুন, না হলে একই মাল দুবার ধরা হবে।`,
    });
  }
  if (f.negativeStock.length) {
    out.push({ key: "negativeStock", message: "এই মালের স্টক শূন্যের নিচে:", items: f.negativeStock });
  }
  if (f.noCost.length) {
    out.push({ key: "noCost", message: "এই মালের কেনা দাম লেখা নেই:", items: f.noCost });
  }
  if (f.stockCountMatches !== true) {
    out.push({
      key: "stockCount",
      message:
        f.stockCountMatches === null
          ? "স্টক হাতে গুনে মিলিয়ে নিশ্চিত করুন।"
          : "হাতে গোনা স্টক মেলেনি। আগে স্টক ঠিক করুন।",
    });
  }
  if (f.treasuryMatches !== true) {
    out.push({
      key: "treasury",
      message:
        f.treasuryMatches === null
          ? "ট্রেজারির টাকা আসল ব্যাংক ও ক্যাশের সাথে মিলিয়ে নিশ্চিত করুন।"
          : "ট্রেজারি আসল টাকার সাথে মেলেনি। আগে ট্রেজারি ঠিক করুন।",
    });
  }
  if (f.ownersCapital <= ZERO) {
    out.push({
      key: "ownersCapital",
      message: "মালিকদের নিজেদের মূলধন শূন্য বা তার কম। আগে মালিকদের টাকা ঢোকাতে হবে।",
    });
  }
  return out;
}

// ── Where everybody stands ──────────────────────────────────────────

export type OwnersMoney = {
  capital: bigint;
  /** Profit drawn or capitalised, and costs that were theirs alone. */
  taken: bigint;
  /** Changes to what happened before the pool began: theirs, good or bad. */
  before?: bigint;
};

/** The owners' undrawn profit: what the pool made, less everyone else's, less drawn. */
export function ownersUndrawn(owners: OwnersMoney, entitled: bigint): bigint {
  return standing(owners, entitled + (owners.before ?? ZERO)).undrawn;
}

export type PoolStanding = {
  profit: bigint;
  contracts: Map<string, ContractResult & { undrawn: bigint; capital: bigint; value: bigint }>;
  owners: { entitled: bigint; undrawn: bigint; capital: bigint; value: bigint };
  /** Everyone's capital: what the next ratio is measured on. */
  capital: bigint;
  /** Capital and undrawn profit together: what the business should be holding. */
  assets: bigint;
};

export function poolStanding(
  eras: readonly Era[],
  money: readonly ContractMoney[],
  owners: OwnersMoney,
): PoolStanding {
  const r = poolEntitlements(eras, money);
  const contracts: PoolStanding["contracts"] = new Map();
  for (const m of money) {
    const c = r.contracts.get(m.contractId)!;
    // A closed contract has been paid in full; it has no money in here.
    const s =
      m.frozen !== undefined ? { undrawn: ZERO, capital: ZERO } : standing(m, c.entitled);
    contracts.set(m.contractId, { ...c, ...s, value: s.undrawn + s.capital });
  }
  const own = standing(owners, r.owners + (owners.before ?? ZERO));
  const capital = own.capital + sumPaisa([...contracts.values()].map((c) => c.capital));
  const undrawn = own.undrawn + sumPaisa([...contracts.values()].map((c) => c.undrawn));
  return {
    profit: r.profit,
    contracts,
    owners: { entitled: r.owners, ...own, value: own.capital + own.undrawn },
    capital,
    assets: capital + undrawn,
  };
}

// ── The 100% guard ──────────────────────────────────────────────────

const SCALE = BigInt(10) ** BigInt(12);

/** Everything promised out of a taka of profit, at twelve decimal places. */
function claim(parts: readonly EraPart[], ownersCapital: bigint): bigint {
  const total = sumPaisa(parts.map((p) => p.capital)) + ownersCapital;
  return sumPaisa(
    parts.map((p) =>
      p.rate.of === "TOTAL"
        ? (BigInt(p.rate.bps) * SCALE) / BigInt(FULL_BPS)
        : total > ZERO
          ? (p.capital * BigInt(p.rate.bps) * SCALE) / (total * BigInt(FULL_BPS))
          : ZERO,
    ),
  );
}

/** The same in basis points, rounded for people to read. */
export function totalClaimBps(parts: readonly EraPart[], ownersCapital: bigint): number {
  return Number(mulDiv(claim(parts, ownersCapital), BigInt(FULL_BPS), SCALE));
}

export function claimsFit(parts: readonly EraPart[], ownersCapital: bigint): boolean {
  return ownersCapital > ZERO && claim(parts, ownersCapital) < SCALE;
}

/**
 * The most the owners could take out before the promises outgrow the profit.
 * Found by halving: the claim only ever rises as their capital falls.
 */
export function maxOwnersWithdrawal(parts: readonly EraPart[], ownersCapital: bigint): bigint {
  if (!claimsFit(parts, ownersCapital)) return ZERO;
  let ok = ZERO;
  let bad = ownersCapital;
  while (bad - ok > BigInt(1)) {
    const mid = (ok + bad) / BigInt(2);
    if (claimsFit(parts, ownersCapital - mid)) ok = mid;
    else bad = mid;
  }
  return ok;
}

/**
 * Bring musharaka rates down after somebody leaves, so the owners keep the
 * part of profit they had (৩.৩). Someone's own money is never held back over
 * this, and every musharaka rate falls in the same proportion.
 */
export function easeMusharakaRates(
  parts: readonly EraPart[],
  ownersCapital: bigint,
  before: { parts: readonly EraPart[]; ownersCapital: bigint },
): { parts: EraPart[]; changed: boolean } {
  if (claimsFit(parts, ownersCapital)) return { parts: [...parts], changed: false };
  const ofTotal = parts.filter((p) => p.rate.of === "TOTAL");
  const totalCapital = sumPaisa(parts.map((p) => p.capital)) + ownersCapital;
  const mudaraba = sumPaisa(
    parts
      .filter((p) => p.rate.of === "OWN")
      .map((p) => (p.capital * BigInt(p.rate.bps) * SCALE) / (totalCapital * BigInt(FULL_BPS))),
  );
  const target = maxPaisa(claim(before.parts, before.ownersCapital) - mudaraba, ZERO);
  const now = claim(ofTotal, ownersCapital);
  const eased = parts.map((p): EraPart => {
    if (p.rate.of !== "TOTAL" || now === ZERO) return p;
    const rate: Rate = { of: "TOTAL", bps: Number((BigInt(p.rate.bps) * target) / now) };
    return { ...p, rate };
  });
  return { parts: eased, changed: eased.some((p, i) => p.rate.bps !== parts[i].rate.bps) };
}

/** A share of the pool in basis points, for people: 73.13% is 7313. */
export function shareBps(capital: bigint, total: bigint): number {
  return total > ZERO ? Number(mulDiv(capital, BigInt(FULL_BPS), total)) : 0;
}

/** Whether the ratio on the day is close enough to the one that was signed. */
export function withinTolerance(
  signedBps: number,
  capital: bigint,
  total: bigint,
  toleranceBps: number,
): boolean {
  return Math.abs(shareBps(capital, total) - signedBps) <= toleranceBps;
}

// ── "What if I take this much?" ─────────────────────────────────────

/** Section ৩.১০'s table for any amount: nothing here is saved anywhere. */
export function whatIf(input: {
  ownersCapital: bigint;
  others: readonly EraPart[];
  amount: bigint;
  rate: Rate;
  monthlyProfit: bigint;
}) {
  const parts: EraPart[] = [
    ...input.others,
    { contractId: "new", capital: input.amount, rate: input.rate },
  ];
  const money = parts.map((p) => ({
    contractId: p.contractId,
    capital: p.capital,
    taken: ZERO,
    stopsAtCapital: true,
  }));
  const at = (list: EraPart[], profit: bigint) =>
    poolEntitlements([{ profit, ownersCapital: input.ownersCapital, parts: list }], money.slice(0, list.length));
  const before = at([...input.others], input.monthlyProfit).owners;
  const after = at(parts, input.monthlyProfit);
  const total = input.ownersCapital + sumPaisa(parts.map((p) => p.capital));
  const kept = SCALE - claim(parts, input.ownersCapital);
  return {
    shareBps: shareBps(input.amount, total),
    investor: after.contracts.get("new")!.total,
    owners: after.owners,
    ownersBefore: before,
    /** Monthly profit at which the owners are no worse off for having taken it. */
    breakEven: before > ZERO && kept > ZERO ? mulDiv(before, SCALE, kept) : ZERO,
  };
}
