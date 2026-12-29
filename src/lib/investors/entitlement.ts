import { FULL_BPS, ZERO, maxPaisa, minPaisa, mulDiv, splitPaisa, sumPaisa } from "./paisa";

/**
 * Who is owed what, out of a profit or a loss.
 *
 * Pure arithmetic: no database, no dates, no screen. The rules are section ৩ of
 * docs/INVESTOR_SYSTEM_GUIDE.md and the tests carry its worked examples.
 *
 * Everything is cumulative. A cycle's share is "entitled up to now, less
 * entitled up to last time" (`periodEntitlement`), never a division of that
 * cycle's own profit — which is what makes an earlier loss get refilled first,
 * lets a returned order correct itself, and gives one answer whether the books
 * are closed once or ten times.
 */

/**
 * A profit rate, and what it is a rate OF.
 *
 * Mudaraba: a part of the profit the investor's own capital earned. Musharaka:
 * a part of the whole profit. Mixing them up is a five-fold mistake, so the
 * kind travels with the number.
 */
export type Rate = { of: "OWN" | "TOTAL"; bps: number };

export type Terms = {
  capital: bigint;
  /** All the capital the profit was earned on, this investor's included. */
  totalCapital: bigint;
  rate: Rate;
};

/** One contract's stake in one ratio period (অনুপাত-পর্ব). */
export type EraPart = { contractId: string; capital: bigint; rate: Rate };

export type Era = {
  /** What the business earned in this period; negative is a loss. */
  profit: bigint;
  /** The owners' capital during it. */
  ownersCapital: bigint;
  parts: EraPart[];
  /**
   * Capital taken out when this period closed: each contract keeps num/den of
   * its running profit or loss. What went with the withdrawn capital is final.
   */
  kept?: { contractId: string; num: bigint; den: bigint }[];
};

/** What has moved on a contract, outside the profit itself. */
export type ContractMoney = {
  contractId: string;
  /** Capital put in, plus profit capitalised, less capital taken out. */
  capital: bigint;
  /** Profit already paid out or turned into capital. */
  taken: bigint;
  /** Settled for good along with capital that was withdrawn. */
  finalised?: bigint;
  /** A closed contract's total. Nothing that happens later changes it. */
  frozen?: bigint;
  /** Musharaka only: a loss past the capital is not ours to cut off quietly. */
  stopsAtCapital: boolean;
};

export type ContractResult = {
  /** Share of all profit and loss, before the rate. Negative: still to refill. */
  carry: bigint;
  /** The same before rounding to paisa, and the rate it earns; see RATE_SCALE. */
  exact: bigint;
  rate: bigint;
  /** Entitled so far on the capital still in. Negative is a loss. */
  entitled: bigint;
  /** The same plus what was settled with withdrawn capital. */
  total: bigint;
  /** A musharaka loss bigger than the capital: a person has to decide. */
  overLoss: boolean;
};

/**
 * Shares and rates are carried fifteen places past the paisa. A share of profit
 * is rounded once, after its rate: rounding before as well moved a paisa.
 */
const RATE_SCALE = BigInt(10) ** BigInt(15);

type Running = { carry: bigint; exact: bigint; rate: bigint };
const NOTHING: Running = { carry: ZERO, exact: ZERO, rate: ZERO };

/** Profit is rounded after the rate; a loss is the paisa-exact split itself. */
const rated = (r: Running) =>
  r.exact > ZERO ? mulDiv(r.exact, r.rate, RATE_SCALE * RATE_SCALE) : r.carry;

const keep = (r: Running, num: bigint, den: bigint): Running => ({
  rate: r.rate,
  carry: mulDiv(r.carry, num, den),
  exact: (r.exact * num) / den,
});

/** The rate as a part of the investor's own share of profit. */
function ownRate(rate: Rate, capital: bigint, total: bigint): bigint {
  const bps = (BigInt(rate.bps) * RATE_SCALE) / BigInt(FULL_BPS);
  if (rate.of === "OWN") return bps;
  if (capital === ZERO) return ZERO;
  return (bps * total) / capital;
}

/** Everybody's share of one period by capital, in the order given; owners last. */
export function shareByCapital(era: Era): { parts: Map<string, bigint>; owners: bigint } {
  const weights = [...era.parts.map((p) => p.capital), era.ownersCapital];
  // Nobody has any capital left: whatever comes is the owners', good or bad.
  const split =
    sumPaisa(weights) === ZERO
      ? weights.map((_, i) => (i === weights.length - 1 ? era.profit : ZERO))
      : splitPaisa(era.profit, weights);
  return {
    parts: new Map(era.parts.map((p, i) => [p.contractId, split[i]])),
    owners: split[split.length - 1],
  };
}

/**
 * What every contract and the owners are entitled to, over all the periods.
 *
 * The owners' figure is the remainder, never a calculation of its own, so the
 * parts always add up to exactly what the business made.
 */
