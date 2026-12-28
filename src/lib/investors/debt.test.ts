import { describe, expect, it } from "vitest";
import { MURABAHA_STEPS, debtLeft, installmentState, installments, nextStep, repayProblem, stepProblem, stockRows } from "./debt";
import { sumPaisa } from "./paisa";
import { p, seeded, t } from "./testkit";

describe("debts: the guide's examples", () => {
  it("দ-১: 1,10,000 in three parts", () => {
    expect(installments(p(110000), 3).map(t)).toEqual([36666.67, 36666.67, 36666.66]);
  });
  it("দ-২, দ-৩, দ-৪: what the goods sell for, and lateness, never touch the debt", () => {
    const cost = sumPaisa(stockRows(p(110000), 300).map((r) => r.unitCost * BigInt(r.quantity)));
    expect(t(p(150000) - cost - p(20000))).toBe(20000);
    expect(t(p(90000) - cost)).toBe(-20000);
    expect(t(debtLeft(p(110000), []))).toBe(110000);
  });
  it("দ-৫: borrow 50,000, give back 20,000", () => {
    expect(t(debtLeft(p(50000), [{ type: "RECEIVED", amount: p(50000) }, { type: "REPAID", amount: p(20000) }]))).toBe(30000);
  });
  it("300 pieces for 1,10,000, to the paisa", () => {
    expect(stockRows(p(110000), 300).map((r) => [r.quantity, t(r.unitCost)])).toEqual([[200, 366.67], [100, 366.66]]);
  });
});

describe("debts: the rules", () => {
  it("takes the steps in order, each on or after the last", () => {
    const d: Record<string, string> = {};
    MURABAHA_STEPS.forEach((s, i) => {
      expect(nextStep(d)).toBe(s);
      for (const later of MURABAHA_STEPS.slice(i + 1)) expect(stepProblem(d, later, "2027-01-20", "2027-02-01")).not.toBeNull();
      if (i) expect(stepProblem(d, s, "2027-01-09", "2027-02-01")).not.toBeNull();
      expect(stepProblem(d, s, "2027-02-02", "2027-02-01")).not.toBeNull();
      expect(stepProblem(d, s, `2027-01-1${i}`, "2027-02-01")).toBeNull();
      d[s] = `2027-01-1${i}`;
    });
    expect(nextStep(d)).toBeNull();
  });
  it("never takes back more than is owed", () => {
    expect(repayProblem(p(100), p(100))).toBeNull();
    expect(repayProblem(p(100), p(100.01))).not.toBeNull();
    expect(repayProblem(p(100), p(0))).not.toBeNull();
  });
  it("fills instalments oldest first", () => {
    const plan = [{ dueDay: "a", amount: p(40) }, { dueDay: "b", amount: p(60) }];
    expect(installmentState(plan, [{ type: "REPAID", amount: p(50) }]).map((x) => t(x.left))).toEqual([0, 50]);
  });
  it("splits any price over any number, exactly", () => {
    const r = seeded(5);
    for (let i = 0; i < 2000; i++) {
      const total = BigInt(r.int(1, 1e9));
      const q = r.int(1, 5000);
      const rows = stockRows(total, q);
      expect(rows.reduce((s, x) => s + x.quantity, 0)).toBe(q);
      expect(sumPaisa(rows.map((x) => x.unitCost * BigInt(x.quantity)))).toBe(total);
      const parts = installments(total, r.int(1, 48));
      expect(sumPaisa(parts)).toBe(total);
      expect(parts[0] - parts[parts.length - 1] <= BigInt(1)).toBe(true);
    }
  });
});
