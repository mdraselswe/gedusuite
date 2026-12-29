import { FULL_BPS, ZERO, fromPaisa, maxPaisa, sumPaisa } from "./paisa";
import { partialWithdrawal, type ContractMoney, type EraPart, type Rate } from "./entitlement";
import {
  claimsFit,
  easeMusharakaRates,
  maxOwnersWithdrawal,
  totalClaimBps,
  type PoolStanding,
} from "./pool-valuation";

/**
 * Turning today's ledger into the next ratio period (অনুপাত-পর্ব).
 *
 * Pure, so the preview on the screen and the row that gets written are the same
 * arithmetic. Everybody's capital is what the ledger says after losses; undrawn
 * profit stays a debt to them and never slips into the ratio.
 */

export type PoolChange =
  | { kind: "JOIN"; contractId: string; capital: bigint; rate: Rate; stopsAtCapital: boolean }
  | { kind: "ADD"; contractId: string; amount: bigint }
  | { kind: "REINVEST"; contractId: string; amount: bigint }
  | { kind: "WITHDRAW"; contractId: string; amount: bigint }
  | { kind: "LEAVE"; contractId: string }
  | { kind: "OWNERS_IN"; amount: bigint }
  | { kind: "OWNERS_OUT"; amount: bigint }
  | { kind: "OWNERS_CAPITALISE"; amount: bigint }
  /** A musharaka partner's rate as both sides now agree it. */
  | { kind: "RATE"; contractId: string; bps: number };

export class PoolRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PoolRefused";
  }
}

export type NextShare = {
  contractId: string;
  capital: bigint;
  rate: Rate;
  base: bigint;
  taken: bigint;
  finalised: bigint;
  keepNum: bigint;
  keepDen: bigint;
};

export type NextPeriod = {
  ownersCapital: bigint;
  shares: NextShare[];
  withdrawals: Map<string, { profitPart: bigint; capitalPart: bigint }>;
  claimBps: number;
  /** Musharaka rates came down because somebody took their money out. */
  ratesEased: boolean;
};

export type PoolNow = {
  standing: PoolStanding;
  /** Contracts in the running period, in its order. */
  parts: readonly EraPart[];
  ownersCapital: bigint;
  money: readonly ContractMoney[];
  /** Musharaka partners who don't work: never more profit than their capital's share. */
  sleeping?: ReadonlySet<string>;
};