export function poolEntitlements(
  eras: readonly Era[],
  money: readonly ContractMoney[],
): { contracts: Map<string, ContractResult>; owners: bigint; profit: bigint } {
  const running = new Map<string, Running>();
  for (const era of eras) {
    const total = sumPaisa(era.parts.map((p) => p.capital)) + era.ownersCapital;
    const shares = shareByCapital(era);
    for (const part of era.parts) {
      const was = running.get(part.contractId) ?? NOTHING;
      const carry = was.carry + (shares.parts.get(part.contractId) ?? ZERO);
      const exact =
        was.exact + (total > ZERO ? (era.profit * part.capital * RATE_SCALE) / total : ZERO);
      const before = maxPaisa(was.exact, ZERO);
      const after = maxPaisa(exact, ZERO);
      // Profit that grew in this period earns this period's rate; a loss eats
      // into earlier profit at whatever it was earned at. With one rate
      // throughout — every mudaraba — this is just "profit × rate".
      let rate = was.rate;
      if (after > before) {
        const now = ownRate(part.rate, part.capital, total);
        rate = before === ZERO ? now : (was.rate * before + now * (after - before)) / after;
      }
      running.set(part.contractId, { carry, exact, rate });
    }
    for (const k of era.kept ?? []) {
      const was = running.get(k.contractId);
      if (was) running.set(k.contractId, keep(was, k.num, k.den));
    }
  }

  const contracts = new Map<string, ContractResult>();
  let promised = ZERO;
  for (const m of money) {
    const at = running.get(m.contractId) ?? NOTHING;
    let entitled = rated(at);
    // The most that can be lost is what is still in: money already drawn is
    // never asked back.
    const floor = m.taken - m.capital;
    const past = entitled < floor;
    if (past && m.stopsAtCapital) entitled = floor;
    const total = m.frozen ?? entitled + (m.finalised ?? ZERO);
    contracts.set(m.contractId, {
      ...at,
      entitled,
      total,
      overLoss: past && !m.stopsAtCapital && m.frozen === undefined,
    });
    promised += total;
  }
  const profit = sumPaisa(eras.map((e) => e.profit));
  return { contracts, owners: profit - promised, profit };
}

/** Total entitlement of one contract, for one steady ratio. */
export function entitlement(terms: Terms, cumulativeProfit: bigint): bigint {
  const id = "one";
  const { contracts } = poolEntitlements(
    [
      {
        profit: cumulativeProfit,
        ownersCapital: terms.totalCapital - terms.capital,
        parts: [{ contractId: id, capital: terms.capital, rate: terms.rate }],
      },
    ],
    [
      {
        contractId: id,
        capital: terms.capital,
        taken: ZERO,
        stopsAtCapital: terms.rate.of === "OWN",
      },
    ],
  );
  return contracts.get(id)!.entitled;
}

/** This cycle's share: up to now, less up to last time. */
export function periodEntitlement(terms: Terms, now: bigint, previous: bigint): bigint {
  return entitlement(terms, now) - entitlement(terms, previous);
}

/** A period's change, told apart: an old loss refilled is not a profit. */
export function explainChange(
  now: bigint,
  previous: bigint,
): { refilled: bigint; profit: bigint; loss: bigint } {
  const change = now - previous;
  if (change <= ZERO) return { refilled: ZERO, profit: ZERO, loss: change };
  const refilled = previous < ZERO ? minPaisa(-previous, change) : ZERO;
  return { refilled, profit: change - refilled, loss: ZERO };
}

// ── The two-sided ledger (৩.৩) ──────────────────────────────────────

/**
 * Undrawn profit and capital, which are not the same thing.
 *
 * Undrawn profit never goes below zero: once a loss has eaten it, the rest of
 * the loss comes out of capital. Reporting it as a negative balance instead
 * would leave the capital looking whole, as if nothing had been lost.
 */
export function standing(m: { capital: bigint; taken: bigint }, entitled: bigint) {
  const net = entitled - m.taken;
  return { undrawn: maxPaisa(net, ZERO), capital: m.capital + minPaisa(net, ZERO) };
}

/** What leaving today is worth (৩.১২): capital, plus or minus the result, less paid. */
export function exitValue(capital: bigint, entitled: bigint, paid: bigint): bigint {
  return maxPaisa(capital + entitled - paid, ZERO);
}

/**
 * Taking part of the money out: undrawn profit first, then capital.
 *
 * The capital that leaves takes its own part of the running profit or loss
 * with it, for good. `num/den` is what the rest keeps.
 */
export function partialWithdrawal(
  m: { capital: bigint; taken: bigint },
  result: Running & { entitled: bigint },
  amount: bigint,
) {
  const now = standing(m, result.entitled);
  const value = now.undrawn + now.capital;
  if (amount <= ZERO) throw new Error("Nothing to take out");
  if (amount > value) throw new Error("More than there is");
  const profitPart = minPaisa(amount, now.undrawn);
  const capitalPart = amount - profitPart;
  const takenNow = m.taken + profitPart;
  if (capitalPart === ZERO) {
    return {
      profitPart,
      capitalPart,
      num: BigInt(1),
      den: BigInt(1),
      capital: m.capital,
      taken: takenNow,
      finalised: ZERO,
    };
  }
  const den = now.capital;
  const num = now.capital - capitalPart;
  const kept = rated(keep(result, num, den));
  const taken = mulDiv(takenNow, num, den);
  // Whatever rounding there is lands in the capital base, so what is left is
  // worth exactly what it was worth less what was taken.
  const capital = num - kept + taken;
  return {
    profitPart,
    capitalPart,
    num,
    den,
    capital,
    taken,
    finalised: result.entitled - kept,
  };
}
