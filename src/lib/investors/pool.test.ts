import { describe, expect, it } from "vitest";
import {
  claimsFit,
  easeMusharakaRates,
  maxOwnersWithdrawal,
  ownersUndrawn,
  poolStanding,
  shareBps,
  totalClaimBps,
  valuationBlockers,
  valuationLines,
  whatIf,
  withinTolerance,
} from "./pool-valuation";
import {
  badDebts,
  judgeOrder,
  poolProfit,
  salaryFor,
  tagEffect,
  unpaidOrderResult,
  type PoolOrder,
} from "./pool-profit";
import { poolReconcile } from "./pool-reconcile";
import { poolEntitlements, type ContractMoney, type Era, type EraPart } from "./entitlement";
import { ZERO, minPaisa, sumPaisa } from "./paisa";
import { addDays } from "./contract-rules";
import { p, seeded, t } from "./testkit";

const OWNERS = p(73_493.79);
const own = (bps: number) => ({ of: "OWN" as const, bps });
const ofAll = (bps: number) => ({ of: "TOTAL" as const, bps });
const A: EraPart = { contractId: "a", capital: p(200_000), rate: own(5000) };
const money = (contractId: string, capital: bigint, taken = ZERO): ContractMoney => ({
  contractId,
  capital,
  taken,
  stopsAtCapital: true,
});
const era = (profit: number, parts = [A], ownersCapital = OWNERS): Era => ({
  profit: p(profit),
  parts,
  ownersCapital,
});

