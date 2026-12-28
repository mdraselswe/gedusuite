import { describe, expect, it } from "vitest";
import {
  entitlement,
  exitValue,
  explainChange,
  partialWithdrawal,
  periodEntitlement,
  poolEntitlements,
  standing,
  type ContractMoney,
  type Era,
  type Terms,
} from "./entitlement";
import { payoutDue } from "./contract-rules";
import { ZERO, sumPaisa } from "./paisa";
import { p, seeded, t } from "./testkit";

const OWNERS = p(73_493.79);
const own = (bps: number) => ({ of: "OWN" as const, bps });
const batch: Terms = { capital: p(100_000), totalCapital: p(100_000), rate: own(4000) };
const pool5: Terms = { capital: p(100_000), totalCapital: p(500_000), rate: own(6000) };
const two: Terms = { capital: p(200_000), totalCapital: p(273_493.79), rate: own(5000) };

function run(eras: Era[], money: (Partial<ContractMoney> & { contractId: string; capital: bigint })[]) {
  const r = poolEntitlements(
    eras,
    money.map((m) => ({ taken: ZERO, stopsAtCapital: true, ...m })),
  );
  return { ...r, of: (id: string) => t(r.contracts.get(id)!.total) };
}

describe("worked examples from the guide (৩.৬)", () => {
  it("ক-১, ক-২: one batch, one investor", () => {
    expect(t(entitlement(batch, p(30_000)))).toBe(12_000);
    expect(t(entitlement(batch, p(-20_000)))).toBe(-20_000);
  });

  it("ক-৩, ক-৪: a loss is refilled before any profit is shared", () => {
    expect(t(entitlement(batch, p(-10_000)))).toBe(-10_000);
    const february = periodEntitlement(batch, p(15_000), p(-10_000));
    expect(t(february)).toBe(16_000);
    const told = explainChange(entitlement(batch, p(15_000)), entitlement(batch, p(-10_000)));
    expect([t(told.refilled), t(told.profit), t(told.loss)]).toEqual([10_000, 6_000, 0]);
  });

  it("ক-৫, ক-৬: a fifth of the business at 60%", () => {
    expect(t(entitlement(pool5, p(50_000)))).toBe(6_000);
    expect(t(entitlement(pool5, p(-50_000)))).toBe(-10_000);
  });

  it("ক-১০, ক-১১: two investors in one batch", () => {
    const parts = [
      { contractId: "a", capital: p(60_000), rate: own(4000) },
      { contractId: "b", capital: p(40_000), rate: own(5000) },
    ];
    const money = [
      { contractId: "a", capital: p(60_000) },
      { contractId: "b", capital: p(40_000) },
    ];
    const up = run([{ profit: p(30_000), ownersCapital: ZERO, parts }], money);
    expect([up.of("a"), up.of("b"), t(up.owners)]).toEqual([7_200, 6_000, 16_800]);
    const down = run([{ profit: p(-20_000), ownersCapital: ZERO, parts }], money);
    expect([down.of("a"), down.of("b"), t(down.owners)]).toEqual([-12_000, -8_000, 0]);
  });

  it("ক-১২: the investor's loss stops at their capital", () => {
    const r = run(
      [
        {
          profit: p(-120_000),
          ownersCapital: ZERO,
          parts: [{ contractId: "a", capital: p(100_000), rate: own(4000) }],
        },
      ],
      [{ contractId: "a", capital: p(100_000) }],
    );
    expect([r.of("a"), t(r.owners)]).toEqual([-100_000, -20_000]);
  });

  it("ক-১৩: the odd paisa goes somewhere definite", () => {
    const parts = ["a", "b"].map((contractId) => ({ contractId, capital: p(100), rate: own(5000) }));
    const r = run(
      [{ profit: p(-100), ownersCapital: p(100), parts }],
      parts.map((x) => ({ contractId: x.contractId, capital: x.capital })),
    );
    expect([r.of("a"), r.of("b"), t(r.owners)]).toEqual([-33.34, -33.33, -33.33]);
  });
});

