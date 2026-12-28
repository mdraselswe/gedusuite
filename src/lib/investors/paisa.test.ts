import { describe, expect, it } from "vitest";
import { fromPaisa, mulDiv, splitPaisa, sumPaisa, toPaisa, ZERO } from "./paisa";
import { seeded } from "./testkit";

describe("paisa", () => {
  it("reads numbers, strings and decimals the same way", () => {
    for (const [v, want] of [
      [1.005, 101],
      [-1.005, -101],
      ["1.005", 101],
      ["73493.79", 7349379],
      ["-0.5", -50],
      [0.1 + 0.2, 30],
      ["9999999999.99", 999999999999],
      [{ toString: () => "12" }, 1200],
    ] as const) {
      expect(toPaisa(v)).toBe(BigInt(want));
    }
    expect(fromPaisa(BigInt(7349379))).toBe(73493.79);
    expect(Object.is(fromPaisa(ZERO), 0)).toBe(true);
    expect(() => toPaisa("৳5")).toThrow();
    expect(() => toPaisa(NaN)).toThrow();
  });

  it("splits without losing or inventing a paisa", () => {
    const three = [1, 1, 1].map(BigInt);
    expect(splitPaisa(BigInt(10000), three).map(Number)).toEqual([3334, 3333, 3333]);
    expect(splitPaisa(BigInt(-10000), three).map(Number)).toEqual([-3334, -3333, -3333]);
    expect(() => splitPaisa(BigInt(1), [ZERO])).toThrow();
    const rnd = seeded(7);
    for (let i = 0; i < 3000; i++) {
      const total = BigInt(rnd.int(-1e9, 1e9));
      const weights = Array.from({ length: rnd.int(1, 8) }, () => BigInt(rnd.int(0, 1e6)));
      weights[0] += BigInt(1);
      expect(sumPaisa(splitPaisa(total, weights))).toBe(total);
    }
  });

  it("rounds a half away from zero", () => {
    expect(mulDiv(BigInt(5), BigInt(1), BigInt(2))).toBe(BigInt(3));
    expect(mulDiv(BigInt(-5), BigInt(1), BigInt(2))).toBe(BigInt(-3));
  });
});
