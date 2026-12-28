import { describe, expect, it } from "vitest";
import { addDays, cycleDates, DEFAULT_TERMS, rateOf, validateContract } from "./contract-rules";
import { p } from "./testkit";

const ok = {
  kind: "POOL_MUDARABA" as const,
  capital: p(200_000),
  profitShareOfOwnBps: 5000,
  startDay: "2027-01-01",
  endDay: "2028-01-01",
  terms: DEFAULT_TERMS,
};
const fields = (c: Parameters<typeof validateContract>[0]) => validateContract(c).map((b) => b.field);

describe("cycle dates", () => {
  it("ends the last, shorter cycle on the contract's own last day", () => {
    expect(cycleDates("2027-01-01", "2028-01-01", 90)).toEqual([
      "2027-04-01",
      "2027-06-30",
      "2027-09-28",
      "2027-12-27",
      "2028-01-01",
    ]);
    expect(cycleDates("2027-01-01", "2027-12-27", 90)).toHaveLength(4);
  });
  it("handles a week, a month's last day, a leap year and a cycle past the end", () => {
    expect(cycleDates("2027-01-01", "2027-01-15", 7)).toEqual(["2027-01-08", "2027-01-15"]);
    expect(addDays("2027-01-31", 28)).toBe("2027-02-28");
    expect(addDays("2028-02-28", 1)).toBe("2028-02-29");
    expect(cycleDates("2027-01-01", "2027-02-01", 90)).toEqual(["2027-02-01"]);
    expect(() => cycleDates("2027-01-01", "2027-01-01", 90)).toThrow();
    expect(() => addDays("2027-02-30", 1)).toThrow();
  });
});

describe("what a contract may say", () => {
  it("accepts the defaults", () => expect(validateContract(ok)).toEqual([]));
  it("refuses the wrong rate box, or none, or an impossible one", () => {
    expect(fields({ ...ok, profitShareOfTotalBps: 1000 })).toEqual(["profitShareOfTotalBps"]);
    expect(fields({ ...ok, profitShareOfOwnBps: null })).toEqual(["profitShareOfOwnBps"]);
    expect(fields({ ...ok, profitShareOfOwnBps: 10_001 })).toEqual(["profitShareOfOwnBps"]);
    expect(() => rateOf({ profitShareOfOwnBps: 1, profitShareOfTotalBps: 1 })).toThrow();
    expect(() => rateOf({})).toThrow();
  });
  it("holds a sleeping musharaka partner to their share of capital", () => {
    const m = {
      ...ok,
      kind: "MUSHARAKA" as const,
      capital: p(100_000),
      totalCapital: p(500_000),
      profitShareOfOwnBps: null,
    };
    expect(fields({ ...m, profitShareOfTotalBps: 2500 })).toEqual(["profitShareOfTotalBps"]);
    expect(fields({ ...m, profitShareOfTotalBps: 2000 })).toEqual([]);
    expect(fields({ ...m, profitShareOfTotalBps: 2500, investorWorks: true })).toEqual([]);
  });
  it("checks every setting's range", () => {
    const bad = (terms: Partial<typeof DEFAULT_TERMS>) =>
      fields({ ...ok, terms: { ...DEFAULT_TERMS, ...terms } });
    expect(bad({ settlementEveryDays: 6 })).toEqual(["settlementEveryDays"]);
    expect(bad({ settlementEveryDays: 367 })).toEqual(["settlementEveryDays"]);
    expect(bad({ settlementEveryDays: 45.5 })).toEqual(["settlementEveryDays"]);
    expect(bad({ payoutMode: "ACCUMULATE", payoutEveryDays: 30 })).toEqual(["payoutEveryDays"]);
    expect(bad({ disputeDays: 0 })).toEqual(["disputeDays"]);
    expect(bad({ shareToleranceBps: 501 })).toEqual(["shareToleranceBps"]);
    expect(fields({ ...ok, endDay: "2027-01-01" })).toEqual(["endDay"]);
  });
});