describe("four cycles (৩.১১) and leaving early (৩.১২)", () => {
  it("pays the same in total whether paid each cycle or saved up", () => {
    let cumulative = ZERO;
    let paid = ZERO;
    const changes: number[] = [];
    const payments: number[] = [];
    let last = ZERO;
    for (const result of [30_000, -10_000, 20_000, 40_000]) {
      cumulative += p(result);
      const now = entitlement(two, cumulative);
      changes.push(t(now - last));
      const due = payoutDue("PAY_EACH", now, paid);
      payments.push(t(due));
      paid += due;
      last = now;
    }
    expect(changes).toEqual([10_969.17, -3_656.39, 7_312.78, 14_625.56]);
    expect(payments).toEqual([10_969.17, 0, 3_656.39, 14_625.56]);
    expect(t(paid)).toBe(29_251.12);
    expect(t(payoutDue("ACCUMULATE", last, ZERO, true))).toBe(29_251.12);
    expect(payoutDue("ACCUMULATE", last, ZERO)).toBe(ZERO);
    expect(payoutDue("REINVEST", last, ZERO, true)).toBe(ZERO);
  });

  it("values an exit after a profit and after a loss", () => {
    const cap = p(200_000);
    const up = entitlement(two, p(20_000));
    const down = entitlement(two, p(-20_000));
    const paid = p(10_969.17);
    expect(t(exitValue(cap, up, ZERO))).toBe(207_312.78);
    expect(t(exitValue(cap, up, paid))).toBe(196_343.61);
    expect(t(exitValue(cap, down, ZERO))).toBe(185_374.44);
    expect(t(exitValue(cap, down, paid))).toBe(174_405.27);
  });

  it("takes undrawn profit first, then capital, on a partial withdrawal", () => {
    const era: Era = {
      profit: p(20_000),
      ownersCapital: OWNERS,
      parts: [{ contractId: "a", capital: p(200_000), rate: own(5000) }],
    };
    const before = run([era], [{ contractId: "a", capital: p(200_000) }]);
    const w = partialWithdrawal(
      { capital: p(200_000), taken: ZERO },
      before.contracts.get("a")!,
      p(50_000),
    );
    expect(t(w.profitPart)).toBe(7_312.78);
    const after = run(
      [{ ...era, kept: [{ contractId: "a", num: w.num, den: w.den }] }],
      [{ contractId: "a", capital: w.capital, taken: w.taken, finalised: w.finalised }],
    );
    // Leaving with part of it changes nothing about what the owners made.
    expect(after.owners).toBe(before.owners);
    const left = standing(w, after.contracts.get("a")!.entitled);
    expect(t(left.capital + left.undrawn)).toBe(157_312.78);
    const share = (owners: bigint) =>
      Number((left.capital * BigInt(10_000) * BigInt(10)) / (left.capital + owners)) / 1000;
    expect(share(OWNERS)).toBeCloseTo(68.16, 1);
    expect(share(OWNERS + p(12_687.22))).toBeCloseTo(64.61, 1);
  });
});

describe("undrawn profit is not capital (৩.৩)", () => {
  const era = (profit: number, ownersCapital = OWNERS, capital = p(200_000)): Era => ({
    profit: p(profit),
    ownersCapital,
    parts: [{ contractId: "a", capital, rate: own(5000) }],
  });
  it("keeps the ratio when one side draws and the other does not", () => {
    const r = run([era(30_000), era(30_000)], [{ contractId: "a", capital: p(200_000) }]);
    expect(t(r.contracts.get("a")!.total) - 10_969.17).toBeCloseTo(10_969.17, 2);
  });
  it("moves it only once the owners capitalise theirs with consent", () => {
    const r = run(
      [era(30_000), era(30_000, OWNERS + p(19_030.83))],
      [{ contractId: "a", capital: p(200_000) }],
    );
    expect(r.of("a")).toBeCloseTo(10_969.17 + 10_255.55, 2);
  });
});

