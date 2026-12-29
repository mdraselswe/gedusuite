import { describe, expect, it } from "vitest";
import { buildHistory, sliceHistory, summarise, type HistorySettlement, type HistoryTxn } from "./history";
import { badgesFor, CONTRACT_KIND_INFO } from "./contract-kinds";
import { CONTRACT_KINDS } from "./contract-rules";
import { switchProblem, type SwitchState } from "./switches";
import { seeded } from "./testkit";
import { explainChange } from "./entitlement";
import { fromPaisa, toPaisa } from "./paisa";

const at = new Date("2026-01-01T00:00:00Z");
const txn = (id: string, type: string, amount: number, day: string): HistoryTxn => ({
  id, contractId: "c", type, via: "TREASURY", amount, day, createdAt: at,
});
const cycle = (id: string, asOfDay: string, now: number, before: number): HistorySettlement => {
  const e = explainChange(toPaisa(now), toPaisa(before));
  return {
    id, contractId: "c", asOfDay, createdAt: at,
    refilled: fromPaisa(e.refilled), profitPart: fromPaisa(e.profit), lossPart: fromPaisa(e.loss),
  };
};

describe("history", () => {
  const rows = buildHistory({
    contracts: [],
    txns: [
      txn("1", "CAPITAL_IN", 100000, "2026-01-01"),
      txn("2", "PROFIT_PAID", 6000, "2026-03-05"),
      txn("3", "CAPITAL_RETURN", 100000, "2026-03-31"),
    ],
    settlements: [cycle("jan", "2026-01-31", -10000, 0), cycle("feb", "2026-02-28", 6000, -10000)],
  });

  it("reads like the example in ৩.৯, row for row", () => {
    expect(rows.map((r) => [r.day, r.event, r.amount, r.owed])).toEqual([
      ["2026-01-01", "CAPITAL_IN", 100000, 100000],
      ["2026-01-31", "LOSS", -10000, 90000],
      ["2026-02-28", "REFILL", 10000, 100000],
      ["2026-02-28", "PROFIT", 6000, 106000],
      ["2026-03-05", "PROFIT_PAID", -6000, 100000],
      ["2026-03-31", "CAPITAL_RETURN", -100000, 0],
    ]);
    expect(summarise(rows)).toMatchObject({
      deposited: 100000, profit: 6000, refilled: 10000, loss: -10000, net: 6000, received: 106000, owed: 0,
    });
  });

  it("opens and closes any range where the days around it left off", () => {
    const s = sliceHistory(rows, { from: "2026-02-01", to: "2026-03-10", events: ["PROFIT"] });
    expect(s.opening).toBe(90000);
    expect(s.closing).toBe(100000);
    expect(s.rows.map((r) => r.event)).toEqual(["PROFIT"]);
  });

  it("opening plus what happened is always the closing, whatever the range", () => {
    const rnd = seeded(7).next;
    const days = Array.from({ length: 120 }, (_, i) =>
      new Date(Date.UTC(2026, 0, 1 + i)).toISOString().slice(0, 10));
    for (let round = 0; round < 300; round++) {
      const settlements: HistorySettlement[] = [];
      const txns = [txn("in", "CAPITAL_IN", 50000, days[0])];
      let entitled = 0;
      for (let i = 1; i < 12; i++) {
        const next = Math.round((entitled + (rnd() - 0.45) * 9000) * 100) / 100;
        settlements.push(cycle(`s${i}`, days[i * 9], next, entitled));
        entitled = next;
        if (rnd() < 0.4) txns.push(txn(`p${i}`, "PROFIT_PAID", Math.round(rnd() * 9e4) / 100 + 0.01, days[i * 9 + 3]));
      }
      const all = buildHistory({ contracts: [], txns, settlements });
      const paid = txns.slice(1).reduce((s, x) => s + toPaisa(x.amount as number), BigInt(0));
      expect(toPaisa(all[all.length - 1].owed)).toBe(toPaisa(50000) + toPaisa(entitled) - paid);
      const [a, b] = [Math.floor(rnd() * 120), Math.floor(rnd() * 120)].sort((x, y) => x - y);
      const s = sliceHistory(all, { from: days[a], to: days[b] });
      const moved = s.rows.reduce((sum, r) => sum + toPaisa(r.change), BigInt(0));
      expect(toPaisa(s.opening) + moved).toBe(toPaisa(s.closing));
    }
  });

  it("a held deposit is not something they are owed out of the business", () => {
    const held = buildHistory({ contracts: [], settlements: [], txns: [txn("h", "HELD_IN", 500, "2026-01-01")] });
    expect(held[0]).toMatchObject({ amount: 500, owed: 0 });
    expect(summarise(held)).toMatchObject({ held: 500, owed: 0, deposited: 0 });
  });
});

describe("badges", () => {
  it("every kind has one", () => {
    expect(CONTRACT_KINDS).toHaveLength(6);
    for (const k of CONTRACT_KINDS) expect(CONTRACT_KIND_INFO[k].label).toBeTruthy();
  });
  it("counts live ones, marks ended ones, and shows none for nobody", () => {
    expect(badgesFor([])).toEqual([]);
    expect(
      badgesFor([
        { kind: "BATCH_MUDARABA", ended: false },
        { kind: "BATCH_MUDARABA", ended: false },
        { kind: "BATCH_MUDARABA", ended: false },
        { kind: "BATCH_MUDARABA", ended: true },
        { kind: "POOL_MUDARABA", ended: true },
      ]).map((b) => [b.text, b.ended]),
    ).toEqual([
      ["চালান মুদারাবা ×৩", false],
      ["মুদারাবা · শেষ", true],
    ]);
  });
});

describe("switches", () => {
  const none = { investorsEnabled: 0, sharesEnabled: 0, debtsEnabled: 0, batchEnabled: 0 };
  const off = { investorsEnabled: false, sharesEnabled: false, debtsEnabled: false, batchEnabled: false };
  const s = (on: Partial<SwitchState["on"]>, live: Partial<SwitchState["live"]> = {}): SwitchState => ({
    on: { ...off, ...on }, live: { ...none, ...live },
  });
  it("needs the first one on before any other", () => {
    expect(switchProblem("sharesEnabled", true, s({}))).toBeTruthy();
    expect(switchProblem("sharesEnabled", true, s({ investorsEnabled: true }))).toBeNull();
  });
  it("won't go off with anything live behind it", () => {
    const on = { investorsEnabled: true, debtsEnabled: true };
    expect(switchProblem("debtsEnabled", false, s(on, { debtsEnabled: 1 }))).toBeTruthy();
    expect(switchProblem("investorsEnabled", false, s({ investorsEnabled: true }, { investorsEnabled: 1 }))).toBeTruthy();
    expect(switchProblem("investorsEnabled", false, s(on))).toBeTruthy();
    expect(switchProblem("debtsEnabled", false, s(on))).toBeNull();
  });
});
