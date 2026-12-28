import { ZERO, absPaisa, sumPaisa } from "./paisa";

/**
 * The second way to the same answer (৩.১০, ধাপ ৩).
 *
 * Profit says what the business should be holding; the shelf and the till say
 * what it is holding. They are worked out from different records, so when they
 * agree neither has gone wrong, and when they don't the gap has a reason worth
 * reading before anyone is paid.
 */
export type ReconcileInput = {
  /** Capital and undrawn profit of everybody in the pool. */
  ledger: bigint;
  /** The valuation, before anybody's undrawn profit is taken off it. */
  actual: bigint;
  /** Gaps with a known reason: how much more (or less) the shelf shows. */
  causes: { key: string; amount: bigint }[];
};

export type Reconciliation = {
  ledger: bigint;
  actual: bigint;
  difference: bigint;
  causes: { key: string; amount: bigint }[];
  unexplained: bigint;
  matches: boolean;
};

export function poolReconcile(input: ReconcileInput): Reconciliation {
  const causes = input.causes.filter((c) => c.amount !== ZERO);
  const difference = input.actual - input.ledger;
  const unexplained = difference - sumPaisa(causes.map((c) => c.amount));
  return {
    ledger: input.ledger,
    actual: input.actual,
    difference,
    causes,
    unexplained,
    // A taka of rounding across a few hundred average costs is not a finding.
    matches: absPaisa(unexplained) <= BigInt(100),
  };
}