describe("rules that hold for any input", () => {
  const rnd = seeded(20261229);
  const randomPool = () => {
    const n = rnd.int(1, 5);
    const parts = Array.from({ length: n }, (_, i) => ({
      contractId: `c${i}`,
      capital: BigInt(rnd.int(1, 50_000_000)),
      rate: own(rnd.int(0, 10_000)),
    }));
    return {
      parts,
      ownersCapital: BigInt(rnd.int(0, 50_000_000)),
      money: parts.map((x) => ({ contractId: x.contractId, capital: x.capital })),
    };
  };

  it("adds up, keeps signs, and divides a loss by capital whatever the rate", () => {
    for (let i = 0; i < 3000; i++) {
      const { parts, ownersCapital, money } = randomPool();
      const profit = BigInt(rnd.int(-20_000_000, 20_000_000));
      const r = run([{ profit, ownersCapital, parts }], money);
      const values = parts.map((x) => r.contracts.get(x.contractId)!.total);
      expect(sumPaisa(values) + r.owners).toBe(profit);
      for (const v of [...values, r.owners]) {
        if (profit >= ZERO) expect(v >= -BigInt(parts.length)).toBe(true);
        if (profit <= ZERO) expect(v <= ZERO).toBe(true);
      }
      if (profit < ZERO) {
        const other = parts.map((x) => ({ ...x, rate: own(rnd.int(0, 10_000)) }));
        const again = run([{ profit, ownersCapital, parts: other }], money);
        expect(parts.map((x) => again.contracts.get(x.contractId)!.total)).toEqual(values);
      }
    }
  });

  it("never gives less for more profit, bar a rounding paisa", () => {
    for (let i = 0; i < 1500; i++) {
      const { parts, ownersCapital, money } = randomPool();
      const low = BigInt(rnd.int(-20_000_000, 20_000_000));
      const high = low + BigInt(rnd.int(0, 5_000_000));
      const a = run([{ profit: low, ownersCapital, parts }], money);
      const b = run([{ profit: high, ownersCapital, parts }], money);
      for (const x of parts) {
        const before = a.contracts.get(x.contractId)!.total;
        expect(b.contracts.get(x.contractId)!.total >= before - BigInt(1)).toBe(true);
      }
    }
  });

  it("comes to the same total in one cycle or in ten", () => {
    for (let i = 0; i < 500; i++) {
      const terms: Terms = {
        capital: BigInt(rnd.int(1, 20_000_000)),
        totalCapital: BigInt(rnd.int(20_000_000, 60_000_000)),
        rate: own(rnd.int(0, 10_000)),
      };
      let sum = ZERO;
      let at = ZERO;
      for (let k = 0; k < 10; k++) {
        const next = at + BigInt(rnd.int(-1_000_000, 1_500_000));
        sum += periodEntitlement(terms, next, at);
        at = next;
      }
      expect(sum).toBe(entitlement(terms, at));
    }
  });

  it("a partial withdrawal is worth exactly what was taken, in profit or loss", () => {
    for (let i = 0; i < 1500; i++) {
      const capital = BigInt(rnd.int(100_000, 30_000_000));
      const era: Era = {
        profit: BigInt(rnd.int(-3_000_000, 5_000_000)),
        ownersCapital: BigInt(rnd.int(3_000_000, 30_000_000)),
        parts: [{ contractId: "a", capital, rate: own(rnd.int(0, 10_000)) }],
      };
      const r = run([era], [{ contractId: "a", capital }]).contracts.get("a")!;
      const m = { capital, taken: r.entitled > ZERO && rnd.chance(0.5) ? r.entitled : ZERO };
      const now = standing(m, r.entitled);
      const value = now.capital + now.undrawn;
      if (value < BigInt(2)) continue;
      const amount = (value * BigInt(rnd.int(1, 99))) / BigInt(100) || BigInt(1);
      const w = partialWithdrawal(m, r, amount);
      const after = run(
        [{ ...era, kept: [{ contractId: "a", num: w.num, den: w.den }] }],
        [{ contractId: "a", capital: w.capital, taken: w.taken, finalised: w.finalised }],
      ).contracts.get("a")!;
      const left = standing(w, after.entitled);
      expect(left.capital + left.undrawn).toBe(value - amount);
      expect(after.total).toBe(r.total);
    }
  });

  it("PAY_EACH and ACCUMULATE end at the same money", () => {
    for (let i = 0; i < 500; i++) {
      let at = ZERO;
      let paid = ZERO;
      for (let k = 0; k < rnd.int(1, 12); k++) {
        at += BigInt(rnd.int(-1_500_000, 2_000_000));
        paid += payoutDue("PAY_EACH", entitlement(two, at), paid);
      }
      const e = entitlement(two, at);
      const each = paid + exitValue(two.capital, e, paid);
      expect(each).toBe(exitValue(two.capital, e, ZERO));
    }
  });

  it("holds at the edges: nothing, one paisa, the largest amount, 0% and 100%", () => {
    const big = p(9_999_999_999.99);
    for (const bps of [0, 5000, 10_000]) {
      for (const profit of [ZERO, p(0.01), p(-0.01), big, -big]) {
        const parts = [{ contractId: "a", capital: big, rate: own(bps) }];
        const r = run([{ profit, ownersCapital: big, parts }], [{ contractId: "a", capital: big }]);
        expect(r.contracts.get("a")!.total + r.owners).toBe(profit);
        if (bps === 0 && profit > ZERO) expect(r.contracts.get("a")!.total).toBe(ZERO);
      }
    }
  });
});