export function nextPeriod(now: PoolNow, changes: readonly PoolChange[]): NextPeriod {
  let owners = now.standing.owners.capital;
  const withdrawals: NextPeriod["withdrawals"] = new Map();
  const shares: NextShare[] = now.parts.map((p) => {
    const m = now.money.find((x) => x.contractId === p.contractId)!;
    return {
      contractId: p.contractId,
      capital: now.standing.contracts.get(p.contractId)!.capital,
      rate: p.rate,
      base: m.capital,
      taken: m.taken,
      finalised: m.finalised ?? ZERO,
      keepNum: ZERO,
      keepDen: ZERO,
    };
  });
  const find = (id: string) => {
    const s = shares.find((x) => x.contractId === id);
    if (!s) throw new PoolRefused("এই চুক্তি এখন পুলে নেই");
    return s;
  };

  for (const c of changes) {
    if ("amount" in c && c.amount <= ZERO) throw new PoolRefused("অঙ্ক শূন্যের বেশি হতে হবে");
    switch (c.kind) {
      case "JOIN":
        shares.push({
          contractId: c.contractId, capital: c.capital, rate: c.rate, base: c.capital,
          taken: ZERO, finalised: ZERO, keepNum: ZERO, keepDen: ZERO,
        });
        break;
      case "ADD": {
        const s = find(c.contractId);
        s.base += c.amount;
        s.capital += c.amount;
        break;
      }
      case "REINVEST": {
        const s = find(c.contractId);
        if (c.amount > now.standing.contracts.get(c.contractId)!.undrawn) {
          throw new PoolRefused("না-তোলা লাভের চেয়ে বেশি মূলধন করা যায় না");
        }
        s.base += c.amount;
        s.taken += c.amount;
        s.capital += c.amount;
        break;
      }
      case "WITHDRAW": {
        const s = find(c.contractId);
        const at = now.standing.contracts.get(c.contractId)!;
        if (c.amount >= at.undrawn + at.capital) {
          throw new PoolRefused("পুরো টাকা তুললে আংশিক নয়, পুরো বের হওয়া বাছুন");
        }
        const w = partialWithdrawal({ capital: s.base, taken: s.taken }, at, c.amount);
        s.base = w.capital;
        s.taken = w.taken;
        s.finalised += w.finalised;
        s.capital = at.capital - w.capitalPart;
        if (w.capitalPart > ZERO) {
          s.keepNum = w.num;
          s.keepDen = w.den;
        }
        withdrawals.set(c.contractId, { profitPart: w.profitPart, capitalPart: w.capitalPart });
        break;
      }
      case "LEAVE":
        shares.splice(shares.indexOf(find(c.contractId)), 1);
        break;
      case "OWNERS_IN":
        owners += c.amount;
        break;
      case "OWNERS_CAPITALISE":
        if (c.amount > now.standing.owners.undrawn) {
          throw new PoolRefused("মালিকদের না-তোলা লাভের চেয়ে বেশি মূলধন করা যায় না");
        }
        owners += c.amount;
        break;
      case "OWNERS_OUT":
        owners -= c.amount;
        break;
      case "RATE":
        find(c.contractId).rate = { of: "TOTAL", bps: c.bps };
        break;
    }
  }

  // Somebody's own money is never held back over a rate, or over what the owners lost (৩.৩).
  const leaving = changes.every((c) => c.kind === "WITHDRAW" || c.kind === "LEAVE");
  if (owners <= ZERO && !leaving) {
    throw new PoolRefused(
      `মালিকদের নিজেদের মূলধন শূন্য বা তার কম হয়ে যাবে। আগে মালিকদের টাকা ঢোকাতে হবে, ${fromPaisa(-owners).toFixed(2)} টাকার বেশি।`,
    );
  }
  // A ratio can't be less than nothing. Their ledger still remembers what they lost.
  owners = maxPaisa(owners, ZERO);
  let parts: EraPart[] = shares.map((s) => ({ contractId: s.contractId, capital: s.capital, rate: s.rate }));
  let ratesEased = false;
  const total = owners + sumPaisa(shares.map((s) => s.capital));
  for (const s of shares) {
    if (s.rate.of !== "TOTAL" || !now.sleeping?.has(s.contractId)) continue;
    const most = total > ZERO ? Number((s.capital * BigInt(FULL_BPS)) / total) : 0;
    if (s.rate.bps <= most) continue;
    if (!leaving) {
      throw new PoolRefused(
        `যে অংশীদার কাজ করেন না, তাঁর লাভের হার মূলধনের অংশের চেয়ে বেশি হতে পারে না: অংশ এখন ${(most / 100).toFixed(2)}%, হার ${(s.rate.bps / 100).toFixed(2)}%।`,
      );
    }
    s.rate = { of: "TOTAL", bps: most };
    ratesEased = true;
  }
  parts = shares.map((s) => ({ contractId: s.contractId, capital: s.capital, rate: s.rate }));
  if (parts.length && !claimsFit(parts, owners)) {
    if (!leaving) {
      const out = changes.find((c) => c.kind === "OWNERS_OUT");
      const room = out ? maxOwnersWithdrawal(parts, owners + (out as { amount: bigint }).amount) : null;
      throw new PoolRefused(
        `সবার লাভের ভাগ মিলে ${(totalClaimBps(parts, owners) / 100).toFixed(2)}% হয়ে যায়, ১০০%-এর কম হতে হবে।` +
          (room !== null ? ` মালিকরা সর্বোচ্চ ${fromPaisa(room).toFixed(2)} তুলতে পারবেন।` : ""),
      );
    }
    const eased = easeMusharakaRates(parts, owners, { parts: now.parts, ownersCapital: now.ownersCapital });
    parts = eased.parts;
    ratesEased ||= eased.changed;
    shares.forEach((s, i) => (s.rate = parts[i].rate));
  }
  return { ownersCapital: owners, shares, withdrawals, claimBps: totalClaimBps(parts, owners), ratesEased };
}

/** Everybody's capital in a period, for shares of it. */
export const periodCapital = (n: Pick<NextPeriod, "ownersCapital" | "shares">) =>
  n.ownersCapital + sumPaisa(n.shares.map((s) => s.capital));
