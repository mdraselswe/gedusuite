/**
 * Exact money for the investor engine.
 *
 * The rest of the app works in taka as JavaScript numbers and rounds to two
 * places. That is fine for one figure at a time; it is not fine for a division
 * whose parts have to add back up to the whole, over a ledger that runs for
 * years. In here every amount is a whole number of paisa in a BigInt, so a sum
 * is a sum and nothing drifts.
 *
 * Numbers cross this border in exactly two places: `toPaisa` on the way in,
 * `fromPaisa` on the way out.
 */

/** 100% in basis points. */
export const FULL_BPS = 10_000;

type DecimalLike = { toString(): string };

/** Taka to paisa. Accepts a number, a numeric string, or a Prisma Decimal. */
export function toPaisa(value: number | string | DecimalLike): bigint {
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("Not a money amount");
    // Same nudge as round2: 1.005 is stored a hair under and must still go up.
    const magnitude = Math.round((Math.abs(value) + Number.EPSILON) * 100);
    return BigInt(value < 0 ? -magnitude : magnitude);
  }
  const text = value.toString().trim();
  const m = /^(-?)(\d+)(?:\.(\d+))?$/.exec(text);
  if (!m) throw new Error("Not a money amount");
  const decimals = (m[3] ?? "").padEnd(3, "0");
  let paisa = BigInt(m[2]) * BigInt(100) + BigInt(decimals.slice(0, 2));
  if (decimals[2] >= "5") paisa += BigInt(1);
  return m[1] ? -paisa : paisa;
}

/** Paisa to taka, for the screen and for Decimal(12,2) columns. */
export function fromPaisa(paisa: bigint): number {
  const n = Number(paisa) / 100;
  return n === 0 ? 0 : n;
}

export const ZERO = BigInt(0);
export const maxPaisa = (a: bigint, b: bigint) => (a > b ? a : b);
export const minPaisa = (a: bigint, b: bigint) => (a < b ? a : b);
export const absPaisa = (a: bigint) => (a < ZERO ? -a : a);
export const sumPaisa = (list: Iterable<bigint>) => {
  let total = ZERO;
  for (const n of list) total += n;
  return total;
};

/** `value × num ÷ den`, to the nearest paisa; a half goes away from zero. */
export function mulDiv(value: bigint, num: bigint, den: bigint): bigint {
  if (den <= ZERO) throw new Error("Cannot divide by zero");
  const product = value * num;
  const negative = product < ZERO;
  const magnitude = negative ? -product : product;
  const rounded = (magnitude * BigInt(2) + den) / (den * BigInt(2));
  return negative ? -rounded : rounded;
}

/**
 * Divide an amount by weights so the parts add up to it exactly.
 *
 * Largest remainder: everyone gets the whole paisa they are due, and the few
 * left over go to whoever was cut the most. A tie goes to whoever comes first,
 * so the same input always gives the same answer. A loss is divided the way
 * the same profit would be, with the sign put back afterwards.
 */
export function splitPaisa(total: bigint, weights: readonly bigint[]): bigint[] {
  if (weights.some((w) => w < ZERO)) throw new Error("A weight cannot be negative");
  const sum = sumPaisa(weights);
  if (sum === ZERO) {
    if (total === ZERO) return weights.map(() => ZERO);
    throw new Error("Nothing to divide by: every weight is zero");
  }
  const negative = total < ZERO;
  const magnitude = negative ? -total : total;
  const parts = weights.map((w, index) => {
    const product = magnitude * w;
    return { index, whole: product / sum, rest: product % sum };
  });
  let left = magnitude - sumPaisa(parts.map((p) => p.whole));
  const order = [...parts].sort((a, b) =>
    a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1,
  );
  for (const part of order) {
    if (left === ZERO) break;
    part.whole += BigInt(1);
    left -= BigInt(1);
  }
  return parts.map((p) => (negative ? -p.whole : p.whole));
}
