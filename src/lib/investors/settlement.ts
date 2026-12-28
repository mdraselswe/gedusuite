import { addDays, dayNumber, daysBetween, payoutDue, type PayoutMode } from "./contract-rules";
import { explainChange } from "./entitlement";
import { ZERO, maxPaisa, minPaisa } from "./paisa";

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