describe("one pot (৩.১০)", () => {
  const a = (eras: Era[]) => {
    const r = poolEntitlements(eras, [money("a", p(200_000))]);
    return [t(r.contracts.get("a")!.total), t(r.owners)];
  };
  it("প-১ to প-৩, প-৬", () => {
    expect(a([era(30_000)])).toEqual([10_969.17, 19_030.83]);
    expect(a([era(-20_000)])).toEqual([-14_625.56, -5_374.44]);
    const now = a([era(10_000)]);
    expect(now[0] + 14_625.56).toBeCloseTo(18_281.95, 2);
    expect(now[1] + 5_374.44).toBeCloseTo(11_718.05, 2);
    expect(a([era(28_000)])).toEqual([10_237.89, 17_762.11]);
  });

  it("প-৪, প-৫: a second investor, then an old order going wrong", () => {
    const moneyBoth = [money("a", p(200_000)), money("b", p(100_000))];
    const first = poolStanding([era(-20_000)], [moneyBoth[0]], { capital: OWNERS, taken: ZERO });
    const second = (profit: number): Era => ({
      profit: p(profit),
      ownersCapital: first.owners.capital,
      parts: [
        { ...A, capital: first.contracts.get("a")!.capital },
        { contractId: "b", capital: p(100_000), rate: own(5000) },
      ],
    });
    const at = (old: number, now: number) => poolEntitlements([era(old), second(now)], moneyBoth);
    const before = at(-20_000, 0);
    const after = at(-20_000, 40_000);
    const diff = (x: typeof after, y: typeof after, id: string) =>
      t(x.contracts.get(id)!.total - y.contracts.get(id)!.total);
    expect(diff(after, before, "a")).toBe(17_800.91);
    expect(diff(after, before, "b")).toBe(5_657.81);
    expect(t(after.owners - before.owners)).toBe(16_541.28);

    const late = at(-21_000, 40_000);
    expect(diff(late, after, "a")).toBe(-365.64);
    expect(diff(late, after, "b")).toBe(0);
    expect(t(late.owners - after.owners)).toBe(-634.36);
  });

  it("প-৭: nobody drew, then B came in — the owners' profit is not capital either", () => {
    const s = poolStanding([era(30_000)], [money("a", p(200_000))], { capital: OWNERS, taken: ZERO });
    expect(t(s.assets)).toBe(303_493.79);
    expect(t(s.capital)).toBe(273_493.79);
    const next = era(30_000, [
      { ...A, capital: s.contracts.get("a")!.capital },
      { contractId: "b", capital: p(100_000), rate: own(5000) },
    ], s.owners.capital);
    expect(shareBps(p(200_000), s.capital + p(100_000))).toBe(5355);
    const r = poolEntitlements([next], [money("a", p(200_000)), money("b", p(100_000))]);
    expect(t(r.contracts.get("a")!.total)).toBe(8_032.26);
  });

  it("প-৮: a loss after undrawn profit never leaves a negative balance", () => {
    const eras = [era(30_000), era(-50_000)];
    const nobody = poolStanding(eras, [money("a", p(200_000))], { capital: OWNERS, taken: ZERO });
    expect([t(nobody.contracts.get("a")!.capital), t(nobody.owners.capital), t(nobody.assets)]).toEqual(
      [185_374.44, 68_119.35, 253_493.79],
    );
    const both = poolStanding(eras, [money("a", p(200_000), p(10_969.17))], {
      capital: OWNERS,
      taken: p(19_030.83),
    });
    expect([t(both.contracts.get("a")!.capital), t(both.owners.capital), t(both.assets)]).toEqual([
      174_405.27, 49_088.52, 223_493.79,
    ]);
    expect(ownersUndrawn({ capital: OWNERS, taken: p(19_030.83) }, nobody.owners.entitled)).toBe(ZERO);
  });

  it("whoever draws, nobody's ratio moves", () => {
    for (const [ia, ow] of [[0, 0], [10_969.17, 0], [0, 19_030.83], [10_969.17, 19_030.83]]) {
      const s = poolStanding([era(30_000)], [money("a", p(200_000), p(ia))], {
        capital: OWNERS,
        taken: p(ow),
      });
      expect(shareBps(s.contracts.get("a")!.capital, s.capital)).toBe(7313);
    }
  });

  it("capital + undrawn profit = what is really there, through any run of events", () => {
    const rnd = seeded(41);
    for (let run = 0; run < 400; run++) {
      let real = OWNERS + p(200_000);
      const eras: Era[] = [];
      let takenA = ZERO;
      let takenO = ZERO;
      const look = () =>
        poolStanding(eras.length ? eras : [era(0)], [money("a", p(200_000), takenA)], {
          capital: OWNERS,
          taken: takenO,
        });
      for (let i = 0; i < 12; i++) {
        const profit = BigInt(rnd.int(-1_000_000, 1_500_000));
        eras.push({ ...era(0), profit });
        real += profit;
        const s = look();
        if (rnd.chance(0.4)) {
          const w = minPaisa(s.contracts.get("a")!.undrawn, BigInt(rnd.int(0, 900_000)));
          takenA += w;
          real -= w;
        }
        if (rnd.chance(0.4)) {
          const w = minPaisa(s.owners.undrawn, BigInt(rnd.int(0, 900_000)));
          takenO += w;
          real -= w;
        }
        const after = look();
        expect(after.assets).toBe(real);
        expect(after.owners.undrawn >= ZERO).toBe(true);
        expect(after.contracts.get("a")!.undrawn >= ZERO).toBe(true);
      }
    }
  });
});

