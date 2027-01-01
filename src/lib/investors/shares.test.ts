import { describe, expect, it } from "vitest";
import { entitlement } from "./entitlement";
import { ZERO, sumPaisa } from "./paisa";
import {
  OPENING_SHARES, controlChanges, holdingBps, holdingsAt, holdingsNow, investorCapProblem, issueQuote, openingShares, ownerEntitlements, ownerEras, offerProblem, payoutByLeft, splitByHoldings,
  totalShares, type ShareMove,
} from "./shares";
import { p, seeded, t } from "./testkit";

const n = BigInt;
const open = (day: string, who: Record<string, number>): ShareMove[] =>
  Object.entries(who).map(([toId, s], i) => ({ id: `o${i}`, kind: "OPENING", day, fromId: null, toId, shares: n(s) }));
const START = open("2027-01-01", { ক: 6000, খ: 4000 });
const ISSUE: ShareMove = { id: "i", kind: "ISSUE", day: "2027-02-01", fromId: null, toId: "গ", shares: n(2500) };
const SALE: ShareMove = { id: "t", kind: "TRANSFER", day: "2027-03-01", fromId: "ক", toId: "ঘ", shares: n(1000) };
const pct = (h: Map<string, bigint>) => Object.fromEntries([...h].filter(([, x]) => x > ZERO).map(([k, x]) => [k, holdingBps(x, totalShares(h)) / 100]));
const taka = (m: Map<string, bigint>) => Object.fromEntries([...m].map(([k, x]) => [k, t(x)]));

describe("what people who came later may own together", () => {
  const next = (o: Partial<ShareMove>): ShareMove => ({ id: "n", kind: "ISSUE", day: "2027-04-01", fromId: null, toId: "গ", shares: n(1), ...o });

  it("is 40% and not a share more, however many of them there are", () => {
    // 6,000 of 15,000 is 40%.
    expect(investorCapProblem(START, next({ shares: n(6666) }))).toBeNull();
    expect(investorCapProblem(START, next({ shares: n(6667) }))).toContain("40%");
    const two = [...START, ISSUE];
    expect(investorCapProblem(two, next({ toId: "ঘ", shares: n(4166) }))).toBeNull();
    expect(investorCapProblem(two, next({ toId: "ঘ", shares: n(4167) }))).toContain("40%");
    expect(investorCapProblem(two, next({ kind: "CONVERT", toId: "ঘ", shares: n(4167) }))).toContain("40%");
  });

  it("counts a sale to them and a buyback from a founder, and never stops their part from falling", () => {
    expect(investorCapProblem(START, next({ kind: "TRANSFER", fromId: "ক", shares: n(4001) }))).toContain("40%");
    const at40 = [...START, next({ kind: "TRANSFER", fromId: "ক", shares: n(4000) })];
    expect(investorCapProblem(at40, next({ kind: "BUYBACK", fromId: "খ", toId: null }))).toContain("40%");
    expect(investorCapProblem(at40, next({ toId: "খ" }))).toBeNull();
    expect(investorCapProblem(at40, next({ kind: "TRANSFER", fromId: "ক", toId: "খ" }))).toBeNull();
    const past = [...START, next({ kind: "TRANSFER", fromId: "ক", shares: n(5000) })];
    expect(investorCapProblem(past, next({ kind: "TRANSFER", fromId: "গ", toId: "ক" }))).toBeNull();
  });

  it("leaves a gift or an inheritance alone", () => {
    expect(investorCapProblem(START, next({ kind: "TRANSFER", fromId: "ক", shares: n(6000) }), true)).toBeNull();
  });
});

