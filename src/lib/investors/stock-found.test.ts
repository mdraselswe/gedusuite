import { describe, expect, it } from "vitest";
import { stockFixes, type CountRow } from "./stock-found";

let n = 0;
const row = (day: string, type: string, delta: number, productVariantId = "v"): CountRow => {
  const at = new Date(`${day}T06:00:00.000Z`);
  return { id: `a${++n}`, productVariantId, type, delta, date: at, createdAt: new Date(at.getTime() + n) };
};
const said = (rows: CountRow[]) => stockFixes(rows).map((f) => [f.quantity, f.lost?.day ?? null]);

describe("stock put right by hand", () => {
  it("undoes the oldest loss first, and the rest is the owners'", () => {
    expect(said([row("2027-01-01", "LOST", -3), row("2027-01-02", "DAMAGED", -2), row("2027-01-05", "CORRECTION", 8)]))
      .toEqual([[3, "2027-01-01"], [2, "2027-01-02"], [3, null]]);
  });
  it("never undoes a loss still to come, a gift, or another product's", () => {
    expect(said([row("2027-01-01", "CORRECTION", 4), row("2027-01-02", "LOST", -4)])).toEqual([[4, null]]);
    expect(said([row("2027-01-01", "GIFT", -4), row("2027-01-02", "CORRECTION", 4)])).toEqual([[4, null]]);
    expect(said([row("2027-01-01", "LOST", -4, "w"), row("2027-01-02", "CORRECTION", 4)])).toEqual([[4, null]]);
  });
  it("counted down again takes back the same things, and comes to what was counted", () => {
    const rows = [row("2027-01-01", "LOST", -3), row("2027-01-02", "CORRECTION", 5), row("2027-01-03", "CORRECTION", -4), row("2027-01-04", "CORRECTION", 2), row("2027-01-05", "CORRECTION", -9)];
    const fixes = stockFixes(rows);
    expect(fixes.reduce((s, f) => s + f.quantity, 0)).toBe(5 - 4 + 2 - 9);
    const back = fixes.filter((f) => f.lost).reduce((s, f) => s + f.quantity, 0);
    expect(back).toBe(0);
    expect(said(rows).slice(0, 4)).toEqual([[3, "2027-01-01"], [2, null], [-2, "2027-01-01"], [-2, null]]);
  });
});