describe("the 100% guard (৩.৩)", () => {
  const M = (bps: number, capital = 100_000): EraPart => ({
    contractId: "m",
    capital: p(capital),
    rate: ofAll(bps),
  });
  it("adds both kinds of rate together", () => {
    expect(totalClaimBps([A, M(8000)], OWNERS)).toBe(10_677);
    expect(claimsFit([A, M(8000)], OWNERS)).toBe(false);
    expect(totalClaimBps([A, M(7200)], OWNERS)).toBe(9877);
    expect(claimsFit([A, M(7200)], OWNERS)).toBe(true);
  });
  it("stops the owners, but lowers the rate when an investor leaves", () => {
    expect(totalClaimBps([A, M(7200)], OWNERS - p(50_000))).toBe(10_291);
    const most = maxOwnersWithdrawal([A, M(7200)], OWNERS);
    expect(claimsFit([A, M(7200)], OWNERS - most)).toBe(true);
    expect(claimsFit([A, M(7200)], OWNERS - most - BigInt(1))).toBe(false);
    const eased = easeMusharakaRates([A, M(7200, 50_000)], OWNERS, {
      parts: [A, M(7200)],
      ownersCapital: OWNERS,
    });
    expect(eased.changed).toBe(true);
    expect(eased.parts[1].rate.bps).toBe(6786);
    expect(totalClaimBps(eased.parts, OWNERS)).toBe(9877);
  });
  it("leaves the owners something in every mixture it lets through", () => {
    const rnd = seeded(77);
    let passed = 0;
    for (let i = 0; i < 4000; i++) {
      const parts = Array.from({ length: rnd.int(1, 4) }, (_, k): EraPart => ({
        contractId: `c${k}`,
        capital: BigInt(rnd.int(1000, 30_000_000)),
        rate: rnd.chance(0.5) ? own(rnd.int(0, 10_000)) : ofAll(rnd.int(0, 5000)),
      }));
      const owners = BigInt(rnd.int(0, 30_000_000));
      if (!claimsFit(parts, owners)) continue;
      passed++;
      const profit = BigInt(rnd.int(0, 50_000_000));
      const r = poolEntitlements(
        [{ profit, ownersCapital: owners, parts }],
        parts.map((x) => ({ ...money(x.contractId, x.capital), stopsAtCapital: x.rate.of === "OWN" })),
      );
      // One paisa per contract is rounding, not a promise.
      expect(r.owners >= -BigInt(parts.length)).toBe(true);
    }
    expect(passed).toBeGreaterThan(500);
  });
});

describe("valuation", () => {
  const dashboard = {
    treasury: 35_121.3,
    withCourier: 124.15,
    cashNotDeposited: 3_175,
    customerDue: 2_013.3,
    stock: 31_335.99,
    prepaid: 1_724.05,
  };
  it("adds up the guide's example and takes off what isn't the business's", () => {
    expect(t(valuationLines(dashboard).total)).toBe(73_493.79);
    const less = valuationLines({ ...dashboard, treasury: 235_121.3, held: 200_000, supplierDue: 500 });
    expect(t(less.total)).toBe(72_993.79);
  });
  it("won't start on doubtful figures", () => {
    const fine = {
      pendingOrders: 0,
      negativeStock: [],
      noCost: [],
      stockCountMatches: true,
      treasuryMatches: true,
      ownersCapital: OWNERS,
    };
    expect(valuationBlockers(fine)).toEqual([]);
    const keys = (x: Partial<typeof fine>) => valuationBlockers({ ...fine, ...x }).map((b) => b.key);
    expect(keys({ ownersCapital: ZERO })).toEqual(["ownersCapital"]);
    expect(keys({ ownersCapital: p(-1) })).toEqual(["ownersCapital"]);
    expect(keys({ pendingOrders: 1 })).toEqual(["pending"]);
    expect(keys({ stockCountMatches: false, treasuryMatches: false })).toEqual(["stockCount", "treasury"]);
  });
  it("allows exactly one point of drift, not a hair more", () => {
    const total = p(100_000);
    expect(withinTolerance(7313, p(74_130), total, 100)).toBe(true);
    expect(withinTolerance(7313, p(72_130), total, 100)).toBe(true);
    expect(withinTolerance(7313, p(74_140), total, 100)).toBe(false);
    expect(withinTolerance(7313, p(72_120), total, 100)).toBe(false);
  });
  it("answers what taking the money would mean (the guide's table)", () => {
    const row = (amount: number) =>
      whatIf({
        ownersCapital: OWNERS,
        others: [],
        amount: p(amount),
        rate: own(5000),
        monthlyProfit: p(1_915.01),
      });
    const show = (r: ReturnType<typeof row>) => [r.shareBps, t(r.investor), t(r.owners)];
    expect(show(row(50_000))).toEqual([4049, 387.67, 1_527.34]);
    expect(show(row(100_000))).toEqual([5764, 551.9, 1_363.11]);
    expect(show(row(200_000))).toEqual([7313, 700.2, 1_214.81]);
    expect(Math.round(t(row(200_000).breakEven))).toBe(3_019);
  });
});