describe("company shares: the guide's examples", () => {
  it("শ-১: 2,00,000 into a company worth 8,00,000 buys 2,500 shares, 20%", () => {
    const q = issueQuote(p(200000), p(800000), n(10000));
    expect(q).toMatchObject({ shares: n(2500), cost: p(200000), over: ZERO, pricePerShare: 80, totalAfter: n(12500) });
    expect(pct(holdingsNow([...START, ISSUE]))).toEqual({ ক: 48, খ: 32, গ: 20 });
  });
  it("শ-২, শ-৩: the owners' profit and loss go the same way", () => {
    const h = holdingsNow([...START, ISSUE]);
    expect(taka(splitByHoldings(p(10000), h))).toEqual({ ক: 4800, খ: 3200, গ: 2000 });
    expect(taka(splitByHoldings(p(-10000), h))).toEqual({ ক: -4800, খ: -3200, গ: -2000 });
  });
  it("শ-৪: an investor's part comes off first, on the book value", () => {
    const investor = entitlement({ capital: p(200000), totalCapital: p(473493.79), rate: { of: "OWN", bps: 5000 } }, p(30000));
    expect(t(investor)).toBe(6335.88);
    expect(taka(splitByHoldings(p(30000) - investor, holdingsNow([...START, ISSUE])))).toEqual({ ক: 11358.78, খ: 7572.52, গ: 4732.82 });
  });
  it("শ-৫: a sale between owners changes only the two of them", () => {
    expect(pct(holdingsNow([...START, ISSUE, SALE]))).toEqual({ ক: 40, খ: 32, গ: 20, ঘ: 8 });
  });
  it("100 taka among three equal owners", () => {
    const h = holdingsNow(open("2027-01-01", { a: 1, b: 1, c: 1 }));
    expect([...splitByHoldings(p(100), h).values()].map(t)).toEqual([33.34, 33.33, 33.33]);
  });
});

describe("the ledger of shares", () => {
  it("counts from the day after, except the opening", () => {
    expect(pct(holdingsAt([...START, ISSUE], "2027-02-01"))).toEqual({ ক: 60, খ: 40 });
    expect(pct(holdingsAt([...START, ISSUE], "2027-02-02"))).toEqual({ ক: 48, খ: 32, গ: 20 });
  });
  it("won't give away more than somebody has, and keeps a former owner in the list at zero", () => {
    expect(() => holdingsNow([...START, { ...SALE, shares: n(6001) }])).toThrow();
    expect(holdingsNow([...START, { ...SALE, shares: n(6000) }]).get("ক")).toBe(ZERO);
  });
  it("opens from percentages that make exactly 100", () => {
    const h = openingShares([{ id: "a", percent: 33.33 }, { id: "b", percent: 33.33 }, { id: "c", percent: 33.34 }]);
    expect(totalShares(h)).toBe(OPENING_SHARES);
    expect(() => openingShares([{ id: "a", percent: 60 }, { id: "b", percent: 30 }])).toThrow();
  });
  it("never sells a share under its price, and says what is left over", () => {
    const r = seeded(13);
    for (let i = 0; i < 2000; i++) {
      const [amount, worth, total] = [n(r.int(100, 5e8)), n(r.int(1000, 1e9)), n(r.int(1, 2e6))];
      if ((amount * total) / worth === ZERO) continue;
      const q = issueQuote(amount, worth, total);
      expect(q.cost + q.over).toBe(amount);
      expect(q.over >= ZERO).toBe(true);
      expect(q.cost * total >= q.shares * worth).toBe(true);
      expect((q.shares + n(1)) * worth > amount * total).toBe(true);
    }
  });
  it("warns when a quarter or half of the company changes hands", () => {
    expect(controlChanges(holdingsNow(START), holdingsNow([...START, ISSUE]))).toEqual([{ id: "ক", line: 50 }]);
    expect(controlChanges(holdingsNow(START), holdingsNow(START))).toEqual([]);
  });
});

