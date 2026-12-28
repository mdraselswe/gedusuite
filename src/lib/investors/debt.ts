import { ZERO, fromPaisa, splitPaisa, sumPaisa } from "./paisa";

/**
 * Money the business owes outright (৩.৭): a fixed price for goods bought on
 * time, or a loan with nothing on top. Pure.
 */

/** Murabaha, in the order it has to happen. A later step can't be dated before an earlier one. */
export const MURABAHA_STEPS = ["requestedDay", "boughtDay", "possessedDay", "soldDay", "stockedDay"] as const;
export type MurabahaStep = (typeof MURABAHA_STEPS)[number];
export const STEP_LABEL: Record<MurabahaStep, string> = {
  requestedDay: "মাল কেনার ইচ্ছা জানালেন",
  boughtDay: "অর্থদাতা মাল কিনলেন",
  possessedDay: "অর্থদাতা মাল নিজের দখলে নিলেন",
  soldDay: "আপনার কাছে বাকিতে বিক্রি করলেন",
  stockedDay: "মাল স্টকে উঠল",
};

export type StepDays = Partial<Record<MurabahaStep, string | null>>;

/** The step that is open now, or null when all are done. */
export function nextStep(d: StepDays): MurabahaStep | null {
  return MURABAHA_STEPS.find((s) => !d[s]) ?? null;
}

/** Why a step can't be taken on this day, or null. */
export function stepProblem(d: StepDays, step: MurabahaStep, day: string, today: string): string | null {
  const open = nextStep(d);
  if (open !== step) return open ? `আগে এই ধাপ: ${STEP_LABEL[open]}` : "সব ধাপ শেষ";
  if (day > today) return "সামনের তারিখ দেওয়া যায় না";
  const before = d[MURABAHA_STEPS[MURABAHA_STEPS.indexOf(step) - 1]];
  if (before && day < before) return "আগের ধাপের তারিখের আগে হতে পারে না";
  return null;
}

/** Equal parts that add up to the whole; the odd paisa go on the first ones. */
export function installments(total: bigint, count: number): bigint[] {
  if (!Number.isInteger(count) || count < 1) throw new Error("At least one instalment");
  return splitPaisa(total, Array.from({ length: count }, () => BigInt(1)));
}

/** Rows of stock whose cost comes to exactly the price agreed. */
export function stockRows(total: bigint, quantity: number): { quantity: number; unitCost: bigint }[] {
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("At least one piece");
  const base = total / BigInt(quantity);
  const dearer = Number(total % BigInt(quantity));
  return [
    { quantity: dearer, unitCost: base + BigInt(1) },
    { quantity: quantity - dearer, unitCost: base },
  ].filter((r) => r.quantity > 0);
}

export type DebtMove = { type: "RECEIVED" | "REPAID" | "WAIVED"; amount: bigint };

/** What is still owed. Lateness never adds to it. */
export function debtLeft(owed: bigint, moves: readonly DebtMove[]): bigint {
  return owed - sumPaisa(moves.filter((m) => m.type !== "RECEIVED").map((m) => m.amount));
}

/** Why a repayment or a discount can't be recorded, or null. */
export function repayProblem(left: bigint, amount: bigint): string | null {
  if (amount <= ZERO) return "অঙ্ক শূন্যের বেশি হতে হবে";
  if (amount > left) return `বাকি আছে ${fromPaisa(left).toFixed(2)}। এর বেশি দেওয়া যায় না, দেরি হলেও বাড়তি কিছু যোগ হয় না।`;
  return null;
}

/** Which instalments are covered, oldest first, and the first that isn't. */
export function installmentState(plan: readonly { dueDay: string; amount: bigint }[], moves: readonly DebtMove[]) {
  let paid = sumPaisa(moves.filter((m) => m.type !== "RECEIVED").map((m) => m.amount));
  return plan.map((i) => {
    const got = paid < i.amount ? paid : i.amount;
    paid -= got;
    return { ...i, paid: got, left: i.amount - got };
  });
}