// ── Orders ──────────────────────────────────────────────────────────

function order(over: Partial<PoolOrder> & { price?: number; cost?: number } = {}): PoolOrder {
  const { price = 1000, cost = 600, ...rest } = over;
  return {
    id: "o",
    date: new Date("2027-01-01T06:00:00Z"),
    status: "DELIVERED",
    deliveryType: "SELF",
    deliveryCharge: 80,
    deliveryCost: 80,
    codFeeCost: 0,
    collectionShortfall: 0,
    cancelledCollected: 0,
    packagingCost: 0,
    giftCost: 0,
    discount: 0,
    paymentMethod: "CASH",
    paymentStatus: "UNPAID",
    amountPaid: 0,
    cashInTreasury: false,
    returnLeg: "NONE",
    returnLegAt: null,
    treasuryEntry: null,
    deliveredDay: "2027-01-01",
    items: [{ unitPrice: price, unitCost: cost, quantity: 1, discount: 0, returns: [] }],
    ...rest,
  };
}
const paid = (over: Parameters<typeof order>[0] = {}) =>
  order({
    paymentStatus: "PAID",
    cashInTreasury: true,
    treasuryEntry: { type: "IN", amount: 1080, date: new Date("2027-01-05T06:00:00Z") },
    ...over,
  });

describe("money that never came (৩.৪)", () => {
  it("অ-১ to অ-৫", () => {
    const partly = { paymentStatus: "PARTIAL", amountPaid: 500 };
    expect(t(unpaidOrderResult(order()))).toBe(-680);
    expect(t(unpaidOrderResult(order(partly)))).toBe(-180);
    expect(t(unpaidOrderResult(order({ ...partly, collectionShortfall: 60 })))).toBe(-240);
    expect(t(unpaidOrderResult(order({ paymentStatus: "PAID", collectionShortfall: 60 })))).toBe(340);
    expect(t(unpaidOrderResult(order({ collectionShortfall: 60 })))).toBe(-680);
  });

  it("doesn't take goods handed back at the door off twice", () => {
    // Billed 1,040. The 840 toy went straight back and 200 was taken for the rest.
    const line = (unitPrice: number, unitCost: number, back: number) => ({
      unitPrice, unitCost, quantity: 1, discount: 0,
      returns: back ? [{ quantity: 1, refundAmount: 0, receivedAt: new Date("2027-01-02") }] : [],
    });
    const door = { collectionShortfall: 840, items: [line(840, 500, 1), line(120, 50, 0)] };
    expect(t(unpaidOrderResult(order({ ...door, paymentStatus: "PAID" })))).toBe(70);
    expect(t(unpaidOrderResult(order(door)))).toBe(-130);
  });

  it("is always the money that came in less what the order cost", () => {
    const rnd = seeded(5);
    for (let i = 0; i < 2000; i++) {
      const price = rnd.int(100, 5000);
      const cost = rnd.int(50, price);
      const quantity = rnd.int(1, 4);
      const back = rnd.int(0, quantity - 1);
      const delivery = rnd.int(0, 150);
      const lineDiscount = rnd.int(0, 50) * quantity;
      const got = rnd.int(0, 300);
      const short = rnd.int(0, 100);
      const o = order({
        deliveryCharge: delivery,
        deliveryCost: delivery,
        paymentStatus: got ? "PARTIAL" : "UNPAID",
        amountPaid: got,
        collectionShortfall: short,
        items: [
          {
            unitPrice: price,
            unitCost: cost,
            quantity,
            discount: lineDiscount,
            returns: back
              ? [{ quantity: back, refundAmount: 0, receivedAt: new Date("2027-01-02") }]
              : [],
          },
        ],
      });
      const kept = quantity - back;
      const owed = price * kept - (lineDiscount * kept) / quantity + delivery;
      const handed = Math.min(got, owed);
      const want = handed - Math.min(short, handed) - cost * kept - delivery;
      expect(t(unpaidOrderResult(o))).toBeCloseTo(want, 1);
    }
  });

  it("waits 59 days, gives up on the 60th, and takes it back when paid on the 70th", () => {
    const o = order();
    const start = "2027-01-01";
    expect(judgeOrder(o, addDays(start, 59), 60).state).toBe("RUNNING");
    const lost = judgeOrder(o, addDays(start, 60), 60);
    expect([lost.state, t(lost.profit)]).toEqual(["BAD_DEBT", -680]);
    const back = judgeOrder(paid({ treasuryEntry: { type: "IN", amount: 1080, date: new Date("2027-03-12T06:00:00Z") } }), addDays(start, 70), 60);
    expect([back.state, t(back.profit)]).toEqual(["REALISED", 400]);
  });

  it("asks for a date rather than guessing one, and never blames a customer for the courier", () => {
    const noDate = order({ id: "x", deliveredDay: null });
    const courier = order({ id: "y", paymentMethod: "COURIER_COLLECTION", deliveryType: "COURIER" });
    expect(badDebts([noDate, courier], "2027-06-01", 60)).toEqual({
      lost: [],
      needsDate: ["x"],
      courierLate: ["y"],
    });
    expect(judgeOrder(noDate, "2027-06-01", 60).profit).toBe(ZERO);
  });
});