describe("the owners' own accounts", () => {
  const eras = (events: ShareMove[], results: number[]) => ownerEras(events).map((e, i) => ({ ...e, result: p(results[i]) }));

  it("somebody new has none of what was made or lost before them", () => {
    const before = ownerEntitlements(eras([...START, ISSUE], [-1305.33, 10000]), []);
    expect(t(before.get("গ")!.entitled)).toBe(2000);
    const corrected = ownerEntitlements(eras([...START, ISSUE], [5000, 10000]), []);
    expect(t(corrected.get("গ")!.entitled)).toBe(2000);
    expect(t(corrected.get("ক")!.entitled)).toBe(3000 + 4800);
  });

  it("pays everybody in proportion to what is still theirs", () => {
    const now = holdingsNow([...START, ISSUE]);
    const left = (made: number[], paid: Record<string, number> = {}) =>
      new Map(
        [...ownerEntitlements(eras([...START, ISSUE], made), Object.entries(paid).map(([ownerId, x]) => ({ ownerId, amount: p(x) })))].map(([k, a]) => [k, a.left]),
      );
    expect(taka(payoutByLeft(left([1000, 10000]), now, p(11000)))).toEqual({ ক: 5400, খ: 3600, গ: 2000 });
    expect(taka(payoutByLeft(left([0, 10000]), now, p(5000)))).toEqual({ ক: 2400, খ: 1600, গ: 1000 });
    // Past all the profit, by today's shares.
    expect(taka(payoutByLeft(left([0, 0]), now, p(100)))).toEqual({ ক: 48, খ: 32, গ: 20 });
    // The newcomer has only seen a loss: they make it up before they are paid.
    expect(taka(payoutByLeft(left([100, -50]), now, p(50)))).toEqual({ ক: 30, খ: 20 });
    const later = payoutByLeft(new Map([["ক", p(54)], ["খ", p(36)], ["গ", p(10)]]), now, p(100));
    expect(taka(later)).toEqual({ ক: 54, খ: 36, গ: 10 });
  });

  it("asks the other owners before somebody outside may buy", () => {
    const base = { holders: ["ক", "খ", "গ"], sellerId: "ক", toId: "ঘ", shares: 10, price: 100, today: "2027-02-01", offers: [] };
    const offer = { sellerId: "ক", shares: 10, untilDay: "2027-02-28", closed: false, answers: {} };
    expect(offerProblem(base)).toContain("প্রস্তাব দিন");
    expect(offerProblem({ ...base, toId: "খ" })).toBeNull();
    expect(offerProblem({ ...base, price: 0 })).toBeNull();
    expect(offerProblem({ ...base, offers: [offer] })).toContain("শেষ হয়নি");
    expect(offerProblem({ ...base, offers: [{ ...offer, shares: 9 }] })).toContain("প্রস্তাব দিন");
    expect(offerProblem({ ...base, offers: [{ ...offer, answers: { খ: { yes: false } } }] })).toContain("শেষ হয়নি");
    expect(offerProblem({ ...base, offers: [{ ...offer, answers: { খ: { yes: false }, গ: { yes: false } } }] })).toBeNull();
    expect(offerProblem({ ...base, today: "2027-03-01", offers: [offer] })).toBeNull();
  });

  it("holds through any run of events", () => {
    const r = seeded(99);
    for (let run = 0; run < 300; run++) {
      const people = ["a", "b", "c", "d", "e"];
      const events = open("2027-01-01", { a: r.int(1, 9999), b: r.int(1, 9999) });
      let day = 1;
      for (let i = 0; i < r.int(0, 15); i++) {
        const now = holdingsNow(events);
        const from = people[r.int(0, 4)];
        const to = people[r.int(0, 4)];
        const has = Number(now.get(from) ?? ZERO);
        const date = `2027-02-${String((day = Math.min(28, day + r.int(0, 3)))).padStart(2, "0")}`;
        const kind = (["ISSUE", "TRANSFER", "BUYBACK", "CONVERT"] as const)[r.int(0, 3)];
        const move = (o: Partial<ShareMove>) => events.push({ id: `${run}-${i}`, kind, day: date, fromId: null, toId: null, shares: n(r.int(1, 5000)), ...o });
        if (kind === "ISSUE" || kind === "CONVERT") {
          move({ toId: to });
          const after = holdingsNow(events);
          // The old owners' parts of what is theirs together don't move.
          const others = [...now].filter(([id, x]) => id !== to && x > ZERO);
          for (const [id, x] of others) expect(after.get(id)).toBe(x);
        } else if (has > 0) {
          if (kind === "BUYBACK" && n(has) === totalShares(now)) continue;
          move({ fromId: from, toId: kind === "TRANSFER" ? to : null, shares: n(r.int(1, kind === "BUYBACK" ? Math.max(1, has - 1) : has)) });
        }
      }
      const h = holdingsNow(events);
      const expected = events.reduce((s, e) => s + (e.toId ? e.shares : ZERO) - (e.fromId ? e.shares : ZERO), ZERO);
      expect(totalShares(h)).toBe(expected);
      for (const x of h.values()) expect(x >= ZERO).toBe(true);

      const e = ownerEras(events).map((x) => ({ ...x, result: n(r.int(-1e6, 1e6)) }));
      const made = sumPaisa(e.map((x) => x.result));
      expect(sumPaisa([...ownerEntitlements(e, []).values()].map((a) => a.entitled))).toBe(made);
      const amount = n(r.int(1, 2e6));
      const left = new Map([...ownerEntitlements(e, [])].map(([k, a]) => [k, a.left]));
      if (totalShares(holdingsNow(events)) > ZERO) expect(sumPaisa(payoutByLeft(left, holdingsNow(events), amount).values())).toBe(amount);
    }
  });
});
