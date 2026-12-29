import { addDays, dayNumber, daysBetween, payoutDue, type PayoutMode } from "./contract-rules";
import { explainChange } from "./entitlement";
import { ZERO, maxPaisa, minPaisa, sumPaisa } from "./paisa";

/** When a contract's cycles fall and what one of them comes to (৩.১১). */

export type TermsRow = {
  effectiveDay: string | null;
  settlementEveryDays: number;
  payoutMode: PayoutMode;
  payoutEveryDays: number;
  disputeDays: number;
};

/** The terms in force for a cycle that begins on this day. */
export function termsOn<T extends { effectiveDay: string | null }>(rows: readonly T[], cycleStart: string): T {
  let found = rows[0];
  for (const r of rows) if (r.effectiveDay === null || r.effectiveDay <= cycleStart) found = r;
  return found;
}

export type Cycle = { day: string; payout: boolean; terms: TermsRow };

/**
 * Every settlement day of a contract, walking from its start.
 *
 * Each cycle uses the terms in force the day it began, so changing them moves
 * later dates and no earlier one. Being late with one doesn't shift the next.
 */
export function schedule(
  c: { startDay: string | null; endDay: string | null },
  terms: readonly TermsRow[],
): Cycle[] {
  if (!c.startDay || !c.endDay) return [];
  const out: Cycle[] = [];
  let at = c.startDay;
  let lastPayout = c.startDay;
  while (at < c.endDay) {
    const t = termsOn(terms, at);
    let next = addDays(at, t.settlementEveryDays);
    if (dayNumber(next) > dayNumber(c.endDay)) next = c.endDay;
    const payout =
      t.payoutMode === "PAY_EACH" ||
      (t.payoutMode === "ACCUMULATE" && (next === c.endDay || daysBetween(lastPayout, next) >= t.payoutEveryDays));
    if (payout) lastPayout = next;
    out.push({ day: next, payout, terms: t });
    at = next;
  }
  return out;
}

/** The first one not settled yet. Null once the last is done. */
export function nextCycle(
  c: { startDay: string | null; endDay: string | null },
  terms: readonly TermsRow[],
  settledUpTo: string | null,
): Cycle | null {
  return schedule(c, terms).find((s) => !settledUpTo || s.day > settledUpTo) ?? null;
}

/** One cycle's figures, from cumulative totals. Nothing is divided here. */
export function settle(input: {
  total: bigint;
  previousTotal: bigint;
  undrawn: bigint;
  /** What is still undrawn today, when the ratio has changed since the cycle's day. */
  undrawnNow: bigint;
  mode: PayoutMode;
  isPayoutDay: boolean;
}) {
  const payable = maxPaisa(minPaisa(input.undrawn, input.undrawnNow), ZERO);
  return {
    ...explainChange(input.total, input.previousTotal),
    payable,
    due: payoutDue(input.mode, payable, ZERO, input.isPayoutDay),
  };
}

export type AckState = "NOT_SENT" | "WAITING" | "ACCEPTED" | "SILENT" | "DISPUTED";

/** The first day a silent investor's statement counts as accepted. */
export const silentFrom = (sentDay: string, disputeDays: number) => addDays(sentDay, disputeDays + 1);

/** Whether an objection made on a day came after its time was up (৩.১১). */
export const tooLate = (ack: { sentDay: string; disputeDays: number }, day: string) => day >= silentFrom(ack.sentDay, ack.disputeDays);

export function ackState(
  ack: { sentDay: string; disputeDays: number; answer: string | null; resolvedDay: string | null } | null,
  today: string,
): AckState {
  if (!ack) return "NOT_SENT";
  if (ack.answer === "ACCEPTED") return "ACCEPTED";
  if (ack.answer === "DISPUTED" && !ack.resolvedDay) return "DISPUTED";
  return today >= silentFrom(ack.sentDay, ack.disputeDays) ? "SILENT" : "WAITING";
}

/** How much may be handed over: the disputed part waits, the rest doesn't. */
export function payableNow(input: {
  payable: bigint;
  paid: bigint;
  ack: Parameters<typeof ackState>[0] & { disputedAmount?: bigint | null } | null;
  today: string;
}): bigint {
  const state = ackState(input.ack, input.today);
  if (state === "NOT_SENT" || state === "WAITING") return ZERO;
  const left = input.payable - input.paid;
  if (state !== "DISPUTED") return maxPaisa(left, ZERO);
  // Their silence period covers the part they didn't dispute.
  if (input.today < silentFrom(input.ack!.sentDay, input.ack!.disputeDays)) return ZERO;
  return maxPaisa(left - (input.ack!.disputedAmount ?? ZERO), ZERO);
}

export type CashClaim = { contractId: string; /** All they were owed. */ whole: bigint; paid: bigint };

/**
 * Cash among everybody leaving, in proportion to what each is owed and not to
 * who asked first (৩.১২). What they have already had counts, so it comes to
 * the same whoever is paid first.
 */
export function fairCash(cash: bigint, claims: readonly CashClaim[]): Map<string, bigint> {
  const left = (c: CashClaim) => maxPaisa(c.whole - c.paid, ZERO);
  if (cash >= sumPaisa(claims.map(left))) return new Map(claims.map((c) => [c.contractId, left(c)]));
  const out = new Map(claims.map((c) => [c.contractId, ZERO]));
  let open = claims.filter((c) => left(c) > ZERO);
  while (open.length && cash > ZERO) {
    const pot = cash + sumPaisa(open.map((c) => c.paid));
    const whole = sumPaisa(open.map((c) => c.whole));
    // Somebody who has had more than their part so far waits for the others.
    const behind = open.filter((c) => c.paid * whole < pot * c.whole);
    if (behind.length === open.length) {
      for (const c of open) out.set(c.contractId, minPaisa((pot * c.whole) / whole - c.paid, left(c)));
      break;
    }
    open = behind;
  }
  return out;
}