describe("when an order counts", () => {
  it("only once it is finished", () => {
    const at = (o: PoolOrder, day = "2027-02-01") => judgeOrder(o, day, 60).state;
    expect(at(paid())).toBe("REALISED");
    expect(at(paid(), "2027-01-04")).toBe("RUNNING");
    expect(at(paid({ cashInTreasury: false, treasuryEntry: null }))).toBe("RUNNING");
    for (const status of ["PENDING", "CONFIRMED", "PACKED", "SHIPPED"]) {
      expect(at(paid({ status }))).toBe("RUNNING");
    }
    const line = paid().items[0];
    const returning = (receivedAt: Date | null) =>
      paid({
        treasuryEntry: { type: "IN", amount: 1080, date: new Date("2027-01-05") },
        items: [{ ...line, returns: [{ quantity: 1, refundAmount: 0, receivedAt }] }],
      });
    expect(at(returning(null))).toBe("RUNNING");
    expect(at(order({ status: "CANCELLED", returnLeg: "IN_TRANSIT" }))).toBe("RUNNING");
    const c = judgeOrder(order({ status: "CANCELLED", returnLeg: "RECEIVED" }), "2027-02-01", 60);
    expect([c.state, t(c.profit)]).toEqual(["REALISED", -80]);
  });
});

describe("a period's profit", () => {
  const none = { adSpend: 0, internalPurchaseSpend: 0, miscExpense: 0, stockLoss: 0 };
  const base = {
    from: "2027-01-01",
    asOf: "2027-01-31",
    badDebtDays: 60,
    ownerSalaryMonthly: 0,
    orders: [paid(), order({ id: "r", status: "SHIPPED" })],
    expenses: none,
    tagged: [],
  };
  it("counts finished orders for paying, every order for holding back", () => {
    const r = poolProfit(base);
    expect([t(r.profit), t(r.accrued), r.runningOrders]).toEqual([400, 800, 1]);
  });
  it("takes hand-written rent off profit exactly once", () => {
    const r = poolProfit({
      ...base,
      tagged: [
        { kind: "EXPENSE", direction: "OUT", amount: 150 },
        { kind: "OTHER_INCOME", direction: "IN", amount: 30 },
        { kind: "OWNER_DRAW", direction: "OUT", amount: 999 },
        { kind: "CORRECTION", direction: "IN", amount: 999 },
      ],
    });
    expect(t(r.profit)).toBe(280);
    expect(sumPaisa(r.lines.map((l) => l.amount))).toBe(r.profit);
  });
  it("puts a relative's mark-up, and personal costs, on the owners", () => {
    const e = tagEffect({ kind: "RELATED_PARTY", direction: "OUT", amount: 12_000, marketPrice: 10_000 });
    expect([t(e.pool), t(e.owners)]).toEqual([2_000, 2_000]);
    const cheap = tagEffect({ kind: "RELATED_PARTY", direction: "OUT", amount: 9_000, marketPrice: 10_000 });
    expect(cheap.owners).toBe(ZERO);
    const r = poolProfit({
      ...base,
      expenses: { ...none, internalPurchaseSpend: 300 },
      tagged: [{ kind: "OWNER_COST", direction: "OUT", amount: 300 }],
    });
    expect([t(r.profit), t(r.ownersOnly)]).toEqual([400, 300]);
  });
  it("counts an agreed salary by the day", () => {
    expect(t(salaryFor(10_000, 365))).toBe(120_000);
    expect(t(poolProfit({ ...base, ownerSalaryMonthly: 365 }).profit)).toBe(400 - 372);
  });
});

describe("the second way to the same answer", () => {
  it("names the known reasons and leaves the rest standing", () => {
    const r = poolReconcile({
      ledger: p(1000),
      actual: p(1500),
      causes: [
        { key: "runningOrders", amount: p(400) },
        { key: "handCorrections", amount: ZERO },
      ],
    });
    expect([t(r.difference), t(r.unexplained), r.matches, r.causes.length]).toEqual([500, 100, false, 1]);
  });

  it("stays at zero through purchases, sales, returns, costs, draws and new investors", () => {
    const rnd = seeded(99);
    for (let run = 0; run < 150; run++) {
      // A shop kept two ways: the shelf and the till here, the profit ledger there.
      let cash = p(273_493.79);
      let units = 0;
      const cost = p(100);
      let sold = 0;
      const eras: Era[] = [era(0)];
      const contracts = [money("a", p(200_000))];
      const owners = { capital: OWNERS, taken: ZERO };
      const profit = (amount: bigint) => {
        const last = eras[eras.length - 1];
        eras[eras.length - 1] = { ...last, profit: last.profit + amount };
      };
      for (let i = 0; i < 40; i++) {
        const what = rnd.int(0, 6);
        const n = rnd.int(1, 30);
        if (what === 0 && cash > cost * BigInt(n)) {
          cash -= cost * BigInt(n);
          units += n;
        } else if (what === 1 && units >= n) {
          const price = BigInt(rnd.int(7_000, 20_000));
          units -= n;
          sold += n;
          cash += price * BigInt(n);
          profit((price - cost) * BigInt(n));
        } else if (what === 2 && sold >= n) {
          sold -= n;
          units += n;
          cash -= BigInt(15_000) * BigInt(n);
          profit((cost - BigInt(15_000)) * BigInt(n));
        } else if (what === 3) {
          cash -= BigInt(n) * BigInt(5_000);
          profit(-BigInt(n) * BigInt(5_000));
        } else {
          const s = poolStanding(eras, contracts, owners);
          if (what === 4) {
            const w = s.owners.undrawn / BigInt(2);
            owners.taken += w;
            cash -= w;
          } else if (what === 5) {
            for (const c of contracts) {
              const w = s.contracts.get(c.contractId)!.undrawn;
              c.taken += w;
              cash -= w;
            }
          } else if (contracts.length < 5) {
            const capital = p(rnd.int(1, 100) * 1000);
            const contractId = `n${contracts.length}`;
            contracts.push(money(contractId, capital));
            cash += capital;
            eras.push({
              profit: ZERO,
              ownersCapital: s.owners.capital,
              parts: [
                ...eras[eras.length - 1].parts.map((x) => ({
                  ...x,
                  capital: s.contracts.get(x.contractId)!.capital,
                })),
                { contractId, capital, rate: own(rnd.int(0, 10_000)) },
              ],
            });
          }
        }
        const s = poolStanding(eras, contracts, owners);
        const r = poolReconcile({ ledger: s.assets, actual: cash + cost * BigInt(units), causes: [] });
        expect(r.unexplained).toBe(ZERO);
      }
    }
  });
});
